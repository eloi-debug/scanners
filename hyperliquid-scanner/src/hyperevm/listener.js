'use strict';

/**
 * hyperevm/listener.js — WebSocket subscription to HyperEVM (chainId 999)
 * pool-creation events across 5 factories on 3 event variants.
 *
 * Factories
 * ─────────
 *   HyperSwap V2  — Uniswap V2          PairCreated(address,address,address,uint256)
 *   HyperSwap V3  — Uniswap V3          PoolCreated(address,address,uint24,int24,address)
 *   Hybra V2      — Uniswap V2          PairCreated(...)
 *   Hybra V3 (CL) — Uniswap V3          PoolCreated(...)
 *   KittenSwap    — Algebra Integral    Pool(address,address,address)
 *
 * Topic-0 hashes
 * ──────────────
 *   PairCreated   = 0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9
 *                   (Uniswap V2 PairCreated(address,address,address,uint256))
 *   PoolCreated   = 0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118
 *                   (Uniswap V3 PoolCreated(address,address,uint24,int24,address))
 *   Pool (algebra)= computed at boot via keccak256("Pool(address,address,address)")
 *                   and logged so the smoke test can verify it.
 *
 * Reconnect strategy: exponential backoff capped at 60s, mirrored on
 * base-scanner's listener. We re-subscribe to all factories on every
 * reconnect; state (seen / pending) is owned by storage.js so a reconnect
 * mid-evaluation does not lose anything.
 */

const WebSocket = require('ws');
const EventEmitter = require('events');
const { createLogger } = require('../../../shared/logger');
const { keccak256 } = require('./keccak');

// Hardcoded topic-0 values for the two well-known variants. These are also
// re-derived at module load via the self-test in keccak.js (which throws on
// mismatch) so any change to the keccak impl is caught before subscription.
const TOPIC_PAIR_CREATED_V2 = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
const TOPIC_POOL_CREATED_V3 = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';
const TOPIC_POOL_ALGEBRA    = keccak256('Pool(address,address,address)');

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS     = 60_000;
const PING_INTERVAL_MS     = 30_000;

class HyperEvmListener extends EventEmitter {
  constructor({ wsUrl, factories }) {
    super();
    this.url = wsUrl;
    this.factories = factories; // { hyperswapV2, hyperswapV3, hybraV2, hybraV3, kittenSwap }
    this.log = createLogger('hevm-listener');

    this.ws            = null;
    this.connected     = false;
    this.stopRequested = false;
    this.reconnectMs   = RECONNECT_INITIAL_MS;
    this.nextId        = 1;
    this.pendingReqs   = new Map(); // id → { method, factory, variant }
    this.subscriptions = new Map(); // subId → { factory, variant }
    this.pingTimer     = null;
  }

  start() {
    this.log.info('topic0 table', {
      pairCreatedV2: TOPIC_PAIR_CREATED_V2,
      poolCreatedV3: TOPIC_POOL_CREATED_V3,
      poolAlgebra  : TOPIC_POOL_ALGEBRA,
    });
    this._connect();
  }

  stop() {
    this.stopRequested = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
    }
  }

  // ─── Connection ──────────────────────────────────────────────────────────
  _connect() {
    this.log.info('connecting', { url: this.url.replace(/\/v2\/[^/]+/, '/v2/***') });
    this.ws = new WebSocket(this.url);

    this.ws.on('open', () => {
      this.connected = true;
      this.reconnectMs = RECONNECT_INITIAL_MS;
      this.log.info('connected — subscribing to factories');
      this._subscribeAll();
      this._startPing();
      this.emit('connected');
    });

    this.ws.on('message', (data) => this._handleMessage(data));
    this.ws.on('error',   (err)  => this.log.warn('socket error', { error: err.message }));
    this.ws.on('close',   (code, reason) => this._handleClose(code, reason?.toString()));
  }

  _scheduleReconnect() {
    if (this.stopRequested) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
    this.log.warn('reconnecting', { delayMs: delay });
    // NOT .unref()'d — same rationale as base-scanner listener.
    setTimeout(() => this._connect(), delay);
  }

  _handleClose(code, reason) {
    this.connected = false;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.subscriptions.clear();
    this.pendingReqs.clear();
    this.log.warn('socket closed', { code, reason });
    this.emit('disconnected', { code, reason });
    this._scheduleReconnect();
  }

  _startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch (_) { /* ignore */ }
      }
    }, PING_INTERVAL_MS).unref();
  }

  // ─── Subscriptions ───────────────────────────────────────────────────────
  _subscribeAll() {
    this._subscribe(this.factories.hyperswapV2, TOPIC_PAIR_CREATED_V2, 'hyperswap-v2');
    this._subscribe(this.factories.hyperswapV3, TOPIC_POOL_CREATED_V3, 'hyperswap-v3');
    this._subscribe(this.factories.hybraV2,     TOPIC_PAIR_CREATED_V2, 'hybra-v2');
    this._subscribe(this.factories.hybraV3,     TOPIC_POOL_CREATED_V3, 'hybra-v3');
    this._subscribe(this.factories.kittenSwap,  TOPIC_POOL_ALGEBRA,    'kitten-algebra');
  }

  _subscribe(factory, topic0, variant) {
    const id = this.nextId++;
    const payload = {
      jsonrpc: '2.0',
      id,
      method : 'eth_subscribe',
      params : ['logs', { address: factory, topics: [topic0] }],
    };
    this.pendingReqs.set(id, { method: 'eth_subscribe', factory, variant, topic0 });
    this.ws.send(JSON.stringify(payload));
  }

  // ─── Message handling ────────────────────────────────────────────────────
  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (err) {
      this.log.warn('non-JSON message', { error: err.message });
      return;
    }

    // Subscription confirmation
    if (msg.id != null && this.pendingReqs.has(msg.id)) {
      const req = this.pendingReqs.get(msg.id);
      this.pendingReqs.delete(msg.id);
      if (msg.error) {
        this.log.error('subscribe failed', { variant: req.variant, error: msg.error });
        return;
      }
      const subId = msg.result;
      this.subscriptions.set(subId, req);
      this.log.info('subscribed', { variant: req.variant, factory: req.factory, subId });
      return;
    }

    // Subscription event
    if (msg.method === 'eth_subscription' && msg.params) {
      const subId = msg.params.subscription;
      const sub   = this.subscriptions.get(subId);
      if (!sub) return;
      this._handleLog(msg.params.result, sub);
    }
  }

  _handleLog(rawLog, sub) {
    try {
      let parsed;
      switch (sub.variant) {
        case 'hyperswap-v2':
        case 'hybra-v2':
          parsed = parseUniswapV2PairCreated(rawLog);
          break;
        case 'hyperswap-v3':
        case 'hybra-v3':
          parsed = parseUniswapV3PoolCreated(rawLog);
          break;
        case 'kitten-algebra':
          parsed = parseAlgebraPool(rawLog);
          break;
        default:
          return;
      }
      if (!parsed) return;

      this.emit('pool', {
        ...parsed,
        variant       : sub.variant,
        factory       : sub.factory,
        txHash        : rawLog.transactionHash,
        blockNumber   : parseInt(rawLog.blockNumber, 16),
        detectedAt    : new Date().toISOString(),
      });
    } catch (err) {
      this.log.warn('failed to parse log', { variant: sub.variant, error: err.message });
    }
  }
}

// ─── Log decoders ──────────────────────────────────────────────────────────

/**
 * Uniswap V2 PairCreated:
 *   topic1 = token0 (indexed)
 *   topic2 = token1 (indexed)
 *   data   = [pair address (32B, right-padded)][uint256 pairCount]
 */
function parseUniswapV2PairCreated(log) {
  if (!log.topics || log.topics.length < 3 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const data = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 64) return null;
  const pool = '0x' + data.slice(24, 64);
  return { token0, token1, pool, stable: false, fee: null };
}

/**
 * Uniswap V3 PoolCreated:
 *   topic1 = token0 (indexed)
 *   topic2 = token1 (indexed)
 *   topic3 = fee (indexed, uint24)
 *   data   = [int24 tickSpacing (32B)][pool address (32B, right-padded)]
 */
function parseUniswapV3PoolCreated(log) {
  if (!log.topics || log.topics.length < 4 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const fee    = Number(BigInt(log.topics[3]));
  const data = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 128) return null;
  const pool = '0x' + data.slice(64 + 24, 128);
  return { token0, token1, pool, stable: false, fee };
}

/**
 * Algebra Integral Pool(address,address,address):
 *   topic1 = token0 (indexed)
 *   topic2 = token1 (indexed)
 *   data   = [pool address (32B, right-padded)]
 *
 * Algebra uses a dynamic fee (no fee tier in the event); we set fee=null and
 * mark the variant so the downstream watcher uses the V3-style poll path.
 */
function parseAlgebraPool(log) {
  if (!log.topics || log.topics.length < 3 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const data = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 64) return null;
  const pool = '0x' + data.slice(24, 64);
  return { token0, token1, pool, stable: false, fee: null };
}

module.exports = {
  HyperEvmListener,
  TOPIC_PAIR_CREATED_V2,
  TOPIC_POOL_CREATED_V3,
  TOPIC_POOL_ALGEBRA,
};
