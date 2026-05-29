'use strict';

/**
 * hyperevm/liquidityWatcher.js — wait for on-chain liquidity before enriching.
 *
 * Mirrors base-scanner's watcher: ~85% of `PoolCreated`/`PairCreated` events
 * on a fresh factory deploy never receive liquidity. Sitting between
 * listener and pipeline lets us drop those pools cheaply and keep the
 * enrichment budget focused on real candidates.
 *
 * Polling targets
 * ───────────────
 *   - Uniswap V2 (HyperSwap V2 / Hybra V2)      → getReserves()  0x0902f1ac
 *   - Uniswap V3 (HyperSwap V3 / Hybra V3)      → liquidity()    0x1a686502
 *   - Algebra Integral (KittenSwap)             → liquidity()    0x1a686502
 *     (Algebra v1.9 inherits the same liquidity() selector as Uniswap V3.)
 *
 * All RPC routes through shared/rpc.js so the 480 CU/s governor applies.
 */

const EventEmitter = require('events');
const { createLogger } = require('../../../shared/logger');
const { alchemyRpc }   = require('../../../shared/rpc');

const log = createLogger('hevm-liq-watch');

const SELECTOR_LIQUIDITY    = '0x1a686502'; // liquidity()    on Uni v3 / Algebra pools
const SELECTOR_GET_RESERVES = '0x0902f1ac'; // getReserves()  on Uni v2 pairs

function isV2(variant) {
  return variant === 'hyperswap-v2' || variant === 'hybra-v2';
}

function selectorFor(variant) {
  return isV2(variant) ? SELECTOR_GET_RESERVES : SELECTOR_LIQUIDITY;
}

class LiquidityWatcher extends EventEmitter {
  constructor({
    httpUrl,
    chain = 'hyperliquid',
    watchWindowMs   = 5 * 60_000,
    watchIntervalMs = 30_000,
    timeoutMs       = 8_000,
  }) {
    super();
    this.url             = httpUrl;
    this.chain           = chain;
    this.watchWindowMs   = watchWindowMs;
    this.watchIntervalMs = watchIntervalMs;
    this.timeoutMs       = timeoutMs;
    this.watching        = new Map(); // pool (lowercased) → { addedAt, payload }
    this.timer           = null;
    this.tickInFlight    = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), this.watchIntervalMs);
    log.info('watcher started', {
      watchWindowMs   : this.watchWindowMs,
      watchIntervalMs : this.watchIntervalMs,
    });
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /**
   * Add a pool to the watch list. `payload` is propagated untouched once
   * liquidity is confirmed.
   */
  async watch(poolLower, payload) {
    if (this.watching.has(poolLower)) return;
    this.watching.set(poolLower, { addedAt: Date.now(), payload });

    const hasLiq = await this._checkOne(poolLower, payload.variant);
    if (hasLiq) {
      log.info('liquidity present on first check → ready', { pool: poolLower });
      this.watching.delete(poolLower);
      this.emit('ready', payload);
    }
  }

  // ─── Tick: poll all watched pools in one batch ───────────────────────────
  async _tick() {
    if (this.tickInFlight) return;
    if (this.watching.size === 0) return;
    this.tickInFlight = true;

    try {
      const now = Date.now();
      let expired = 0;
      for (const [pool, entry] of this.watching) {
        if (now - entry.addedAt > this.watchWindowMs) {
          this.watching.delete(pool);
          expired += 1;
          this.emit('expired', { pool, payload: entry.payload });
        }
      }
      if (expired > 0) log.info('watch window expired', { dropped: expired });

      if (this.watching.size === 0) return;

      const entries = [...this.watching.entries()];

      let results;
      try {
        results = await alchemyRpc({
          url: this.url, chain: this.chain, timeoutMs: this.timeoutMs,
          batch: entries.map(([pool, entry]) => ({
            method: 'eth_call',
            params: [{ to: pool, data: selectorFor(entry.payload.variant) }, 'latest'],
          })),
        });
      } catch (err) {
        log.warn('batch RPC failed', { error: err.message });
        return;
      }
      if (!Array.isArray(results)) {
        log.warn('batch RPC returned non-array', { type: typeof results });
        return;
      }

      const byId = new Map();
      for (const r of results) byId.set(r.id, r);

      for (let i = 0; i < entries.length; i += 1) {
        const [pool, entry] = entries[i];
        const r = byId.get(i) || results[i];
        if (!r) continue;
        if (r.error) {
          log.debug('eth_call error', { pool, error: r.error.message });
          continue;
        }
        if (this._hasLiquidity(r.result, entry.payload.variant)) {
          this.watching.delete(pool);
          log.info('liquidity arrived', {
            pool,
            variant   : entry.payload.variant,
            waitedSec : Math.round((Date.now() - entry.addedAt) / 1000),
          });
          this.emit('ready', entry.payload);
        }
      }
    } catch (err) {
      log.warn('tick failed', { error: err.message });
    } finally {
      this.tickInFlight = false;
    }
  }

  async _checkOne(pool, variant) {
    try {
      const r = await alchemyRpc({
        url: this.url, chain: this.chain, timeoutMs: this.timeoutMs,
        method: 'eth_call',
        params: [{ to: pool, data: selectorFor(variant) }, 'latest'],
      });
      if (!r) return false;
      return this._hasLiquidity(r, variant);
    } catch (err) {
      log.debug('checkOne threw', { pool, error: err.message });
      return false;
    }
  }

  _hasLiquidity(hex, variant) {
    if (!hex || hex === '0x') return false;
    const data = hex.startsWith('0x') ? hex.slice(2) : hex;

    if (isV2(variant)) {
      if (data.length < 128) return false;
      const r0 = BigInt('0x' + data.slice(0, 64));
      const r1 = BigInt('0x' + data.slice(64, 128));
      return r0 > 0n && r1 > 0n;
    }
    // V3 / Algebra — liquidity() returns uint128
    if (data.length < 64) return false;
    return BigInt('0x' + data.slice(0, 64)) > 0n;
  }

  stats() {
    return { watching: this.watching.size };
  }
}

module.exports = { LiquidityWatcher };
