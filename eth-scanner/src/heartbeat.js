'use strict';

/**
 * heartbeat.js — write the scanner's liveness timestamp to disk AND log a
 * periodic activity summary.
 *
 * The liveness file (<root>/.heartbeat) is refreshed every intervalMs (30s)
 * with {ts, iso, chain, rssMb, pid} so an external monitor can flag staleness.
 *
 * Every summaryIntervalMs (5 min) we additionally log:
 *   "scanned N blocks, M pairs detected, X enriched, Y alerts"
 * pulled from the listener + pipeline stat counters.
 */

const fs = require('fs');
const { createLogger } = require('./lib/logger');

const log = createLogger('heartbeat');

class Heartbeat {
  constructor({ filePath, chain = 'ethereum', intervalMs = 30_000, summaryIntervalMs = 5 * 60_000, listener = null, pipeline = null, etherscan = null }) {
    this.filePath          = filePath;
    this.chain             = chain;
    this.intervalMs        = intervalMs;
    this.summaryIntervalMs = summaryIntervalMs;
    this.listener          = listener;
    this.pipeline          = pipeline;
    this.etherscan         = etherscan;
    this.timer             = null;
    this.summaryTimer      = null;
  }

  start() {
    this._tick();
    this.timer = setInterval(() => this._tick(), this.intervalMs).unref();
    this.summaryTimer = setInterval(() => this._summary(), this.summaryIntervalMs).unref();
    log.info('heartbeat started', { filePath: this.filePath, intervalMs: this.intervalMs });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.summaryTimer) clearInterval(this.summaryTimer);
    this.timer = null;
    this.summaryTimer = null;
  }

  _tick() {
    try {
      const mem = process.memoryUsage();
      const payload = {
        ts    : Date.now(),
        iso   : new Date().toISOString(),
        chain : this.chain,
        rssMb : Math.round((mem.rss / 1024 / 1024) * 10) / 10,
        pid   : process.pid,
      };
      fs.writeFileSync(this.filePath, JSON.stringify(payload));
    } catch (err) {
      log.warn('heartbeat write failed', { error: err.message });
    }
  }

  _summary() {
    const ls = this.listener ? this.listener.stats() : { blocksScanned: 0, pairsDetected: 0 };
    const ps = this.pipeline ? this.pipeline.stats() : { enriched: 0, alerts: 0, firehose: 0, dexQueue: { queueDepth: 0, totalSuccess: 0, totalDropped: 0 } };
    const es = this.etherscan ? this.etherscan.stats() : { cacheHits: 0, callsTotal: 0 };
    const dq = ps.dexQueue || { queueDepth: 0, totalSuccess: 0, totalDropped: 0 };
    const mem = process.memoryUsage();
    log.info(
      `scanned ${ls.blocksScanned} blocks, ${ls.pairsDetected} pairs detected, ${ps.enriched} enriched, ${ps.firehose} firehose, ${ps.alerts} alerts | ` +
      `dex_queue_depth=${dq.queueDepth} dex_success_total=${dq.totalSuccess} dex_dropped_total=${dq.totalDropped} ` +
      `etherscan_cache_hits=${es.cacheHits} etherscan_calls_total=${es.callsTotal}`,
      {
        blocksScanned        : ls.blocksScanned,
        pairsDetected        : ls.pairsDetected,
        enriched             : ps.enriched,
        firehose             : ps.firehose,
        alerts               : ps.alerts,
        dex_queue_depth      : dq.queueDepth,
        dex_success_total    : dq.totalSuccess,
        dex_dropped_total    : dq.totalDropped,
        etherscan_cache_hits : es.cacheHits,
        etherscan_calls_total: es.callsTotal,
        rssMb                : Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      },
    );
  }
}

module.exports = { Heartbeat };
