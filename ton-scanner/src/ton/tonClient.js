'use strict';

/**
 * tonClient.js — Shared HTTP helper for TON public APIs.
 *
 * Why this exists: the other scanners hit Alchemy and lean on
 * `shared/rpc.js`'s CU governor. TonAPI / TonCenter / STON.fi / DeDust don't
 * use CU — they enforce hard per-IP RPS limits. The shared CU governor is the
 * wrong abstraction here, so we implement a tiny in-process token bucket.
 *
 * Behaviour
 * ─────────
 *   - One global bucket sized by config.tonHttpRps (default 1 r/s, free-tier safe).
 *   - acquire() resolves when at least one token is available, draining one.
 *   - getJson(url) is a thin fetch wrapper with timeout + 1 retry on 429/5xx.
 *   - Returns { ok, status, body } — callers check `ok` themselves.
 *
 * The bucket is process-local. The scanner is a single Node process per the
 * project brief, so this is sufficient — no shared cache, no IPC.
 */

const { createLogger } = require('../../../shared/logger');

const log = createLogger('ton-http');

class TokenBucket {
  constructor({ rps }) {
    this.rps      = Math.max(0.1, rps);
    this.capacity = Math.max(1, Math.ceil(this.rps));
    this.tokens   = this.capacity;
    this.lastRefill = Date.now();
    this._waiters = [];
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

      // Estimate wait until next token; recheck on a short tick.
      const need = 1 - this.tokens;
      const waitMs = Math.max(50, Math.ceil((need / this.rps) * 1000));
      setTimeout(() => {
        if (!tryGrant()) {
          // Re-queue (rare under contention; never busy-loops because of the 50ms floor).
          this.acquire().then(resolve);
        }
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
  if (!bucket) bucket = new TokenBucket({ rps: 1 });
  return bucket;
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 15_000;

async function fetchOnce(url, { timeoutMs, headers } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal : ctrl.signal,
      headers: { 'accept': 'application/json', 'user-agent': 'ton-scanner/0.1', ...(headers || {}) },
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    if (err.name === 'AbortError') return { ok: false, status: 0, body: null, error: 'timeout' };
    return { ok: false, status: 0, body: null, error: err.message };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Rate-limited GET that returns JSON (or text if the response isn't JSON).
 * Retries once on 429 / 5xx after a short backoff.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {object} [opts.headers]
 * @param {number} [opts.retryDelayMs]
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

module.exports = { configure, getJson, TokenBucket };
