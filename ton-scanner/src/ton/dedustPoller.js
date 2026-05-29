'use strict';

/**
 * dedustPoller.js — Poll DeDust /v2/pools and emit `newPool` events.
 *
 * DeDust pool records carry a string `lt` (logical time) — a monotonic
 * 64-bit counter assigned at pool deploy. We treat lt as our cursor:
 *
 *   1. On boot: fetch once, take max(lt) over all pools, persist it as
 *      `dedustLastLt`. No events emitted (same seed-only semantics as STON.fi).
 *   2. On subsequent polls: emit `newPool` for every pool with lt > stored
 *      cursor, then update the cursor to the max(lt) of the new batch.
 *
 * Because /v2/pools is unbounded (~50k entries) we sort by lt descending
 * client-side and only walk the head of the list until we hit our cursor.
 *
 * Emits:
 *   'newPool' { source:'dedust', pool, raw }
 *      pool: {
 *        address, lt, type, tradeFee, totalSupply,
 *        token0, token1,         (Jetton master address or 'native'-marker)
 *        token0Meta, token1Meta, (DeDust-supplied metadata when present)
 *        reserve0, reserve1, lastPrice
 *      }
 *      raw: original record from DeDust
 */

const { EventEmitter } = require('events');
const { createLogger } = require('../../../shared/logger');
const tonClient        = require('./tonClient');

const log = createLogger('dedust-poll');

const NATIVE_MARKER = 'native:ton';   // synthetic sentinel for TON-side of pool

class DedustPoller extends EventEmitter {
  constructor({ url, intervalMs, storage }) {
    super();
    this.url        = url;
    this.intervalMs = intervalMs;
    this.storage    = storage;
    this.timer      = null;
    this._running   = false;
    this._stopped   = false;
  }

  async start() {
    await this._tick(/*seedOnly*/ this._isFirstBoot());
    if (this._stopped) return;
    this.timer = setInterval(() => {
      if (this._running) return;
      this._tick(false).catch((err) => log.warn('tick threw', { error: err.message }));
    }, this.intervalMs).unref();
    log.info('dedust poller started', { intervalMs: this.intervalMs });
  }

  stop() {
    this._stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _isFirstBoot() {
    return this.storage.getDedustLastLt() === '0';
  }

  async _tick(seedOnly) {
    this._running = true;
    const t0 = Date.now();
    try {
      const res = await tonClient.getJson(this.url, { timeoutMs: 30_000 });
      if (!res.ok || !Array.isArray(res.body)) {
        log.warn('dedust fetch failed', { status: res.status, error: res.error });
        return;
      }
      const pools = res.body;
      // Sort descending by lt (BigInt) so we walk head→cursor and bail early.
      pools.sort((a, b) => {
        const la = bigOrZero(a.lt), lb = bigOrZero(b.lt);
        if (la === lb) return 0;
        return la > lb ? -1 : 1;
      });

      if (seedOnly) {
        const maxLt = pools.length ? String(pools[0].lt || '0') : '0';
        this.storage.setDedustLastLt(maxLt);
        log.info('dedust seeded', { count: pools.length, maxLt, ms: Date.now() - t0 });
        return;
      }

      const cursor = bigOrZero(this.storage.getDedustLastLt());
      let emitted = 0;
      let newMax = cursor;
      for (const raw of pools) {
        const lt = bigOrZero(raw.lt);
        if (lt <= cursor) break;          // sorted desc → can stop
        if (lt > newMax) newMax = lt;

        const a0 = raw.assets && raw.assets[0];
        const a1 = raw.assets && raw.assets[1];

        const pool = {
          address     : raw.address,
          lt          : String(raw.lt),
          type        : raw.type,
          tradeFee    : raw.tradeFee,
          totalSupply : raw.totalSupply,
          token0      : assetAddr(a0),
          token1      : assetAddr(a1),
          token0Meta  : (a0 && a0.metadata) || null,
          token1Meta  : (a1 && a1.metadata) || null,
          reserve0    : raw.reserves && raw.reserves[0],
          reserve1    : raw.reserves && raw.reserves[1],
          lastPrice   : raw.lastPrice,
        };
        this.emit('newPool', { source: 'dedust', pool, raw });
        emitted += 1;
      }

      if (newMax > cursor) this.storage.setDedustLastLt(newMax.toString());
      log.info('dedust tick', {
        total      : pools.length,
        newPools   : emitted,
        cursorBefore: cursor.toString(),
        cursorAfter : newMax.toString(),
        ms         : Date.now() - t0,
      });
    } finally {
      this._running = false;
    }
  }
}

function bigOrZero(v) {
  try { return BigInt(v); } catch { return 0n; }
}

function assetAddr(asset) {
  if (!asset) return null;
  if (asset.type === 'native') return NATIVE_MARKER;
  if (asset.type === 'jetton' && asset.address) return asset.address;
  return null;
}

module.exports = { DedustPoller, NATIVE_MARKER };
