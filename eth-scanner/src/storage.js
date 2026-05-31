'use strict';

/**
 * storage.js — Local JSON state for the Ethereum scanner.
 *
 * Single JSON file (data/seen.json), atomic write (tmp + rename), in-memory
 * cache flushed every FLUSH_INTERVAL_MS and on every markSeen. Federated,
 * process-independent — no Redis, no shared state.
 *
 * Tracks:
 *   1. lastScannedBlockV2 / lastScannedBlockV3 — per-factory poll cursors so we
 *      resume exactly where we left off after a restart (idempotency).
 *   2. seen     — pair keys we have already alerted on (dedupe) → timestamp.
 *   3. pending  — borderline pairs being watched for liquidity additions.
 *
 * Periodic prune removes seen entries older than the cooldown window so the
 * file does not grow forever.
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('./lib/logger');

const log = createLogger('storage');

const FLUSH_INTERVAL_MS = 5_000;

class Storage {
  constructor({ filePath, cooldownHours }) {
    this.filePath   = filePath;
    this.cooldownMs = cooldownHours * 3_600_000;
    this.state      = {
      version            : 1,
      lastScannedBlockV2 : 0,
      lastScannedBlockV3 : 0,
      seen               : {},
      pending            : {},
    };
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
          this.state.lastScannedBlockV2 = Number.isFinite(parsed.lastScannedBlockV2) ? parsed.lastScannedBlockV2 : 0;
          this.state.lastScannedBlockV3 = Number.isFinite(parsed.lastScannedBlockV3) ? parsed.lastScannedBlockV3 : 0;
          this.state.seen    = parsed.seen    && typeof parsed.seen    === 'object' ? parsed.seen    : {};
          this.state.pending = parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {};
        }
        log.info('storage loaded', {
          lastScannedBlockV2: this.state.lastScannedBlockV2,
          lastScannedBlockV3: this.state.lastScannedBlockV3,
          seen   : Object.keys(this.state.seen).length,
          pending: Object.keys(this.state.pending).length,
        });
      } else {
        log.info('storage initialised (fresh file)');
      }
    } catch (err) {
      log.error('failed to load storage; starting fresh', { error: err.message });
      this.state = { version: 1, lastScannedBlockV2: 0, lastScannedBlockV3: 0, seen: {}, pending: {} };
    }
    this._loaded = true;
    this.flushTimer = setInterval(() => this._flushIfDirty(), FLUSH_INTERVAL_MS).unref();
  }

  stop() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this._flushIfDirty();
  }

  // ─── Block cursors ─────────────────────────────────────────────────────────
  getLastScannedBlock(variant) {
    return variant === 'uniswap-v3'
      ? this.state.lastScannedBlockV3
      : this.state.lastScannedBlockV2;
  }

  setLastScannedBlock(variant, block) {
    if (variant === 'uniswap-v3') this.state.lastScannedBlockV3 = block;
    else                          this.state.lastScannedBlockV2 = block;
    this.dirty = true;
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

  // ─── pending (liquidity watchlist) ─────────────────────────────────────────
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

  stats() {
    return {
      lastScannedBlockV2: this.state.lastScannedBlockV2,
      lastScannedBlockV3: this.state.lastScannedBlockV3,
      seen   : Object.keys(this.state.seen).length,
      pending: Object.keys(this.state.pending).length,
    };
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
