'use strict';

/**
 * liquidityWatcher.js — wait for actual on-chain liquidity before pipeline.
 *
 * Same architecture and rationale as base-scanner/src/liquidityWatcher.js.
 * Differences for BSC:
 *   - Alchemy URL switches to bnb-mainnet
 *   - v2 variant is 'pancake-v2' (PancakeSwap v2 = UniV2 fork → getReserves())
 *   - v3 variant is 'pancake-v3' (PancakeSwap v3 = UniV3 fork → liquidity())
 *
 * Selectors are universal (Solidity ABI is chain-agnostic).
 */

const EventEmitter = require('events');
const { createLogger } = require('../../shared/logger');

const log = createLogger('liq-watcher');

const SELECTOR_LIQUIDITY    = '0x1a686502'; // liquidity()    on UniV3-style pools
const SELECTOR_GET_RESERVES = '0x0902f1ac'; // getReserves()  on UniV2-style pairs

class LiquidityWatcher extends EventEmitter {
  constructor({
    alchemyApiKey,
    watchWindowMs   = 5 * 60_000,
    watchIntervalMs = 30_000,
    timeoutMs       = 10_000,
  }) {
    super();
    this.url             = `https://bnb-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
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

      const calls = entries.map(([pool, entry], i) => ({
        jsonrpc: '2.0',
        id     : i,
        method : 'eth_call',
        params : [{
          to  : pool,
          data: entry.payload.variant === 'pancake-v2'
            ? SELECTOR_GET_RESERVES
            : SELECTOR_LIQUIDITY,
        }, 'latest'],
      }));

      const results = await this._post(calls);
      if (!results || !Array.isArray(results)) {
        log.warn('batch RPC returned non-array', { type: typeof results });
        return;
      }

      const byId = new Map();
      for (const r of results) byId.set(r.id, r);

      for (let i = 0; i < entries.length; i += 1) {
        const [pool, entry] = entries[i];
        const r = byId.get(i);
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
    const call = {
      jsonrpc: '2.0', id: 1, method: 'eth_call',
      params : [{
        to  : pool,
        data: variant === 'pancake-v2' ? SELECTOR_GET_RESERVES : SELECTOR_LIQUIDITY,
      }, 'latest'],
    };
    try {
      const res = await this._post(call);
      if (!res || res.error || !res.result) return false;
      return this._hasLiquidity(res.result, variant);
    } catch (err) {
      log.debug('checkOne threw', { pool, error: err.message });
      return false;
    }
  }

  async _post(body) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify(body),
        signal : ctrl.signal,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      log.debug('post failed', { error: err.name === 'AbortError' ? 'timeout' : err.message });
      return null;
    } finally {
      clearTimeout(t);
    }
  }

  _hasLiquidity(hex, variant) {
    if (!hex || hex === '0x') return false;
    const data = hex.startsWith('0x') ? hex.slice(2) : hex;

    if (variant === 'pancake-v2') {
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
