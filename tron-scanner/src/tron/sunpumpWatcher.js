'use strict';

/**
 * sunpumpWatcher.js — Poll the SunPump bonding-curve contract's event stream
 * and emit two event types upstream:
 *
 *   'tokenCreate'    { tokenAddr, creator, createdAt, txId }
 *   'tokenLaunched'  { txId, blockTimestamp }
 *
 * We deliberately do NOT try to decode the SunPump events' `result` field —
 * TronGrid's /v1/contracts/{addr}/events endpoint returns `result: {}` for
 * this contract because the ABI for the event isn't registered with their
 * decoder. Instead we use the event_name + the transaction logs (decoded
 * later by graduationTracker via gettransactioninfobyid) to discover the
 * token / pair / creator addresses.
 *
 * Polling strategy
 * ────────────────
 *   - Every `sunpumpPollMs` (default 20 s) we GET the last 200 events on the
 *     bonding contract, ordered by block_timestamp DESC.
 *   - We keep a `lastEventTimestamp` cursor in storage. New events are those
 *     whose `block_timestamp` is strictly greater than the cursor.
 *   - Old events still in the window (between cursor and the latest 200's
 *     oldest entry) are skipped — they were either processed previously or
 *     reside outside the relevant window.
 *   - We advance the cursor to the newest `block_timestamp` we saw in this
 *     batch so the next tick processes a contiguous slice.
 *
 * Edge cases
 * ──────────
 *   - First boot: storage.load() seeded the cursor to `Date.now()`, so the
 *     watcher will only emit events that happen AFTER startup. No historical
 *     replay (and so no startup alert flood).
 *   - Slow tick (>200 events between polls): TokenLaunched is rare on Tron
 *     (1–10 per day typically); even a 5-minute outage will not lose them in
 *     a 200-event window. If we somehow get unlucky, the watchlist sweep in
 *     graduationTracker is the safety net.
 */

const { EventEmitter } = require('events');
const { createLogger } = require('../../../shared/logger');
const tronClient = require('./tronClient');

const log = createLogger('sunpump-watch');

class SunpumpWatcher extends EventEmitter {
  constructor({ tronGridUrl, bondingContract, intervalMs, storage }) {
    super();
    this.tronGridUrl     = tronGridUrl;
    this.bondingContract = bondingContract;
    this.intervalMs      = intervalMs;
    this.storage         = storage;
    this.timer           = null;
    this._running        = false;
    this._stopped        = false;
  }

  async start() {
    await this._tick();
    if (this._stopped) return;
    this.timer = setInterval(() => {
      if (this._running) return;
      this._tick().catch((err) => log.warn('tick threw', { error: err.message }));
    }, this.intervalMs).unref();
    log.info('sunpump watcher started', {
      contract: this.bondingContract, intervalMs: this.intervalMs,
    });
  }

  stop() {
    this._stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async _tick() {
    this._running = true;
    try {
      const url = `${this.tronGridUrl}/v1/contracts/${this.bondingContract}` +
                  `/events?limit=200&order_by=block_timestamp,desc`;
      const r = await tronClient.getJson(url, { timeoutMs: 15_000 });
      if (!r.ok || !r.body || !Array.isArray(r.body.data)) {
        log.warn('sunpump poll failed', { status: r.status, error: r.error });
        return;
      }
      const events = r.body.data;
      if (events.length === 0) {
        log.debug('no events in window');
        return;
      }

      const cursor = this.storage.getLastEventTimestamp() || 0;
      // Events come DESC; we want to emit in chronological (ascending) order
      // so downstream graduationTracker sees TokenCreate before its eventual
      // TokenLaunched if both happen in the same window.
      const fresh = events
        .filter((e) => Number.isFinite(e.block_timestamp) && e.block_timestamp > cursor)
        .sort((a, b) => a.block_timestamp - b.block_timestamp);

      let newestSeen = cursor;
      let createCount = 0;
      let launchCount = 0;

      for (const ev of fresh) {
        if (ev.block_timestamp > newestSeen) newestSeen = ev.block_timestamp;
        const name = ev.event_name;
        if (name === 'TokenCreate') {
          this.emit('tokenCreate', {
            txId           : ev.transaction_id,
            blockTimestamp : ev.block_timestamp,
            blockNumber    : ev.block_number,
          });
          createCount += 1;
        } else if (name === 'TokenLaunched') {
          this.emit('tokenLaunched', {
            txId           : ev.transaction_id,
            blockTimestamp : ev.block_timestamp,
            blockNumber    : ev.block_number,
          });
          launchCount += 1;
        }
        // LaunchPending, TokenSold, TokenPurchased — ignored (TokenLaunched
        // is the deterministic graduation signal).
      }

      if (newestSeen > cursor) this.storage.setLastEventTimestamp(newestSeen);
      log.info('sunpump tick', {
        fresh: fresh.length, createCount, launchCount,
        cursor: newestSeen, oldestInBatch: events[events.length - 1].block_timestamp,
        newestInBatch: events[0].block_timestamp,
      });
    } finally {
      this._running = false;
    }
  }
}

module.exports = { SunpumpWatcher };
