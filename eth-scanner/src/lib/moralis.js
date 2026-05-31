'use strict';

/**
 * moralis.js — Moralis Web3 API holder stats with caching + self-throttling.
 *
 * Endpoint:
 *   GET https://deep-index.moralis.io/api/v2.2/erc20/<token>/holders?chain=eth
 *   Headers: X-API-Key: <key>, accept: application/json
 *   Cost: 50 CU/call. Free tier: 40k CU/day → 800 calls/day budget.
 *
 * Behaviour:
 *   - Self-limited to 5 req/s (200ms min interval) — well under Moralis
 *     25 req/s burst, leaving headroom for any future scanners sharing the key.
 *   - Per-token cache (Map), TTL = MORALIS_HOLDERS_CACHE_MS (default 5 min).
 *   - Retry once on 429 with 1s delay; second failure → return all nulls.
 *   - AbortController with 8s timeout (mirrors telegram.js pattern).
 *   - If MORALIS_API_KEY is not set, returns all nulls on every call with
 *     moralis_disabled=true and logs once at startup — graceful degrade, no throw.
 *   - On any error: log warn, return all nulls, do NOT throw.
 *
 * Heartbeat counters: moralis_calls_total, moralis_cache_hits,
 *                     moralis_errors_total, moralis_last_error.
 *
 * Exports: fetchHolderStats(tokenAddress), getCounters(), clearCache().
 */

const config       = require('../config');
const { createLogger } = require('./logger');

const log = createLogger('moralis');

const MORALIS_TIMEOUT_MS = 8000;
const MORALIS_BASE_URL   = 'https://deep-index.moralis.io/api/v2.2/erc20';

// ─── Counters (heartbeat-visible) ───────────────────────────────────────────
let moralis_calls_total  = 0;
let moralis_cache_hits   = 0;
let moralis_errors_total = 0;
let moralis_last_error   = null;
let moralis_disabled     = false;

// ─── State ───────────────────────────────────────────────────────────────────
const cache       = new Map(); // tokenLower → { stats, fetchedAt }
let _lastCallAt   = 0;
let _chain        = Promise.resolve(); // serialises calls for throttle
let _startupLogged = false;

// ─── Startup check ───────────────────────────────────────────────────────────
if (!config.moralisApiKey) {
  moralis_disabled = true;
  log.warn('MORALIS_API_KEY not set — holders data will be N/A');
  _startupLogged = true;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Null-safe stats shape — all fields null, fetchedAt set to now. */
function nullStats() {
  return {
    totalHolders   : null,
    holderChangeH1 : null,
    holderChangeH24: null,
    acquisitionMix : null,
    top10Pct       : null,
    top25Pct       : null,
    fetchedAt      : Date.now(),
  };
}

// ─── Core fetch logic ────────────────────────────────────────────────────────

/** One raw HTTP fetch against the Moralis endpoint. Returns { data, retry, reason }. */
async function _fetchOnce(token) {
  moralis_calls_total += 1;
  const url = `${MORALIS_BASE_URL}/${token}/holders?chain=eth`;

  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MORALIS_TIMEOUT_MS);

  let body;
  try {
    const res = await fetch(url, {
      headers: {
        'X-API-Key': config.moralisApiKey,
        'accept'   : 'application/json',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const retry = res.status === 429;
      return { data: null, retry, reason: `HTTP ${res.status}` };
    }
    body = await res.json();
  } catch (err) {
    const reason = err.name === 'AbortError' ? 'timeout' : err.message;
    return { data: null, retry: true, reason };
  } finally {
    clearTimeout(timer);
  }

  return { data: body, retry: false, reason: null };
}

/** Fetch with one retry on 429 / transient errors. Returns parsed stats or null. */
async function _fetchWithRetry(token) {
  let r = await _fetchOnce(token);
  if (r.retry) {
    await sleep(1000);
    r = await _fetchOnce(token);
  }
  if (!r.data) {
    moralis_errors_total += 1;
    moralis_last_error = r.reason;
    log.warn('moralis holder stats unavailable → null', { token, reason: r.reason });
    return null;
  }
  return r.data;
}

/** Throttle: wait so that calls are at least minIntervalMs apart. */
async function _throttledFetch(token) {
  const elapsed = Date.now() - _lastCallAt;
  if (elapsed < config.moralisMinIntervalMs) {
    await sleep(config.moralisMinIntervalMs - elapsed);
  }
  const raw = await _fetchWithRetry(token);
  _lastCallAt = Date.now();
  return raw;
}

/** Parse the raw Moralis API response into our canonical stats shape. */
function _parseResponse(raw) {
  if (!raw || typeof raw !== 'object') return nullStats();

  const hc = raw.holderChange || {};
  const hs = raw.holderSupply || {};
  const hba = raw.holdersByAcquisition || null;

  const h1  = hc['1h']  || null;
  const h24 = hc['24h'] || null;

  return {
    totalHolders: Number.isFinite(raw.totalHolders) ? raw.totalHolders : null,

    holderChangeH1: (h1 && Number.isFinite(h1.change) && Number.isFinite(h1.changePercent))
      ? { change: h1.change, changePercent: h1.changePercent }
      : null,

    holderChangeH24: (h24 && Number.isFinite(h24.change) && Number.isFinite(h24.changePercent))
      ? { change: h24.change, changePercent: h24.changePercent }
      : null,

    acquisitionMix: (hba && Number.isFinite(hba.swap) && Number.isFinite(hba.transfer) && Number.isFinite(hba.airdrop))
      ? { swap: hba.swap, transfer: hba.transfer, airdrop: hba.airdrop }
      : null,

    top10Pct: (hs.top10 && Number.isFinite(hs.top10.supplyPercent))
      ? hs.top10.supplyPercent
      : null,

    top25Pct: (hs.top25 && Number.isFinite(hs.top25.supplyPercent))
      ? hs.top25.supplyPercent
      : null,

    fetchedAt: Date.now(),
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Fetch holder stats for a token address.
 * Returns canonical stats object; all fields null on error/disabled.
 * Never throws.
 *
 * @param {string} tokenAddress — ERC-20 contract address
 * @returns {Promise<{
 *   totalHolders: number|null,
 *   holderChangeH1: {change:number,changePercent:number}|null,
 *   holderChangeH24: {change:number,changePercent:number}|null,
 *   acquisitionMix: {swap:number,transfer:number,airdrop:number}|null,
 *   top10Pct: number|null,
 *   top25Pct: number|null,
 *   fetchedAt: number,
 * }>}
 */
async function fetchHolderStats(tokenAddress) {
  if (moralis_disabled) return nullStats();

  const token = (tokenAddress || '').toLowerCase();
  if (!token) return nullStats();

  // Cache hit?
  const cached = cache.get(token);
  if (cached && (Date.now() - cached.fetchedAt) < config.moralisHoldersCacheMs) {
    moralis_cache_hits += 1;
    return cached.stats;
  }

  // Serialise behind throttle chain so concurrent callers respect 5 req/s.
  const job = _chain.then(() => _throttledFetch(token));
  _chain = job.catch(() => {});

  let raw;
  try {
    raw = await job;
  } catch (err) {
    moralis_errors_total += 1;
    moralis_last_error = err.message;
    log.warn('moralis fetchHolderStats threw', { token, error: err.message });
    return nullStats();
  }

  if (!raw) return nullStats(); // error already logged in _fetchWithRetry

  const stats = _parseResponse(raw);

  // Store in cache regardless of null fields (avoid hammering on bad tokens).
  cache.set(token, { stats, fetchedAt: stats.fetchedAt });

  return stats;
}

/**
 * Return current heartbeat counters.
 * Clears moralis_last_error after reading (heartbeat logs + clears it).
 */
function getCounters() {
  const last = moralis_last_error;
  moralis_last_error = null;
  return {
    moralis_calls_total,
    moralis_cache_hits,
    moralis_errors_total,
    moralis_last_error   : last,
    moralis_disabled,
  };
}

/** Clear the token cache — useful for tests. */
function clearCache() {
  cache.clear();
}

module.exports = { fetchHolderStats, getCounters, clearCache };
