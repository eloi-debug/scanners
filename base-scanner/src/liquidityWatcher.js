'use strict';

/**
 * liquidityWatcher.js — wait for actual on-chain liquidity before pipeline.
 *
 * The problem this solves:
 *   ~85% of `PoolCreated` events on Base are pair contracts that NEVER get
 *   liquidity added. DEX Screener correctly refuses to index empty pools, so
 *   the pipeline's enrichment step misses on most queued pools.
 *
 * The fix:
 *   Sit between listener and pipeline. For each new pool, poll the on-chain
 *   liquidity reading directly. Only hand off to the pipeline once liquidity
 *   is non-zero. Drop pools that never get liquidity inside the watch window.
 *
 * Polling strategy:
 *   - Immediate first check on receipt (catches pools where liquidity was
 *     added in the same block as PoolCreated — common with automated launches).
 *   - Subsequent checks every WATCH_INTERVAL_MS until WATCH_WINDOW_MS elapses.
 *   - One JSON-RPC batch per tick — Alchemy's free tier permits batching up
 *     to ~50 calls in a single HTTP round-trip, so even 50 watched pools cost
 *     1 request per cycle.
 *
 * Two pool families:
 *   - Aerodrome v2 (UniswapV2-style) pairs       → getReserves()  selector 0x0902f1ac
 *   - Uniswap v3 / Slipstream concentrated pools → liquidity()    selector 0x1a686502
 *
 * Both selectors return non-zero exactly when in-range liquidity exists.
 */

const EventEmitter = require('events');
const { createLogger } = require('../../shared/logger');

const log = createLogger('liq-watcher');

const SELECTOR_LIQUIDITY    = '0x1a686502'; // liquidity()    on Uni v3 / Slipstream pools
const SELECTOR_GET_RESERVES = '0x0902f1ac'; // getReserves()  on Aerodrome v2 / UniV2 pairs

class LiquidityWatcher extends EventEmitter {
  constructor({
    alchemyApiKey,
    watchWindowMs   = 5 * 60_000,   // give the pool 5 minutes to get liquidity
    watchIntervalMs = 30_000,        // poll every 30s
    timeoutMs       = 8_000,         // per-RPC timeout
  }) {
    super();
    this.url            = `https://base-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
    this.watchWindowMs  = watchWindowMs;
    this.watchIntervalMs = watchIntervalMs;
    this.timeoutMs      = timeoutMs;
    this.watching       = new Map(); // pool (lowercased) → { addedAt, payload }
    this.timer          = null;
    this.tickInFlight   = false;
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
   * Add a pool to the watch list. `payload` is whatever the pipeline needs
   * later — we just pass it through untouched once liquidity is confirmed.
   */
  async watch(poolLower, payload) {
    if (this.watching.has(poolLower)) return;
    this.watching.set(poolLower, { addedAt: Date.now(), payload });

    // Immediate first check — many automated launches add liquidity in the
    // same transaction as createPool.
    const hasLiq = await this._checkOne(poolLower, payload.variant);
    if (hasLiq) {
      log.info('liquidity present on first check \u2192 ready', { pool: poolLower });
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
      // Drop expired entries first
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

      // Build a single batched JSON-RPC request
      const calls = entries.map(([pool, entry], i) => ({
        jsonrpc: '2.0',
        id     : i,
        method : 'eth_call',
        params : [{
          to  : pool,
          data: entry.payload.variant === 'aerodrome-v2'
            ? SELECTOR_GET_RESERVES
            : SELECTOR_LIQUIDITY,
        }, 'latest'],
      }));

      const results = await this._post(calls);
      if (!results || !Array.isArray(results)) {
        log.warn('batch RPC returned non-array', { type: typeof results });
        return;
      }

      // results may come back out of order — use the `id` field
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
            variant     : entry.payload.variant,
            waitedSec   : Math.round((Date.now() - entry.addedAt) / 1000),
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

  // ─── Single-pool check used on initial watch() ───────────────────────────
  async _checkOne(pool, variant) {
    const call = {
      jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{
        to: pool,
        data: variant === 'aerodrome-v2' ? SELECTOR_GET_RESERVES : SELECTOR_LIQUIDITY,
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

  // ─── HTTP helper (handles batch + single, with timeout) ──────────────────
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

  // ─── Decode the eth_call return value ────────────────────────────────────
  _hasLiquidity(hex, variant) {
    if (!hex || hex === '0x') return false;
    const data = hex.startsWith('0x') ? hex.slice(2) : hex;

    if (variant === 'aerodrome-v2') {
      // getReserves() returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)
      // Each occupies a 32-byte slot. We need reserve0 OR reserve1 non-zero.
      if (data.length < 128) return false;
      const r0 = BigInt('0x' + data.slice(0, 64));
      const r1 = BigInt('0x' + data.slice(64, 128));
      return r0 > 0n && r1 > 0n;
    }

    // Uniswap v3 / Slipstream — liquidity() returns uint128
    if (data.length < 64) return false;
    return BigInt('0x' + data.slice(0, 64)) > 0n;
  }

  // Diagnostics
  stats() {
    return { watching: this.watching.size };
  }
}

module.exports = { LiquidityWatcher };
