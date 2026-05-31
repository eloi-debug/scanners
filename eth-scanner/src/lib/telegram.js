'use strict';

/**
 * telegram.js — Telegram sender for eth-scanner (self-contained, federated).
 *
 *   - sendText(): plain-text message (boot pings, firehose lines, heartbeats).
 *   - sendAlert(): renders the unified ETH alert object to Markdown and sends.
 *   - Throttles outbound sends to one every TELEGRAM_THROTTLE_MS (default
 *     600ms) per bot token — under Telegram's 30-msg/sec global and per-chat
 *     1-msg/sec limits with margin.
 *   - Native fetch (Node >= 20). No axios.
 *   - DRY_RUN=1/true => logs a preview, never calls the API.
 *
 * Mirrors scanners/shared/telegram.js formatting/throttle patterns, but lives
 * locally with no schema dependency.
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
function fmtUsd(v) {
  if (!Number.isFinite(v)) return 'N/A';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000)     return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

function fmtAge(minutes) {
  if (!Number.isFinite(minutes)) return 'N/A';
  if (minutes < 1)  return `${Math.round(minutes * 60)}s`;
  if (minutes < 60) return `${minutes.toFixed(1)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

function fmtPct(v) {
  if (!Number.isFinite(v)) return 'N/A';
  return `${v.toFixed(1)}%`;
}

/**
 * Escape Telegram legacy-Markdown active characters in user-derived strings.
 * (We use parse_mode=Markdown, not MarkdownV2.)
 */
function escapeMd(s) {
  return String(s ?? '').replace(/([_*\[\]\\`])/g, '\\$1');
}

/**
 * Render an ETH alert object to a Telegram Markdown string.
 * Fields: name, symbol, tokenAddress, pairAddress, liquidityUsd, ageMinutes,
 *         top5HolderPct, devSharePct, variant, flags, links.
 */
function renderAlert(alert) {
  const name     = escapeMd(alert.name || alert.symbol || 'Unknown');
  const sym      = escapeMd(alert.symbol || '');
  const tokAddr  = `\`${alert.tokenAddress}\``;
  const pairAddr = alert.pairAddress ? `\`${alert.pairAddress}\`` : '_(none)_';

  const liq    = fmtUsd(alert.liquidityUsd);
  const age    = fmtAge(alert.ageMinutes);
  const top5   = alert.top5HolderPct == null ? 'N/A' : fmtPct(alert.top5HolderPct);
  const dev    = alert.devSharePct  == null ? 'N/A' : fmtPct(alert.devSharePct);
  const tier   = alert.tier === 'alpha' ? '🟢 ALPHA' : '🔥 FIREHOSE';

  const flagsLine = (alert.flags && alert.flags.length)
    ? `\n⚠️ *Flags:* ${alert.flags.map(escapeMd).join(', ')}`
    : '';

  return (
    `🟣 *Ethereum — new token* (${tier})\n\n` +
    `🪙 *${name}* (${sym})\n` +
    `🔑 Token: ${tokAddr}\n` +
    `📊 Pair:  ${pairAddr}  [${escapeMd(alert.variant || '')}]\n\n` +
    `🕐 Age: *${age}*\n` +
    `💧 Liq: *${liq}*\n` +
    `👥 Top5: *${top5}*   👤 Dev: *${dev}*` +
    flagsLine +
    `\n\n🔗 [Etherscan](${alert.links.explorer}) · ` +
    `[Dexscreener](${alert.links.dexscreener})`
  );
}

// ─── Send ────────────────────────────────────────────────────────────────────
async function postMessage(botToken, chatId, text, opts = {}) {
  const url = `${API_BASE}/bot${botToken}/sendMessage`;
  const body = {
    chat_id: chatId,
    text,
    parse_mode: opts.parseMode ?? 'Markdown',
    disable_web_page_preview: opts.disablePreview ?? true,
  };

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
      // Markdown parse failure → retry as plain text so the alert still lands.
      if (/can't parse entities/i.test(desc) && body.parse_mode) {
        log.warn('Markdown parse failed; retrying as plain text', { desc });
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
 * Send a plain-text message (no schema). Useful for boot pings, firehose
 * lines and heartbeats.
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
    const r = await postMessage(botToken, chatId, text, opts);
    q.lastSentAt = Date.now();
    if (!r.ok) log.error('text send failed', { chatId, error: r.error });
    return r;
  });
  q.chain = job.catch(() => {});
  return job;
}

/**
 * Send a rendered ETH alert object to a Telegram chat (throttled FIFO).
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

  const text = renderAlert(alert);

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
  renderAlert,
  _escapeMd: escapeMd,
  _fmtUsd: fmtUsd,
  _fmtAge: fmtAge,
};
