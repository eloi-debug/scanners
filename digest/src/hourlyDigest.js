'use strict';

/**
 * hourlyDigest.js — formatter for the hourly Solana runners report.
 *
 * Renders one Telegram message containing every alert with
 * athMultiple ≥ HOURLY_RUNNERS_THRESHOLD_X (default 2.0). When the input
 * is empty the caller silent-skips (no message at all — see run.js).
 *
 * Per Eloi's spec we show three columns for every runner:
 *   col 1: ATH multiple since alert   (e.g. "4.2x peak")
 *   col 2: current % from alert       (e.g. "now +315%")
 *   col 3: 24h % from DexScreener     (e.g. "24h +88%")
 *
 * If `priceChangeH24Pct` is missing we render "24h —" rather than fail.
 *
 * Output is Markdown (matches the existing daily/weekly digest style)
 * with `parse_mode: 'Markdown'`. The telegram sender already has a
 * "fallback to plain text on parse error" branch, so a stray asterisk
 * in a token name never silently drops the message.
 */

const TZ_LABEL = process.env.HOURLY_RUNNERS_TZ_LABEL || 'UTC';

// ─── Tiny formatting helpers ────────────────────────────────────────────────

function fmtMultiple(x) {
  if (!Number.isFinite(x)) return '—';
  return `${x.toFixed(x >= 10 ? 1 : 2)}x`;
}

function fmtPct(p) {
  if (!Number.isFinite(p)) return '—';
  const sign = p >= 0 ? '+' : '';
  // Drop fractional part once we're past three digits — keeps each row
  // short enough that the three columns fit on a phone screen.
  const v = Math.abs(p) >= 100 ? Math.round(p) : p.toFixed(1);
  return `${sign}${v}%`;
}

function fmtAge(detectedAt, nowMs = Date.now()) {
  if (!detectedAt) return '—';
  const t = Date.parse(detectedAt);
  if (!Number.isFinite(t)) return '—';
  const mins = Math.max(0, Math.round((nowMs - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m ? `${h}h${m}m ago` : `${h}h ago`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d${rh}h ago` : `${d}d ago`;
}

function fmtTimestamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  // YYYY-MM-DD HH:00 — anchored to the top of the hour because the timer
  // fires OnCalendar=hourly. Showing minutes other than :00 would imply
  // we re-checked mid-hour, which we don't.
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:00`;
}

function shortAddr(addr) {
  if (!addr) return '';
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

function dexscreenerLink(chain, pair) {
  if (!pair) return '';
  return `https://dexscreener.com/${chain}/${pair}`;
}

// Markdown's special chars inside link text need to be neutralised so the
// Telegram parser doesn't choke. We only worry about [ ] which are the
// link delimiters themselves.
function safeText(s) {
  if (!s) return '';
  return String(s).replace(/[\[\]]/g, '');
}

// ─── Public renderer ────────────────────────────────────────────────────────

/**
 * Render the Telegram Markdown for the hourly runners digest.
 *
 * @param {Array<object>} runners  output of runners.buildRunners()
 * @param {{ thresholdX?: number, nowMs?: number }} [opts]
 * @returns {string}  empty string when runners is empty (caller silent-skips)
 */
function renderHourlyDigest(runners, opts = {}) {
  if (!Array.isArray(runners) || runners.length === 0) return '';

  const thresholdX = opts.thresholdX ?? 2.0;
  const nowMs = opts.nowMs ?? Date.now();
  const headerTime = fmtTimestamp(nowMs);

  const lines = [];
  lines.push(`🏃 *Hourly Solana runners* · ${headerTime} ${TZ_LABEL}`);
  lines.push(`_${runners.length} token${runners.length === 1 ? '' : 's'} ≥ ${fmtMultiple(thresholdX)} ATH since alert_`);
  lines.push('');

  runners.forEach((r, i) => {
    const idx = i + 1;
    const sym = safeText(r.symbol) || safeText(r.name) || shortAddr(r.tokenAddress);
    const link = dexscreenerLink(r.chain, r.pairAddress);
    const headLabel = link
      ? `[${sym}](${link})`
      : `\`${sym}\``;

    // Row 1 — symbol + 3 metric columns
    lines.push(
      `${idx}. *${headLabel}*  ` +
      `${fmtMultiple(r.athMultiple)} peak  ·  ` +
      `now ${fmtPct(r.pctFromAlert)}  ·  ` +
      `24h ${fmtPct(r.pctFromH24Open)}`
    );
    // Row 2 — short addr + age. Indented for visual grouping.
    lines.push(`   \`${shortAddr(r.tokenAddress)}\` · alerted ${fmtAge(r.detectedAt, nowMs)}`);
  });

  return lines.join('\n');
}

module.exports = {
  renderHourlyDigest,
  // exposed for tests
  fmtMultiple,
  fmtPct,
  fmtAge,
  fmtTimestamp,
  shortAddr,
};
