'use strict';

/**
 * storage.js — Local JSON state for the Hyperliquid scanner.
 *
 * Tracks one combined `seen` map keyed by a per-surface prefix:
 *   - `core:<tokenName>`          — HyperCore HIP-1 token (no pair address)
 *   - `evm:<pool>:<tokenAddress>` — HyperEVM new pool
 *
 * Atomic write (tmp + rename), in-memory cache flushed every FLUSH_INTERVAL_MS
 * and on every markSeen call. Periodic prune removes entries older than the
 * cooldown window so the file does not grow forever.
 *
 * Same single-file JSON pattern as base-scanner — Phase 0 brief says "No
 * Redis day one. Use local JSON file or SQLite."
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('../../shared/logger');

const log = createLogger('storage');

const FLUSH_INTERVAL_MS = 5_000;

class Storage {
  constructor({ filePath, cooldownHours }) {
    this.filePath   = filePath;
    this.cooldownMs = cooldownHours * 3_600_000;
    this.state      = { seen: {}, version: 1 };
    this.dirty      = false;
    this.flushTimer = null;
    this._loaded    = false;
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
          this.state.seen = parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {};
        }
        log.info('storage loaded', { seen: Object.keys(this.state.seen).length });
      } else {
        log.info('storage initialised (fresh file)');
      }
    } catch (err) {
      log.error('failed to load storage; starting fresh', { error: err.message });
      this.state = { seen: {}, version: 1 };
    }
    this._loaded   = true;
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
    this.state.seen[key] = Date.now();
    this.dirty = true;
    this._flushIfDirty();
  }

  // ─── Per-surface convenience helpers (string-prefixed keys) ──────────────
  hasSeenCore(tokenName) {
    return this.hasSeen(`core:${tokenName}`);
  }
  markSeenCore(tokenName) {
    this.markSeen(`core:${tokenName}`);
  }
  hasSeenEvm(pool, tokenAddress) {
    return this.hasSeen(`evm:${pool}:${tokenAddress}`);
  }
  markSeenEvm(pool, tokenAddress) {
    this.markSeen(`evm:${pool}:${tokenAddress}`);
  }

  stats() {
    return { seen: Object.keys(this.state.seen).length };
  }

  // ─── persistence ─────────────────────────────────────────────────────────
  _flushIfDirty() {
    if (!this._loaded || !this.dirty) return;
    try {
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
