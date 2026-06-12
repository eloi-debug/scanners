'use strict';

/**
 * storage.js — Local JSON state for the Base scanner.
 *
 * Tracks two things:
 *   1. `seen`     — pools we have already evaluated (token+pair → timestamp)
 *   2. `pending`  — pools we are waiting to evaluate after the 90s delay
 *
 * Storage uses a single JSON file, atomic write (tmp + rename), with an
 * in-memory cache that is flushed every `FLUSH_INTERVAL_MS` (and on stop()).
 * Writes are debounced off the hot path — markSeen only sets a dirty flag.
 * Periodic prune removes entries older than the cooldown window so the file
 * does not grow forever.
 *
 * Why JSON, not SQLite? Phase 0 brief: "No Redis day one. Use local JSON file
 * or SQLite." JSON is the lighter option for the volumes we expect (a few
 * thousand pool events per day). Migrating to SQLite is a Phase 2 concern.
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('../../shared/logger');

const log = createLogger('storage');

const FLUSH_INTERVAL_MS = 5_000;

class Storage {
  constructor({ filePath, cooldownHours }) {
    this.filePath      = filePath;
    this.cooldownMs    = cooldownHours * 3_600_000;
    this.state         = { seen: {}, pending: {}, version: 1 };
    this.dirty         = false;
    this.flushTimer    = null;
    this._loaded       = false;
  }

  load() {
    try {
      if (!fs.existsSync(path.dirname(this.filePath))) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      }
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.state.seen    = parsed.seen    && typeof parsed.seen === 'object'    ? parsed.seen    : {};
          this.state.pending = parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {};
        }
        log.info('storage loaded', {
          seen   : Object.keys(this.state.seen).length,
          pending: Object.keys(this.state.pending).length,
        });
      } else {
        log.info('storage initialised (fresh file)');
      }
    } catch (err) {
      log.error('failed to load storage; starting fresh', { error: err.message });
      this.state = { seen: {}, pending: {}, version: 1 };
    }
    this._loaded = true;
    this.flushTimer = setInterval(() => this._flushIfDirty(), FLUSH_INTERVAL_MS).unref();
  }

  stop() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this._flushIfDirty();
  }

  // ─── seen ────────────────────────────────────────────────────────────────
  hasSeen(key) {
    const ts = this.state.seen[key];
    if (!ts) return false;
    if (Date.now() - ts > this.cooldownMs) {
      delete this.state.seen[key];
      this.dirty = true;
      return false;
    }
    return true;
  }

  markSeen(key) {
    // Hot path: only mark dirty. Persistence is debounced — the
    // FLUSH_INTERVAL_MS timer (and stop()) write to disk. Previously this
    // did a synchronous writeFileSync on every event, blocking the listener
    // under PoolCreated bursts.
    this.state.seen[key] = Date.now();
    this.dirty = true;
  }

  // ─── pending ─────────────────────────────────────────────────────────────
  /**
   * Record a pool that should be evaluated later. Idempotent on key.
   * @param {string} key
   * @param {object} payload — arbitrary serialisable data we'll need at eval time
   */
  addPending(key, payload) {
    if (this.state.pending[key]) return false;
    this.state.pending[key] = { ...payload, addedAt: Date.now() };
    this.dirty = true;
    return true;
  }

  removePending(key) {
    if (!this.state.pending[key]) return null;
    const payload = this.state.pending[key];
    delete this.state.pending[key];
    this.dirty = true;
    return payload;
  }

  /**
   * Return all pending entries whose `addedAt + delayMs <= now`.
   */
  duePending(delayMs) {
    const out = [];
    const now = Date.now();
    for (const key of Object.keys(this.state.pending)) {
      const p = this.state.pending[key];
      if (now - p.addedAt >= delayMs) out.push([key, p]);
    }
    return out;
  }

  // Snapshot for diagnostics
  stats() {
    return {
      seen   : Object.keys(this.state.seen).length,
      pending: Object.keys(this.state.pending).length,
    };
  }

  // ─── persistence ─────────────────────────────────────────────────────────
  _flushIfDirty() {
    if (!this._loaded || !this.dirty) return;
    try {
      // Prune expired seen entries opportunistically.
      const cutoff = Date.now() - this.cooldownMs;
      for (const k of Object.keys(this.state.seen)) {
        if (this.state.seen[k] < cutoff) delete this.state.seen[k];
      }
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch (err) {
      log.warn('flush failed', { error: err.message });
    }
  }
}

module.exports = { Storage };
