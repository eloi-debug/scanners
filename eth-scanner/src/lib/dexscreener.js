'use strict';

/**
 * dexscreener.js — fetch + parse a single Ethereum pair from DexScreener.
 *
 * Endpoint: https://api.dexscreener.com/latest/dex/pairs/ethereum/<PAIR>
 *   - No auth. Public rate limit 300 req/min — far above our needs.
 *   - Native fetch (Node 22). No deps.
 *
 * Returns one of:
 *   { ok: true,  data: {...parsed fields...} }   — pair indexed, fields parsed
 *   { ok: false, reason: 'empty' }               — pairs[] empty/missing (not
 *                                                   indexed yet → retry queue)
 *   { ok: false, reason: '<error>' }             — HTTP/network/timeout error
 *
 * Parsed fields (numbers; null only when DexScreener omits the field):
 *   priceUsd, liquidityUsd, volumeH1, volumeH24, marketCap (fdv fallback when
 *   marketCap is 0/null), fdv, txnsH1Buys/Sells, txnsH24Buys/Sells,
 *   priceChangeH1, priceChangeH24, pairCreatedAtMs, dexId, labels, baseToken,
 *   quoteToken, symbol, name, url.
 */

const { createLogger } = require('./logger');

const log = createLogger('dexscreener');

const DEX_TIMEOUT_MS = parseInt(process.env.DEXSCREENER_TIMEOUT_MS, 10) || 6000;

function num(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function int(v) {
  const n = num(v);
  return n == null ? null : Math.trunc(n);
}

async function fetchJson(url, timeoutMs) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { ok: await res.json() };
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch + parse a pair by address.
 * @param {string} pairAddress
 * @returns {Promise<{ok:true,data:object}|{ok:false,reason:string}>}
 */
async function fetchPair(pairAddress) {
  const url = `https://api.dexscreener.com/latest/dex/pairs/ethereum/${pairAddress}`;
  const res = await fetchJson(url, DEX_TIMEOUT_MS);
  if (res.error) {
    log.debug('dexscreener fetch error', { pairAddress, error: res.error });
    return { ok: false, reason: res.error };
  }

  const body  = res.ok || {};
  const pairs = Array.isArray(body.pairs) ? body.pairs
    : (body.pair ? [body.pair] : []);
  if (!pairs || pairs.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  const p = pairs[0];

  const marketCapRaw = num(p.marketCap);
  const fdv          = num(p.fdv);
  // DexScreener marketCap is circulating MC; fall back to fdv when it's 0/null.
  const marketCap = (marketCapRaw != null && marketCapRaw > 0) ? marketCapRaw : fdv;

  const data = {
    priceUsd        : num(p.priceUsd),
    liquidityUsd    : num(p.liquidity && p.liquidity.usd),
    volumeH1        : num(p.volume && p.volume.h1),
    volumeH24       : num(p.volume && p.volume.h24),
    marketCap,
    fdv,
    txnsH1Buys      : int(p.txns && p.txns.h1 && p.txns.h1.buys),
    txnsH1Sells     : int(p.txns && p.txns.h1 && p.txns.h1.sells),
    txnsH24Buys     : int(p.txns && p.txns.h24 && p.txns.h24.buys),
    txnsH24Sells    : int(p.txns && p.txns.h24 && p.txns.h24.sells),
    priceChangeH1   : num(p.priceChange && p.priceChange.h1),
    priceChangeH24  : num(p.priceChange && p.priceChange.h24),
    pairCreatedAtMs : p.pairCreatedAt ? Number(p.pairCreatedAt) : null,
    dexId           : p.dexId || null,
    labels          : Array.isArray(p.labels) ? p.labels : [],
    baseToken       : p.baseToken  || null,
    quoteToken      : p.quoteToken || null,
    symbol          : (p.baseToken && p.baseToken.symbol) || '',
    name            : (p.baseToken && p.baseToken.name)   || '',
    url             : p.url || `https://dexscreener.com/ethereum/${pairAddress}`,
  };

  return { ok: true, data };
}

module.exports = { fetchPair };
