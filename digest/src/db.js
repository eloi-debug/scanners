'use strict';

/**
 * db.js — SQLite handle + schema for the digest service.
 *
 * Single file at $DIGEST_DB_PATH (default: digest/data/digest.db).
 * Uses better-sqlite3 (sync, blazing-fast for our volume of writes).
 *
 * Schema is intentionally flat and append-only. We never UPDATE alerts after
 * insert — even if a token recovers we just keep snapshotting it via the
 * `token_snapshots` table.
 */

const path    = require('path');
const fs      = require('fs');
const Database = require('better-sqlite3');

const DEFAULT_DB_PATH = path.join(__dirname, '..', 'data', 'digest.db');
const DB_PATH = process.env.DIGEST_DB_PATH || DEFAULT_DB_PATH;

let _db = null;

function ensureDir(p) {
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Get (and lazy-init) the singleton DB handle.
 * @returns {import('better-sqlite3').Database}
 */
function getDb() {
  if (_db) return _db;
  ensureDir(DB_PATH);
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');     // multi-reader friendly
  _db.pragma('synchronous = NORMAL');   // good crash safety, fast writes
  applySchema(_db);
  return _db;
}

function applySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alerts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      detected_at     TEXT NOT NULL,
      chain           TEXT NOT NULL,
      token_address   TEXT NOT NULL,
      pair_address    TEXT,
      symbol          TEXT,
      name            TEXT,
      risk_score      INTEGER,
      liquidity_usd   REAL,
      volume_5m_usd   REAL,
      va_band         TEXT,
      va_score        INTEGER,
      bri             INTEGER,
      honeypot_status TEXT,
      entry_price     REAL,
      raw_alert       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_alerts_detected ON alerts(detected_at);
    CREATE INDEX IF NOT EXISTS idx_alerts_token    ON alerts(chain, token_address);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_dedup
      ON alerts(chain, token_address, detected_at);

    CREATE TABLE IF NOT EXISTS token_snapshots (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id              INTEGER NOT NULL,
      taken_at              TEXT NOT NULL,
      price_usd             REAL,
      liquidity_usd         REAL,
      volume_5m_usd         REAL,
      volume_24h_usd        REAL,
      pct_change_from_entry REAL,
      FOREIGN KEY (alert_id) REFERENCES alerts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_snap_alert ON token_snapshots(alert_id, taken_at);
  `);
}

/**
 * Close the DB. Mostly for tests; in prod we just let the process die.
 */
function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

module.exports = { getDb, closeDb, DB_PATH };
