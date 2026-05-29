'use strict';

/**
 * tronClient.js — HTTP wrapper for TronGrid + TronScan with a shared
 * token-bucket rate limiter.
 *
 * Why a token bucket
 * ──────────────────
 *   TronGrid's anonymous tier soft-caps at ~5 QPS sustained (verified by the
 *   parent agent: 5 calls at 200 ms intervals all returned 200, while bursts
 *   of 4 in <500 ms occasionally 429). The shared `shared/rpc.js` CU governor
 *   is for Alchemy-style compute units; here we need RPS. So we keep a
 *   process-local bucket sized by config.tronHttpRps (default 4).
 *
 * Shape
 * ─────
 *   - One global bucket, capacity = ceil(rps), refill = rps tokens/sec.
 *   - `acquire()` resolves when a token is available, draining one.
 *   - `getJson(url)`         — GET  with retry on 429/5xx.
 *   - `postJson(url, body)`  — POST with retry on 429/5xx.
 *   - All returns `{ ok, status, body, error? }`.
 *
 * Callers (sunpumpWatcher, sunswapEnricher, holderCount, devWalletShare,
 * trxPriceCache, graduationTracker) MUST go through this single module so the
 * one global bucket is honoured.
 */

const { createLogger } = require('../../../shared/logger');

const log = createLogger('tron-http');

class TokenBucket {
  constructor({ rps }) {
    this.rps        = Math.max(0.1, rps);
    this.capacity   = Math.max(1, Math.ceil(this.rps));
    this.tokens     = this.capacity;
    this.lastRefill = Date.now();
  }

  _refill() {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefill) / 1000;
    if (elapsedSec <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.rps);
    this.lastRefill = now;
  }

  acquire() {
    return new Promise((resolve) => {
      const tryGrant = () => {
        this._refill();
        if (this.tokens >= 1) {
          this.tokens -= 1;
          resolve();
          return true;
        }
        return false;
      };
      if (tryGrant()) return;
      const need   = 1 - this.tokens;
      const waitMs = Math.max(50, Math.ceil((need / this.rps) * 1000));
      setTimeout(() => {
        if (!tryGrant()) this.acquire().then(resolve);
      }, waitMs);
    });
  }
}

// ─── Singleton bucket, lazily configured ────────────────────────────────────

let bucket = null;
function configure({ rps }) {
  bucket = new TokenBucket({ rps });
  log.info('rate limit configured', { rps });
}
function bucketOrDefault() {
  if (!bucket) bucket = new TokenBucket({ rps: 4 });
  return bucket;
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 15_000;

async function fetchOnce(url, { timeoutMs, headers, method, body } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method : method || 'GET',
      headers: {
        accept       : 'application/json',
        'user-agent' : 'tron-scanner/0.1',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(headers || {}),
      },
      body   : body ? JSON.stringify(body) : undefined,
      signal : ctrl.signal,
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { ok: res.ok, status: res.status, body: parsed };
  } catch (err) {
    if (err.name === 'AbortError') return { ok: false, status: 0, body: null, error: 'timeout' };
    return { ok: false, status: 0, body: null, error: err.message };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Rate-limited GET. Retries once on 429 / 5xx after a short backoff.
 *
 * @param {string} url
 * @param {object} [opts]   { timeoutMs, headers, retryDelayMs }
 * @returns {Promise<{ok:boolean, status:number, body:any, error?:string}>}
 */
async function getJson(url, opts = {}) {
  await bucketOrDefault().acquire();
  let r = await fetchOnce(url, opts);
  if (!r.ok && (r.status === 429 || (r.status >= 500 && r.status < 600))) {
    const delay = opts.retryDelayMs ?? 1_500;
    await new Promise((res) => setTimeout(res, delay));
    await bucketOrDefault().acquire();
    r = await fetchOnce(url, opts);
  }
  return r;
}

/**
 * Rate-limited POST. Used for TronGrid wallet/* endpoints (triggerconstantcontract,
 * gettransactioninfobyid, gettransactionbyid).
 *
 * @param {string} url
 * @param {object} body
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean, status:number, body:any, error?:string}>}
 */
async function postJson(url, body, opts = {}) {
  await bucketOrDefault().acquire();
  let r = await fetchOnce(url, { ...opts, method: 'POST', body });
  if (!r.ok && (r.status === 429 || (r.status >= 500 && r.status < 600))) {
    const delay = opts.retryDelayMs ?? 1_500;
    await new Promise((res) => setTimeout(res, delay));
    await bucketOrDefault().acquire();
    r = await fetchOnce(url, { ...opts, method: 'POST', body });
  }
  return r;
}

module.exports = { configure, getJson, postJson, TokenBucket };
