'use strict';

/**
 * enricher.js — Compute liquidity USD, 5-min volume USD, and 5-min tx count
 * for a single TON pool.
 *
 * Inputs:
 *   - The pool record as emitted by stonfiPoller / dedustPoller.
 *   - Jetton metadata for both sides (needed for decimals).
 *   - Current TON/USD price (from priceCache).
 *
 * Liquidity USD
 * ─────────────
 *   One side of every "good" pool is TON or USDT. We compute the USD value
 *   of the non-Jetton-only side and double it (constant-product invariant
 *   gives the other side the same USD value at equilibrium).
 *
 *   STON.fi pool token1 == pTON sentinel → token1 reserve is TON nanotons
 *   STON.fi pool token0/1 == USDT master → that side is USDT base units (1e6)
 *   DeDust pool with `native:ton` side    → that side is TON nanotons
 *
 *   If neither side is TON or USDT, we mark liquidity as unknown (pool will be
 *   rejected by the hard-gate).
 *
 * 5-min Vol + Tx
 * ──────────────
 *   We query TonAPI /v2/accounts/{poolAddr}/events?limit=50 and count
 *   actions whose `type` is "JettonSwap" (or "Swap") with a timestamp in the
 *   last 5 minutes. Volume is the sum of `ton_in`/`ton_out` (when present)
 *   converted at the current TON/USD price; for swaps that don't expose a TON
 *   leg we approximate via the swap's `amount_in` value-weighted in pool USD
 *   reserves.
 *
 * Returns:
 *   {
 *     ok            : boolean,
 *     reason?       : string                (when !ok)
 *     liquidityUsd  : number                (>=0)
 *     volume5mUsd   : number|null
 *     txns5m        : number|null
 *     baseJettonAddr: string                (the non-quote side of the pool)
 *     quoteSide     : 'TON'|'USDT'|'OTHER'
 *   }
 */

const tonClient   = require('./tonClient');
const priceCache  = require('./priceCache');
const { createLogger } = require('../../../shared/logger');

const log = createLogger('enricher');

const NATIVE_MARKER  = 'native:ton';
const FIVE_MIN_SEC   = 5 * 60;

function num(v) {
  if (v == null) return NaN;
  return typeof v === 'string' ? parseFloat(v) : v;
}

function bigOrZero(v) {
  if (v == null) return 0n;
  try { return BigInt(v); } catch { return 0n; }
}

/**
 * @param {object} args
 * @param {object} args.config        — main config
 * @param {object} args.pool          — normalized pool from a poller
 * @param {object} args.token0Meta    — jetton meta for token0 (or null for native)
 * @param {object} args.token1Meta    — jetton meta for token1 (or null for native)
 * @param {string} args.source        — 'stonfi' | 'dedust'
 */
async function enrichPool({ config, pool, token0Meta, token1Meta, source }) {
  const { USDT_MASTER, pTONSentinel } = config.knownAssets;

  // Identify quote side.
  const t0 = pool.token0;
  const t1 = pool.token1;

  let quoteSide = 'OTHER';
  let quoteReserve = null;      // bigint, base units of the quote side
  let quoteDecimals = null;
  let baseJettonAddr = null;
  let baseMeta = null;

  // STON.fi: pTON sentinel marks the TON side.
  // DeDust : native:ton marks the TON side.
  // USDT  : either side could be the USDT master.
  const isT0Ton  = (t0 === pTONSentinel || t0 === NATIVE_MARKER);
  const isT1Ton  = (t1 === pTONSentinel || t1 === NATIVE_MARKER);
  const isT0Usdt = (t0 === USDT_MASTER);
  const isT1Usdt = (t1 === USDT_MASTER);

  if (isT0Ton || isT1Ton) {
    quoteSide = 'TON';
    if (isT0Ton) {
      quoteReserve   = bigOrZero(pool.reserve0);
      baseJettonAddr = t1;
      baseMeta       = token1Meta;
    } else {
      quoteReserve   = bigOrZero(pool.reserve1);
      baseJettonAddr = t0;
      baseMeta       = token0Meta;
    }
    quoteDecimals = 9;        // TON = 9 decimals
  } else if (isT0Usdt || isT1Usdt) {
    quoteSide = 'USDT';
    if (isT0Usdt) {
      quoteReserve   = bigOrZero(pool.reserve0);
      baseJettonAddr = t1;
      baseMeta       = token1Meta;
    } else {
      quoteReserve   = bigOrZero(pool.reserve1);
      baseJettonAddr = t0;
      baseMeta       = token0Meta;
    }
    quoteDecimals = 6;        // USDT = 6 decimals
  } else {
    return {
      ok: false,
      reason: 'pool has no TON or USDT side — out of scope',
      liquidityUsd: 0,
      volume5mUsd: null,
      txns5m: null,
      baseJettonAddr: t0 || t1 || '',
      quoteSide: 'OTHER',
    };
  }

  // Liquidity = 2 × quoteSideUsd (constant-product → both sides equal USD at equilibrium).
  let quoteUsd = NaN;
  if (quoteSide === 'USDT') {
    quoteUsd = Number(quoteReserve) / 10 ** quoteDecimals;
  } else if (quoteSide === 'TON') {
    const tonUsd = priceCache.getTonUsd();
    if (tonUsd && Number.isFinite(tonUsd)) {
      quoteUsd = (Number(quoteReserve) / 10 ** quoteDecimals) * tonUsd;
    }
  }

  const liquidityUsd = Number.isFinite(quoteUsd) ? quoteUsd * 2 : 0;

  // 5-min swap stats from TonAPI events.
  const stats = await fetchSwapStats5m({
    tonApiBase: config.endpoints.tonApi,
    poolAddr  : pool.address,
    quoteSide,
  });

  return {
    ok            : true,
    liquidityUsd  : Number.isFinite(liquidityUsd) ? liquidityUsd : 0,
    volume5mUsd   : stats.ok ? stats.volume5mUsd : null,
    txns5m        : stats.ok ? stats.txns5m      : null,
    baseJettonAddr,
    baseMeta,
    quoteSide,
  };
}

/**
 * Walk the latest events for the pool account and tally JettonSwap actions
 * in the last 5 minutes. Volume is computed from the swap's TON leg when
 * the action exposes one, converted to USD via priceCache.
 */
async function fetchSwapStats5m({ tonApiBase, poolAddr, quoteSide }) {
  const url = `${tonApiBase}/accounts/${encodeURIComponent(poolAddr)}/events?limit=50`;
  const res = await tonClient.getJson(url);
  if (!res.ok || !res.body || !Array.isArray(res.body.events)) {
    return { ok: false, volume5mUsd: 0, txns5m: 0 };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - FIVE_MIN_SEC;
  const tonUsd = priceCache.getTonUsd();

  let volume = 0;       // USD
  let txns   = 0;

  for (const ev of res.body.events) {
    const ts = Number(ev.timestamp);
    if (!Number.isFinite(ts) || ts < cutoff) continue;

    for (const act of (ev.actions || [])) {
      if (act.type !== 'JettonSwap' && act.type !== 'Swap') continue;
      txns += 1;
      const js = act.JettonSwap || act.Swap || {};

      // Prefer the explicit TON leg (in nanotons) if present.
      // Then USDT leg. Otherwise skip (count tx but not vol).
      const tonIn  = num(js.ton_in);
      const tonOut = num(js.ton_out);
      const tonLeg = Number.isFinite(tonIn) && tonIn > 0
        ? tonIn
        : (Number.isFinite(tonOut) && tonOut > 0 ? tonOut : NaN);

      if (Number.isFinite(tonLeg) && tonLeg > 0 && tonUsd) {
        volume += (tonLeg / 1e9) * tonUsd;
        continue;
      }

      // USDT-only swap: amounts arrive as base-unit strings on amount_in/out.
      // We approximate via amount_in (USDT decimals = 6).
      const amtIn  = num(js.amount_in);
      if (quoteSide === 'USDT' && Number.isFinite(amtIn) && amtIn > 0) {
        volume += amtIn / 1e6;
      }
    }
  }

  return { ok: true, volume5mUsd: volume, txns5m: txns };
}

module.exports = { enrichPool, _fetchSwapStats5m: fetchSwapStats5m };
