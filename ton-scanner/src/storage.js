'use strict';

/**
 * storage.js — Local JSON state for the TON scanner.
 *
 * Three concerns kept in a single file (same single-file convention as the
 * other scanners — no Redis, no SQLite on the hot path):
 *
 *   1. `seen`          — per-pool dedupe map keyed by `<surface>:<poolAddr>`
 *                        with the value = first-seen-at timestamp (ms).
 *                        Used both for "already alerted on this" suppression
 *                        and to derive pair age (`now - firstSeenAt`).
 *   2. `stonfiPools`   — Set of all STON.fi pool addresses from the most recent
 *                        full snapshot. On boot we treat anything in this set
 *                        as "old" so we don't fire 43k alerts on startup.
 *   3. `dedustLastLt`  — The largest `lt` (logical time) seen on DeDust. New
 *                        pools have `lt > dedustLastLt`.
 *
 * Atomic write (tmp + rename), flushed every FLUSH_INTERVAL_MS and on every
 * mark*. Old `seen` entries are pruned past the cooldown window.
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
    this.state      = {
      seen          : {},     // key -> firstSeenAt ms
      stonfiPools   : {},     // poolAddr -> 1   (presence-only set)
      dedustLastLt  : '0',    // string (lt can exceed 2^53)
      version       : 1,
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
          if (parsed.seen        && typeof parsed.seen        === 'object') this.state.seen        = parsed.seen;
          if (parsed.stonfiPools && typeof parsed.stonfiPools === 'object') this.state.stonfiPools = parsed.stonfiPools;
          if (typeof parsed.dedustLastLt === 'string')                      this.state.dedustLastLt = parsed.dedustLastLt;
        }
        log.info('storage loaded', {
          seen        : Object.keys(this.state.seen).length,
          stonfiPools : Object.keys(this.state.stonfiPools).length,
          dedustLastLt: this.state.dedustLastLt,
        });
      } else {
        log.info('storage initialised (fresh file)');
      }
    } catch (err) {
      log.error('failed to load storage; starting fresh', { error: err.message });
      this.state = { seen: {}, stonfiPools: {}, dedustLastLt: '0', version: 1 };
    }
    this._loaded   = true;
    this.flushTimer = setInterval(() => this._flushIfDirty(), FLUSH_INTERVAL_MS).unref();
  }

  stop() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this._flushIfDirty();
  }

  // ─── seen (per-pool dedupe + age origin) ─────────────────────────────────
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

  /** Returns the original first-seen timestamp (ms), or null if not seen. */
  firstSeenAt(key) {
    const ts = this.state.seen[key];
    return Number.isFinite(ts) ? ts : null;
  }

  markSeen(key) {
    if (!this.state.seen[key]) {
      this.state.seen[key] = Date.now();
      this.dirty = true;
    }
  }

  // ─── STON.fi snapshot (full address set) ─────────────────────────────────
  hasStonfiPool(addr) {
    return Object.prototype.hasOwnProperty.call(this.state.stonfiPools, addr);
  }

  /** Wholesale replace the snapshot; returns the count of newly-added addrs. */
  diffStonfiPools(currentAddrs) {
    const next = {};
    let newCount = 0;
    const newOnes = [];
    for (const a of currentAddrs) {
      next[a] = 1;
      if (!this.state.stonfiPools[a]) {
        newCount += 1;
        newOnes.push(a);
      }
    }
    this.state.stonfiPools = next;
    this.dirty = true;
    return { newCount, newOnes };
  }

  /** On first ever boot, the snapshot is empty so we'd alert on every pool —
   *  instead seed it without emitting diffs. */
  seedStonfiPools(currentAddrs) {
    const next = {};
    for (const a of currentAddrs) next[a] = 1;
    this.state.stonfiPools = next;
    this.dirty = true;
  }

  // ─── DeDust lt cursor ────────────────────────────────────────────────────
  getDedustLastLt() {
    return this.state.dedustLastLt;
  }

  setDedustLastLt(lt) {
    // Compare as BigInt to handle values exceeding 2^53.
    try {
      if (BigInt(lt) > BigInt(this.state.dedustLastLt || '0')) {
        this.state.dedustLastLt = String(lt);
        this.dirty = true;
      }
    } catch {
      // Non-numeric lt — ignore, keep current.
    }
  }

  stats() {
    return {
      seen        : Object.keys(this.state.seen).length,
      stonfiPools : Object.keys(this.state.stonfiPools).length,
      dedustLastLt: this.state.dedustLastLt,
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
