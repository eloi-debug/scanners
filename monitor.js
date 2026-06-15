#!/usr/bin/env node
'use strict';

/**
 * monitor.js
 * Heartbeat checker for federated scanners + the digest daemon. Reads each
 * service's `.heartbeat` file and reports health.
 *
 * Liveness model (B5/F3):
 *   - Process liveness:  `ts` freshness vs STALE_MS (the heartbeat is being
 *     written at all). A stale/missing file is a HARD fault — the process is
 *     dead or wedged.
 *   - Pipeline liveness: when a heartbeat carries the optional `connected` /
 *     `lastEventTs` / `lastConnectedTs` fields (EVM scanners), we also detect
 *     "process alive but feed dead":
 *       · disconnected longer than DISCONNECT_MS         → HARD fault
 *       · connected but silent longer than SILENT_MS     → SOFT warning
 *     "silent" ceilings are generous because legit inter-event gaps on a quiet
 *     factory feed can be minutes; treat disconnection as the reliable signal.
 *
 * Notification (B5/F15):
 *   On transition INTO a faulted state (edge-triggered, not level-triggered) we
 *   send one Telegram message via shared/telegram.sendText, gated on
 *   MONITOR_CHAT_ID. Last state is persisted to .monitor-state.json so repeated
 *   cron invocations don't spam. Recovery (fault → healthy) also fires once.
 *
 * Exit codes:
 *   0  → all known services healthy (or none deployed yet)
 *   1  → one or more services have a HARD fault (stale/missing/disconnected)
 *
 * Designed to be called from cron / a watchdog: `node monitor.js || alert`.
 */

const fs   = require('fs');
const path = require('path');
const { sendText } = require('./shared/telegram');

const ROOT = __dirname;

// service → heartbeat file path. EVM scanners live in <chain>-scanner/, the
// digest daemon writes digest/.heartbeat (B5/F15 — previously unmonitored).
const SERVICES = [
  { name: 'base',        file: path.join(ROOT, 'base-scanner', '.heartbeat'),        pipeline: true  },
  { name: 'bsc',         file: path.join(ROOT, 'bsc-scanner', '.heartbeat'),         pipeline: true  },
  { name: 'hyperliquid', file: path.join(ROOT, 'hyperliquid-scanner', '.heartbeat'), pipeline: false },
  { name: 'ton',         file: path.join(ROOT, 'ton-scanner', '.heartbeat'),         pipeline: false },
  { name: 'tron',        file: path.join(ROOT, 'tron-scanner', '.heartbeat'),        pipeline: false },
  { name: 'digest',      file: path.join(ROOT, 'digest', '.heartbeat'),              pipeline: false },
];

const STALE_MS      = parseInt(process.env.HEARTBEAT_STALE_MS, 10)   || 90_000;     // process-dead
const DISCONNECT_MS = parseInt(process.env.MONITOR_DISCONNECT_MS, 10) || 120_000;   // WS down too long
const SILENT_MS     = parseInt(process.env.MONITOR_SILENT_MS, 10)     || 30 * 60_000; // connected but no events
const STATE_PATH    = path.join(ROOT, '.monitor-state.json');

function readHeartbeat(svc) {
  if (!fs.existsSync(svc.file)) return { name: svc.name, deployed: false };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(svc.file, 'utf8'));
  } catch (err) {
    return { name: svc.name, deployed: true, hardFault: true, reason: `unreadable heartbeat: ${err.message}` };
  }

  const now    = Date.now();
  const ageMs  = now - (raw.ts || 0);
  const result = { name: svc.name, deployed: true, ageMs, rssMb: raw.rssMb ?? null };

  // 1. Process liveness — the file must be fresh at all.
  if (ageMs > STALE_MS) {
    result.hardFault = true;
    result.reason = `heartbeat stale (${Math.round(ageMs / 1000)}s > ${Math.round(STALE_MS / 1000)}s)`;
    return result;
  }

  // 2. Pipeline liveness — only for services that report it.
  if (svc.pipeline && raw.connected !== undefined) {
    if (raw.connected === false) {
      const downMs = raw.lastConnectedTs ? now - raw.lastConnectedTs : null;
      if (downMs == null || downMs > DISCONNECT_MS) {
        result.hardFault = true;
        result.reason = downMs == null
          ? 'WS never connected'
          : `WS disconnected ${Math.round(downMs / 1000)}s`;
        return result;
      }
      // Recently disconnected (within reconnect window) — soft only.
      result.softWarn = true;
      result.reason = `WS reconnecting (${Math.round(downMs / 1000)}s)`;
      return result;
    }
    // Connected but silent for a long time → soft warning (quiet feed vs wedge).
    if (raw.lastEventTs) {
      const silentMs = now - raw.lastEventTs;
      if (silentMs > SILENT_MS) {
        result.softWarn = true;
        result.reason = `connected but silent ${Math.round(silentMs / 60_000)}m`;
      }
    }
  }

  return result;
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch (_) { return {}; }
}

function saveState(state) {
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(state)); }
  catch (_) { /* state file is best-effort — never fail the monitor over it */ }
}

// Reduce a per-service result to a coarse status used for edge detection.
function statusOf(r) {
  if (!r.deployed) return 'absent';
  if (r.hardFault) return 'down';
  if (r.softWarn)  return 'warn';
  return 'ok';
}

async function notify(lines) {
  const chatId = process.env.MONITOR_CHAT_ID;
  if (!chatId) return; // notification opt-in
  try {
    await sendText(chatId, lines.join('\n'), { botToken: process.env.MONITOR_BOT_TOKEN });
  } catch (err) {
    process.stderr.write(`monitor notify failed: ${err.message}\n`);
  }
}

async function main() {
  const results = SERVICES.map(readHeartbeat);
  const deployed = results.filter((r) => r.deployed);
  const hard     = deployed.filter((r) => r.hardFault);
  const soft     = deployed.filter((r) => r.softWarn);
  const ts = new Date().toISOString();

  process.stdout.write(
    `[${ts}] services: ${deployed.length}/${SERVICES.length} deployed, ${hard.length} down, ${soft.length} warn\n`);
  for (const r of results) {
    if (!r.deployed) { process.stdout.write(`  ${r.name.padEnd(12)} — not deployed\n`); continue; }
    const tag = r.hardFault ? 'DOWN' : r.softWarn ? 'WARN' : 'OK';
    const ageS = Math.round((r.ageMs || 0) / 1000);
    const extra = r.reason ? ` (${r.reason})` : '';
    process.stdout.write(`  ${r.name.padEnd(12)} — ${tag.padEnd(4)} age=${ageS}s rss=${r.rssMb ?? '?'}MB${extra}\n`);
  }

  // Edge-triggered notification (B5/F15): only message on a status transition.
  const prev = loadState();
  const next = {};
  const transitions = [];
  for (const r of results) {
    const cur = statusOf(r);
    next[r.name] = cur;
    const was = prev[r.name];
    if (was !== undefined && was !== cur) {
      transitions.push({ name: r.name, from: was, to: cur, reason: r.reason });
    }
  }
  saveState(next);

  if (transitions.length > 0) {
    const lines = [`🚨 scanner monitor — ${ts}`];
    for (const t of transitions) {
      const arrow = (t.to === 'down' || t.to === 'absent') ? '🔴'
                  : t.to === 'warn' ? '🟠' : '🟢';
      const why = t.reason ? ` — ${t.reason}` : '';
      lines.push(`${arrow} ${t.name}: ${t.from} → ${t.to}${why}`);
    }
    await notify(lines);
  }

  process.exit(hard.length > 0 ? 1 : 0);
}

main();
