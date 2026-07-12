'use strict';

/**
 * telegram.js
 * Chain-agnostic Telegram alert sender.
 *
 *   - Accepts the unified alert object defined in alertSchema.js
 *   - Renders Markdown with chain-emoji prefix
 *   - Throttles outbound sends to one every TELEGRAM_THROTTLE_MS (default 600ms)
 *     per bot token, keeping us under Telegram's 30-msg/sec global limit and
 *     the per-chat 1-msg/sec limit with margin.
 *   - Native fetch (Node >= 20). No axios.
 *   - DRY_RUN=true => logs the preview, never calls the API.
 */

const { validateAlert } = require('./alertSchema');
const { createLogger } = require('./logger');

const log = createLogger('telegram');

const API_BASE        = 'https://api.telegram.org';
const DEFAULT_THROTTLE_MS = parseInt(process.env.TELEGRAM_THROTTLE_MS, 10) || 600;
const SEND_TIMEOUT_MS = parseInt(process.env.TELEGRAM_TIMEOUT_MS, 10) || 8000;
const DRY_RUN         = ['1', 'true'].includes(String(process.env.DRY_RUN || '').trim().toLowerCase());

const CHAIN_EMOJI = {
  base        : '🔵',
  bsc         : '🟡',
  hyperliquid : '⚫',
  ton         : '💎',
  tron        : '🔴',
  robinhood   : '🏹',
};

const CHAIN_LABEL = {
  base        : 'Base',
  bsc         : 'BNB Chain',
  hyperliquid : 'Hyperliquid',
  ton         : 'TON',
  tron        : 'Tron',
  robinhood   : 'Robinhood Chain',
};

// ─── Throttling ──────────────────────────────────────────────────────────────
// One FIFO queue per botToken. Within a single scanner process there's exactly
// one token, but the structure keeps things correct if the same shared module
// were ever used by a multi-bot orchestrator.

const queues = new Map(); // queueId -> { chain: Promise<void>, lastSentAt: number }

// Queue identity is botToken plus an optional queueKey. A distinct queueKey
// gives a logically separate FIFO + throttle window — used so the
// high-conviction master feed isn't stuck behind a backlog of per-chain
// alerts (F6). Telegram's limits are per-chat, so two queues to two different
// chats stay within bounds.
function getQueue(botToken, queueKey) {
  const id = queueKey ? `${botToken}:${queueKey}` : botToken;
  let q = queues.get(id);
  if (!q) {
    q = { chain: Promise.resolve(), lastSentAt: 0 };
    queues.set(id, q);
  }
  return q;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

function fmtUsd(v) {
  if (!Number.isFinite(v)) return 'N/A';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000)     return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

function fmtNum(v) {
  if (!Number.isFinite(v)) return 'N/A';
  return v.toLocaleString('en-US');
}

function fmtAge(minutes) {
  if (!Number.isFinite(minutes)) return 'N/A';
  if (minutes < 1)   return `${Math.round(minutes * 60)}s`;
  if (minutes < 60)  return `${minutes.toFixed(1)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

/**
 * Escape Telegram legacy-Markdown active characters in user-derived strings.
 * (We use parse_mode=Markdown, not MarkdownV2, to match solscanner's working
 *  pattern. Legacy Markdown treats _ * ` [ as entity delimiters.)
 */
function escapeMd(s) {
  return String(s ?? '').replace(/([_*\[\]\\`])/g, '\\$1');
}

function scoreEmoji(score) {
  if (score >= 80) return '🟢';
  if (score >= 60) return '🟡';
  if (score >= 40) return '🟠';
  return '🔴';
}

/**
 * Render an alert object to a Telegram Markdown string.
 * @param {object} alert - validated alert object (see alertSchema.js)
 * @returns {string}
 */
function renderAlert(alert) {
  const emoji = CHAIN_EMOJI[alert.chain] || '🔹';
  const label = CHAIN_LABEL[alert.chain] || alert.chain;

  const name   = escapeMd(alert.name);
  const sym    = escapeMd(alert.symbol);
  const tokAddr = `\`${alert.tokenAddress}\``;
  const pairAddr = alert.pairAddress ? `\`${alert.pairAddress}\`` : '_(CLOB — no pair)_';

  const liq = fmtUsd(alert.liquidityUsd);
  const vol = fmtUsd(alert.volume5mUsd);
  const txn = fmtNum(alert.txns5m);
  const holders = (alert.holderCount === null || alert.holderCount === undefined)
    ? 'N/A'
    : fmtNum(alert.holderCount);
  const age = fmtAge(alert.ageMinutes);

  const sse = scoreEmoji(alert.riskScore);
  const sub = alert.subScores;

  const topReasons = (alert.reasons || []).slice(0, 3)
    .map((r) => `• ${escapeMd(r)}`).join('\n');
  const flagsLine = (alert.flags && alert.flags.length)
    ? `\n⚠️ *Flags:* ${alert.flags.map(escapeMd).join(', ')}`
    : '';

  // Telegram disables previews for the message; link target uses dexscreener as
  // the primary call-to-action.
  return (
    `${emoji} *${label} — new token*\n\n` +
    `🪙 *${name}* (${sym})\n` +
    `🔑 Token: ${tokAddr}\n` +
    `📊 Pair:  ${pairAddr}\n\n` +
    `🕐 Age: *${age}*   👥 Holders: *${holders}*\n` +
    `💧 Liq: *${liq}*   ⚡ 5m Vol: *${vol}*   🔁 5m Tx: *${txn}*\n\n` +
    `🛡️ *Risk Score: ${alert.riskScore}/100* ${sse}\n` +
    `  💧 Liq ${sub.liquidity}/25  ` +
    `⚡ Vol ${sub.volumeRatio}/25  ` +
    `👤 Dev ${sub.deployer}/25  ` +
    `👥 Hld ${sub.holders}/25\n` +
    (topReasons ? `\n*Top reasons:*\n${topReasons}` : '') +
    flagsLine +
    `\n\n🔗 [DexScreener](${alert.links.dexscreener}) · ` +
    `[Chart](${alert.links.chart}) · ` +
    `[Explorer](${alert.links.explorer})`
  );
}

// ─── Send ────────────────────────────────────────────────────────────────────

/**
 * POST a raw text message to Telegram. Internal helper.
 * @param {string} botToken
 * @param {string|number} chatId
 * @param {string} text
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean, error?:string, messageId?:number}>}
 */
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
 * Send a unified alert object to a Telegram chat.
 *
 * @param {string|number} chatId   - destination chat / channel / topic
 * @param {object} alert           - alert object matching alertSchema.js
 * @param {object} [opts]
 * @param {string} [opts.botToken] - override env TELEGRAM_BOT_TOKEN
 * @param {number} [opts.throttleMs] - override default throttle
 * @param {string} [opts.queueKey] - separate FIFO/throttle window (e.g. the
 *                 high-conviction master feed). Defaults to the shared queue.
 * @returns {Promise<{ok:boolean, error?:string, skipped?:boolean, messageId?:number}>}
 */
async function sendAlert(chatId, alert, opts = {}) {
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;

  if (!botToken) {
    log.error('TELEGRAM_BOT_TOKEN not set — alert skipped', { chain: alert?.chain });
    return { ok: false, error: 'missing_bot_token' };
  }
  if (!chatId) {
    log.error('chatId is required — alert skipped', { chain: alert?.chain });
    return { ok: false, error: 'missing_chat_id' };
  }

  const { valid, errors } = validateAlert(alert);
  if (!valid) {
    log.error('Alert failed schema validation — skipped', { errors });
    return { ok: false, error: `schema: ${errors.join('; ')}` };
  }

  const text = renderAlert(alert);

  if (DRY_RUN) {
    log.warn('DRY_RUN — alert not sent', {
      chain: alert.chain,
      symbol: alert.symbol,
      score: alert.riskScore,
      chars: text.length,
    });
    return { ok: true, skipped: true };
  }

  // Throttled FIFO send per bot (optionally per queueKey).
  const q = getQueue(botToken, opts.queueKey);
  const job = q.chain.then(async () => {
    const elapsed = Date.now() - q.lastSentAt;
    if (elapsed < throttleMs) await sleep(throttleMs - elapsed);
    const result = await postMessage(botToken, chatId, text);
    q.lastSentAt = Date.now();
    if (result.ok) {
      log.info('alert sent', { chain: alert.chain, symbol: alert.symbol, chatId, score: alert.riskScore, messageId: result.messageId });
    } else {
      log.error('alert send failed', { chain: alert.chain, symbol: alert.symbol, chatId, error: result.error });
    }
    return result;
  });
  // Swallow rejection on the queue chain itself so a single failure doesn't
  // poison subsequent sends.
  q.chain = job.catch(() => {});
  return job;
}

/**
 * Send a plain-text message (no schema). Useful for boot pings and heartbeats.
 * @param {string|number} chatId
 * @param {string} text
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean, error?:string, skipped?:boolean}>}
 */
async function sendText(chatId, text, opts = {}) {
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return { ok: false, error: 'missing_bot_token' };
  if (!chatId)   return { ok: false, error: 'missing_chat_id' };

  if (DRY_RUN) {
    log.warn('DRY_RUN — text not sent', { preview: text.slice(0, 120) });
    return { ok: true, skipped: true };
  }

  const q = getQueue(botToken);
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;
  const job = q.chain.then(async () => {
    const elapsed = Date.now() - q.lastSentAt;
    if (elapsed < throttleMs) await sleep(throttleMs - elapsed);
    const r = await postMessage(botToken, chatId, text, opts);
    q.lastSentAt = Date.now();
    return r;
  });
  q.chain = job.catch(() => {});
  return job;
}

module.exports = {
  sendAlert,
  sendText,
  renderAlert,
  // For unit tests:
  _escapeMd: escapeMd,
  _fmtUsd: fmtUsd,
  _fmtAge: fmtAge,
};
