'use strict';

/**
 * run.js — one-shot CLI:
 *   node src/run.js {daily|weekly|monthly|quarterly|semiannual|annual|tracker|hourly_runners}
 *
 * Used by:
 *   - npm scripts (digest:daily, digest:weekly, …) for manual runs
 *   - the systemd timer / cron entries (one timer per period; see README)
 *
 * The continuous `node src/index.js` server is provided as well, but the
 * one-shot pattern is friendlier for systemd timers and easier to debug.
 *
 * Env knobs:
 *   FORCE=true   bypass shouldFireToday (useful for manual previews / testing)
 *   DRY_RUN=true skip the Telegram send (handled inside telegram.js)
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { getDb } = require('./db');
const { runOnce } = require('./tracker');
const { buildDigest } = require('./builder');
const { sendDigest, sendHourlyDigest } = require('./telegram');
const { windowFor, shouldFireToday, ALL_PERIODS } = require('./periods');
const { buildRunners, getThresholdX } = require('./runners');
const { renderHourlyDigest } = require('./hourlyDigest');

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

async function runHourlyRunners() {
  const db = getDb();
  const thresholdX = getThresholdX();
  console.log(`[digest:run] building hourly runners (threshold ≥ ${thresholdX}x)`);
  const runners = await buildRunners({ db, thresholdX });
  console.log(`[digest:run] runners selected: ${runners.length}`);

  // Silent-skip when nothing qualifies — per Eloi's no-spam rule. We still
  // return ok:true so the systemd unit doesn't go red on quiet hours.
  if (runners.length === 0) {
    console.log('[digest:run] no runners this hour — silent skip');
    return { ok: true, messages: 0, skipped: true };
  }

  const md = renderHourlyDigest(runners, { thresholdX });
  console.log(`[digest:run] hourly markdown ready (${md.length} chars)`);
  const result = await sendHourlyDigest(md);
  if (!result.ok) {
    console.error('[digest:run] hourly send failed:', result.error);
    process.exitCode = 1;
  }
  return result;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'tracker') return runTracker();
  if (cmd === 'hourly_runners') return runHourlyRunners();
  if (ALL_PERIODS.includes(cmd)) {
    const force = String(process.env.FORCE || '').toLowerCase() === 'true';
    if (!force && !shouldFireToday(cmd)) {
      console.log(`[digest:run] ${cmd} not scheduled to fire today; skipping.`);
      console.log(`[digest:run] (set FORCE=true to run anyway, e.g. for preview/testing)`);
      return;
    }
    if (force) console.log(`[digest:run] FORCE=true → bypassing schedule gate`);
    return runDigest(cmd);
  }
  console.error(`usage: node run.js {${ALL_PERIODS.join('|')}|tracker|hourly_runners}`);
  process.exit(2);
}

main().catch((err) => {
  console.error('[digest:run] FATAL:', err);
  process.exit(1);
});
