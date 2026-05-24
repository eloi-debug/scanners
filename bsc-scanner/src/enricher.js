'use strict';

/**
 * enricher.js — pull live market + safety + holder data for a BSC pair.
 *
 * Two free sources:
 *   1. DEX Screener  — pair metadata: symbol/name, age, liquidity,
 *                      5m volume, 5m tx count.
 *   2. GoPlus        — token security: buy/sell tax, honeypot flag,
 *                      lp_holders[] (with is_locked + percent), holders[]
 *                      (top-10 with percent). GoPlus is THE authoritative
 *                      source on BSC.
 *
 * Unlike base-scanner/enricher.js (which derives holders from alchemy_get-
 * AssetTransfers because GoPlus coverage on Base is spotty for brand-new
 * tokens), BSC is GoPlus's flagship chain and returns holders for every
 * indexed token. No Alchemy calls needed here — they belong to the deployer
 * module and the liquidityWatcher.
 *
 * All calls are timeout-bound and never throw — return ok:false with a
 * `reason` string on failure.
 */

const { createLogger } = require('../../shared/logger');
const goplus = require('../../shared/goplus');

const log = createLogger('enricher');

const DEX_SCREENER_TIMEOUT_MS = 6_000;

async function fetchJson(url, opts = {}, timeoutMs) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { ok: await res.json() };
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

// ─── DEX Screener (BSC) ────────────────────────────────────────────────────

async function fetchDexScreenerPair(pairAddress) {
  const url = `https://api.dexscreener.com/latest/dex/pairs/bsc/${pairAddress}`;
  const res = await fetchJson(url, {}, DEX_SCREENER_TIMEOUT_MS);
  if (res.error) return { error: `dexscreener:${res.error}` };

  const pairs = res.ok && (res.ok.pairs || (res.ok.pair ? [res.ok.pair] : []));
  if (!pairs || pairs.length === 0) return { error: 'no_pair_data' };
  const p = pairs[0];

  const liquidityUsd = Number(p.liquidity?.usd ?? 0);
  const volume5mUsd  = Number(p.volume?.m5    ?? 0);
  const txns5m       = Number((p.txns?.m5?.buys ?? 0) + (p.txns?.m5?.sells ?? 0));
  const baseToken    = p.baseToken  || null;
  const quoteToken   = p.quoteToken || null;
  const symbol       = baseToken?.symbol || '';
  const name         = baseToken?.name   || '';
  const priceUsd     = Number(p.priceUsd ?? 0);
  const pairCreatedAtMs = p.pairCreatedAt ? Number(p.pairCreatedAt) : null;
  const links = {
    dexscreener: p.url || `https://dexscreener.com/bsc/${pairAddress}`,
    chart      : p.url || `https://dexscreener.com/bsc/${pairAddress}`,
    explorer   : baseToken?.address ? `https://bscscan.com/token/${baseToken.address}` : '',
  };

  return {
    liquidityUsd, volume5mUsd, txns5m, symbol, name, priceUsd,
    pairCreatedAtMs, baseToken, quoteToken, links,
  };
}

// ─── GoPlus parsing ─────────────────────────────────────────────────────────

/**
 * Extract LP-locked-or-burned percentage from GoPlus raw.lp_holders[].
 * Sums `percent` for every LP holder where:
 *   - is_locked === '1'  (locked in PinkLock/UNCX/etc), OR
 *   - address is the canonical burn address 0xdead.
 * Returns null when lp_holders array is missing/empty.
 */
function computeLpLockedPct(raw) {
  if (!raw || !Array.isArray(raw.lp_holders) || raw.lp_holders.length === 0) return null;
  let pct = 0;
  for (const h of raw.lp_holders) {
    if (!h) continue;
    const isLocked = h.is_locked === '1' || h.is_locked === 1;
    const isBurn   = (h.address || '').toLowerCase() === '0x000000000000000000000000000000000000dead';
    if (isLocked || isBurn) {
      const p = parseFloat(h.percent);
      if (Number.isFinite(p)) pct += p;
    }
  }
  return pct * 100; // GoPlus returns 0..1 fractions; expose as 0..100 pct
}

/**
 * Extract top-N holder concentration percentage from GoPlus raw.holders[].
 * GoPlus already pre-sorts by balance and includes `percent` (0..1).
 * We exclude the burn address and the pair contract itself when present.
 * Returns null when holders array is missing.
 */
function computeTopNHoldersPct(raw, pairAddress, n) {
  if (!raw || !Array.isArray(raw.holders) || raw.holders.length === 0) return null;
  const excludes = new Set([
    '0x000000000000000000000000000000000000dead',
    '0x0000000000000000000000000000000000000000',
    pairAddress.toLowerCase(),
  ]);
  const filtered = raw.holders.filter((h) => h && !excludes.has((h.address || '').toLowerCase()));
  const top = filtered.slice(0, n);
  if (top.length === 0) return null;
  let pct = 0;
  for (const h of top) {
    const p = parseFloat(h.percent);
    if (Number.isFinite(p)) pct += p;
  }
  return pct * 100;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Enrich a candidate BSC pool.
 * @param {object} opts
 * @param {string} opts.pairAddress
 * @param {string} opts.tokenAddress  - the non-quote (base) token
 * @param {number} opts.chainId       - 56
 * @param {number} opts.topN          - top-N holders to aggregate (default 10)
 * @param {number} opts.lpRetryDelayMs - if >0 and GoPlus indexed the token but
 *                                       lp_holders is missing, wait this many
 *                                       ms and refetch GoPlus once. Pass 0 to
 *                                       disable. Default 0.
 * @returns {Promise<object>}
 */
async function enrichPair({
  pairAddress, tokenAddress, chainId = 56, topN = 10, lpRetryDelayMs = 0,
}) {
  // Run DEX Screener + GoPlus in parallel — they're independent.
  const [dex, goPlusFirst] = await Promise.all([
    fetchDexScreenerPair(pairAddress),
    goplus.checkToken(chainId, tokenAddress).catch((e) => ({ error: true, reason: e.message })),
  ]);

  if (dex.error) {
    log.debug('dexscreener miss', { pairAddress, error: dex.error });
    return { ok: false, reason: dex.error, pairAddress, tokenAddress };
  }

  let goPlusRes = goPlusFirst;
  let goplusOk  = !goPlusRes.error;

  // LP-holders backfill retry: if GoPlus indexed the token (no error) but
  // its lp_holders[] is missing/empty (common in the first 30-90s after a
  // launch on BSC), wait and refetch once before computing the LP gate.
  if (
    goplusOk
    && lpRetryDelayMs > 0
    && (!goPlusRes.raw || !Array.isArray(goPlusRes.raw.lp_holders) || goPlusRes.raw.lp_holders.length === 0)
  ) {
    log.info('goplus lp_holders missing — backfill retry', { tokenAddress, lpRetryDelayMs });
    await new Promise((r) => setTimeout(r, lpRetryDelayMs));
    try {
      const second = await goplus.checkToken(chainId, tokenAddress);
      // Keep the second result only if it actually has lp_holders now.
      if (!second.error
          && second.raw
          && Array.isArray(second.raw.lp_holders)
          && second.raw.lp_holders.length > 0) {
        goPlusRes = second;
      }
    } catch (e) {
      log.debug('goplus lp_holders retry threw', { tokenAddress, error: e.message });
    }
  }

  if (!goplusOk) {
    log.warn('goplus miss', { tokenAddress, reason: goPlusRes.reason });
  }

  const raw = goplusOk ? goPlusRes.raw : null;

  const lpLockedPct      = computeLpLockedPct(raw);
  const topNHoldersPct   = computeTopNHoldersPct(raw, pairAddress, topN);

  const ageMinutes = dex.pairCreatedAtMs
    ? Math.max(0, Math.floor((Date.now() - dex.pairCreatedAtMs) / 60_000))
    : null;

  return {
    ok          : true,
    pairAddress,
    tokenAddress,
    symbol      : dex.symbol,
    name        : dex.name,
    liquidityUsd: dex.liquidityUsd,
    volume5mUsd : dex.volume5mUsd,
    txns5m      : dex.txns5m,
    priceUsd    : dex.priceUsd,
    ageMinutes,
    pairCreatedAtMs: dex.pairCreatedAtMs,
    baseToken   : dex.baseToken,
    quoteToken  : dex.quoteToken,
    links       : dex.links,

    // GoPlus-derived
    security: goplusOk ? {
      isHoneypot : goPlusRes.isHoneypot,
      buyTax     : goPlusRes.buyTax,   // fraction (0.05 == 5%)
      sellTax    : goPlusRes.sellTax,  // fraction
      isMintable : goPlusRes.isMintable,
      lpLockedPct,                      // 0..100
      topNHoldersPct,                   // 0..100
      topN,
    } : { error: goPlusRes.reason },
  };
}

module.exports = {
  enrichPair,
  fetchDexScreenerPair,
  computeLpLockedPct,
  computeTopNHoldersPct,
};
