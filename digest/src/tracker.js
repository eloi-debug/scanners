'use strict';

/**
 * tracker.js — periodic price snapshotter.
 *
 * Every hour:
 *   1. Find all alerts younger than TRACKER_HORIZON_HOURS (default 48).
 *   2. For each, fetch live DexScreener data.
 *   3. Insert a row into token_snapshots.
 *   4. If the alert had no entry_price (legacy or scanner didn't emit one),
 *      backfill it from the FIRST snapshot we ever take.
 *
 * The 48h horizon covers the survivors-section requirement (>entry price 6h
 * after first alert) plus next-day daily digests with one full day of headroom.
 *
 * Concurrency: chunks of CHUNK_SIZE (default 6) in parallel, sequential chunks.
 * Polite to DexScreener and to our own DB.
 */

const { getDb } = require('./db');
const { fetchPair } = require('./dexscreener');

const HORIZON_HOURS = parseInt(process.env.TRACKER_HORIZON_HOURS, 10) || 48;
const CHUNK_SIZE    = parseInt(process.env.TRACKER_CHUNK_SIZE, 10) || 6;
const log = (...args) => console.log('[digest:tracker]', ...args);
const warn = (...args) => console.warn('[digest:tracker]', ...args);

function listActiveAlerts() {
  const cutoff = new Date(Date.now() - HORIZON_HOURS * 3600_000).toISOString();
  return getDb().prepare(`
    SELECT id, chain, pair_address, entry_price
    FROM alerts
    WHERE detected_at >= ? AND pair_address IS NOT NULL
  `).all(cutoff);
}

const insertSnap = () => getDb().prepare(`
  INSERT INTO token_snapshots (
    alert_id, taken_at, price_usd, liquidity_usd,
    volume_5m_usd, volume_24h_usd, pct_change_from_entry
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const backfillEntry = () => getDb().prepare(`
  UPDATE alerts SET entry_price = ? WHERE id = ? AND entry_price IS NULL
`);

async function snapshotOne(row) {
  // Pass `chain` so dexscreener.js hits the chain-scoped endpoint
  // (`/latest/dex/pairs/<chainId>/<pair>`). The un-scoped form 404s for
  // every chain we scan.
  const live = await fetchPair(row.pair_address, row.chain);
  if (!live) return { ok: false, alertId: row.id };
  let entry = row.entry_price;
  if (entry == null && live.priceUsd != null) {
    backfillEntry().run(live.priceUsd, row.id);
    entry = live.priceUsd;
  }
  const pct = (entry != null && entry > 0 && live.priceUsd != null)
    ? ((live.priceUsd - entry) / entry) * 100
    : null;
  insertSnap().run(
    row.id,
    new Date().toISOString(),
    live.priceUsd,
    live.liquidityUsd,
    live.volume5mUsd,
    live.volume24hUsd,
    pct,
  );
  return { ok: true, alertId: row.id, pct };
}

/**
 * Run one snapshotting pass. Returns a summary.
 * @returns {Promise<{total:number, ok:number, failed:number}>}
 */
async function runOnce() {
  const rows = listActiveAlerts();
  log(`active alerts to snapshot: ${rows.length}`);
  let ok = 0, failed = 0;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const results = await Promise.all(chunk.map((r) => snapshotOne(r).catch((e) => {
      warn(`snapshot failed for alert ${r.id}:`, e.message);
      return { ok: false, alertId: r.id };
    })));
    for (const r of results) (r.ok ? ok++ : failed++);
  }
  log(`snapshot pass complete: ok=${ok} failed=${failed}`);
  return { total: rows.length, ok, failed };
}

module.exports = { runOnce, HORIZON_HOURS };
