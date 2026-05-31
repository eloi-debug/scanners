'use strict';

/**
 * telegram.js — Telegram sender for eth-scanner (self-contained, federated).
 *
 *   - sendText(): plain-text message (boot pings, heartbeats).
 *   - sendAlert(): renders a fully-enriched alert payload via formatAlert()
 *     and sends it. HTML parse mode (token names with `*`/`_` break Markdown).
 *   - Throttles outbound sends to one every TELEGRAM_THROTTLE_MS (default
 *     600ms) per bot token — under Telegram's 30-msg/sec global and per-chat
 *     1-msg/sec limits with margin.
 *   - Native fetch (Node >= 20). No axios.
 *   - DRY_RUN=1/true => logs a preview, never calls the API.
 */

const { createLogger } = require('./logger');

const log = createLogger('telegram');

const API_BASE            = 'https://api.telegram.org';
const DEFAULT_THROTTLE_MS = parseInt(process.env.TELEGRAM_THROTTLE_MS, 10) || 600;
const SEND_TIMEOUT_MS     = parseInt(process.env.TELEGRAM_TIMEOUT_MS, 10) || 8000;
const DRY_RUN             = (() => {
  const v = String(process.env.DRY_RUN || '').trim().toLowerCase();
  return v === '1' || v === 'true';
})();

// ─── Throttling — one FIFO queue per bot token ──────────────────────────────
const queues = new Map(); // botToken -> { chain: Promise<void>, lastSentAt: number }

function getQueue(botToken) {
  let q = queues.get(botToken);
  if (!q) {
    q = { chain: Promise.resolve(), lastSentAt: 0 };
    queues.set(botToken, q);
  }
  return q;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// ─── Formatting helpers ──────────────────────────────────────────────────────

/**
 * Format a USD amount:
 *   < 1000   → $X.XX
 *   < 1e6    → $12.5K
 *   < 1e9    → $1.2M
 *   ≥ 1e9    → $1.2B
 * Non-finite / null → 'N/A'.
 */
function formatUsd(v) {
  if (v == null || !Number.isFinite(v)) return 'N/A';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

/**
 * Format an age given in SECONDS:
 *   < 60s  → Xs
 *   < 60m  → Xm
 *   < 24h  → Xh Ym
 *   else   → Xd Yh
 * Non-finite / null → 'N/A'.
 */
function formatAge(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return 'N/A';
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) {
    const remM = m % 60;
    return `${h}h ${remM}m`;
  }
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return `${d}d ${remH}h`;
}

/** Percentages with 0 decimals (signed for change). */
function formatPct(v) {
  if (v == null || !Number.isFinite(v)) return 'N/A';
  return `${Math.round(v)}%`;
}

function formatChange(v) {
  if (v == null || !Number.isFinite(v)) return 'N/A';
  const r = Math.round(v);
  return `${r >= 0 ? '+' : ''}${r}%`;
}

/** Escape HTML active characters for parse_mode=HTML. */
function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Compute the flags array from an enriched payload + thresholds.
 *   - high_top5: top5 ≥ MAX_TOP5_HOLDER_PCT (uses effectiveTopPct —
 *     top10HolderPct preferred, falling back to top5HolderPct proxy).
 *   - high_dev: dev share ≥ MAX_DEV_SHARE_PCT.
 *   - low_volume_per_holder: holders > 0 AND volH1 / holders < $5.
 *   - age_mismatch: |onChainAgeSec − (now − pairCreatedAtMs)/1000| > 300.
 *   - airdrop_heavy: acquisitionMix.airdrop / totalHolders > 0.3 (>30% airdropped).
 *   - holders_shrinking: holderChangeH1.change < -5 (lost >5 holders in last hour).
 */
function computeFlags(p, thresholds) {
  const flags = [];
  const t = thresholds || {};

  // Use effectiveTopPct (Moralis top10 preferred, on-chain top5 proxy as fallback).
  const effectiveTopPct = p.top10HolderPct ?? p.top5HolderPct;
  if (effectiveTopPct != null && t.maxTop5HolderPct != null &&
      effectiveTopPct >= t.maxTop5HolderPct) {
    flags.push('high_top5');
  }
  if (p.devSharePct != null && t.maxDevSharePct != null &&
      p.devSharePct >= t.maxDevSharePct) {
    flags.push('high_dev');
  }
  if (p.holders != null && p.holders > 0 && Number.isFinite(p.volumeH1)) {
    if (p.volumeH1 / p.holders < 5) flags.push('low_volume_per_holder');
  }
  if (Number.isFinite(p.ageSeconds) && Number.isFinite(p.dexPairCreatedAtMs)) {
    const dexAgeSec = (Date.now() - p.dexPairCreatedAtMs) / 1000;
    if (Math.abs(p.ageSeconds - dexAgeSec) > 300) flags.push('age_mismatch');
  }
  // Moralis-derived flags.
  if (p.acquisitionMix && p.holders > 0) {
    if (p.acquisitionMix.airdrop / p.holders > 0.3) flags.push('airdrop_heavy');
  }
  if (p.holderChangeH1 && p.holderChangeH1.change < -5) {
    flags.push('holders_shrinking');
  }
  return flags;
}

/**
 * Render a fully-enriched alert payload to a Telegram HTML string.
 *
 * When Moralis data is present, renders two richer lines:
 *   👥 Holders: 142  (+5 1h, +12 24h)
 *   🎯 Top10: 38%  •  Top25: 52%  •  Dev: 4%
 *   🧪 Acq: 89 swap / 50 transfer / 3 airdrop
 *
 * When Moralis is null, falls back to old single line:
 *   👥 Holders: N/A • Top5: 32% • Dev: 4%
 *
 * Expected payload fields (numbers may be null → shown as N/A):
 *   tier ('firehose'|'alpha'), name, symbol, tokenAddress, pairAddress,
 *   dexId, labels[], variant, ageSeconds, liquidityUsd, marketCap, fdv,
 *   priceUsd, volumeH1, volumeH24, txnsH1Buys, txnsH1Sells, holders,
 *   holderChangeH1, holderChangeH24, acquisitionMix,
 *   top5HolderPct, top10HolderPct, top25HolderPct,
 *   devSharePct, priceChangeH1, priceChangeH24, flags[],
 *   links{ explorer, dexscreener }.
 */
function formatAlert(p) {
  const isAlpha = p.tier === 'alpha';
  const header  = isAlpha
    ? '🟢 Ethereum — new token (ALPHA)'
    : '🔥 Ethereum — new token (FIREHOSE)';

  const name = escapeHtml(p.name || p.symbol || 'Unknown');
  const sym  = escapeHtml(p.symbol || '');

  // Pair venue label: prefer DexScreener dexId + labels (e.g. "uniswap v3"),
  // fall back to the on-chain variant.
  let venue = p.variant || '';
  if (p.dexId) {
    const lbl = Array.isArray(p.labels) && p.labels.length ? `-${p.labels.join('/')}` : '';
    venue = `${p.dexId}${lbl}`;
  }

  const liq   = formatUsd(p.liquidityUsd);
  const mc    = formatUsd(p.marketCap);
  const fdv   = formatUsd(p.fdv);
  const price = (p.priceUsd != null && Number.isFinite(p.priceUsd))
    ? `$${trimPrice(p.priceUsd)}`
    : 'N/A';
  const volH1  = formatUsd(p.volumeH1);
  const volH24 = formatUsd(p.volumeH24);

  const buys  = Number.isFinite(p.txnsH1Buys)  ? p.txnsH1Buys  : 'N/A';
  const sells = Number.isFinite(p.txnsH1Sells) ? p.txnsH1Sells : 'N/A';

  const dev = p.devSharePct == null ? 'N/A' : formatPct(p.devSharePct);

  const chg1  = formatChange(p.priceChangeH1);
  const chg24 = formatChange(p.priceChangeH24);

  const flags = Array.isArray(p.flags) ? p.flags : [];
  const flagsLine = flags.length
    ? `\n⚠️ Flags: ${escapeHtml(flags.join(', '))}\n`
    : '';

  const explorer = p.links && p.links.explorer
    ? p.links.explorer
    : `https://etherscan.io/token/${p.tokenAddress}`;
  const dexUrl = p.links && p.links.dexscreener
    ? p.links.dexscreener
    : `https://dexscreener.com/ethereum/${p.pairAddress}`;

  const passedLine = isAlpha ? '🟢 PASSED THRESHOLDS\n\n' : '';

  // ─── Holder lines: Moralis-rich vs legacy fallback ───────────────────────
  let holderLines;

  const hasMoralis = p.holders != null; // totalHolders present → Moralis responded

  if (hasMoralis) {
    // Line 1: holders count + optional change parenthetical.
    const holdersStr = String(p.holders);
    let changeParens = '';
    if (p.holderChangeH1 != null && p.holderChangeH24 != null) {
      const sign1  = p.holderChangeH1.change  >= 0 ? '+' : '';
      const sign24 = p.holderChangeH24.change >= 0 ? '+' : '';
      changeParens = ` (${sign1}${p.holderChangeH1.change} 1h, ${sign24}${p.holderChangeH24.change} 24h)`;
    }
    const line1 = `👥 Holders: ${holdersStr}${changeParens}`;

    // Line 2: top10 / top25 / dev.
    const top10Str = p.top10HolderPct != null ? formatPct(p.top10HolderPct) : 'N/A';
    const top25Str = p.top25HolderPct != null ? formatPct(p.top25HolderPct) : 'N/A';
    const line2 = `🎯 Top10: ${top10Str}  •  Top25: ${top25Str}  •  Dev: ${dev}`;

    // Line 3: acquisition mix (only when present AND totalHolders > 0).
    let line3 = '';
    if (p.acquisitionMix && p.holders > 0) {
      const { swap, transfer, airdrop } = p.acquisitionMix;
      line3 = `\n🧪 Acq: ${swap} swap / ${transfer} transfer / ${airdrop} airdrop`;
    }

    holderLines = `${line1}\n${line2}${line3}`;
  } else {
    // Legacy fallback: single line with top5 proxy.
    const holders5 = Number.isFinite(p.holders) ? String(p.holders) : 'N/A';
    const top5     = p.top5HolderPct == null ? 'N/A' : formatPct(p.top5HolderPct);
    holderLines = `👥 Holders: ${holders5} • Top5: ${top5} • Dev: ${dev}`;
  }

  return (
    `${passedLine}${header}\n\n` +
    `📛 ${name} (${sym})\n` +
    `🔑 Token: <code>${escapeHtml(p.tokenAddress)}</code>\n` +
    `🧱 Pair: <code>${escapeHtml(p.pairAddress)}</code>  •  ${escapeHtml(venue)}\n\n` +
    `⏱ Age: ${formatAge(p.ageSeconds)}\n` +
    `💧 Liq: ${liq}\n` +
    `📈 MC: ${mc}  •  FDV: ${fdv}\n` +
    `💲 Price: ${price}\n` +
    `📊 Vol 1h: ${volH1}  •  24h: ${volH24}\n` +
    `🔁 Txns 1h: ${buys} buys / ${sells} sells\n` +
    `${holderLines}\n` +
    `📉 Change: 1h ${chg1}  •  24h ${chg24}\n` +
    flagsLine +
    `\n🔗 <a href="${explorer}">Etherscan</a> • <a href="${dexUrl}">Dexscreener</a>`
  );
}

/** Trim a small price for display without scientific notation noise. */
function trimPrice(v) {
  if (v >= 1) return v.toFixed(4);
  if (v >= 0.0001) return v.toFixed(6);
  // Very small: use up to 12 significant digits, strip trailing zeros.
  return Number(v.toPrecision(4)).toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
}

// ─── Send ────────────────────────────────────────────────────────────────────
async function postMessage(botToken, chatId, text, opts = {}) {
  const url = `${API_BASE}/bot${botToken}/sendMessage`;
  // parseMode: undefined => HTML (default); null/'' => omit (plain text).
  // Using `in` so callers can explicitly pass null to send plain text.
  const parseMode = ('parseMode' in opts) ? opts.parseMode : 'HTML';
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: opts.disablePreview ?? true,
  };
  if (parseMode) body.parse_mode = parseMode;

  const ctrl = new AbortController();
  const timeoutHandle = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.ok) {
      const desc = data.description || `HTTP ${res.status}`;
      // Parse failure → retry as plain text so the alert still lands.
      if (/can't parse entities/i.test(desc) && parseMode) {
        log.warn('HTML parse failed; retrying as plain text', { desc });
        const retryBody = { ...body };
        delete retryBody.parse_mode;
        const r2 = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(retryBody),
        });
        const d2 = await r2.json().catch(() => ({}));
        if (r2.ok && d2.ok) return { ok: true, messageId: d2.result?.message_id };
        return { ok: false, error: d2.description || `HTTP ${r2.status}` };
      }
      return { ok: false, error: desc };
    }
    return { ok: true, messageId: data.result?.message_id };
  } catch (err) {
    if (err.name === 'AbortError') return { ok: false, error: 'timeout' };
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * Send a plain-text message. Useful for boot pings + heartbeats.
 */
async function sendText(chatId, text, opts = {}) {
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return { ok: false, error: 'missing_bot_token' };
  if (!chatId)   return { ok: false, error: 'missing_chat_id' };

  if (DRY_RUN) {
    log.warn('DRY_RUN — text not sent', { chatId, preview: text.slice(0, 120) });
    return { ok: true, skipped: true };
  }

  const q = getQueue(botToken);
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;
  const job = q.chain.then(async () => {
    const elapsed = Date.now() - q.lastSentAt;
    if (elapsed < throttleMs) await sleep(throttleMs - elapsed);
    const r = await postMessage(botToken, chatId, text, { parseMode: null });
    q.lastSentAt = Date.now();
    if (!r.ok) log.error('text send failed', { chatId, error: r.error });
    return r;
  });
  q.chain = job.catch(() => {});
  return job;
}

/**
 * Send a rendered ETH alert payload to a Telegram chat (throttled FIFO).
 * `alert` is the full enriched payload (see formatAlert).
 */
async function sendAlert(chatId, alert, opts = {}) {
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;

  if (!botToken) {
    log.error('TELEGRAM_BOT_TOKEN not set — alert skipped');
    return { ok: false, error: 'missing_bot_token' };
  }
  if (!chatId) {
    log.error('chatId is required — alert skipped');
    return { ok: false, error: 'missing_chat_id' };
  }

  const text = formatAlert(alert);

  if (DRY_RUN) {
    log.warn('DRY_RUN — alert not sent', {
      tier: alert.tier, symbol: alert.symbol, chatId, chars: text.length,
    });
    return { ok: true, skipped: true };
  }

  const q = getQueue(botToken);
  const job = q.chain.then(async () => {
    const elapsed = Date.now() - q.lastSentAt;
    if (elapsed < throttleMs) await sleep(throttleMs - elapsed);
    const result = await postMessage(botToken, chatId, text);
    q.lastSentAt = Date.now();
    if (result.ok) {
      log.info('alert sent', { tier: alert.tier, symbol: alert.symbol, chatId, messageId: result.messageId });
    } else {
      log.error('alert send failed', { tier: alert.tier, symbol: alert.symbol, chatId, error: result.error });
    }
    return result;
  });
  q.chain = job.catch(() => {});
  return job;
}

module.exports = {
  sendText,
  sendAlert,
  formatAlert,
  computeFlags,
  formatUsd,
  formatAge,
  _escapeHtml: escapeHtml,
};
