'use strict';

/**
 * listener.js — POLLING listener for Uniswap factory events on Ethereum.
 *
 * Why polling (not WebSocket subscriptions like base/bsc)?
 * ───────────────────────────────────────────────────────
 * Alchemy's free tier hard-caps eth_getLogs at MAX_BLOCK_RANGE (10) blocks
 * per request on Ethereum mainnet (vs hundreds on Base/BSC). Production
 * preflight confirmed this. So instead of a live WS subscription we:
 *   - Poll every POLL_INTERVAL_MS (30s).
 *   - Track lastScannedBlock per factory in storage.
 *   - Fetch logs in chunks of ≤ MAX_BLOCK_RANGE blocks.
 *   - If behind by more than one chunk (restart / hiccup), iterate multiple
 *     10-block chunks per cycle, bounded to MAX_CATCHUP_CHUNKS (~30 chunks =
 *     300 blocks ≈ 1h catchup), then resume next cycle.
 *   - Sleep CHUNK_DELAY_MS (200ms) between chunks to stay under the CU/s budget.
 *
 * All RPC routes through lib/rpc.js::alchemyRpc() so the per-chain CU governor
 * (key 'ethereum', 480 CU/s) applies.
 *
 * The listener never decides if a pool is interesting; it normalises the event
 * and emits a `pool` message. Filtering happens in pipeline.js.
 */

const EventEmitter = require('events');
const { createLogger } = require('./lib/logger');
const { alchemyRpc }   = require('./lib/rpc');

const log = createLogger('listener');

class EthListener extends EventEmitter {
  constructor({ url, chain, factories, topics, poll }) {
    super();
    this.url       = url;
    this.chain     = chain || 'ethereum';
    this.factories = factories; // { uniswapV2, uniswapV3 }
    this.topics    = topics;    // { pairCreated, poolCreated }
    this.poll      = poll;      // { intervalMs, maxBlockRange, maxCatchupChunks, chunkDelayMs }
    this.storage   = null;      // set via setStorage() before start()

    this.timer        = null;
    this.tickInFlight = false;
    this.stopRequested = false;

    // Stats (read by heartbeat).
    this.blocksScanned = 0;
    this.pairsDetected = 0;
  }

  setStorage(storage) { this.storage = storage; }

  start() {
    if (!this.storage) throw new Error('EthListener.start: storage not set');
    // Kick an immediate cycle, then poll on an interval.
    this._tick().catch((err) => log.error('initial tick failed', { error: err.message }));
    this.timer = setInterval(() => {
      this._tick().catch((err) => log.error('tick failed', { error: err.message }));
    }, this.poll.intervalMs);
    log.info('listener started (polling)', {
      intervalMs   : this.poll.intervalMs,
      maxBlockRange: this.poll.maxBlockRange,
    });
  }

  stop() {
    this.stopRequested = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // ─── Poll cycle ─────────────────────────────────────────────────────────
  async _tick() {
    if (this.tickInFlight || this.stopRequested) return;
    this.tickInFlight = true;
    try {
      const latestHex = await alchemyRpc({
        url: this.url, chain: this.chain, method: 'eth_blockNumber', params: [],
      });
      const latest = parseInt(latestHex, 16);
      if (!Number.isFinite(latest)) {
        log.warn('eth_blockNumber returned non-numeric', { latestHex });
        return;
      }
      this.emit('connected');

      await this._scanFactory('uniswap-v2', this.factories.uniswapV2, this.topics.pairCreated, latest);
      await this._scanFactory('uniswap-v3', this.factories.uniswapV3, this.topics.poolCreated, latest);
    } catch (err) {
      log.warn('poll cycle error', { error: err.message });
      this.emit('disconnected', { error: err.message });
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Scan a single factory from its lastScannedBlock cursor up to `latest`, in
   * ≤ maxBlockRange chunks, bounded by maxCatchupChunks per cycle.
   */
  async _scanFactory(variant, factory, topic0, latest) {
    const { maxBlockRange, maxCatchupChunks, chunkDelayMs } = this.poll;

    let last = this.storage.getLastScannedBlock(variant);
    // First run (cursor 0): start at the latest block minus one chunk so we
    // don't try to read the entire chain history 10 blocks at a time.
    if (!last || last <= 0) {
      last = Math.max(0, latest - maxBlockRange);
      this.storage.setLastScannedBlock(variant, last);
      log.info('cursor cold-start', { variant, from: last, latest });
    }

    if (latest <= last) return; // nothing new

    let from = last + 1;
    let chunks = 0;

    while (from <= latest && chunks < maxCatchupChunks && !this.stopRequested) {
      const to = Math.min(from + maxBlockRange - 1, latest);
      let logs;
      try {
        logs = await alchemyRpc({
          url: this.url, chain: this.chain, method: 'eth_getLogs',
          params: [{
            address  : factory,
            topics   : [topic0],
            fromBlock: '0x' + from.toString(16),
            toBlock  : '0x' + to.toString(16),
          }],
        });
      } catch (err) {
        log.warn('eth_getLogs chunk failed — will retry next cycle', {
          variant, from, to, error: err.message,
        });
        // Do NOT advance the cursor past a failed chunk; bail and resume later.
        break;
      }

      const arr = Array.isArray(logs) ? logs : [];
      for (const rawLog of arr) this._handleLog(rawLog, variant, factory);

      this.blocksScanned += (to - from + 1);
      // Advance cursor + persist after each successful chunk so a crash mid-
      // catchup never re-reads (idempotency).
      this.storage.setLastScannedBlock(variant, to);

      from = to + 1;
      chunks += 1;
      if (from <= latest && chunks < maxCatchupChunks) {
        await sleep(chunkDelayMs); // stay under CU/s budget
      }
    }

    if (from <= latest) {
      log.info('catchup bounded — more blocks remain for next cycle', {
        variant, nextFrom: from, latest, chunks,
      });
    }
  }

  _handleLog(rawLog, variant, factory) {
    try {
      const parsed = variant === 'uniswap-v2'
        ? parseUniswapV2(rawLog)
        : parseUniswapV3(rawLog);
      if (!parsed) return;
      this.pairsDetected += 1;
      this.emit('pool', {
        ...parsed,
        variant,
        factory,
        txHash      : rawLog.transactionHash,
        blockNumber : parseInt(rawLog.blockNumber, 16),
        detectedAt  : new Date().toISOString(),
      });
    } catch (err) {
      log.warn('failed to parse log', { variant, error: err.message });
    }
  }

  stats() {
    return { blocksScanned: this.blocksScanned, pairsDetected: this.pairsDetected };
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ─── Log decoders (match base/bsc helper style) ─────────────────────────────

/**
 * Uniswap V2 PairCreated(address indexed token0, address indexed token1,
 *                        address pair, uint allPairsLength):
 *   topics: [topic0, token0(32), token1(32)]
 *   data  : [32 bytes pair address (left-padded)] [32 bytes uint256 pair count]
 */
function parseUniswapV2(log) {
  if (!log.topics || log.topics.length < 3 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const data   = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 64) return null;
  const pool = '0x' + data.slice(24, 64);
  return { token0, token1, pool, fee: null };
}

/**
 * Uniswap V3 PoolCreated(address indexed token0, address indexed token1,
 *                        uint24 indexed fee, int24 tickSpacing, address pool):
 *   topics: [topic0, token0, token1, fee]
 *   data  : [32 bytes int24 tickSpacing] [32 bytes pool address]
 */
function parseUniswapV3(log) {
  if (!log.topics || log.topics.length < 4 || !log.data) return null;
  const token0 = '0x' + log.topics[1].slice(-40);
  const token1 = '0x' + log.topics[2].slice(-40);
  const fee    = Number(BigInt(log.topics[3]));
  const data   = log.data.startsWith('0x') ? log.data.slice(2) : log.data;
  if (data.length < 128) return null;
  const pool = '0x' + data.slice(64 + 24, 128);
  return { token0, token1, pool, fee };
}

module.exports = { EthListener, parseUniswapV2, parseUniswapV3 };
