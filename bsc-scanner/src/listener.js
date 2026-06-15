'use strict';

/**
 * listener.js — WebSocket subscription to BSC PancakeSwap factory events.
 *
 * Subscribes via Alchemy's wss endpoint (BNB mainnet) to:
 *   - PancakeSwap v2 Factory  (event: PairCreated(address,address,address,uint256))
 *   - PancakeSwap v3 Factory  (event: PoolCreated(address,address,uint24,int24,address))
 *
 * Why Alchemy (and not Ankr)?
 *   We tested wss://rpc.ankr.com/bsc/<key> and wss://bsc.rpc.ankr.com/ws/<key>
 *   — both 401/TLS-error on the free key. Alchemy's BNB-mainnet wss endpoint
 *   accepts the same key as the Base scanner and subscribes cleanly.
 *
 * The listener never decides if a pool is interesting; it normalises the event
 * and emits a `pool` message. Filtering happens in pipeline.js.
 *
 * Topic0 constants verified locally via Keccak-256.
 */

const WebSocket    = require('ws');
const EventEmitter = require('events');
const { createLogger } = require('../../shared/logger');
const { backfillLogs, getHeadBlock } = require('../../shared/wsBackfill');

// Verified via Keccak-256 (see /tmp/bsc-topics.js):
//   PairCreated(address,address,address,uint256)            (PancakeSwap v2)
const TOPIC_PAIR_CREATED_V2 = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
//   PoolCreated(address,address,uint24,int24,address)       (PancakeSwap v3 = UniV3 fork)
const TOPIC_POOL_CREATED_V3 = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS     = 60_000;
const PING_INTERVAL_MS     = 30_000;
// If a ping goes unanswered for this long the socket is half-open ("green but
// dead") — force-close it so the normal reconnect + backfill path runs (B4).
const PONG_TIMEOUT_MS      = 10_000;

class BscListener extends EventEmitter {
  constructor({ alchemyApiKey, factories }) {
    super();
    this.url       = `wss://bnb-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
    // Governed https endpoint for reconnect backfill (eth_getLogs / blockNumber).
    this.httpUrl   = `https://bnb-mainnet.g.alchemy.com/v2/${alchemyApiKey}`;
    this.chain     = 'bsc';
    this.factories = factories; // { pancakeV2, pancakeV3 }
    this.log       = createLogger('listener');

    this.ws            = null;
    this.connected     = false;
    this.stopRequested = false;
    this.reconnectMs   = RECONNECT_INITIAL_MS;
    this.nextId        = 1;
    this.pendingReqs   = new Map(); // id → { method, factory, variant }
    this.subscriptions = new Map(); // subId → { factory, variant }
    this.pingTimer     = null;
    this.pongTimer     = null;
    // Highest block we've processed a log from — the backfill cursor (B4/F2).
    this.lastBlockSeen = null;
    // Liveness signals for the heartbeat (B5/F3). lastEventTs advances on every
    // processed log; connected/lastConnectedTs track socket state so the
    // monitor can tell "process alive but feed dead" from a real outage.
    this.lastEventTs     = null;
    this.lastConnectedTs = null;
  }

  // Snapshot consumed by heartbeat._tick() so monitor.js sees pipeline (not
  // just process) liveness.
  liveness() {
    return {
      connected       : this.connected,
      lastEventTs     : this.lastEventTs,
      lastConnectedTs : this.lastConnectedTs,
    };
  }

  // (address, topic0, variant) tuples for backfill — one per factory sub.
  _backfillSubs() {
    return [
      { address: this.factories.pancakeV2, factory: this.factories.pancakeV2, topic0: TOPIC_PAIR_CREATED_V2, variant: 'pancake-v2' },
      { address: this.factories.pancakeV3, factory: this.factories.pancakeV3, topic0: TOPIC_POOL_CREATED_V3, variant: 'pancake-v3' },
    ];
  }

  // Replay events missed while the socket was down. Bounded eth_getLogs over
  // (lastBlockSeen, head]. Never throws — a failed backfill just leaves a gap.
  async _backfillGap() {
    if (this.lastBlockSeen == null) return; // nothing seen yet — clean start
    try {
      const head = await getHeadBlock({ url: this.httpUrl, chain: this.chain });
      if (!Number.isInteger(head) || head <= this.lastBlockSeen) return;
      this.log.info('backfilling missed blocks', { from: this.lastBlockSeen + 1, to: head });
      await backfillLogs({
        url: this.httpUrl, chain: this.chain,
        fromBlock: this.lastBlockSeen, toBlock: head,
        subs: this._backfillSubs(),
        onLog: (rawLog, sub) => this._handleLog(rawLog, sub),
        log: this.log,
      });
      this.lastBlockSeen = head;
    } catch (err) {
      this.log.warn('backfill failed', { error: err.message });
    }
  }

  start() {
    this._connect();
  }

  stop() {
    this.stopRequested = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
    }
  }

  // ─── Connection ───────────────────────────────────────────────────────────
  _connect() {
    this.log.info('connecting', { url: this.url.replace(/\/v2\/[^/]+/, '/v2/***') });
    this.ws = new WebSocket(this.url);

    this.ws.on('open', () => {
      this.connected   = true;
      this.lastConnectedTs = Date.now();
      this.reconnectMs = RECONNECT_INITIAL_MS;
      this.log.info('connected — subscribing to factories');
      this._subscribeAll();
      this._startPing();
      // B4/F2: recover events emitted while we were disconnected. Runs after
      // re-subscribe so live + replayed events both flow through _handleLog;
      // downstream markSeen dedup makes any overlap harmless.
      this._backfillGap();
      this.emit('connected');
    });

    this.ws.on('message', (data) => this._handleMessage(data));
    this.ws.on('error',   (err)  => this.log.warn('socket error', { error: err.message }));
    this.ws.on('pong',    ()     => this._onPong());
    this.ws.on('close',   (code, reason) => this._handleClose(code, reason?.toString()));
  }

  _scheduleReconnect() {
    if (this.stopRequested) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
    this.log.warn('reconnecting', { delayMs: delay });
    // Do NOT .unref() this timer — it is the only thing keeping the event loop
    // alive while WS is closed. See base-scanner hotfix (commit 83d9e65).
    setTimeout(() => this._connect(), delay);
  }

  _handleClose(code, reason) {
    this.connected = false;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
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
        // B4/NF2: arm a pong deadline. A TCP socket can stay "open" while the
        // peer is gone (no FIN/RST) — without this we'd sit on a dead feed
        // forever. If no pong lands in time, terminate to force reconnect.
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          this.log.warn('pong timeout — terminating dead socket');
          try { this.ws.terminate(); } catch (_) { try { this.ws.close(); } catch (__) { /* ignore */ } }
        }, PONG_TIMEOUT_MS);
        this.pongTimer.unref?.();
      }
    }, PING_INTERVAL_MS).unref();
  }

  _onPong() {
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
  }

  // ─── Subscriptions ────────────────────────────────────────────────────────
  _subscribeAll() {
    this._subscribe(this.factories.pancakeV2, TOPIC_PAIR_CREATED_V2, 'pancake-v2');
    this._subscribe(this.factories.pancakeV3, TOPIC_POOL_CREATED_V3, 'pancake-v3');
  }

  _subscribe(factory, topic0, variant) {
    const id = this.nextId++;
    const payload = {
      jsonrpc: '2.0',
      id,
      method : 'eth_subscribe',
      params : ['logs', { address: factory, topics: [topic0] }],
    };
    this.pendingReqs.set(id, { method: 'eth_subscribe', factory, variant });
    this.ws.send(JSON.stringify(payload));
  }

  // ─── Message handling ─────────────────────────────────────────────────────
  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (err) {
      this.log.warn('non-JSON message', { error: err.message });
      return;
    }

    if (msg.id != null && this.pendingReqs.has(msg.id)) {
      const req = this.pendingReqs.get(msg.id);
      this.pendingReqs.delete(msg.id);
      if (msg.error) {
        this.log.error('subscribe failed', { variant: req.variant, error: msg.error });
        return;
      }
      this.subscriptions.set(msg.result, req);
      this.log.info('subscribed', { variant: req.variant, factory: req.factory, subId: msg.result });
      return;
    }

    if (msg.method === 'eth_subscription' && msg.params) {
      const subId = msg.params.subscription;
      const sub   = this.subscriptions.get(subId);
      if (!sub) return;
      this._handleLog(msg.params.result, sub);
    }
  }

  _handleLog(rawLog, sub) {
    try {
      const parsed = sub.variant === 'pancake-v2'
        ? parsePancakeV2(rawLog)
        : parsePancakeV3(rawLog);
      if (!parsed) return;
      const blockNumber = parseInt(rawLog.blockNumber, 16);
      // Advance the backfill cursor so a future reconnect knows where to
      // resume (B4/F2). Live events and replayed events both pass through here.
      if (Number.isInteger(blockNumber) &&
          (this.lastBlockSeen == null || blockNumber > this.lastBlockSeen)) {
        this.lastBlockSeen = blockNumber;
      }
      this.lastEventTs = Date.now(); // pipeline-liveness signal (B5/F3)
      this.emit('pool', {
        ...parsed,
        variant     : sub.variant,
        factory     : sub.factory,
        txHash      : rawLog.transactionHash,
        blockNumber,
        detectedAt  : new Date().toISOString(),
      });
    } catch (err) {
      this.log.warn('failed to parse log', { variant: sub.variant, error: err.message });
    }
  }
}

// ─── Log decoders ───────────────────────────────────────────────────────────

/**
 * PancakeSwap v2 PairCreated(address indexed token0, address indexed token1, address pair, uint):
 *   topics: [topic0, token0(32), token1(32)]
 *   data  : [32 bytes pair address (right-padded)] [32 bytes uint256 pair count]
 */
function parsePancakeV2(log) {
  if (!log.topics || log.topics.length < 3 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const data   = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 64) return null;
  const pool = '0x' + data.slice(24, 64);
  return { token0, token1, pool, fee: null };
}

/**
 * PancakeSwap v3 PoolCreated(address indexed token0, address indexed token1,
 *                            uint24 indexed fee, int24 tickSpacing, address pool):
 *   topics: [topic0, token0, token1, fee]
 *   data  : [32 bytes int24 tickSpacing] [32 bytes pool address]
 */
function parsePancakeV3(log) {
  if (!log.topics || log.topics.length < 4 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const fee    = Number(BigInt(log.topics[3]));
  const data   = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 128) return null;
  const pool = '0x' + data.slice(64 + 24, 128);
  return { token0, token1, pool, fee };
}

module.exports = { BscListener, TOPIC_PAIR_CREATED_V2, TOPIC_POOL_CREATED_V3 };
