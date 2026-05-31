'use strict';

/**
 * dexscreenerQueue.js — in-memory retry queue for pairs not yet indexed by
 * DexScreener.
 *
 * Why: brand-new Ethereum pairs are detected on-chain (via factory logs) well
 * before DexScreener indexes them. Rather than dropping a pair that returns an
 * empty `pairs[]`, we queue it and retry on a fixed cadence with backoff:
 *
 *   - enqueue(payload): adds with attempts=0, nextAttemptAt = now + retryMs.
 *     (We've already done one immediate fetch in the pipeline that missed, so
 *     the first retry is scheduled one interval out.)
 *   - tick(): every tickIntervalMs (5s), pops every entry whose
 *     nextAttemptAt ≤ now, fetches DexScreener:
 *       · hit  → remove from queue, invoke onHit(payload, dexData).
 *       · miss → attempts += 1; if attempts ≥ maxAttempts (10), drop silently
 *                (debug log); else reschedule nextAttemptAt = now + retryMs.
 *   - Bounded at queueMaxSize (500): on overflow, drop the OLDEST entry.
 *   - Dedupe by pair address (Map) so a re-detected pair isn't queued twice.
 *
 * In-memory only — never persisted. On restart the pairs would be too old to
 * be useful anyway.
 *
 * Counters for the heartbeat: queueDepth, totalSuccess, totalDropped.
 *
 * This module is process-independent: it owns no timers of its own beyond the
 * single tick interval it starts in start(); the pipeline supplies fetch +
 * continuation callbacks. No shared queue/orchestrator.
 */

const { createLogger } = require('./lib/logger');

const log = createLogger('dex-queue');

class DexscreenerQueue {
  /**
   * @param {object} opts
   *   - retryIntervalMs : ms between retries per entry (30000)
   *   - maxAttempts     : max fetch attempts before drop (10)
   *   - maxSize         : bound on queue depth (500)
   *   - tickIntervalMs  : how often tick() runs (5000)
   *   - fetchPair       : async (pairAddress) => {ok, data}|{ok:false,reason}
   *   - onHit           : async (payload, dexData) => void  (pipeline continuation)
   */
  constructor({
    retryIntervalMs = 30_000,
    maxAttempts     = 10,
    maxSize         = 500,
    tickIntervalMs  = 5_000,
    fetchPair,
    onHit,
  }) {
    if (typeof fetchPair !== 'function') throw new Error('DexscreenerQueue: fetchPair required');
    if (typeof onHit     !== 'function') throw new Error('DexscreenerQueue: onHit required');

    this.retryIntervalMs = retryIntervalMs;
    this.maxAttempts     = maxAttempts;
    this.maxSize         = maxSize;
    this.tickIntervalMs  = tickIntervalMs;
    this.fetchPair       = fetchPair;
    this.onHit           = onHit;

    // FIFO order preserved by insertion order of the Map; key = pair address.
    this.entries = new Map(); // pairLower → { payload, attempts, nextAttemptAt, enqueuedAt }
    this.timer   = null;
    this.tickInFlight = false;

    // Heartbeat counters.
    this.totalSuccess = 0;
    this.totalDropped = 0;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => log.warn('tick failed', { error: err.message }));
    }, this.tickIntervalMs).unref();
    log.info('dexscreener retry queue started', {
      retryIntervalMs: this.retryIntervalMs,
      maxAttempts    : this.maxAttempts,
      maxSize        : this.maxSize,
      tickIntervalMs : this.tickIntervalMs,
    });
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** Add a payload to the retry queue (deduped by pair address). */
  enqueue(payload) {
    const key = (payload && payload.pool ? payload.pool : '').toLowerCase();
    if (!key) return false;
    if (this.entries.has(key)) return false;

    // Bound: on overflow drop the oldest (first-inserted) entry.
    if (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey != null) {
        this.entries.delete(oldestKey);
        this.totalDropped += 1;
        log.debug('queue full — dropped oldest', { dropped: oldestKey, size: this.entries.size });
      }
    }

    const now = Date.now();
    this.entries.set(key, {
      payload,
      attempts     : 0,
      nextAttemptAt: now + this.retryIntervalMs,
      enqueuedAt   : now,
    });
    log.debug('enqueued for retry', { pool: key, depth: this.entries.size });
    return true;
  }

  /** Process all due entries. Called on the tick interval (and by tests). */
  async tick() {
    if (this.tickInFlight) return;
    if (this.entries.size === 0) return;
    this.tickInFlight = true;
    try {
      const now = Date.now();
      const due = [];
      for (const [key, entry] of this.entries) {
        if (entry.nextAttemptAt <= now) due.push([key, entry]);
      }
      for (const [key, entry] of due) {
        // Entry may have been removed by a prior iteration; re-check.
        if (!this.entries.has(key)) continue;
        await this._attempt(key, entry);
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  async _attempt(key, entry) {
    let res;
    try {
      res = await this.fetchPair(entry.payload.pool);
    } catch (err) {
      res = { ok: false, reason: err.message };
    }

    if (res && res.ok) {
      this.entries.delete(key);
      this.totalSuccess += 1;
      log.info('retry hit → continuing pipeline', {
        pool: key, attempts: entry.attempts + 1,
        waitedSec: Math.round((Date.now() - entry.enqueuedAt) / 1000),
      });
      try {
        await this.onHit(entry.payload, res.data);
      } catch (err) {
        log.error('onHit continuation failed', { pool: key, error: err.message });
      }
      return;
    }

    // Miss → increment + reschedule or drop.
    entry.attempts += 1;
    if (entry.attempts >= this.maxAttempts) {
      this.entries.delete(key);
      this.totalDropped += 1;
      log.debug('max attempts reached — dropping silently', {
        pool: key, attempts: entry.attempts,
        reason: res ? res.reason : 'unknown',
      });
      return;
    }
    entry.nextAttemptAt = Date.now() + this.retryIntervalMs;
    log.debug('retry miss — rescheduled', {
      pool: key, attempts: entry.attempts, maxAttempts: this.maxAttempts,
    });
  }

  get queueDepth() { return this.entries.size; }

  stats() {
    return {
      queueDepth  : this.entries.size,
      totalSuccess: this.totalSuccess,
      totalDropped: this.totalDropped,
    };
  }
}

module.exports = { DexscreenerQueue };
