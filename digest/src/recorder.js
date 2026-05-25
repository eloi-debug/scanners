'use strict';

/**
 * recorder.js — public API for scanners to log their alerts.
 *
 * Each scanner imports this once and calls recordAlert(alert) just before
 * (or right after) sending the Telegram message. The function is sync and
 * never throws — recording must NEVER break the alert pipeline.
 *
 * Two callsite shapes are accepted:
 *
 *   1. Unified scanners-repo schema (base / bsc / future chains):
 *        recordAlert(unifiedAlertObject)
 *
 *   2. Solscanner legacy shape (different field names):
 *        recordAlert({
 *          chain: 'solana',
 *          pair, score, label, bundles, volumeAuthenticity,
 *          honeypotStatus, ...,
 *        })
 *
 * recordAlert normalizes both into the same DB row.
 */

const { getDb } = require('./db');

const log = (...args) => console.log('[digest:recorder]', ...args);
const warn = (...args) => console.warn('[digest:recorder]', ...args);

let _stmt = null;
function getInsertStmt() {
  if (_stmt) return _stmt;
  _stmt = getDb().prepare(`
    INSERT OR IGNORE INTO alerts (
      detected_at, chain, token_address, pair_address, symbol, name,
      risk_score, liquidity_usd, volume_5m_usd,
      va_band, va_score, bri, honeypot_status,
      entry_price, raw_alert
    ) VALUES (
      @detected_at, @chain, @token_address, @pair_address, @symbol, @name,
      @risk_score, @liquidity_usd, @volume_5m_usd,
      @va_band, @va_score, @bri, @honeypot_status,
      @entry_price, @raw_alert
    )
  `);
  return _stmt;
}

/**
 * Normalize either alert shape to the DB row shape.
 * @param {object} a
 * @returns {object}
 */
function normalize(a) {
  // Detect shape: unified has top-level riskScore + tokenAddress.
  // Solscanner has nested pair.baseToken.
  if (a.tokenAddress && typeof a.riskScore === 'number') {
    return {
      detected_at    : a.detectedAt || new Date().toISOString(),
      chain          : a.chain,
      token_address  : a.tokenAddress,
      pair_address   : a.pairAddress || null,
      symbol         : a.symbol || null,
      name           : a.name   || null,
      risk_score     : Math.round(a.riskScore),
      liquidity_usd  : a.liquidityUsd ?? null,
      volume_5m_usd  : a.volume5mUsd ?? null,
      // Unified scanners don't (yet) emit VA / BRI / honeypot; these stay null.
      va_band        : null,
      va_score       : null,
      bri            : null,
      honeypot_status: null,
      entry_price    : a.priceUsd ?? null,   // optional; tracker will fill if missing
      raw_alert      : JSON.stringify(a),
    };
  }

  // Solscanner shape.
  const pair = a.pair || {};
  const base = pair.baseToken || {};
  const va   = a.volumeAuthenticity || null;
  const bundles = a.bundles || null;
  return {
    detected_at    : a.detectedAt || new Date().toISOString(),
    chain          : 'solana',
    token_address  : base.address || pair.tokenAddress || null,
    pair_address   : pair.pairAddress || null,
    symbol         : base.symbol || null,
    name           : base.name   || null,
    risk_score     : a.score != null ? Math.round(a.score) : null,
    liquidity_usd  : pair?.liquidity?.usd ?? null,
    volume_5m_usd  : pair?.volume?.m5 ?? null,
    va_band        : va?.band ?? null,
    va_score       : va?.score != null ? Math.round(va.score) : null,
    bri            : bundles?.avg_bri != null ? Math.round(bundles.avg_bri) : null,
    honeypot_status: a.honeypotStatus || null,
    entry_price    : pair?.priceUsd != null ? Number(pair.priceUsd) : null,
    raw_alert      : JSON.stringify(a),
  };
}

/**
 * Record an alert. Sync, never throws — failures are logged and swallowed.
 * @param {object} alert
 * @returns {{ recorded: boolean, alertId: number|null, error?: string }}
 */
function recordAlert(alert) {
  try {
    if (!alert || typeof alert !== 'object') {
      warn('ignored: alert is not an object');
      return { recorded: false, alertId: null, error: 'not an object' };
    }
    const row = normalize(alert);
    if (!row.token_address) {
      warn('ignored: missing tokenAddress');
      return { recorded: false, alertId: null, error: 'no tokenAddress' };
    }
    const info = getInsertStmt().run(row);
    if (info.changes === 0) {
      // Already inserted — that's fine, dedup index doing its job.
      return { recorded: false, alertId: null };
    }
    return { recorded: true, alertId: info.lastInsertRowid };
  } catch (err) {
    warn('recordAlert failed:', err.message);
    return { recorded: false, alertId: null, error: err.message };
  }
}

module.exports = { recordAlert, normalize };
