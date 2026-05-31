'use strict';

/**
 * liquidityWatcher.js — watch borderline pairs for liquidity additions.
 *
 * A pair is "borderline" when it was detected (and firehosed) but its initial
 * liquidity is below the alpha MIN_LIQUIDITY_USD floor. Rather than discard it,
 * we keep it on a bounded watchlist and re-check its on-chain liquidity every
 * watchIntervalMs. When liquidity crosses the floor (or simply becomes
 * non-zero and grows), we emit `ready` so the pipeline can re-enrich and
 * potentially fire an alpha alert. Entries age out after watchWindowMs.
 *
 * Same architecture as bsc-scanner/src/liquidityWatcher.js. All RPC routes
 * through lib/rpc.js (CU governor, key 'ethereum').
 *
 *   V2 (uniswap-v2) → getReserves()  (r0>0 && r1>0)
 *   V3 (uniswap-v3) → liquidity()    (>0)
 */

const EventEmitter = require('events');
const { createLogger } = require('./lib/logger');
const { alchemyRpc }   = require('./lib/rpc');

const log = createLogger('liq-watcher');

const SELECTOR_LIQUIDITY    = '0x1a686502'; // liquidity()   on UniV3-style pools
const SELECTOR_GET_RESERVES = '0x0902f1ac'; // getReserves() on UniV2-style pairs

class LiquidityWatcher extends EventEmitter {
  constructor({
    url,
    chain           = 'ethereum',
    watchWindowMs   = 30 * 60_000, // 30 min — ETH pairs settle slower
    watchIntervalMs = 60_000,      // 60 s   — keep RPC pressure low under CU budget
    timeoutMs       = 10_000,
  }) {
    super();
    this.url             = url;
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
    this.timer = setInterval(() => this._tick(), this.watchIntervalMs).unref();
    log.info('watcher started', {
      watchWindowMs   : this.watchWindowMs,
      watchIntervalMs : this.watchIntervalMs,
    });
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  watch(poolLower, payload) {
    if (this.watching.has(poolLower)) return;
    this.watching.set(poolLower, { addedAt: Date.now(), payload });
    log.info('watching borderline pair', { pool: poolLower, variant: payload.variant });
  }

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
            params: [{
              to  : pool,
              data: entry.payload.variant === 'uniswap-v2'
                ? SELECTOR_GET_RESERVES
                : SELECTOR_LIQUIDITY,
            }, 'latest'],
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
        if (r.error) { log.debug('eth_call error', { pool, error: r.error.message }); continue; }
        if (this._hasLiquidity(r.result, entry.payload.variant)) {
          this.watching.delete(pool);
          log.info('liquidity arrived → ready', {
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

  _hasLiquidity(hex, variant) {
    if (!hex || hex === '0x') return false;
    const data = hex.startsWith('0x') ? hex.slice(2) : hex;
    if (variant === 'uniswap-v2') {
      if (data.length < 128) return false;
      const r0 = BigInt('0x' + data.slice(0, 64));
      const r1 = BigInt('0x' + data.slice(64, 128));
      return r0 > 0n && r1 > 0n;
    }
    if (data.length < 64) return false;
    return BigInt('0x' + data.slice(0, 64)) > 0n;
  }

  stats() {
    return { watching: this.watching.size };
  }
}

module.exports = { LiquidityWatcher };
