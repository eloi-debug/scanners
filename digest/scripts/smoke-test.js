'use strict';

/**
 * Smoke test: writes synthetic alerts + snapshots, then prints all three
 * digest periods. Uses an in-memory DB-shaped temp file under /tmp so the
 * real digest.db is untouched.
 */

const path = require('path');
const fs   = require('fs');
const os   = require('os');

const TMP = path.join(os.tmpdir(), `digest-smoke-${Date.now()}.db`);
process.env.DIGEST_DB_PATH = TMP;
process.env.DRY_RUN = 'true';

const { getDb, closeDb } = require('../src/db');
const { recordAlert } = require('../src/recorder');
const { buildDigest } = require('../src/builder');

const db = getDb();

// ─── Seed alerts ─────────────────────────────────────────────────────────────
const now = Date.now();
const HOURS = 3600_000;

// Solana alerts (solscanner shape)
const solAlerts = [
  ['PEPE2', 'organic', 92, null, 0.0001, now - 18 * HOURS, 'pass'],
  ['MOON',  'suspicious', 67, 35,  0.005,  now - 16 * HOURS, 'pass'],
  ['SCAM',  'likely_wash', 28, 78, 0.0002, now - 14 * HOURS, 'fail'],
  ['DOGE3', 'organic', 88, 5,     0.0003, now - 12 * HOURS, 'pass'],
  ['BOT',   'likely_wash', 35, 60, 0.001,  now - 10 * HOURS, 'warn'],
  ['CHAD',  'suspicious', 71, 25,  0.002,  now - 8 * HOURS,  'pass'],
];
for (const [sym, band, score, bri, price, ts, hp] of solAlerts) {
  recordAlert({
    detectedAt: new Date(ts).toISOString(),
    pair: {
      baseToken: { name: sym, symbol: sym, address: `So1${sym}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` },
      pairAddress: `Pair${sym}1234567890`,
      liquidity: { usd: 50000 + Math.random() * 100000 },
      priceUsd: price,
      volume: { m5: 1500, h24: 250000 },
    },
    score,
    label: score >= 80 ? 'Good' : score >= 50 ? 'Warning' : 'Danger',
    volumeAuthenticity: { ok: true, band, score: band === 'organic' ? 9 : band === 'suspicious' ? 47 : 88,
                          confidence: 'high', sample: { swaps_inspected: 200, unique_signers: 135 } },
    bundles: bri != null ? { avg_bri: bri, status: 'OK' } : null,
    honeypotStatus: hp,
  });
}

// Base alerts (unified shape)
recordAlert({
  chain: 'base', tokenAddress: '0xBaseToken1', pairAddress: '0xBasePair1',
  symbol: 'ABC', name: 'Alpha Bravo', ageMinutes: 12, liquidityUsd: 80000,
  volume5mUsd: 12000, txns5m: 45, holderCount: 220, riskScore: 88,
  subScores: { liquidity: 22, volumeRatio: 22, deployer: 22, holders: 22 },
  reasons: ['ok'], flags: [],
  links: { dexscreener: 'x', explorer: 'x', chart: 'x' },
  detectedAt: new Date(now - 9 * HOURS).toISOString(),
  priceUsd: 0.01,
});
recordAlert({
  chain: 'base', tokenAddress: '0xBaseToken2', pairAddress: '0xBasePair2',
  symbol: 'XYZ', name: 'Xanadu', ageMinutes: 8, liquidityUsd: 25000,
  volume5mUsd: 8000, txns5m: 30, holderCount: 80, riskScore: 55,
  subScores: { liquidity: 12, volumeRatio: 18, deployer: 13, holders: 12 },
  reasons: ['ok'], flags: ['low-holders'],
  links: { dexscreener: 'x', explorer: 'x', chart: 'x' },
  detectedAt: new Date(now - 7 * HOURS).toISOString(),
  priceUsd: 0.0005,
});

// BSC alert
recordAlert({
  chain: 'bsc', tokenAddress: '0xBscToken1', pairAddress: '0xBscPair1',
  symbol: 'PUMP', name: 'PumpCoin', ageMinutes: 5, liquidityUsd: 40000,
  volume5mUsd: 6000, txns5m: 22, holderCount: 110, riskScore: 72,
  subScores: { liquidity: 18, volumeRatio: 20, deployer: 20, holders: 14 },
  reasons: ['ok'], flags: [],
  links: { dexscreener: 'x', explorer: 'x', chart: 'x' },
  detectedAt: new Date(now - 6 * HOURS).toISOString(),
  priceUsd: 0.02,
});

// ─── Seed snapshots ──────────────────────────────────────────────────────────
// For each alert: latest snapshot 1h ago, and one ≥6h after detection (for
// survivors check).
const alertRows = db.prepare('SELECT id, symbol, entry_price, detected_at FROM alerts').all();
const insertSnap = db.prepare(`
  INSERT INTO token_snapshots
    (alert_id, taken_at, price_usd, liquidity_usd, volume_5m_usd, volume_24h_usd, pct_change_from_entry)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

for (const r of alertRows) {
  const entry = r.entry_price ?? 0.001;
  // 6h-after snapshot
  const sixH = new Date(new Date(r.detected_at).getTime() + 7 * HOURS).toISOString();
  // Make survivors heavily skewed by symbol
  const sixHPrice =
    r.symbol === 'PEPE2' ? entry * 2.27 :
    r.symbol === 'ABC'   ? entry * 1.44 :
    r.symbol === 'CHAD'  ? entry * 1.12 :
    r.symbol === 'DOGE3' ? entry * 1.05 :
    r.symbol === 'PUMP'  ? entry * 0.92 :
    entry * 0.4;
  insertSnap.run(r.id, sixH, sixHPrice, 50000, 800, 100000, ((sixHPrice - entry)/entry)*100);

  // Latest snapshot
  const latest = new Date(now - HOURS).toISOString();
  const latestPrice = sixHPrice * (0.85 + Math.random() * 0.4);
  insertSnap.run(r.id, latest, latestPrice, 50000, 800, 100000, ((latestPrice - entry)/entry)*100);
}

// ─── Render all three periods ───────────────────────────────────────────────
const fromIso = new Date(now - 24 * HOURS).toISOString();
const toIso   = new Date(now).toISOString();

console.log('============ DAILY ============\n');
console.log(buildDigest({ db, period: 'daily', fromIso, toIso }));
console.log('\n\n============ WEEKLY ============\n');
console.log(buildDigest({ db, period: 'weekly', fromIso: new Date(now - 7*24*HOURS).toISOString(), toIso }));
console.log('\n\n============ MONTHLY ============\n');
console.log(buildDigest({ db, period: 'monthly', fromIso: new Date(now - 30*24*HOURS).toISOString(), toIso }));

closeDb();
fs.unlinkSync(TMP);
console.log('\n\n[smoke-test] OK — all three digests rendered.');
