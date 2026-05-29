'use strict';

/**
 * storage.js — Local JSON state for the Tron scanner.
 *
 * Three concerns kept in a single JSON file (no Redis, no SQLite — matches
 * the convention used by every other chain scanner in this monorepo):
 *
 *   1. `seen`              — per-token dedupe map keyed by
 *                            `tron:<tokenAddress>` with value = first-alert
 *                            timestamp ms. Used so a flapping watchlist
 *                            sweep can't re-alert on the same graduation.
 *   2. `watchlist`         — { tokenAddr: { creator, createdAt, txId } }
 *                            populated from TokenCreate events. Entries
 *                            older than `watchlistTtlMs` are auto-pruned.
 *   3. `lastEventTimestamp`— largest `block_timestamp` (ms) we've processed
 *                            from the SunPump event stream. Cursor for the
 *                            next poll. On first boot this seeds to "now"
 *                            so we don't replay the full event history.
 *
 * Atomic write (tmp + rename), flushed every FLUSH_INTERVAL_MS and on stop().
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('../../shared/logger');

const log = createLogger('storage');

const FLUSH_INTERVAL_MS = 5_000;

class Storage {
  constructor({ filePath, cooldownHours, watchlistTtlMs }) {
    this.filePath       = filePath;
    this.cooldownMs     = cooldownHours * 3_600_000;
    this.watchlistTtlMs = watchlistTtlMs;
    this.state          = {
      seen               : {},      // tokenAddr -> firstAlertedAt ms
      watchlist          : {},      // tokenAddr -> { creator, createdAt, txId }
      lastEventTimestamp : 0,       // ms cursor for SunPump events
      version            : 1,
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
          if (parsed.seen      && typeof parsed.seen      === 'object') this.state.seen      = parsed.seen;
          if (parsed.watchlist && typeof parsed.watchlist === 'object') this.state.watchlist = parsed.watchlist;
          if (Number.isFinite(parsed.lastEventTimestamp))               this.state.lastEventTimestamp = parsed.lastEventTimestamp;
        }
        log.info('storage loaded', {
          seen      : Object.keys(this.state.seen).length,
          watchlist : Object.keys(this.state.watchlist).length,
          lastEventTimestamp: this.state.lastEventTimestamp,
        });
      } else {
        log.info('storage initialised (fresh file); seeding cursor to now');
        this.state.lastEventTimestamp = Date.now();
        this.dirty = true;
      }
    } catch (err) {
      log.error('failed to load storage; starting fresh', { error: err.message });
      this.state = {
        seen: {}, watchlist: {}, lastEventTimestamp: Date.now(), version: 1,
      };
      this.dirty = true;
    }
    this._loaded   = true;
    this.flushTimer = setInterval(() => this._flushIfDirty(), FLUSH_INTERVAL_MS).unref();
  }

  stop() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this._flushIfDirty();
  }

  // ─── seen (per-token dedupe) ─────────────────────────────────────────────
  hasSeen(tokenAddr) {
    const ts = this.state.seen[tokenAddr];
    if (!ts) return false;
    if (Date.now() - ts > this.cooldownMs) {
      delete this.state.seen[tokenAddr];
      this.dirty = true;
      return false;
    }
    return true;
  }

  markSeen(tokenAddr) {
    if (!this.state.seen[tokenAddr]) {
      this.state.seen[tokenAddr] = Date.now();
      this.dirty = true;
    }
  }

  // ─── watchlist (TokenCreate → potential graduation) ──────────────────────
  addToWatchlist(tokenAddr, { creator, createdAt, txId }) {
    if (!tokenAddr) return;
    if (this.state.watchlist[tokenAddr]) return;   // first-write wins
    this.state.watchlist[tokenAddr] = {
      creator   : creator || null,
      createdAt : Number.isFinite(createdAt) ? createdAt : Date.now(),
      txId      : txId || null,
    };
    this.dirty = true;
  }

  getWatchlistEntry(tokenAddr) {
    return this.state.watchlist[tokenAddr] || null;
  }

  /** Removes the entry from the watchlist (e.g. after graduation alerted). */
  removeFromWatchlist(tokenAddr) {
    if (this.state.watchlist[tokenAddr]) {
      delete this.state.watchlist[tokenAddr];
      this.dirty = true;
    }
  }

  /** Returns an array snapshot of the current watchlist (after pruning). */
  watchlistEntries() {
    this._pruneWatchlist();
    const out = [];
    for (const [addr, info] of Object.entries(this.state.watchlist)) {
      out.push({ tokenAddr: addr, ...info });
    }
    return out;
  }

  _pruneWatchlist() {
    const cutoff = Date.now() - this.watchlistTtlMs;
    for (const [addr, info] of Object.entries(this.state.watchlist)) {
      if (!Number.isFinite(info.createdAt) || info.createdAt < cutoff) {
        delete this.state.watchlist[addr];
        this.dirty = true;
      }
    }
  }

  // ─── SunPump event cursor ────────────────────────────────────────────────
  getLastEventTimestamp() {
    return this.state.lastEventTimestamp;
  }

  setLastEventTimestamp(tsMs) {
    if (!Number.isFinite(tsMs)) return;
    if (tsMs > this.state.lastEventTimestamp) {
      this.state.lastEventTimestamp = tsMs;
      this.dirty = true;
    }
  }

  stats() {
    return {
      seen      : Object.keys(this.state.seen).length,
      watchlist : Object.keys(this.state.watchlist).length,
      lastEventTimestamp: this.state.lastEventTimestamp,
    };
  }

  // ─── persistence ─────────────────────────────────────────────────────────
  _flushIfDirty() {
    if (!this._loaded || !this.dirty) return;
    try {
      // Prune expired entries before writing — keeps the file small.
      const seenCutoff = Date.now() - this.cooldownMs;
      for (const k of Object.keys(this.state.seen)) {
        if (this.state.seen[k] < seenCutoff) delete this.state.seen[k];
      }
      this._pruneWatchlist();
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
