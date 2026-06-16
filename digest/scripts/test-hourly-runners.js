'use strict';

/**
 * Unit tests for the hourly-runners path:
 *   - runners.computeMetrics()           — pure math
 *   - runners.selectRecentSolanaAlerts() — SQL + ATH derivation
 *   - runners.buildRunners()             — threshold + sort, with a stubbed
 *                                          DexScreener fetch
 *   - hourlyDigest.renderHourlyDigest()  — formatter + silent-skip behaviour
 *
 * Run:  node digest/scripts/test-hourly-runners.js
 *
 * No external test framework — uses node:assert + node:test (built-in since
 * Node 18). Keeps the digest dir framework-free.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// Force an isolated DB path BEFORE we require any digest module.
const TMP_DB = path.join(__dirname, '..', 'data', `test-hourly-${process.pid}.db`);
process.env.DIGEST_DB_PATH = TMP_DB;
// Make sure the parent dir exists; better-sqlite3 doesn't create it.
fs.mkdirSync(path.dirname(TMP_DB), { recursive: true });

const { getDb, closeDb } = require('../src/db');
const {
  computeMetrics,
  selectRecentSolanaAlerts,
  buildRunners,
} = require('../src/runners');
const {
  renderHourlyDigest,
  fmtMultiple,
  fmtPct,
  fmtAge,
  shortAddr,
  bucketAge,
  tagFromNowPct,
  ageHoursFromDetected,
} = require('../src/hourlyDigest');

// ─── computeMetrics ──────────────────────────────────────────────────────────

test('computeMetrics: null when entryPrice is missing', () => {
  assert.strictEqual(computeMetrics({ entryPrice: 0, currentPrice: 1 }), null);
  assert.strictEqual(computeMetrics({ entryPrice: null, currentPrice: 1 }), null);
});

test('computeMetrics: athMultiple uses max(dbAth, currentPrice)', () => {
  const m = computeMetrics({
    entryPrice: 0.001,
    dbAth: 0.005,        // 5x peak recorded by tracker
    currentPrice: 0.003, // currently at 3x (retraced)
    priceChangeH24Pct: 50,
  });
  assert.ok(Math.abs(m.athMultiple - 5) < 1e-9, `expected 5x, got ${m.athMultiple}`);
  assert.ok(Math.abs(m.pctFromAlert - 200) < 1e-9);
  assert.strictEqual(m.pctFromH24Open, 50);
});

test('computeMetrics: currentPrice can BEAT dbAth if still pumping', () => {
  const m = computeMetrics({
    entryPrice: 0.001,
    dbAth: 0.003,        // tracker's last sweep saw 3x
    currentPrice: 0.008, // but right now it's 8x
    priceChangeH24Pct: null,
  });
  assert.ok(Math.abs(m.athMultiple - 8) < 1e-9);
  assert.strictEqual(m.pctFromH24Open, null);
});

test('computeMetrics: handles missing currentPrice gracefully', () => {
  const m = computeMetrics({
    entryPrice: 1,
    dbAth: 4,
    currentPrice: null,
    priceChangeH24Pct: NaN,
  });
  assert.strictEqual(m.athMultiple, 4);
  assert.strictEqual(m.pctFromAlert, null);
  assert.strictEqual(m.pctFromH24Open, null);
});

// ─── DB-backed tests (isolated tmp DB) ───────────────────────────────────────

function seed(db) {
  // Clean slate every run.
  db.exec(`DELETE FROM token_snapshots; DELETE FROM alerts;`);

  const insertAlert = db.prepare(`
    INSERT INTO alerts
      (detected_at, chain, token_address, pair_address, symbol, name, entry_price)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSnap = db.prepare(`
    INSERT INTO token_snapshots
      (alert_id, taken_at, price_usd)
    VALUES (?, ?, ?)
  `);

  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  // Alert A: solana, fired 2h ago, entry 0.001, tracker saw a 4x peak.
  const a = insertAlert.run(
    iso(now - 2 * 3600_000), 'solana', 'AaaSolMint1', 'pairA',
    'AAA', 'Alpha Alpha', 0.001,
  );
  insertSnap.run(a.lastInsertRowid, iso(now - 90 * 60_000), 0.002);
  insertSnap.run(a.lastInsertRowid, iso(now - 30 * 60_000), 0.004);   // peak
  insertSnap.run(a.lastInsertRowid, iso(now -  5 * 60_000), 0.0035);

  // Alert B: solana, fired 6h ago, entry 0.01, tracker peak 0.012 (1.2x —
  // does not qualify on its own).
  const b = insertAlert.run(
    iso(now - 6 * 3600_000), 'solana', 'BbbSolMint2', 'pairB',
    'BBB', 'Beta Beta', 0.01,
  );
  insertSnap.run(b.lastInsertRowid, iso(now - 5 * 3600_000), 0.012);
  insertSnap.run(b.lastInsertRowid, iso(now - 1 * 3600_000), 0.011);

  // Alert C: solana, fired 50h ago — outside the 24h default lookback.
  insertAlert.run(
    iso(now - 50 * 3600_000), 'solana', 'CccSolMint3', 'pairC',
    'CCC', 'Gamma Gamma', 0.0001,
  );

  // Alert D: base chain (NOT solana) — must be excluded.
  insertAlert.run(
    iso(now - 1 * 3600_000), 'base', 'DddBaseMint4', 'pairD',
    'DDD', 'Delta', 0.5,
  );

  // Alert E: solana, fired 1h ago, but entry_price is NULL — must be skipped
  // by computeMetrics so it does not appear in runners.
  insertAlert.run(
    iso(now - 1 * 3600_000), 'solana', 'EeeSolMint5', 'pairE',
    'EEE', 'Epsilon', null,
  );

  return { now };
}

test('selectRecentSolanaAlerts: 24h window, solana-only, ATH from snapshots', () => {
  const db = getDb();
  const { now } = seed(db);

  const rows = selectRecentSolanaAlerts(db, { nowMs: now });
  // A, B, E qualify on chain+window. C is outside window. D is wrong chain.
  const tokens = rows.map((r) => r.token_address).sort();
  assert.deepStrictEqual(
    tokens,
    ['AaaSolMint1', 'BbbSolMint2', 'EeeSolMint5'].sort(),
  );
  const A = rows.find((r) => r.token_address === 'AaaSolMint1');
  assert.ok(Math.abs(A.ath_price_db - 0.004) < 1e-12,
    `expected ATH 0.004, got ${A.ath_price_db}`);
});

test('buildRunners: keeps only ≥thresholdX, sorts desc, uses stubbed live fetch', async () => {
  const db = getDb();
  const { now } = seed(db);

  // Stub DexScreener: A is currently at 3.5x, B currently at 1.1x.
  const fakeFetch = async (pair /*, chain */) => {
    if (pair === 'pairA') return { priceUsd: 0.0035, priceChangeH24Pct: 250 };
    if (pair === 'pairB') return { priceUsd: 0.011,  priceChangeH24Pct: 10  };
    if (pair === 'pairE') return { priceUsd: 0.001,  priceChangeH24Pct: null };
    return null;
  };

  const runners = await buildRunners({
    db,
    thresholdX: 2.0,
    nowMs: now,
    fetchPairImpl: fakeFetch,
  });

  // Expect only A (4x peak ≥ 2x). B is 1.2x peak. E has null entry_price.
  assert.strictEqual(runners.length, 1, `expected 1 runner, got ${runners.length}`);
  assert.strictEqual(runners[0].tokenAddress, 'AaaSolMint1');
  assert.ok(runners[0].athMultiple >= 2);
  assert.strictEqual(runners[0].pctFromH24Open, 250);
});

test('buildRunners: returns [] when nothing qualifies (silent-skip path)', async () => {
  const db = getDb();
  // No alerts at all.
  db.exec(`DELETE FROM token_snapshots; DELETE FROM alerts;`);

  const runners = await buildRunners({
    db,
    thresholdX: 2.0,
    nowMs: Date.now(),
    fetchPairImpl: async () => null,
  });
  assert.deepStrictEqual(runners, []);
});

test('buildRunners: current-price-only beats DB ATH for fresh pumps', async () => {
  const db = getDb();
  db.exec(`DELETE FROM token_snapshots; DELETE FROM alerts;`);

  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const ins = db.prepare(`
    INSERT INTO alerts
      (detected_at, chain, token_address, pair_address, symbol, name, entry_price)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  // 30 min old, no snapshots yet, but DexScreener now reports a 5x.
  ins.run(iso(now - 30 * 60_000), 'solana', 'FreshMint', 'pairF',
          'FRSH', 'Fresh', 0.001);

  const fakeFetch = async () => ({ priceUsd: 0.005, priceChangeH24Pct: 380 });

  const runners = await buildRunners({
    db,
    thresholdX: 2.0,
    nowMs: now,
    fetchPairImpl: fakeFetch,
  });
  assert.strictEqual(runners.length, 1);
  assert.ok(Math.abs(runners[0].athMultiple - 5) < 1e-9);
});

// ─── Formatter ───────────────────────────────────────────────────────────────

test('renderHourlyDigest: returns "" on empty input (silent skip)', () => {
  assert.strictEqual(renderHourlyDigest([]), '');
  assert.strictEqual(renderHourlyDigest(null), '');
  assert.strictEqual(renderHourlyDigest(undefined), '');
});

test('renderHourlyDigest: includes all 3 metric columns per row', () => {
  const md = renderHourlyDigest([{
    id: 1, tokenAddress: 'AaaSolMint1', pairAddress: 'pairA', chain: 'solana',
    symbol: 'AAA', name: 'Alpha', detectedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    entryPrice: 0.001, currentPrice: 0.0035, athPrice: 0.004,
    athMultiple: 4, pctFromAlert: 250, pctFromH24Open: 250,
  }], { thresholdX: 2.0 });

  // peak / now / 24h all present
  assert.match(md, /4\.00x peak/);
  assert.match(md, /now \+250%/);
  assert.match(md, /24h \+250%/);
  // header
  assert.match(md, /Hourly Solana runners/);
  // bucket header for a 2h-old alert
  assert.match(md, /1–6h · Early runners/);
  // tag derived from pctFromAlert=250 (>=200) → runner 🟢
  assert.match(md, /\[runner 🟢\]/);
  // short address (first 4 … last 4 per shortAddr())
  assert.match(md, /AaaS…int1/);
});

// ─── Bucket + tag pure helpers ────────────────────────────────────────────────

test('bucketAge: boundaries are exclusive at the top', () => {
  assert.strictEqual(bucketAge(0),    '0-1h');
  assert.strictEqual(bucketAge(0.99), '0-1h');
  assert.strictEqual(bucketAge(1),    '1-6h');     // exactly 1h → next bucket
  assert.strictEqual(bucketAge(5.5),  '1-6h');
  assert.strictEqual(bucketAge(6),    '6-12h');
  assert.strictEqual(bucketAge(11.99),'6-12h');
  assert.strictEqual(bucketAge(12),   '24h+');
  assert.strictEqual(bucketAge(48),   '24h+');
  // garbage in → long-tail, never crash
  assert.strictEqual(bucketAge(NaN),  '24h+');
  assert.strictEqual(bucketAge(-1),   '24h+');
});

test('tagFromNowPct: 3-band thresholds', () => {
  assert.strictEqual(tagFromNowPct(500),   '[runner 🟢]');
  assert.strictEqual(tagFromNowPct(200),   '[runner 🟢]');   // boundary → runner
  assert.strictEqual(tagFromNowPct(199.9), '[cooling 🔵]');
  assert.strictEqual(tagFromNowPct(0),     '[cooling 🔵]');
  assert.strictEqual(tagFromNowPct(-49.9), '[cooling 🔵]');
  assert.strictEqual(tagFromNowPct(-50),   '[rugged 🔴]');   // boundary → rugged
  assert.strictEqual(tagFromNowPct(-95),   '[rugged 🔴]');
  // null/NaN fall back to cooling so we never render an empty tag
  assert.strictEqual(tagFromNowPct(null),  '[cooling 🔵]');
  assert.strictEqual(tagFromNowPct(NaN),   '[cooling 🔵]');
});

test('ageHoursFromDetected: returns hours diff, Infinity on bad input', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const t30m = new Date(now - 30 * 60_000).toISOString();
  const t2h  = new Date(now -  2 * 3600_000).toISOString();
  assert.ok(Math.abs(ageHoursFromDetected(t30m, now) - 0.5) < 1e-9);
  assert.ok(Math.abs(ageHoursFromDetected(t2h,  now) - 2.0) < 1e-9);
  assert.strictEqual(ageHoursFromDetected(null,        now), Infinity);
  assert.strictEqual(ageHoursFromDetected('not-a-date', now), Infinity);
});

test('renderHourlyDigest: groups by age bucket, sorts by pctFromAlert desc inside each', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const iso = (msAgo) => new Date(now - msAgo).toISOString();

  const runners = [
    // 0-1h bucket — two tokens, expect FRESH_HOT before FRESH_COOL by nowPct
    { tokenAddress: 'F1', pairAddress: 'p1', chain: 'solana', symbol: 'FRESH_COOL',
      detectedAt: iso(30 * 60_000), athMultiple: 2.5, pctFromAlert: 50,  pctFromH24Open: 40 },
    { tokenAddress: 'F2', pairAddress: 'p2', chain: 'solana', symbol: 'FRESH_HOT',
      detectedAt: iso(20 * 60_000), athMultiple: 3.5, pctFromAlert: 280, pctFromH24Open: 310 },
    // 1-6h
    { tokenAddress: 'E1', pairAddress: 'p3', chain: 'solana', symbol: 'EARLY',
      detectedAt: iso(3 * 3600_000), athMultiple: 4.0, pctFromAlert: 100, pctFromH24Open: 80 },
    // 6-12h — negative now% → rugged tag
    { tokenAddress: 'M1', pairAddress: 'p4', chain: 'solana', symbol: 'MIDRUG',
      detectedAt: iso(8 * 3600_000), athMultiple: 6.0, pctFromAlert: -80, pctFromH24Open: -85 },
    // 24h+ survivor
    { tokenAddress: 'S1', pairAddress: 'p5', chain: 'solana', symbol: 'SURVIVOR',
      detectedAt: iso(28 * 3600_000), athMultiple: 9.0, pctFromAlert: 130, pctFromH24Open: 110 },
  ];

  const md = renderHourlyDigest(runners, { thresholdX: 2.0, nowMs: now });

  // All four bucket headers present (in order)
  const lines = md.split('\n');
  const headerOrder = [
    '*0–1h · Fresh migrations*',
    '*1–6h · Early runners*',
    '*6–12h · Mid-cycle*',
    '*24h+ · Survivors*',
  ];
  let cursor = 0;
  for (const h of headerOrder) {
    const idx = lines.indexOf(h, cursor);
    assert.ok(idx >= 0, `missing bucket header "${h}"`);
    cursor = idx + 1;
  }

  // Within 0-1h: HOT (280%) comes before COOL (50%)
  const hotIdx  = lines.findIndex((l) => l.includes('FRESH_HOT'));
  const coolIdx = lines.findIndex((l) => l.includes('FRESH_COOL'));
  assert.ok(hotIdx >= 0 && coolIdx >= 0);
  assert.ok(hotIdx < coolIdx, 'expected FRESH_HOT before FRESH_COOL inside 0-1h bucket');

  // Tag derivation per token
  const hotLine = lines.find((l) => l.includes('FRESH_HOT'));
  assert.match(hotLine,  /\[runner 🟢\]/);
  const coolLine = lines.find((l) => l.includes('FRESH_COOL'));
  assert.match(coolLine, /\[cooling 🔵\]/);
  const rugLine = lines.find((l) => l.includes('MIDRUG'));
  assert.match(rugLine,  /\[rugged 🔴\]/);
});

test('renderHourlyDigest: empty buckets are skipped (header NOT emitted)', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  // Only a single survivor — the other three buckets must be absent.
  const md = renderHourlyDigest([{
    tokenAddress: 'S1', pairAddress: 'p5', chain: 'solana', symbol: 'SURVIVOR',
    detectedAt: iso(28 * 3600_000),
    athMultiple: 9.0, pctFromAlert: 130, pctFromH24Open: 110,
  }], { thresholdX: 2.0, nowMs: now });

  assert.match(md, /24h\+ · Survivors/);
  assert.ok(!md.includes('0–1h · Fresh migrations'), '0-1h bucket should be hidden');
  assert.ok(!md.includes('1–6h · Early runners'),    '1-6h bucket should be hidden');
  assert.ok(!md.includes('6–12h · Mid-cycle'),       '6-12h bucket should be hidden');
});

test('renderHourlyDigest: 12-24h band funnels into 24h+ bucket (spec gap)', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const md = renderHourlyDigest([{
    tokenAddress: 'T1', pairAddress: 'p1', chain: 'solana', symbol: 'TWEENIE',
    detectedAt: iso(18 * 3600_000),   // 18h — falls in the spec's gap
    athMultiple: 3.0, pctFromAlert: 50, pctFromH24Open: 60,
  }], { thresholdX: 2.0, nowMs: now });
  assert.match(md, /24h\+ · Survivors/);
  assert.match(md, /TWEENIE/);
});

test('renderHourlyDigest: gracefully shows — for missing pctFromH24Open', () => {
  const md = renderHourlyDigest([{
    id: 1, tokenAddress: 'AaaSolMint1', pairAddress: 'pairA', chain: 'solana',
    symbol: 'AAA', detectedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    entryPrice: 0.001, currentPrice: 0.003, athPrice: 0.003,
    athMultiple: 3, pctFromAlert: 200, pctFromH24Open: null,
  }]);
  assert.match(md, /24h —/);
});

test('fmtMultiple / fmtPct / fmtAge / shortAddr smoke checks', () => {
  assert.strictEqual(fmtMultiple(4),     '4.00x');
  assert.strictEqual(fmtMultiple(12.34), '12.3x');
  assert.strictEqual(fmtMultiple(NaN),   '—');

  assert.strictEqual(fmtPct(50),         '+50.0%');
  assert.strictEqual(fmtPct(-12.5),      '-12.5%');
  assert.strictEqual(fmtPct(250),        '+250%');
  assert.strictEqual(fmtPct(NaN),        '—');

  const now = Date.parse('2026-06-15T12:00:00Z');
  assert.strictEqual(fmtAge(new Date(now - 30 * 60_000).toISOString(), now), '30m ago');
  assert.strictEqual(fmtAge(new Date(now -  2 * 3600_000).toISOString(), now), '2h ago');

  assert.strictEqual(shortAddr('AaaSolMint1234567890'), 'AaaS…7890');
  assert.strictEqual(shortAddr('short'), 'short');
});

// ─── Teardown ────────────────────────────────────────────────────────────────

test('cleanup: close & remove tmp DB', () => {
  closeDb();
  try { fs.unlinkSync(TMP_DB); } catch (_) {}
  try { fs.unlinkSync(TMP_DB + '-wal'); } catch (_) {}
  try { fs.unlinkSync(TMP_DB + '-shm'); } catch (_) {}
});
