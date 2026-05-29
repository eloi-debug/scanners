'use strict';

/**
 * socialCheck.js — Soft "is there a Telegram group?" check for a Jetton.
 *
 * We try Telegram's getChat against `@<symbol>` (and `@<symbol>_official`
 * fallback). 200 with `result.id` => tag `tg-found`. 400/404 => `no-tg-group`.
 * Anything else (network error, rate limit) => `tg-check-failed`.
 *
 * This is a SOFT flag per the project brief: we never reject on it, just tag.
 * The check runs once per alert, never cached across runs.
 *
 * Implementation note: we POST to the bot's *own* getChat endpoint. Telegram
 * is generous to bots making lookup calls to public chats, but we still time-
 * box to 5 seconds and treat any non-200 as "no answer".
 */

const { createLogger } = require('../../../shared/logger');

const log = createLogger('social');

const TG_BASE = 'https://api.telegram.org';
const TIMEOUT_MS = 5_000;

async function getChat(botToken, username) {
  const url = `${TG_BASE}/bot${botToken}/getChat`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify({ chat_id: username }),
      signal : ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: data.ok === true, body: data };
  } catch (err) {
    return { status: 0, ok: false, body: null, error: err.message };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Try a couple of common channel-name variants for the supplied symbol.
 * Returns 'tg-found' | 'no-tg-group' | 'tg-check-failed'.
 */
async function checkJettonSocial(botToken, symbol) {
  if (!botToken) return 'tg-check-failed';
  if (!symbol || typeof symbol !== 'string') return 'no-tg-group';

  const cleaned = symbol.replace(/[^A-Za-z0-9_]/g, '');
  if (cleaned.length < 3) return 'no-tg-group';

  const candidates = [
    `@${cleaned}`,
    `@${cleaned}_official`,
    `@${cleaned}community`,
  ];

  let networkFailed = false;
  for (const u of candidates) {
    const r = await getChat(botToken, u);
    if (r.ok) {
      log.debug('tg group found', { username: u });
      return 'tg-found';
    }
    // 400/404 with description "chat not found" → real "no group". Anything
    // else (timeouts, 403 for bot blocked, etc.) → mark as network failure
    // so we don't falsely tag "no-tg-group".
    if (r.status === 0) { networkFailed = true; continue; }
    const desc = (r.body && r.body.description) || '';
    if (!/not found/i.test(desc) && r.status !== 400 && r.status !== 404) {
      networkFailed = true;
    }
  }

  return networkFailed ? 'tg-check-failed' : 'no-tg-group';
}

module.exports = { checkJettonSocial };
