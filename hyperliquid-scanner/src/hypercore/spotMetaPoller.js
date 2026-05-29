'use strict';

/**
 * hypercore/spotMetaPoller.js — poll `POST /info {type:"spotMeta"}` every 60s
 * and diff the universe against the previous snapshot to surface brand-new
 * HIP-1 spot pairs.
 *
 * The endpoint shape (verified 2026-05-31):
 *   {
 *     tokens   : [{ name, szDecimals, weiDecimals, index, tokenId,
 *                   isCanonical, evmContract: {address, evm_extra_wei_decimals},
 *                   ... }, ...],
 *     universe : [{ tokens: [baseIdx, quoteIdx], name, index, isCanonical }, ...]
 *   }
 *
 *   - tokens[].index   → universe[].tokens[]   (base, quote)
 *   - universe[].name  → e.g. "PURR/USDC" or "@N" (synthetic name for non-canonical)
 *
 * Diff strategy:
 *   - First snapshot is treated as "warm-up": no `new` events are emitted; we
 *     just record what existed at boot.
 *   - On every subsequent poll, any pair index we have NOT seen before
 *     produces a `pair` event with the resolved base/quote token records.
 *   - Token additions without a corresponding new pair are emitted as `token`
 *     events for completeness (rare, since new tokens always come with a pair).
 *
 * Cost: 1 HTTP POST every 60s. No Alchemy CU consumed. No paid API.
 */

const EventEmitter = require('events');
const { createLogger } = require('../../../shared/logger');

class SpotMetaPoller extends EventEmitter {
  constructor({ httpUrl, intervalMs, timeoutMs = 10_000 }) {
    super();
    this.httpUrl    = httpUrl;
    this.intervalMs = intervalMs;
    this.timeoutMs  = timeoutMs;
    this.log        = createLogger('hc-spotmeta');

    this.timer       = null;
    this.stopRequested = false;
    this.seenPairs   = new Set();    // pair index numbers
    this.seenTokens  = new Set();    // token index numbers
    this.lastFetchOk = 0;
    this.warmedUp    = false;
  }

  async start() {
    // Run an initial fetch immediately to warm the seen-set, then schedule.
    await this._tickSafe();
    this.timer = setInterval(() => this._tickSafe(), this.intervalMs);
    // Do NOT .unref() — this is one of the few timers that should keep the
    // process alive on its own.
  }

  stop() {
    this.stopRequested = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ─── Fetch ───────────────────────────────────────────────────────────────
  static async fetchSpotMeta(httpUrl, timeoutMs = 10_000) {
    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(httpUrl, {
        method : 'POST',
        headers: { 'content-type': 'application/json' },
        body   : JSON.stringify({ type: 'spotMeta' }),
        signal : ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async _tickSafe() {
    if (this.stopRequested) return;
    try {
      const meta = await SpotMetaPoller.fetchSpotMeta(this.httpUrl, this.timeoutMs);
      this._handleSnapshot(meta);
      this.lastFetchOk = Date.now();
    } catch (err) {
      this.log.warn('spotMeta fetch failed', { error: err.message });
    }
  }

  _handleSnapshot(meta) {
    if (!meta || !Array.isArray(meta.tokens) || !Array.isArray(meta.universe)) {
      this.log.warn('spotMeta payload missing tokens/universe');
      return;
    }
    const tokens   = meta.tokens;
    const universe = meta.universe;

    // Build an index → token record map.
    const tokenByIdx = new Map();
    for (const t of tokens) {
      if (Number.isInteger(t.index)) tokenByIdx.set(t.index, t);
    }

    if (!this.warmedUp) {
      // First snapshot — record everything as already seen.
      for (const t of tokens)   if (Number.isInteger(t.index)) this.seenTokens.add(t.index);
      for (const p of universe) if (Number.isInteger(p.index)) this.seenPairs.add(p.index);
      this.warmedUp = true;
      this.log.info('warm-up snapshot recorded', {
        tokens: this.seenTokens.size, pairs: this.seenPairs.size,
      });
      return;
    }

    // Token diff
    let newTokens = 0;
    for (const t of tokens) {
      if (!Number.isInteger(t.index)) continue;
      if (this.seenTokens.has(t.index)) continue;
      this.seenTokens.add(t.index);
      newTokens += 1;
      this.emit('token', { token: t, snapshotAt: Date.now() });
    }

    // Pair diff (the high-value signal)
    let newPairs = 0;
    for (const p of universe) {
      if (!Number.isInteger(p.index)) continue;
      if (this.seenPairs.has(p.index)) continue;
      this.seenPairs.add(p.index);

      const [baseIdx, quoteIdx] = Array.isArray(p.tokens) ? p.tokens : [null, null];
      const base  = tokenByIdx.get(baseIdx)  || null;
      const quote = tokenByIdx.get(quoteIdx) || null;

      newPairs += 1;
      this.emit('pair', {
        pair       : p,                    // { tokens, name, index, isCanonical }
        baseToken  : base,
        quoteToken : quote,
        pairName   : p.name,
        snapshotAt : Date.now(),
      });
    }

    if (newTokens > 0 || newPairs > 0) {
      this.log.info('spotMeta diff', { newTokens, newPairs });
    }
  }

  snapshot() {
    return {
      pairs    : this.seenPairs.size,
      tokens   : this.seenTokens.size,
      lastOkMs : this.lastFetchOk,
      warmedUp : this.warmedUp,
    };
  }
}

module.exports = { SpotMetaPoller };
