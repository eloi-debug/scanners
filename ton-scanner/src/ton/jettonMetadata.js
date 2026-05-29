'use strict';

/**
 * jettonMetadata.js — Fetch + in-memory cache Jetton master metadata via TonAPI.
 *
 * Why caching: pool enrichment touches up to two Jettons per pool. At 90s
 * polling cadence and ~1 RPS budget, we don't want to re-fetch the same
 * USDT / wTON / verified Jetton metadata for every pool. Cache for the
 * configured TTL; entries past TTL are silently re-fetched on next access.
 *
 * Returned shape (normalized — independent of TonAPI's exact field names):
 *   {
 *     address, name, symbol, decimals (int),
 *     totalSupply (string, base units),
 *     holdersCount, verification ('whitelist'|'none'|...),
 *     adminAddress (string|null),
 *     mintable (bool),
 *     raw                        // the original TonAPI body, for debugging
 *   }
 */

const tonClient = require('./tonClient');
const { createLogger } = require('../../../shared/logger');

const log = createLogger('jetton-meta');

const TTL_MS = 10 * 60_000;          // 10 minutes — Jetton metadata is stable

const cache = new Map();             // address -> { value, expiresAt }

async function getJettonMeta(tonApiBase, address) {
  if (!address) return { ok: false, reason: 'no address' };

  const cached = cache.get(address);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, meta: cached.value };
  }

  const url = `${tonApiBase}/jettons/${encodeURIComponent(address)}`;
  const res = await tonClient.getJson(url);
  if (!res.ok || !res.body || typeof res.body !== 'object') {
    log.debug('jetton meta fetch failed', { address, status: res.status, error: res.error });
    return { ok: false, reason: res.error || `http ${res.status}` };
  }

  const b = res.body;
  const metadata = b.metadata || {};
  const decimalsRaw = metadata.decimals;
  const decimals = decimalsRaw == null
    ? 9
    : (typeof decimalsRaw === 'string' ? parseInt(decimalsRaw, 10) : decimalsRaw);

  const meta = {
    address,
    name        : metadata.name || b.name || '',
    symbol      : metadata.symbol || '',
    decimals    : Number.isFinite(decimals) ? decimals : 9,
    totalSupply : typeof b.total_supply === 'string' ? b.total_supply : '0',
    holdersCount: Number.isInteger(b.holders_count) ? b.holders_count : null,
    verification: b.verification || 'none',
    adminAddress: (b.admin && b.admin.address) ? b.admin.address : null,
    mintable    : b.mintable === true,
    raw         : b,
  };

  cache.set(address, { value: meta, expiresAt: Date.now() + TTL_MS });
  return { ok: true, meta };
}

/** Test/maintenance helper. */
function _clearCache() {
  cache.clear();
}

module.exports = { getJettonMeta, _clearCache };
