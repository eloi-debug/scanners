#!/usr/bin/env node
'use strict';

/**
 * monitor.js
 * Heartbeat checker for federated scanners. Reads each <chain>-scanner/.heartbeat
 * file (JSON: { ts: <ms>, rssMb: <number>, chain: <string> }) and reports per-
 * scanner staleness against STALE_MS (default 90s).
 *
 * Exit codes:
 *   0  → all known scanners are healthy (or none deployed yet)
 *   1  → one or more scanners are stale or missing a heartbeat
 *
 * Designed to be called from cron / a watchdog: `node monitor.js || alert`.
 */

const fs   = require('fs');
const path = require('path');

const ROOT = __dirname;
const CHAINS = ['base', 'bsc', 'hyperliquid', 'ton', 'tron'];
const STALE_MS = parseInt(process.env.HEARTBEAT_STALE_MS, 10) || 90_000;

function readHeartbeat(chain) {
  const p = path.join(ROOT, `${chain}-scanner`, '.heartbeat');
  if (!fs.existsSync(p)) return { chain, deployed: false };
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const age = Date.now() - (raw.ts || 0);
    return { chain, deployed: true, ageMs: age, rssMb: raw.rssMb ?? null, stale: age > STALE_MS };
  } catch (err) {
    return { chain, deployed: true, error: err.message, stale: true };
  }
}

function main() {
  const results = CHAINS.map(readHeartbeat);
  const deployed = results.filter((r) => r.deployed);
  const stale    = deployed.filter((r) => r.stale);
  const ts = new Date().toISOString();

  process.stdout.write(`[${ts}] scanners: ${deployed.length}/${CHAINS.length} deployed, ${stale.length} stale\n`);
  for (const r of results) {
    if (!r.deployed) { process.stdout.write(`  ${r.chain.padEnd(12)} — not deployed\n`); continue; }
    if (r.error)     { process.stdout.write(`  ${r.chain.padEnd(12)} — ERROR ${r.error}\n`); continue; }
    const tag = r.stale ? 'STALE' : 'OK';
    const ageS = Math.round((r.ageMs || 0) / 1000);
    process.stdout.write(`  ${r.chain.padEnd(12)} — ${tag.padEnd(5)} age=${ageS}s rss=${r.rssMb ?? '?'}MB\n`);
  }

  process.exit(stale.length > 0 ? 1 : 0);
}

main();
