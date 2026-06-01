'use strict';

/**
 * index.js — long-running daemon entrypoint.
 *
 * Two responsibilities while alive:
 *   1. Hourly tracker pass (snapshot prices for tokens < 48h old)
 *   2. Watch for the 4PM America/Toronto reporting moment and fire daily /
 *      weekly / monthly digests as appropriate.
 *
 * If you'd rather use real systemd timers / cron, point them at src/run.js
 * instead and disable this daemon. README has both flavors.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { getDb } = require('./db');
const { runOnce: trackerOnce } = require('./tracker');
const { buildDigest } = require('./builder');
const { sendDigest } = require('./telegram');
const { windowFor, shouldFireToday, tzPartsAt, REPORT_HOUR, ALL_PERIODS } = require('./periods');

const TRACKER_INTERVAL_MS = parseInt(process.env.TRACKER_INTERVAL_MS, 10) || 60 * 60_000; // 1h
const DIGEST_CHECK_MS     = 60_000;  // re-check fire-window every minute
const FIRE_GUARD_MS       = 5 * 60_000;  // ±5m window around the report time

const log = (...args) => console.log('[digest:daemon]', ...args);
const warn = (...args) => console.warn('[digest:daemon]', ...args);

let lastFiredKey = null;  // 'YYYY-MM-DD-period' — guard against double-fire

async function maybeFireDigests(now = new Date()) {
  const local = tzPartsAt(now);
  // Within ±FIRE_GUARD_MS of REPORT_HOUR:00 local?
  if (local.hour !== REPORT_HOUR) return;
  if (local.minute > FIRE_GUARD_MS / 60_000) return;

  // daily=every day, weekly=Sun, monthly=last-day, quarterly=last-day Mar/Jun/Sep/Dec,
  // semiannual=last-day Jun/Dec, annual=Dec 31. shouldFireToday encodes all rules.
  const periods = ALL_PERIODS.filter((p) => shouldFireToday(p, now));
  for (const period of periods) {
    const dateKey = `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;
    const key = `${dateKey}-${period}`;
    if (lastFiredKey === key) continue;
    lastFiredKey = key;
    try {
      const { fromIso, toIso } = windowFor(period, now);
      log(`firing ${period} digest for ${fromIso} → ${toIso}`);
      const md = buildDigest({ db: getDb(), period, fromIso, toIso });
      const result = await sendDigest(md);
      if (!result.ok) warn('digest send failed:', result.error);
    } catch (err) {
      warn(`${period} digest failed:`, err.message);
    }
  }
}

async function trackerLoop() {
  while (true) {
    try {
      await trackerOnce();
    } catch (err) {
      warn('tracker pass failed:', err.message);
    }
    await new Promise((r) => setTimeout(r, TRACKER_INTERVAL_MS));
  }
}

async function digestLoop() {
  while (true) {
    try {
      await maybeFireDigests();
    } catch (err) {
      warn('digest check failed:', err.message);
    }
    await new Promise((r) => setTimeout(r, DIGEST_CHECK_MS));
  }
}

async function main() {
  log('starting digest daemon');
  log(`  DB: ${require('./db').DB_PATH}`);
  log(`  tracker interval: ${TRACKER_INTERVAL_MS}ms`);
  log(`  reporting at ${REPORT_HOUR}:00 America/Toronto`);
  // Run an immediate tracker pass so first digest has data.
  await trackerOnce().catch((e) => warn('initial tracker pass failed:', e.message));
  // Fire-and-forget loops.
  trackerLoop();
  digestLoop();
}

main().catch((err) => {
  console.error('[digest:daemon] FATAL:', err);
  process.exit(1);
});
