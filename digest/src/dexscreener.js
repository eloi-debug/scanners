'use strict';

/**
 * dexscreener.js — minimal DexScreener client.
 *
 * Used by the tracker to look up price/liquidity for previously-alerted tokens.
 * One endpoint, native fetch, modest timeout. We don't need rate-limit
 * machinery here because the tracker batches in chunks of 30 every hour.
 */

const TIMEOUT_MS = parseInt(process.env.DEXSCREENER_TIMEOUT_MS, 10) || 8000;

/**
 * Fetch live data for a single pair address.
 * Returns null on any failure (caller treats null as "couldn't snapshot").
 *
 * @param {string} pairAddress
 * @returns {Promise<{priceUsd:number|null, liquidityUsd:number|null,
 *                    volume5mUsd:number|null, volume24hUsd:number|null}|null>}
 */
async function fetchPair(pairAddress) {
  if (!pairAddress) return null;
  const url = `https://api.dexscreener.com/latest/dex/pairs/${encodeURIComponent(pairAddress)}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const json = await res.json();
    // Endpoint returns { pairs: [...] } with 0 or 1 entries.
    const p = json?.pairs?.[0];
    if (!p) return null;
    return {
      priceUsd     : p.priceUsd != null ? Number(p.priceUsd) : null,
      liquidityUsd : p.liquidity?.usd ?? null,
      volume5mUsd  : p.volume?.m5 ?? null,
      volume24hUsd : p.volume?.h24 ?? null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

module.exports = { fetchPair };
