'use strict';

/**
 * etherscan.js — token holders-count lookup with caching + self-throttling.
 *
 * Endpoint (Etherscan V2 — the V1 host is deprecated as of 2025):
 *   GET https://api.etherscan.io/v2/api
 *     ?chainid=1&module=token&action=tokenholdercount
 *     &contractaddress=<token>&apikey=<KEY>
 *   → { status:"1", result:"<count>" }
 *
 * NOTE (deviation from brief): Etherscan has since moved `tokenholdercount`
 * behind API Pro on V2; the free tier returns status "0" with an "API Pro
 * endpoint" message. The graceful-degradation path the brief specifies for any
 * non-"1" status applies cleanly here: we log a warning and return null, the
 * caller shows "N/A", and the alert still fires with every other field intact.
 * If a Pro key is supplied later, this same code path returns the real count
 * with no changes required.
 *
 * Behaviour (per brief):
 *   - status != "1" OR result == "Max rate limit reached" → retry once after
 *     1s; if it still fails, log a warning and return null (caller shows N/A,
 *     still fires the alert).
 *   - Self-limit to 2 req/s (ETHERSCAN_MIN_INTERVAL_MS=500ms between calls) to
 *     leave headroom under the 5 req/s free-tier cap.
 *   - Per-token cache for ETHERSCAN_HOLDER_CACHE_MS (5 min). Holders count
 *     doesn't move fast enough to matter for fresh-launch alerts.
 *
 * Exposes counters for the heartbeat: cacheHits, callsTotal.
 *
 * Native fetch (Node 22). No deps.
 */

const { createLogger } = require('./logger');

const log = createLogger('etherscan');

const ETHERSCAN_TIMEOUT_MS = parseInt(process.env.ETHERSCAN_TIMEOUT_MS, 10) || 8000;

class EtherscanClient {
  /**
   * @param {object} opts
   *   - apiKey      : Etherscan API key
   *   - cacheMs     : per-token cache TTL (ms)
   *   - minIntervalMs: min spacing between outbound calls (ms)
   */
  constructor({ apiKey, cacheMs = 300_000, minIntervalMs = 500 }) {
    this.apiKey        = apiKey;
    this.cacheMs       = cacheMs;
    this.minIntervalMs = minIntervalMs;

    this.cache       = new Map(); // tokenLower → { count, fetchedAt }
    this._lastCallAt = 0;
    this._chain      = Promise.resolve(); // serialises calls for the throttle

    // Heartbeat counters.
    this.cacheHits   = 0;
    this.callsTotal  = 0;
  }

  /**
   * Holders count for a token. Returns an integer, or null when unavailable.
   * Never throws.
   */
  async getHolderCount(tokenAddress) {
    const token = (tokenAddress || '').toLowerCase();
    if (!token) return null;

    const cached = this.cache.get(token);
    if (cached && (Date.now() - cached.fetchedAt) < this.cacheMs) {
      this.cacheHits += 1;
      return cached.count;
    }

    // Serialise behind a throttle chain so concurrent callers respect the
    // 2 req/s self-limit.
    const job = this._chain.then(() => this._throttledFetch(token));
    this._chain = job.catch(() => {});
    const count = await job;

    if (count != null) {
      this.cache.set(token, { count, fetchedAt: Date.now() });
    }
    return count;
  }

  async _throttledFetch(token) {
    const elapsed = Date.now() - this._lastCallAt;
    if (elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    const count = await this._fetchWithRetry(token);
    this._lastCallAt = Date.now();
    return count;
  }

  async _fetchWithRetry(token) {
    let r = await this._fetchOnce(token);
    if (r.retry) {
      await sleep(1000);
      r = await this._fetchOnce(token);
    }
    if (r.count != null) return r.count;
    log.warn('holder count unavailable → null', { token, reason: r.reason });
    return null;
  }

  async _fetchOnce(token) {
    this.callsTotal += 1;
    const url =
      'https://api.etherscan.io/v2/api' +
      '?chainid=1&module=token&action=tokenholdercount' +
      `&contractaddress=${token}&apikey=${encodeURIComponent(this.apiKey)}`;

    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ETHERSCAN_TIMEOUT_MS);
    let body;
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return { count: null, retry: res.status === 429, reason: `HTTP ${res.status}` };
      body = await res.json();
    } catch (err) {
      return { count: null, retry: true, reason: err.name === 'AbortError' ? 'timeout' : err.message };
    } finally {
      clearTimeout(timer);
    }

    const status = String(body && body.status);
    const result = body && body.result;

    if (status === '1') {
      const n = parseInt(result, 10);
      if (Number.isFinite(n)) return { count: n, retry: false };
      return { count: null, retry: false, reason: `non-numeric result: ${result}` };
    }

    // Rate-limited responses come back as status "0" with a rate-limit message.
    if (typeof result === 'string' && /max rate limit reached/i.test(result)) {
      return { count: null, retry: true, reason: 'rate_limited' };
    }
    // Pro-gating / any other non-success status → null (alert still fires).
    return { count: null, retry: false, reason: result || `status ${status}` };
  }

  stats() {
    return { cacheHits: this.cacheHits, callsTotal: this.callsTotal };
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = { EtherscanClient };
