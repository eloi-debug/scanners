'use strict';

/**
 * sunpumpWatcher.js — Poll the SunPump bonding-curve contract's TokenCreate
 * event stream and emit upstream:
 *
 *   'tokenCreate'    { txId, blockTimestamp, blockNumber }
 *
 * NOTE: The contract emits exactly three event types in practice:
 *   • TokenPurchased  (every buy on the curve)
 *   • TokenSold       (every sell)
 *   • TokenCreate     (new token launched on SunPump)
 *
 * There is NO `TokenLaunched` event. Graduation (bonding curve hits 100% →
 * SunSwap V2 pair created) is detected by graduationTracker via the periodic
 * factory.getPair() sweep on the watchlist — not by an event here.
 *
 * We deliberately do NOT try to decode the events' `result` field — TronGrid
 * returns `result: {}` because the ABI isn't registered with their decoder.
 * Instead we use the event_name + the transaction logs (decoded later by
 * graduationTracker via gettransactioninfobyid) to discover the token /
 * pair / creator addresses.
 *
 * Polling strategy
 * ────────────────
 *   - Every `sunpumpPollMs` (default 20 s) we GET the last 50 TokenCreate
 *     events server-side filtered (event_name=TokenCreate). This avoids the
 *     TokenPurchased/TokenSold firehose drowning out TokenCreate in a 200-
 *     event window.
 *   - We keep a `lastEventTimestamp` cursor in storage. New events are those
 *     whose `block_timestamp` is strictly greater than the cursor.
 *   - We advance the cursor to the newest `block_timestamp` we saw in this
 *     batch so the next tick processes a contiguous slice.
 *
 * Edge cases
 * ──────────
 *   - First boot: storage.load() seeded the cursor to `Date.now()`, so the
 *     watcher will only emit events that happen AFTER startup. No historical
 *     replay (and so no startup alert flood).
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
      // Server-side filter to TokenCreate only. Purchases/sales hammer this
      // contract (>10/sec) and would drown TokenCreate in any unfiltered
      // window. SunPump emits TokenCreate maybe a few times per hour.
      const url = `${this.tronGridUrl}/v1/contracts/${this.bondingContract}` +
                  `/events?event_name=TokenCreate&limit=50&order_by=block_timestamp,desc`;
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

      for (const ev of fresh) {
        if (ev.block_timestamp > newestSeen) newestSeen = ev.block_timestamp;
        if (ev.event_name === 'TokenCreate') {
          this.emit('tokenCreate', {
            txId           : ev.transaction_id,
            blockTimestamp : ev.block_timestamp,
            blockNumber    : ev.block_number,
          });
          createCount += 1;
        }
      }

      if (newestSeen > cursor) this.storage.setLastEventTimestamp(newestSeen);
      log.info('sunpump tick', {
        fresh: fresh.length, createCount,
        cursor: newestSeen,
        oldestInBatch: events[events.length - 1].block_timestamp,
        newestInBatch: events[0].block_timestamp,
      });
    } finally {
      this._running = false;
    }
  }
}

module.exports = { SunpumpWatcher };
