'use strict';

/**
 * run.js — one-shot CLI: `node src/run.js {daily|weekly|monthly|tracker}`
 *
 * Used by:
 *   - npm scripts (digest:daily, digest:weekly, …) for manual runs
 *   - the systemd timer / cron entries (one timer per period; see README)
 *
 * The continuous `node src/index.js` server is provided as well, but the
 * one-shot pattern is friendlier for systemd timers and easier to debug.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { getDb } = require('./db');
const { runOnce } = require('./tracker');
const { buildDigest } = require('./builder');
const { sendDigest } = require('./telegram');
const { windowFor, shouldFireToday } = require('./periods');

async function runDigest(period) {
  const db = getDb();
  const { fromIso, toIso } = windowFor(period);
  console.log(`[digest:run] building ${period} digest for ${fromIso} → ${toIso}`);
  const md = buildDigest({ db, period, fromIso, toIso });
  console.log(`[digest:run] markdown ready (${md.length} chars)`);
  const result = await sendDigest(md);
  if (!result.ok) {
    console.error('[digest:run] send failed:', result.error);
    process.exitCode = 1;
  }
  return result;
}

async function runTracker() {
  await runOnce();
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'tracker') return runTracker();
  if (cmd === 'daily' || cmd === 'weekly' || cmd === 'monthly') {
    if (!shouldFireToday(cmd)) {
      console.log(`[digest:run] ${cmd} not scheduled to fire today; skipping.`);
      return;
    }
    return runDigest(cmd);
  }
  console.error('usage: node run.js {daily|weekly|monthly|tracker}');
  process.exit(2);
}

main().catch((err) => {
  console.error('[digest:run] FATAL:', err);
  process.exit(1);
});
