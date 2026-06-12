'use strict';

/**
 * wsBackfill.js — Recover the events missed while a WebSocket was disconnected.
 *
 * The chain listeners subscribe to factory PoolCreated/PairCreated logs over
 * `eth_subscribe`. When the socket drops (1006, idle kill, network blip) every
 * event emitted during the gap is lost — `eth_subscribe` does not replay. On
 * reconnect we know the last block we processed, so we replay the gap with a
 * bounded `eth_getLogs` query (B4/F2).
 *
 * Free-tier constraint: Alchemy caps `eth_getLogs` at a 10-block window, so we
 * page the range in ≤10-block chunks. All calls go through the governed
 * `alchemyRpc` so the backfill burst respects the same CU budget as live
 * traffic. Downstream dedup (`storage.markSeen`) makes re-emitting overlapping
 * logs harmless, so we err toward replaying one extra block rather than risk a
 * gap.
 */

const { alchemyRpc } = require('./rpc');

const MAX_BLOCK_WINDOW = 10;       // Alchemy free-tier eth_getLogs cap
const MAX_BACKFILL_BLOCKS = 5_000; // safety cap: never page a runaway range

/** Resolve the current head block number (decimal). */
async function getHeadBlock({ url, chain }) {
  const hex = await alchemyRpc({ url, chain, method: 'eth_blockNumber', params: [] });
  return parseInt(hex, 16);
}

/**
 * Replay missed logs for a set of (address, topic0) subscriptions over the
 * block range (fromBlock, toBlock]. Calls `onLog(rawLog, sub)` for every log,
 * where `sub` is the matching descriptor from `subs`.
 *
 * @param {object} opts
 * @param {string} opts.url            full Alchemy https endpoint (incl. key)
 * @param {string} opts.chain          governor key ('base' | 'bsc')
 * @param {number} opts.fromBlock      last block already processed (exclusive)
 * @param {number} opts.toBlock        head block to backfill up to (inclusive)
 * @param {Array<{address:string, topic0:string, variant:string, factory:string}>} opts.subs
 * @param {(rawLog:object, sub:object)=>void} opts.onLog
 * @param {object} [opts.log]          optional logger
 * @returns {Promise<number>}          count of logs replayed
 */
async function backfillLogs({ url, chain, fromBlock, toBlock, subs, onLog, log }) {
  if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock)) return 0;
  let start = fromBlock + 1;
  if (start > toBlock) return 0;

  // Clamp a pathologically large gap (e.g. a multi-hour outage) so we never
  // hammer the CU budget replaying ancient blocks that are far past min-age.
  if (toBlock - start + 1 > MAX_BACKFILL_BLOCKS) {
    const clamped = toBlock - MAX_BACKFILL_BLOCKS + 1;
    if (log) log.warn('backfill range clamped', { chain, requestedFrom: start, clampedFrom: clamped, toBlock });
    start = clamped;
  }

  // Group subscriptions by topic0 so each getLogs page can pass all factory
  // addresses sharing a topic in one call (address array is allowed).
  const byTopic = new Map(); // topic0 -> { addresses:Set, subsByAddr:Map }
  for (const s of subs) {
    let g = byTopic.get(s.topic0);
    if (!g) { g = { addresses: new Set(), subsByAddr: new Map() }; byTopic.set(s.topic0, g); }
    g.addresses.add(s.address.toLowerCase());
    g.subsByAddr.set(s.address.toLowerCase(), s);
  }

  let replayed = 0;
  for (let lo = start; lo <= toBlock; lo += MAX_BLOCK_WINDOW) {
    const hi = Math.min(lo + MAX_BLOCK_WINDOW - 1, toBlock);
    const fromHex = '0x' + lo.toString(16);
    const toHex   = '0x' + hi.toString(16);

    for (const [topic0, g] of byTopic) {
      let logs;
      try {
        logs = await alchemyRpc({
          url, chain,
          method: 'eth_getLogs',
          params: [{
            fromBlock: fromHex,
            toBlock  : toHex,
            address  : [...g.addresses],
            topics   : [topic0],
          }],
        });
      } catch (err) {
        // Never throw out of backfill — a failed page just leaves a (small)
        // gap, which is strictly better than crashing the listener. Live
        // subscription has already resumed by the time we run.
        if (log) log.warn('backfill page failed', { chain, fromHex, toHex, error: err.message });
        continue;
      }
      if (!Array.isArray(logs)) continue;
      for (const rawLog of logs) {
        const addr = (rawLog.address || '').toLowerCase();
        const sub  = g.subsByAddr.get(addr);
        if (!sub) continue;
        try { onLog(rawLog, sub); replayed += 1; } catch (_) { /* per-log isolation */ }
      }
    }
  }

  if (log && replayed > 0) {
    log.info('backfill complete', { chain, fromBlock: start, toBlock, replayed });
  }
  return replayed;
}

module.exports = { backfillLogs, getHeadBlock, MAX_BLOCK_WINDOW, MAX_BACKFILL_BLOCKS };
