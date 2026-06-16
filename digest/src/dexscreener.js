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
 * for every chain we use (base, bsc, ton, tron, solana, hyperliquid), so
 * a chain is REQUIRED. If the caller doesn't pass one we log and return
 * null rather than attempting a doomed lookup.
 *
 * Two flavours of failure to distinguish in logs:
 *   - transport error (4xx/5xx/timeout) — actual API problem
 *   - 200 OK with `pairs: null` or `pairs: []` — pair exists on-chain but
 *     is no longer indexed by DexScreener (token rugged, liquidity pulled,
 *     pair burned). This is the dominant failure mode in production.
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
    priceUsd          : p.priceUsd != null ? Number(p.priceUsd) : null,
    liquidityUsd      : p.liquidity?.usd ?? null,
    volume5mUsd       : p.volume?.m5 ?? null,
    volume24hUsd      : p.volume?.h24 ?? null,
    // priceChange.h24 is what DexScreener trending uses for "% 24h". It's
    // already expressed as a percentage (e.g. 142.7 = +142.7%). The hourly
    // runners digest surfaces this as the "% from 24h open" column. Older
    // tracker callers ignore extra keys, so this is additive-safe.
    priceChangeH24Pct : p.priceChange?.h24 != null ? Number(p.priceChange.h24) : null,
  };
}

/**
 * Fetch live data for a single pair address.
 * Returns null on any failure (caller treats null as "couldn't snapshot").
 *
 * The chain argument is required. DexScreener's un-scoped endpoint 404s
 * for every chain we currently scan, so we no longer attempt it — calling
 * without a chain logs once and returns null.
 *
 * @param {string} pairAddress
 * @param {string} chain  e.g. 'base', 'bsc', 'solana', 'ton', 'tron'
 * @returns {Promise<{priceUsd:number|null, liquidityUsd:number|null,
 *                    volume5mUsd:number|null, volume24hUsd:number|null}|null>}
 */
async function fetchPair(pairAddress, chain) {
  if (!pairAddress) return null;
  const chainId = resolveChainId(chain);
  if (!chainId) {
    warn(`no chain passed for pair ${pairAddress} — DexScreener requires a chain. Skipping.`);
    return null;
  }

  const encoded = encodeURIComponent(pairAddress);
  const url = `https://api.dexscreener.com/latest/dex/pairs/${chainId}/${encoded}`;
  const json = await _get(url);
  if (!json) return null;  // transport error — already logged in _get()

  const p = json.pairs?.[0];
  if (!p) {
    // 200 OK but no pair returned. Token is no longer indexed by
    // DexScreener — typically because it rugged, lost all liquidity, or
    // the pair contract was burned. Distinct from a transport error, so
    // we log it with its own prefix and address so operators can correlate
    // against the alerts table.
    warn(`pair not indexed (likely rugged/delisted): chain=${chainId} pair=${pairAddress}`);
    return null;
  }
  return _normalisePair(p);
}

module.exports = { fetchPair, resolveChainId, CHAIN_ID_MAP };
