'use strict';

/**
 * heartbeat.js — liveness file writer for the Robinhood Chain scanner.
 * Mirrors base-scanner/src/heartbeat.js exactly.
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('../../shared/logger');

const log = createLogger('robinhood-heartbeat');
const TICK_MS = 30_000;

class Heartbeat {
  constructor({ filePath, chain, liveness }) {
    this.filePath = filePath;
    this.chain    = chain;
    this.liveness = liveness;
    this._timer   = null;
  }

  start() {
    this._tick();
    this._timer = setInterval(() => this._tick(), TICK_MS).unref();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  _tick() {
    try {
      const live = this.liveness ? this.liveness() : {};
      const payload = {
        chain    : this.chain,
        ts       : new Date().toISOString(),
        pid      : process.pid,
        ...live,
      };
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(payload));
    } catch (err) {
      log.warn('heartbeat write failed', { error: err.message });
    }
  }
}

module.exports = { Heartbeat };
