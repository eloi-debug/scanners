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

async function callTelegram(method, payload) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`;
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
 * Send a digest report to Telegram.
 * @param {string} markdown
 * @returns {Promise<{ok:boolean, messages:number, error?:string}>}
 */
async function sendDigest(markdown) {
  if (DRY_RUN) {
    log('DRY_RUN — preview:');
    console.log(markdown);
    return { ok: true, messages: 0 };
  }
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return {
      ok: false, messages: 0,
      error: 'DIGEST_BOT_TOKEN or DIGEST_CHAT_ID not set',
    };
  }
  const parts = splitForTelegram(markdown);
  let sent = 0;
  for (const p of parts) {
    try {
      await callTelegram('sendMessage', {
        chat_id: TELEGRAM_CHAT_ID,
        text: p,
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
      });
    } catch (err) {
      warn('Markdown send failed, retrying as plain text:', err.message);
      // Strip basic markdown decorations and retry.
      const plain = p
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/_([^_]+)_/g, '$1')
        .replace(/`([^`]+)`/g, '$1');
      await callTelegram('sendMessage', {
        chat_id: TELEGRAM_CHAT_ID,
        text: plain,
        disable_web_page_preview: true,
      });
    }
    sent++;
  }
  log(`sent digest in ${sent} message(s)`);
  return { ok: true, messages: sent };
}

module.exports = { sendDigest, splitForTelegram };
