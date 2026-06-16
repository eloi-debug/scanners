'use strict';

/**
 * telegram.js — minimal sender for the digest.
 *
 * We don't reuse shared/telegram.js because that one is built around the
 * unified alert object (renders an alert), whereas the digest is a long
 * Markdown report. Different shape, different concerns.
 *
 * If the message is too long for a single Telegram message (>4096 chars)
 * we split on blank-line boundaries. If parsing fails (legacy Markdown is
 * picky about emoji + asterisks), retry once as plain text — exact same
 * fallback strategy as solscanner/telegram.js.
 */

const TELEGRAM_BOT_TOKEN = process.env.DIGEST_BOT_TOKEN;
const TELEGRAM_CHAT_ID   = process.env.DIGEST_CHAT_ID;
const SEND_TIMEOUT_MS    = parseInt(process.env.DIGEST_SEND_TIMEOUT_MS, 10) || 10000;
const DRY_RUN            = String(process.env.DRY_RUN || '').toLowerCase() === 'true';
const MAX_LEN            = 4000;   // a hair under Telegram's 4096

// Hourly-runners channel — separate bot + chat from the main digest so the
// high-frequency hourly posts don't drown the daily/weekly recap. Tokens are
// read lazily inside sendHourlyDigest() so a process that only runs the
// daily digest is never required to set them.
function _hourlyCreds() {
  return {
    botToken: process.env.TELEGRAM_HOURLY_BOT_TOKEN || '',
    chatId:   process.env.TELEGRAM_HOURLY_CHAT_ID   || '',
  };
}

const log = (...args) => console.log('[digest:telegram]', ...args);
const warn = (...args) => console.warn('[digest:telegram]', ...args);

function splitForTelegram(text) {
  if (text.length <= MAX_LEN) return [text];
  const parts = [];
  let buf = '';
  for (const block of text.split(/\n{2,}/)) {
    const candidate = buf ? `${buf}\n\n${block}` : block;
    if (candidate.length > MAX_LEN && buf) {
      parts.push(buf);
      buf = block;
    } else {
      buf = candidate;
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

async function callTelegram(method, payload, botTokenOverride) {
  const token = botTokenOverride || TELEGRAM_BOT_TOKEN;
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.ok === false) {
      throw new Error(`telegram ${method} ${res.status}: ${body?.description || 'unknown'}`);
    }
    return body;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Internal: send a single markdown blob to a specific channel with
 * Markdown→plain-text fallback. Used by both sendDigest() (main channel)
 * and sendHourlyDigest() (separate channel).
 *
 * @param {string} markdown
 * @param {{ botToken:string, chatId:string, channelLabel:string }} target
 * @returns {Promise<{ok:boolean, messages:number, error?:string}>}
 */
async function _sendMarkdownToChannel(markdown, target) {
  if (DRY_RUN) {
    log(`DRY_RUN (${target.channelLabel}) — preview:`);
    console.log(markdown);
    return { ok: true, messages: 0 };
  }
  if (!target.botToken || !target.chatId) {
    return {
      ok: false, messages: 0,
      error: `${target.channelLabel}: bot token or chat id not set`,
    };
  }
  const parts = splitForTelegram(markdown);
  let sent = 0;
  for (const p of parts) {
    try {
      await callTelegram('sendMessage', {
        chat_id: target.chatId,
        text: p,
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
      }, target.botToken);
    } catch (err) {
      warn(`${target.channelLabel}: Markdown send failed, retrying as plain text:`, err.message);
      const plain = p
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/_([^_]+)_/g, '$1')
        .replace(/`([^`]+)`/g, '$1');
      await callTelegram('sendMessage', {
        chat_id: target.chatId,
        text: plain,
        disable_web_page_preview: true,
      }, target.botToken);
    }
    sent++;
  }
  log(`${target.channelLabel}: sent in ${sent} message(s)`);
  return { ok: true, messages: sent };
}

/**
 * Send a digest report to the main DIGEST_* Telegram channel
 * (daily/weekly/monthly/etc.).
 *
 * @param {string} markdown
 * @returns {Promise<{ok:boolean, messages:number, error?:string}>}
 */
async function sendDigest(markdown) {
  return _sendMarkdownToChannel(markdown, {
    botToken: TELEGRAM_BOT_TOKEN,
    chatId:   TELEGRAM_CHAT_ID,
    channelLabel: 'digest',
  });
}

/**
 * Send the hourly-runners report to the dedicated
 * TELEGRAM_HOURLY_BOT_TOKEN / TELEGRAM_HOURLY_CHAT_ID channel.
 *
 * Empty/missing markdown ⇒ silent skip (per Eloi's "no spam" rule).
 *
 * @param {string} markdown
 * @returns {Promise<{ok:boolean, messages:number, error?:string, skipped?:boolean}>}
 */
async function sendHourlyDigest(markdown) {
  if (!markdown || !markdown.trim()) {
    log('hourly: no runners this hour — silent skip');
    return { ok: true, messages: 0, skipped: true };
  }
  const creds = _hourlyCreds();
  return _sendMarkdownToChannel(markdown, {
    botToken: creds.botToken,
    chatId:   creds.chatId,
    channelLabel: 'hourly',
  });
}

module.exports = { sendDigest, sendHourlyDigest, splitForTelegram };
