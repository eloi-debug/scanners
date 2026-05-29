'use strict';

/**
 * heartbeat.js — Write the scanner's liveness timestamp to disk every interval.
 * monitor.js reads <chain>-scanner/.heartbeat and flags any file whose mtime
 * is older than 90 seconds.
 */

const fs = require('fs');
const { createLogger } = require('../../shared/logger');

const log = createLogger('heartbeat');

class Heartbeat {
  constructor({ filePath, intervalMs = 30_000, chain = 'unknown' }) {
    this.filePath   = filePath;
    this.intervalMs = intervalMs;
    this.chain      = chain;
    this.timer      = null;
  }

  start() {
    this._tick();
    this.timer = setInterval(() => this._tick(), this.intervalMs).unref();
    log.info('heartbeat started', { filePath: this.filePath, intervalMs: this.intervalMs });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
}

module.exports = { Heartbeat };
