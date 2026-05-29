'use strict';

/**
 * hypercore/tokenWatcher.js — per-pair 5-minute trade aggregator + L2 depth
 * snapshot for a newly-detected HIP-1 spot pair.
 *
 * Responsibilities
 * ────────────────
 *   1. When `watch(pairName, meta)` is called, subscribe to `trades` and
 *      `l2Book` for that coin via the shared HyperCoreWs instance.
 *   2. Aggregate every incoming trade into a rolling 5-min window. Track:
 *        - count            (txns in last 5 min)
 *        - volumeQuoteUsd   (sum px*sz priced in USD using priceBridge or
 *                            stables, depending on the quote token)
 *   3. Keep the most recent l2Book snapshot. Compute order-book depth within
 *      ±2% of mid (sum of size × px for levels in that band, both sides),
 *      USD-valued via the same quote logic.
 *   4. After `evaluateAfterMs` ms (default 5 min), emit a `ready` event with
 *      the aggregated metrics; the pipeline runs its filters.
 *   5. Stop tracking after the evaluation (one-shot per pair). Subscriptions
 *      are released so we don't carry hundreds of dead per-pair feeds.
 *
 * Memory: trades older than the 5-min window are pruned on every insert, so a
 * pair with a wild trade-burst still costs O(burst) memory inside the window.
 *
 * NB — Hyperliquid HIP-1 quote tokens are typically USDC (token index 0,
 * always $1) for canonical pairs; some non-canonical pairs may use HYPE as
 * quote. The USD-pricing function below handles both via priceBridge.
 */

const EventEmitter = require('events');
const { createLogger } = require('../../../shared/logger');
const priceBridge = require('../priceBridge');

const FIVE_MIN_MS = 5 * 60_000;
const DEPTH_BAND  = 0.02; // ±2% of mid for order-book depth aggregation

class TokenWatcher extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.ws                 - HyperCoreWs instance (already started)
   * @param {number} [opts.evaluateAfterMs]  - emit `ready` after this many ms (default 5m)
   * @param {number} [opts.windowMs]         - rolling trade window (default 5m)
   * @param {object} [opts.log]
   */
  constructor({ ws, evaluateAfterMs = FIVE_MIN_MS, windowMs = FIVE_MIN_MS, log }) {
    super();
    this.ws              = ws;
    this.evaluateAfterMs = evaluateAfterMs;
    this.windowMs        = windowMs;
    this.log             = log || createLogger('hc-watcher');

    // pairName → state
    //   state = { meta, startedAt, trades: [{ts, pxUsd, szBase, quoteIsUsd, ...}],
    //             lastBook, timer }
    this.watching = new Map();

    this._onTrade  = this._onTrade.bind(this);
    this._onL2Book = this._onL2Book.bind(this);

    this.ws.on('trade',  this._onTrade);
    this.ws.on('l2Book', this._onL2Book);
  }

  stop() {
    this.ws.off('trade',  this._onTrade);
    this.ws.off('l2Book', this._onL2Book);
    for (const [pairName, st] of this.watching) {
      if (st.timer) clearTimeout(st.timer);
      this.ws.unsubscribeCoin(pairName);
    }
    this.watching.clear();
  }

  /**
   * Begin watching a brand-new HIP-1 pair.
   *
   * @param {string} pairName     Coin / pair identifier as used by HL (`@N` or `SYM/USDC`)
   * @param {object} meta         Pair metadata for the eventual `ready` payload:
   *                              { pair, baseToken, quoteToken, snapshotAt, ... }
   */
  watch(pairName, meta) {
    if (!pairName) return false;
    if (this.watching.has(pairName)) return false;

    const quoteName = meta?.quoteToken?.name || 'USDC';
    const state = {
      pairName,
      meta,
      quoteName,
      quoteIsUsd : quoteName === 'USDC',
      quoteIsHype: quoteName === 'HYPE',
      startedAt  : Date.now(),
      trades     : [],          // [{ts, pxUsd, szBase, quoteUsdValue}]
      lastBook   : null,        // { ts, bids:[[px,sz],...], asks:[[px,sz],...] }
      timer      : null,
    };

    this.watching.set(pairName, state);
    this.ws.subscribeTrades(pairName);
    this.ws.subscribeL2Book(pairName);

    state.timer = setTimeout(() => this._evaluate(pairName), this.evaluateAfterMs);
    // No .unref() — we want the process alive until at least one in-flight
    // pair has been evaluated. Once evaluated, the timer clears itself.

    this.log.info('watching pair', { pairName, quote: quoteName, evaluateAfterMs: this.evaluateAfterMs });
    return true;
  }

  // ─── Trade handler ───────────────────────────────────────────────────────
  _onTrade(trade) {
    // Hyperliquid trade record: { coin, side, px, sz, time, ... }
    const pairName = trade && trade.coin;
    if (!pairName) return;
    const st = this.watching.get(pairName);
    if (!st) return;

    const px = parseFloat(trade.px);
    const sz = parseFloat(trade.sz);
    if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) return;
    const ts = Number.isFinite(trade.time) ? Number(trade.time) : Date.now();

    // Quote-token value of this trade (px is in quote units; sz in base units).
    const quoteValue = px * sz;
    const usdValue   = this._quoteToUsd(st, quoteValue);

    st.trades.push({ ts, px, sz, quoteValue, usdValue });
    this._pruneOld(st);
  }

  _onL2Book(book) {
    const pairName = book && book.coin;
    if (!pairName) return;
    const st = this.watching.get(pairName);
    if (!st) return;

    // book.levels = [bids, asks]; each side is [{px, sz, n}, ...]
    if (!Array.isArray(book.levels) || book.levels.length < 2) return;
    st.lastBook = {
      ts   : Number.isFinite(book.time) ? Number(book.time) : Date.now(),
      bids : book.levels[0] || [],
      asks : book.levels[1] || [],
    };
  }

  // ─── Aggregation ─────────────────────────────────────────────────────────
  _pruneOld(st) {
    const cutoff = Date.now() - this.windowMs;
    while (st.trades.length && st.trades[0].ts < cutoff) st.trades.shift();
  }

  _quoteToUsd(st, quoteValue) {
    if (st.quoteIsUsd) return quoteValue;
    if (st.quoteIsHype) {
      const px = priceBridge.getHypePriceUsd();
      if (Number.isFinite(px) && px > 0) return quoteValue * px;
      return null;
    }
    // Unknown quote token — return null (consumer will flag).
    return null;
  }

  /**
   * Compute order-book bid+ask depth within ±DEPTH_BAND of mid, USD-valued.
   * If `lastBook` is absent or mid is null, returns null.
   */
  _depthWithinBand(st) {
    const book = st.lastBook;
    if (!book) return null;
    const mid = this.ws.getMid(st.pairName);
    if (!Number.isFinite(mid) || mid <= 0) return null;

    const lo = mid * (1 - DEPTH_BAND);
    const hi = mid * (1 + DEPTH_BAND);

    let depthQuote = 0;
    for (const lvl of book.bids) {
      const px = parseFloat(lvl.px);
      const sz = parseFloat(lvl.sz);
      if (!Number.isFinite(px) || !Number.isFinite(sz)) continue;
      if (px >= lo) depthQuote += px * sz;
    }
    for (const lvl of book.asks) {
      const px = parseFloat(lvl.px);
      const sz = parseFloat(lvl.sz);
      if (!Number.isFinite(px) || !Number.isFinite(sz)) continue;
      if (px <= hi) depthQuote += px * sz;
    }

    return this._quoteToUsd(st, depthQuote);
  }

  /**
   * Take a metrics snapshot WITHOUT removing the pair from the watch list.
   * Used by the smoke test; the production flow calls _evaluate() which
   * also unsubscribes and emits.
   */
  snapshotMetrics(pairName) {
    const st = this.watching.get(pairName);
    if (!st) return null;
    this._pruneOld(st);
    return this._buildMetrics(st);
  }

  _buildMetrics(st) {
    const trades = st.trades;

    // Volume — sum of USD-valued trades. If quote couldn't be priced (e.g.
    // HYPE quote before priceBridge warmed up), individual usdValue is null;
    // we still count tx count but volume falls back to quote-denominated.
    let volume5mUsd        = 0;
    let volume5mQuoteOnly  = 0;
    let usdMissingCount    = 0;
    for (const t of trades) {
      if (Number.isFinite(t.usdValue) && t.usdValue >= 0) volume5mUsd += t.usdValue;
      else usdMissingCount += 1;
      volume5mQuoteOnly += t.quoteValue;
    }
    const txns5m       = trades.length;
    const mid          = this.ws.getMid(st.pairName);
    const depthUsd     = this._depthWithinBand(st);

    return {
      pairName        : st.pairName,
      quoteName       : st.quoteName,
      startedAt       : st.startedAt,
      windowMs        : this.windowMs,
      txns5m,
      volume5mUsd     : usdMissingCount === txns5m && txns5m > 0 ? null : volume5mUsd,
      volume5mQuoteOnly,
      usdMissingCount,
      midPrice        : Number.isFinite(mid) ? mid : null,
      orderBookDepthUsd: depthUsd,
      bookLevels      : st.lastBook ? {
        bids: st.lastBook.bids.length,
        asks: st.lastBook.asks.length,
      } : null,
    };
  }

  _evaluate(pairName) {
    const st = this.watching.get(pairName);
    if (!st) return;
    this._pruneOld(st);

    const metrics = this._buildMetrics(st);
    this.log.info('evaluation ready', {
      pairName, txns: metrics.txns5m,
      vol: metrics.volume5mUsd, depth: metrics.orderBookDepthUsd,
    });

    // Unsubscribe + remove from watch list before emitting so a handler
    // can re-subscribe (e.g. for long-term tracking) without colliding.
    this.ws.unsubscribeCoin(pairName);
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    this.watching.delete(pairName);

    this.emit('ready', {
      pairName,
      meta    : st.meta,
      metrics,
    });
  }

  watchingCount() {
    return this.watching.size;
  }
}

module.exports = { TokenWatcher, FIVE_MIN_MS, DEPTH_BAND };
