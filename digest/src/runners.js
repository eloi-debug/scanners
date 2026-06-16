'use strict';

/**
 * runners.js — hourly-runners data layer.
 *
 * For every Solana alert fired in the last HOURLY_RUNNERS_LOOKBACK_H hours
 * we ask three questions:
 *
 *   1. % from alert price        — naive return since we alerted on it
 *   2. % from 24h-open           — DexScreener's priceChange.h24, the same
 *                                  number trending lists use
 *   3. ATH multiple since alert  — peak price recorded by the tracker in
 *                                  token_snapshots since the alert fired,
 *                                  divided by alert price
 *
 * A token "qualifies as a runner" when its ATH multiple ≥ THRESHOLD_X
 * (default 2.0 = +100%). Threshold lives on metric (3) on purpose: that's
 * the one that surfaces tokens you would have been able to take profit on
 * even if they've since retraced. Eloi specifically said "I miss good
 * daily runners" — (3) catches those, (1) and (2) hide them.
 *
 * Why ATH-since-alert is cheap: the existing `tracker` service runs
 * hourly and writes one row into `token_snapshots` per alert it can
 * still resolve on DexScreener. So ATH = MAX(price_usd) over the
 * snapshots for that alert. No new API calls required beyond fetching
 * the live current price.
 *
 * This module is pure-ish: it reads from the DB, fetches current pair
 * data via dexscreener.fetchPair(), and returns plain objects. No
 * Telegram, no formatting, no scheduling — those live elsewhere so this
 * module is trivial to unit-test.
 */

const { fetchPair } = require('./dexscreener');

// ─── Tunables (env-overridable) ─────────────────────────────────────────────

const DEFAULT_THRESHOLD_X = 2.0;   // ≥2x ATH-since-alert ⇒ runner
const DEFAULT_LOOKBACK_H  = 24;    // how far back to scan the alerts table

function getThresholdX() {
  const n = Number(process.env.HOURLY_RUNNERS_THRESHOLD_X);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_THRESHOLD_X;
}

function getLookbackH() {
  const n = Number(process.env.HOURLY_RUNNERS_LOOKBACK_H);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LOOKBACK_H;
}

// ─── Pure DB helpers ────────────────────────────────────────────────────────

/**
 * Return Solana alerts fired in the last `lookbackHours` hours, joined
 * with their ATH price recorded in token_snapshots since alert time.
 * One row per alert.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {{ lookbackHours?: number, nowMs?: number }} opts
 * @returns {Array<{
 *   id: number, detected_at: string, chain: string,
 *   token_address: string, pair_address: string|null,
 *   symbol: string|null, name: string|null,
 *   entry_price: number|null, ath_price_db: number|null,
 * }>}
 */
function selectRecentSolanaAlerts(db, opts = {}) {
  const lookbackH = opts.lookbackHours ?? getLookbackH();
  const now = opts.nowMs ?? Date.now();
  const sinceIso = new Date(now - lookbackH * 3600 * 1000).toISOString();

  // We compute ath_price_db = MAX(price_usd) across token_snapshots taken
  // AFTER the alert fired. LEFT JOIN so alerts without snapshots still
  // appear (we'll fall back to current price for them).
  const stmt = db.prepare(`
    SELECT
      a.id,
      a.detected_at,
      a.chain,
      a.token_address,
      a.pair_address,
      a.symbol,
      a.name,
      a.entry_price,
      (
        SELECT MAX(s.price_usd)
        FROM token_snapshots s
        WHERE s.alert_id = a.id
          AND s.taken_at >= a.detected_at
          AND s.price_usd IS NOT NULL
      ) AS ath_price_db
    FROM alerts a
    WHERE a.chain = 'solana'
      AND a.detected_at >= ?
    ORDER BY a.detected_at DESC
  `);
  return stmt.all(sinceIso);
}

// ─── Metric math ────────────────────────────────────────────────────────────

/**
 * Compute the three metrics for one alert given:
 *   - entryPrice: the price we alerted on
 *   - dbAth:      MAX(price_usd) seen in tracker snapshots, may be null
 *   - currentPrice: live priceUsd just fetched from DexScreener
 *   - priceChangeH24Pct: DexScreener's priceChange.h24 (already a %)
 *
 * Returns null when entryPrice is missing/zero (can't compute multiples).
 */
function computeMetrics({ entryPrice, dbAth, currentPrice, priceChangeH24Pct }) {
  if (!entryPrice || entryPrice <= 0) return null;

  // ATH-since-alert = best of (DB peak, current price). The DB peak alone
  // can lag by up to one tracker tick, so OR'ing in the current price means
  // a freshly-pumping token still surfaces in the next hourly digest.
  const candidates = [dbAth, currentPrice].filter((v) => Number.isFinite(v) && v > 0);
  const athPrice = candidates.length ? Math.max(...candidates) : null;

  const pctFromAlert = currentPrice && currentPrice > 0
    ? ((currentPrice - entryPrice) / entryPrice) * 100
    : null;

  const athMultiple = athPrice ? athPrice / entryPrice : null;

  return {
    entryPrice,
    currentPrice: currentPrice ?? null,
    athPrice,
    athMultiple,                                       // e.g. 4.2 for 4.2x
    pctFromAlert,                                      // e.g. +315 for +315%
    pctFromH24Open: Number.isFinite(priceChangeH24Pct) ? priceChangeH24Pct : null,
  };
}

// ─── Public entry point ─────────────────────────────────────────────────────

/**
 * Build the list of runners for the hourly digest.
 *
 * Steps:
 *   1. SELECT recent Solana alerts (with DB-derived ATH).
 *   2. For each alert with a pair_address, fetch the current DexScreener
 *      pair to get live price + 24h-change.
 *   3. Compute the three metrics.
 *   4. Filter to athMultiple >= thresholdX.
 *   5. Sort by athMultiple desc.
 *
 * Returns [] when nothing qualifies — caller is expected to silent-skip.
 *
 * @param {{
 *   db: import('better-sqlite3').Database,
 *   thresholdX?: number,
 *   lookbackHours?: number,
 *   nowMs?: number,
 *   fetchPairImpl?: typeof fetchPair,    // injection seam for tests
 * }} opts
 * @returns {Promise<Array<object>>}
 */
async function buildRunners(opts) {
  const {
    db,
    thresholdX  = getThresholdX(),
    lookbackHours,
    nowMs,
    fetchPairImpl = fetchPair,
  } = opts;

  const alerts = selectRecentSolanaAlerts(db, { lookbackHours, nowMs });

  const out = [];
  for (const a of alerts) {
    let currentPrice = null;
    let priceChangeH24Pct = null;

    if (a.pair_address) {
      try {
        const live = await fetchPairImpl(a.pair_address, a.chain);
        if (live) {
          currentPrice = live.priceUsd;
          // dexscreener.js does not currently surface priceChange.h24, but
          // we read it defensively for forward-compat (see formatter
          // comment below — the column degrades gracefully to "—").
          priceChangeH24Pct = live.priceChangeH24Pct ?? null;
        }
      } catch (err) {
        // soft-fail; tracker.js handles its own errors, we never want a
        // single bad token to break the whole hourly digest.
      }
    }

    const metrics = computeMetrics({
      entryPrice:      a.entry_price,
      dbAth:           a.ath_price_db,
      currentPrice,
      priceChangeH24Pct,
    });
    if (!metrics) continue;
    if (!metrics.athMultiple || metrics.athMultiple < thresholdX) continue;

    out.push({
      id:           a.id,
      tokenAddress: a.token_address,
      pairAddress:  a.pair_address,
      chain:        a.chain,
      symbol:       a.symbol,
      name:         a.name,
      detectedAt:   a.detected_at,
      ...metrics,
    });
  }

  // Sort by ATH multiple descending — biggest peak first.
  out.sort((a, b) => (b.athMultiple ?? 0) - (a.athMultiple ?? 0));
  return out;
}

module.exports = {
  buildRunners,
  // Exposed for unit tests:
  computeMetrics,
  selectRecentSolanaAlerts,
  getThresholdX,
  getLookbackH,
};
