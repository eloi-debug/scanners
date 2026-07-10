'use strict';

/**
 * liquidityWatcher.js — polls new Robinhood Chain pools for confirmed
 * on-chain reserves before handing off to the pipeline.
 *
 * Mirrors base-scanner/src/liquidityWatcher.js. Uses Alchemy RPC to call
 * getReserves() (v2) or slot0 + liquidity (v3) on the pool contract.
 * Emits 'ready' when reserves are non-zero, 'expired' after timeout.
 */

const EventEmitter = require('events');
const { alchemyRpc } = require('../../shared/rpc');
const { createLogger } = require('../../shared/logger');

const log = createLogger('robinhood-watcher');

// How often to poll each pool (ms)
const POLL_INTERVAL_MS = 5_000;
// Abandon watching after this long with no liquidity
const WATCH_TIMEOUT_MS = 120_000;

// getReserves() selector (Uniswap v2)
const SEL_GET_RESERVES = '0x0902f1ac';
// liquidity() selector (Uniswap v3)
const SEL_LIQUIDITY    = '0x1a686502';

class LiquidityWatcher extends EventEmitter {
  constructor({ alchemyApiKey }) {
    super();
    this.alchemyApiKey = alchemyApiKey;
    this.httpUrl       = `https://robinhood-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
    this.chain         = 'robinhood';
    this.watching      = new Map(); // pool → { payload, startedAt, timer }
    this._pollTimer    = null;
  }

  start() {
    this._pollTimer = setInterval(() => this._pollAll(), POLL_INTERVAL_MS).unref();
  }

  stop() {
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    for (const { timer } of this.watching.values()) clearTimeout(timer);
    this.watching.clear();
  }

  watch(pool, payload) {
    if (this.watching.has(pool)) return;
    const timer = setTimeout(() => {
      this.watching.delete(pool);
      this.emit('expired', { pool });
    }, WATCH_TIMEOUT_MS);
    timer.unref?.();
    this.watching.set(pool, { payload, startedAt: Date.now(), timer });
    log.debug('watching pool', { pool });
  }

  async _pollAll() {
    if (this.watching.size === 0) return;
    const pools = [...this.watching.keys()];
    await Promise.allSettled(pools.map((p) => this._pollOne(p)));
  }

  async _pollOne(pool) {
    const entry = this.watching.get(pool);
    if (!entry) return;
    const { payload } = entry;
    const isV3 = payload.variant === 'uniswap-v3';

    try {
      let hasLiquidity = false;
      if (isV3) {
        const result = await alchemyRpc({
          url: this.httpUrl, chain: this.chain,
          method: 'eth_call',
          params: [{ to: pool, data: SEL_LIQUIDITY }, 'latest'],
        });
        const liq = result && result !== '0x' ? BigInt(result) : 0n;
        hasLiquidity = liq > 0n;
      } else {
        const result = await alchemyRpc({
          url: this.httpUrl, chain: this.chain,
          method: 'eth_call',
          params: [{ to: pool, data: SEL_GET_RESERVES }, 'latest'],
        });
        if (result && result !== '0x' && result.length >= 130) {
          const r0 = BigInt('0x' + result.slice(2, 66));
          const r1 = BigInt('0x' + result.slice(66, 130));
          hasLiquidity = r0 > 0n && r1 > 0n;
        }
      }
      if (hasLiquidity) {
        this.watching.delete(pool);
        clearTimeout(entry.timer);
        log.info('liquidity confirmed', { pool, variant: payload.variant });
        this.emit('ready', payload);
      }
    } catch (err) {
      log.warn('poll error', { pool, error: err.message });
    }
  }
}

module.exports = { LiquidityWatcher };
