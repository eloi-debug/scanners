'use strict';

/**
 * storage.js — seen-pool store for the Robinhood Chain scanner.
 * Identical logic to base-scanner/src/storage.js — just re-exported
 * from the shared module if available, else re-implemented here for
 * independence.
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('../../shared/logger');

const log = createLogger('robinhood-storage');

class Storage {
  constructor({ filePath, cooldownHours = 24 }) {
    this.filePath     = filePath;
    this.cooldownMs   = cooldownHours * 3600 * 1000;
    this.seen         = new Map(); // seenKey → timestamp
    this._saveTimer   = null;
  }

  load() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(this.filePath)) { log.info('no seen.json yet — starting fresh'); return; }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const obj = JSON.parse(raw);
      for (const [k, v] of Object.entries(obj)) this.seen.set(k, v);
      log.info('loaded seen.json', { entries: this.seen.size });
    } catch (err) {
      log.warn('could not load seen.json', { error: err.message });
    }
  }

  hasSeen(key) {
    const ts = this.seen.get(key);
    if (ts == null) return false;
    if (Date.now() - ts < this.cooldownMs) return true;
    this.seen.delete(key);
    return false;
  }

  markSeen(key) {
    this.seen.set(key, Date.now());
    this._scheduleSave();
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flush();
    }, 5_000).unref();
  }

  _flush() {
    try {
      const obj = {};
      const cutoff = Date.now() - this.cooldownMs;
      for (const [k, v] of this.seen) {
        if (v >= cutoff) obj[k] = v;
      }
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(obj, null, 2));
    } catch (err) {
      log.warn('could not flush seen.json', { error: err.message });
    }
  }

  stop() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this._flush();
  }
}

module.exports = { Storage };
