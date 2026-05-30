'use strict';

/**
 * dexscreener.js — minimal DexScreener client.
 *
 * Used by the tracker to look up price/liquidity for previously-alerted tokens.
 * One endpoint, native fetch, modest timeout. We don't need rate-limit
 * machinery here because the tracker batches in chunks of 6 every hour.
 *
 * IMPORTANT: DexScreener's pair endpoint is **chain-scoped**:
 *
 *     https://api.dexscreener.com/latest/dex/pairs/<chainId>/<pairAddress>
 *
 * The legacy un-scoped form (just `/pairs/<pairAddress>`) returns HTTP 404
 * for every chain we use (base, bsc, ton, tron, solana, hyperliquid). When
 * we send a chain, we MUST include it in the URL. We do still fall back to
 * the un-scoped form when the caller didn't pass a chain — that path is
 * unreliable but at least lets the function attempt a lookup instead of
 * refusing outright.
 *
 * Failures are noisy by design: every distinct failure mode logs one line
 * so operators can tell rate limits from 404s from network errors. The
 * caller (tracker.js) treats a `null` return as "couldn't snapshot".
 */

const TIMEOUT_MS = parseInt(process.env.DEXSCREENER_TIMEOUT_MS, 10) || 8000;
const log  = (...args) => console.log('[digest:dexscreener]', ...args);
const warn = (...args) => console.warn('[digest:dexscreener]', ...args);

// Map our internal `alerts.chain` strings to DexScreener's chain ids. The
// two name-spaces happen to agree for every chain we currently scan, but
// keep this table explicit so future chain additions are obvious and any
// rename on either side stays localised to one place.
const CHAIN_ID_MAP = {
  base:        'base',
  bsc:         'bsc',
  ethereum:    'ethereum',
  solana:      'solana',
  ton:         'ton',
  tron:        'tron',
  hyperliquid: 'hyperliquid',
};

function resolveChainId(chain) {
  if (!chain) return null;
  const c = String(chain).toLowerCase();
  return CHAIN_ID_MAP[c] || c; // pass-through unknown chains — DexScreener may know them
}

async function _get(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      warn(`HTTP ${res.status} from ${url}`);
      return null;
    }
    const json = await res.json();
    return json;
  } catch (err) {
    warn(`fetch failed for ${url}: ${err.message}`);
    return null;
  } finally {
    clearTimeout(t);
  }
}

function _normalisePair(p) {
  if (!p) return null;
  return {
    priceUsd     : p.priceUsd != null ? Number(p.priceUsd) : null,
    liquidityUsd : p.liquidity?.usd ?? null,
    volume5mUsd  : p.volume?.m5 ?? null,
    volume24hUsd : p.volume?.h24 ?? null,
  };
}

/**
 * Fetch live data for a single pair address.
 * Returns null on any failure (caller treats null as "couldn't snapshot").
 *
 * Preferred call: pass `chain` so we hit the chain-scoped endpoint. The
 * un-scoped fallback exists only so legacy callers keep working — it will
 * 404 for every chain we currently scan.
 *
 * @param {string} pairAddress
 * @param {string} [chain]  e.g. 'base', 'bsc', 'solana', 'ton', 'tron'
 * @returns {Promise<{priceUsd:number|null, liquidityUsd:number|null,
 *                    volume5mUsd:number|null, volume24hUsd:number|null}|null>}
 */
async function fetchPair(pairAddress, chain) {
  if (!pairAddress) return null;

  const encoded = encodeURIComponent(pairAddress);
  const chainId = resolveChainId(chain);

  // Try the chain-scoped endpoint first when we have a chain.
  if (chainId) {
    const url = `https://api.dexscreener.com/latest/dex/pairs/${chainId}/${encoded}`;
    const json = await _get(url);
    const p = json?.pairs?.[0];
    if (p) return _normalisePair(p);
    // Fall through to the un-scoped attempt below. DexScreener has
    // occasional inconsistencies where a pair exists under the un-scoped
    // form but not under its chain-scoped form, so we try both before
    // giving up.
  }

  const fallbackUrl = `https://api.dexscreener.com/latest/dex/pairs/${encoded}`;
  const json = await _get(fallbackUrl);
  const p = json?.pairs?.[0];
  return _normalisePair(p);
}

module.exports = { fetchPair, resolveChainId, CHAIN_ID_MAP };
