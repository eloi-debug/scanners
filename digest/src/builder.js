'use strict';

/**
 * builder.js — pure functions that turn DB rows into a Markdown digest.
 *
 * Five sections (in order):
 *   1. Volume of activity        — counts, score band breakdown, by-chain split
 *   2. Volume Authenticity       — organic/suspicious/likely_wash counts + trend
 *   3. Best & worst by score     — top 5 / bottom 5
 *   4. Performance retrospective — for tokens with snapshots: median / best / worst pct change
 *   5. Survivors                 — passed filters AND latest snapshot > entry, ≥ 6h after first alert
 *
 * No I/O — caller passes in a `db` handle. Returns a Markdown string ready for
 * Telegram (parse_mode='Markdown' legacy, same as the rest of our code).
 */

const CHAIN_EMOJI = {
  solana: '🌞',
  base  : '🔵',
  bsc   : '🟡',
  hyperliquid: '⚫',
  ton   : '💎',
  tron  : '🔴',
  ethereum: '🔷',
};

const VA_EMOJI = {
  organic    : '🍀',
  suspicious : '🍋',
  likely_wash: '🚩',
};

// ─── Markdown helpers ────────────────────────────────────────────────────────

function escapeMd(s) {
  if (s == null) return '';
  return String(s).replace(/([_*\[\]\\`])/g, '\\$1');
}

function fmtUsd(v) {
  if (v == null || !Number.isFinite(Number(v))) return 'N/A';
  v = Number(v);
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000)     return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return 'N/A';
  const n = Number(v);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(1)}%`;
}

// DexScreener chain slugs — all our chain keys map 1:1 to dexscreener URL paths.
// Exposed as a map so adding a future chain only requires one line.
const DEX_SLUG = {
  solana     : 'solana',
  base       : 'base',
  bsc        : 'bsc',
  ethereum   : 'ethereum',
  ton        : 'ton',
  tron       : 'tron',
  hyperliquid: 'hyperliquid',
};

/**
 * Build a short DexScreener link for an alert row.
 * Prefers pair_address (more precise — opens straight to the pool chart),
 * falls back to token_address. Returns null when no address is available
 * so callers can omit the link entirely.
 */
function dexLink(alert) {
  const slug = DEX_SLUG[alert.chain];
  const addr = alert.pair_address || alert.token_address;
  if (!slug || !addr) return null;
  return `https://dexscreener.com/${slug}/${addr}`;
}

/**
 * Markdown-format a token row with optional DEX link.
 * Produces "⚙️ *SYM* ([DEX](url))" — DEX is short and never wraps awkwardly.
 */
function tokenTag(alert) {
  const e   = CHAIN_EMOJI[alert.chain] || '⚙️';
  const sym = escapeMd(alert.symbol || '?');
  const url = dexLink(alert);
  return url ? `${e} *${sym}* ([DEX](${url}))` : `${e} *${sym}*`;
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function periodLabel(period) {
  return ({
    daily      : 'Daily',
    weekly     : 'Weekly',
    monthly    : 'Monthly',
    quarterly  : 'Quarterly',
    semiannual : 'Semi-Annual',
    annual     : 'Annual',
  })[period] || period;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

function loadAlerts(db, fromIso, toIso) {
  return db.prepare(`
    SELECT * FROM alerts
    WHERE detected_at >= ? AND detected_at < ?
    ORDER BY detected_at ASC
  `).all(fromIso, toIso);
}

function latestSnapshotFor(db, alertId) {
  return db.prepare(`
    SELECT * FROM token_snapshots
    WHERE alert_id = ?
    ORDER BY taken_at DESC
    LIMIT 1
  `).get(alertId);
}

function snapshotAfter(db, alertId, afterIso) {
  return db.prepare(`
    SELECT * FROM token_snapshots
    WHERE alert_id = ? AND taken_at >= ?
    ORDER BY taken_at ASC
    LIMIT 1
  `).get(alertId, afterIso);
}

// ─── Sections ────────────────────────────────────────────────────────────────

// Chains the system actively scans. Order = display order in the header.
// Solana shown as $SOL even though the chain key is 'solana' (kept short).
const COVERAGE = [
  { ticker: 'SOL',  emoji: CHAIN_EMOJI.solana },
  { ticker: 'BASE', emoji: CHAIN_EMOJI.base },
  { ticker: 'BSC',  emoji: CHAIN_EMOJI.bsc },
  { ticker: 'ETH',  emoji: CHAIN_EMOJI.ethereum },
  { ticker: 'TON',  emoji: CHAIN_EMOJI.ton },
  { ticker: 'TRON', emoji: CHAIN_EMOJI.tron },
  { ticker: 'HL',   emoji: CHAIN_EMOJI.hyperliquid },
];

function sectionHeader(period, fromIso, toIso) {
  const from = new Date(fromIso);
  const to   = new Date(toIso);
  const dateStr = period === 'daily'
    ? from.toISOString().slice(0, 10)
    : `${from.toISOString().slice(0, 10)} → ${new Date(to.getTime() - 1).toISOString().slice(0, 10)}`;
  const coverage = COVERAGE.map((c) => `$${c.ticker}${c.emoji}`).join(' ');
  return `📊 *${periodLabel(period)} Trenches Report*\n_${dateStr}_\n_Chains covered: ${coverage}_`;
}

function sectionVolume(alerts) {
  const total = alerts.length;
  if (!total) return '📈 *Activity*\n_No alerts in this period._';

  const bands = { good: 0, warn: 0, danger: 0 };
  const byChain = {};
  for (const a of alerts) {
    if (a.risk_score >= 80) bands.good++;
    else if (a.risk_score >= 50) bands.warn++;
    else bands.danger++;
    byChain[a.chain] = (byChain[a.chain] || 0) + 1;
  }
  const chainLines = Object.entries(byChain)
    .sort((x, y) => y[1] - x[1])
    .map(([c, n]) => ` ├─ ${CHAIN_EMOJI[c] || '⚙️'} ${escapeMd(c)}: *${n}*`);
  if (chainLines.length) chainLines[chainLines.length - 1] =
    chainLines[chainLines.length - 1].replace('├─', '└─');

  return [
    `📈 *Activity*`,
    ` ├─ Total alerts: *${total}*`,
    ` ├─ 🟢 Good (≥80):    *${bands.good}*`,
    ` ├─ 🟡 Warning (50-79): *${bands.warn}*`,
    ` └─ 🔴 Danger (<50):  *${bands.danger}*`,
    ``,
    `🔗 *By chain*`,
    ...chainLines,
  ].join('\n');
}

function sectionVolumeAuthenticity(alerts) {
  const haveVa = alerts.filter((a) => a.va_band);
  if (!haveVa.length) {
    return '🤖 *Volume Authenticity*\n_No VA data this period._';
  }
  const counts = { organic: 0, suspicious: 0, likely_wash: 0 };
  for (const a of haveVa) {
    if (counts[a.va_band] != null) counts[a.va_band]++;
  }
  const total = haveVa.length;
  const pct = (n) => ((n / total) * 100).toFixed(0);
  return [
    `🤖 *Volume Authenticity* (${total} scored)`,
    ` ├─ ${VA_EMOJI.organic} Organic:     *${counts.organic}* (${pct(counts.organic)}%)`,
    ` ├─ ${VA_EMOJI.suspicious} Suspicious:  *${counts.suspicious}* (${pct(counts.suspicious)}%)`,
    ` └─ ${VA_EMOJI.likely_wash} Likely wash: *${counts.likely_wash}* (${pct(counts.likely_wash)}%)`,
  ].join('\n');
}

function sectionBestWorst(alerts) {
  const scored = alerts.filter((a) => a.risk_score != null);
  if (!scored.length) return '';
  const sorted = [...scored].sort((a, b) => b.risk_score - a.risk_score);
  const top5    = sorted.slice(0, 5);
  const bottom5 = sorted.slice(-5).reverse();

  const fmtRow = (a) => ` • ${tokenTag(a)} — ${a.risk_score}/100`;
  const lines = [
    `🏆 *Best by score*`,
    ...top5.map(fmtRow),
  ];
  // Only show bottom5 if it differs from top5 (when total < 10).
  const overlap = top5.some((t) => bottom5.find((b) => b.id === t.id));
  if (!overlap && bottom5.length) {
    lines.push('', `💩 *Worst by score*`, ...bottom5.map(fmtRow));
  }
  return lines.join('\n');
}

function sectionPerformance(db, alerts) {
  // For every alert, find latest snapshot's pct_change_from_entry.
  const pcts = [];
  let bestRow = null, worstRow = null;
  for (const a of alerts) {
    const snap = latestSnapshotFor(db, a.id);
    if (!snap || snap.pct_change_from_entry == null) continue;
    const p = snap.pct_change_from_entry;
    pcts.push(p);
    if (bestRow  == null || p > bestRow.p)  bestRow  = { a, p };
    if (worstRow == null || p < worstRow.p) worstRow = { a, p };
  }
  if (!pcts.length) {
    return '📉 *Performance retrospective*\n_No price snapshots yet._';
  }
  const med = median(pcts);
  const fmtTok = (row) => {
    if (!row) return 'N/A';
    return `${tokenTag(row.a)} ${fmtPct(row.p)}`;
  };
  return [
    `📉 *Performance retrospective*`,
    ` ├─ Tokens snapshotted: *${pcts.length}*`,
    ` ├─ Median move from entry: *${fmtPct(med)}*`,
    ` ├─ Best:  ${fmtTok(bestRow)}`,
    ` └─ Worst: ${fmtTok(worstRow)}`,
  ].join('\n');
}

function sectionSurvivors(db, alerts) {
  // Definition: passed scanner filters (i.e. alert exists), AND have a
  // snapshot taken ≥6h after first alert showing price > entry_price.
  // We use the FIRST snapshot ≥6h post-detection so survivors must hold for
  // at least 6h, not just spike-recover at any random point.
  const survivors = [];
  for (const a of alerts) {
    if (a.entry_price == null) continue;
    const sixHoursLater = new Date(new Date(a.detected_at).getTime() + 6 * 3600_000).toISOString();
    const snap = snapshotAfter(db, a.id, sixHoursLater);
    if (!snap || snap.price_usd == null) continue;
    if (snap.price_usd > a.entry_price) {
      survivors.push({ a, snap, pct: snap.pct_change_from_entry });
    }
  }
  if (!survivors.length) {
    return '🛡️ *Survivors* (>entry price 6h after first alert)\n_None this period._';
  }
  survivors.sort((x, y) => (y.pct ?? 0) - (x.pct ?? 0));
  const top = survivors.slice(0, 10);
  const fmtRow = (s) => ` • ${tokenTag(s.a)} — ${fmtPct(s.pct)} (score ${s.a.risk_score}/100)`;
  return [
    `🛡️ *Survivors* — ${survivors.length} of ${alerts.length} (>entry, 6h+ post-alert)`,
    ...top.map(fmtRow),
  ].join('\n');
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Build a digest as Markdown.
 * @param {object} opts
 * @param {object} opts.db   — better-sqlite3 handle
 * @param {'daily'|'weekly'|'monthly'} opts.period
 * @param {string} opts.fromIso  — inclusive lower bound, ISO-8601
 * @param {string} opts.toIso    — exclusive upper bound, ISO-8601
 * @returns {string}
 */
function buildDigest({ db, period, fromIso, toIso }) {
  const alerts = loadAlerts(db, fromIso, toIso);
  const sections = [
    sectionHeader(period, fromIso, toIso),
    sectionVolume(alerts),
    sectionVolumeAuthenticity(alerts),
    sectionBestWorst(alerts),
    sectionPerformance(db, alerts),
    sectionSurvivors(db, alerts),
  ].filter(Boolean);
  return sections.join('\n\n');
}

module.exports = { buildDigest };
