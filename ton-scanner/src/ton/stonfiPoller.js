'use strict';

/**
 * stonfiPoller.js — Poll STON.fi /v1/pools and emit `newPool` events.
 *
 * Strategy
 * ────────
 *   1. On first ever boot (storage has no STON.fi snapshot): fetch the full
 *      pool list and seed the snapshot. NO events emitted — otherwise the
 *      scanner would alert on every pool that already exists.
 *   2. On subsequent polls: fetch the full list, diff against the snapshot,
 *      emit one `newPool` event per address that wasn't in the snapshot.
 *   3. The snapshot is persisted on every diff so a process restart resumes
 *      mid-stream without spuriously firing on all 43k pools again.
 *
 * The /v1/pools response is ~6MB. At 90s cadence this is ~5.7MB/min of egress
 * which is fine on the e2-small VM. The router-level governor in tonClient
 * limits us to 1 RPS so we never accidentally fetch this on a tight loop.
 *
 * Emits:
 *   'newPool' { source:'stonfi', pool, raw }
 *      pool: {
 *        address, router, version: 'v1'|'v2'|'unknown',
 *        token0, token1, reserve0, reserve1, volume24hUsd, lpUsd
 *      }
 *      raw: original record from STON.fi
 *
 *   'snapshot' poolList
 *      The raw pool_list array as returned by STON.fi for this tick.
 *      Emitted on every successful poll. Consumed by priceCache to refresh
 *      the TON/USD reference without an extra HTTP call.
 */

const { EventEmitter } = require('events');
const { createLogger } = require('../../../shared/logger');
const tonClient        = require('./tonClient');

const log = createLogger('stonfi-poll');

class StonfiPoller extends EventEmitter {
  constructor({ url, intervalMs, storage, routers }) {
    super();
    this.url        = url;
    this.intervalMs = intervalMs;
    this.storage    = storage;
    this.routers    = routers || {};
    this.timer      = null;
    this._running   = false;
    this._stopped   = false;
  }

  async start() {
    // First fetch is awaited so callers can know seeding has completed.
    await this._tick(/*seedOnly*/ this._isFirstBoot());
    if (this._stopped) return;
    this.timer = setInterval(() => {
      if (this._running) return;       // skip if previous tick still going
      this._tick(false).catch((err) => log.warn('tick threw', { error: err.message }));
    }, this.intervalMs).unref();
    log.info('stonfi poller started', { intervalMs: this.intervalMs });
  }

  stop() {
    this._stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _isFirstBoot() {
    return this.storage.stats().stonfiPools === 0;
  }

  _classifyRouter(routerAddr) {
    if (!routerAddr) return 'unknown';
    if (routerAddr === this.routers.v1) return 'v1';
    if (routerAddr === this.routers.v2) return 'v2';
    return 'unknown';
  }

  async _tick(seedOnly) {
    this._running = true;
    const t0 = Date.now();
    try {
      const res = await tonClient.getJson(this.url, { timeoutMs: 30_000 });
      if (!res.ok || !res.body || !Array.isArray(res.body.pool_list)) {
        log.warn('stonfi fetch failed', { status: res.status, error: res.error });
        return;
      }
      const pools = res.body.pool_list;
      const addrs = pools.map((p) => p.address).filter((a) => typeof a === 'string' && a.length > 0);

      // Emit the full snapshot so downstream consumers (priceCache) can read
      // it without a second HTTP fetch.
      try { this.emit('snapshot', pools); } catch (err) {
        log.warn('snapshot listener threw', { error: err.message });
      }

      if (seedOnly) {
        this.storage.seedStonfiPools(addrs);
        log.info('stonfi seeded', { count: addrs.length, ms: Date.now() - t0 });
        return;
      }

      const { newCount, newOnes } = this.storage.diffStonfiPools(addrs);
      log.info('stonfi tick', { total: addrs.length, newPools: newCount, ms: Date.now() - t0 });

      if (newCount === 0) return;

      // Build an index for O(1) lookup of the new addresses.
      const newSet = new Set(newOnes);
      for (const raw of pools) {
        if (!newSet.has(raw.address)) continue;

        const pool = {
          address      : raw.address,
          router       : raw.router_address,
          version      : this._classifyRouter(raw.router_address),
          token0       : raw.token0_address,
          token1       : raw.token1_address,
          reserve0     : raw.reserve0,
          reserve1     : raw.reserve1,
          volume24hUsd : numOrNull(raw.volume_24h_usd),
          lpUsd        : numOrNull(raw.lp_total_supply_usd),
          deprecated   : !!raw.deprecated,
        };
        this.emit('newPool', { source: 'stonfi', pool, raw });
      }
    } finally {
      this._running = false;
    }
  }
}

function numOrNull(v) {
  if (v == null) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

module.exports = { StonfiPoller };
