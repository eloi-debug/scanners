'use strict';

/**
 * heartbeat.js — write the scanner's liveness timestamp to disk.
 * monitor.js reads <chain>-scanner/.heartbeat and flags any file whose mtime
 * is older than 90 seconds.
 */

const fs = require('fs');
const { createLogger } = require('../../shared/logger');

const log = createLogger('heartbeat');

class Heartbeat {
  constructor({ filePath, intervalMs = 30_000, chain = 'unknown', liveness = null }) {
    this.filePath   = filePath;
    this.intervalMs = intervalMs;
    this.chain      = chain;
    // Optional () => { connected, lastEventTs, lastConnectedTs } provider.
    // When supplied, those fields are written so monitor.js can detect a
    // "process alive but pipeline dead" state (B5/F3), not just process death.
    this.liveness   = typeof liveness === 'function' ? liveness : null;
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
      if (this.liveness) {
        try {
          const l = this.liveness() || {};
          payload.connected       = l.connected ?? null;
          payload.lastEventTs     = l.lastEventTs ?? null;
          payload.lastConnectedTs = l.lastConnectedTs ?? null;
        } catch (_) { /* liveness provider must never break the heartbeat */ }
      }
      fs.writeFileSync(this.filePath, JSON.stringify(payload));
    } catch (err) {
      log.warn('heartbeat write failed', { error: err.message });
    }
  }
}

module.exports = { Heartbeat };
