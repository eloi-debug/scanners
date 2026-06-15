'use strict';

/**
 * highConviction.js
 * Wraps shared/telegram sendAlert so that every alert is delivered to the
 * chain channel AND high-score alerts (riskScore >= threshold) are forwarded
 * to a single cross-chain "pay attention now" master feed.
 *
 * Threshold defaults to 80 (per the action plan). Override per-env via
 * HIGH_CONVICTION_THRESHOLD.
 *
 * Both sends use the same throttled queue inside shared/telegram.js, so we
 * never exceed Telegram's global rate limit even when both fire back-to-back.
 */

const { sendAlert } = require('./telegram');
const { createLogger } = require('./logger');

const log = createLogger('hi-conv');

const DEFAULT_THRESHOLD = parseInt(process.env.HIGH_CONVICTION_THRESHOLD, 10) || 80;

/**
 * Build a dispatcher bound to (chainChatId, masterChatId, threshold).
 *
 * Usage in a chain scanner:
 *   const dispatch = createDispatcher({
 *     chainChatId: process.env.TELEGRAM_CHAT_ID,
 *     masterChatId: process.env.HIGH_CONVICTION_CHAT_ID,
 *   });
 *   await dispatch(alert);
 *
 * @param {object} opts
 * @param {string|number} opts.chainChatId
 * @param {string|number} [opts.masterChatId]
 * @param {number} [opts.threshold]
 * @param {string} [opts.botToken]
 * @returns {(alert:object) => Promise<{chain:object, master?:object}>}
 */
function createDispatcher(opts) {
  const { chainChatId, masterChatId } = opts;
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const botToken  = opts.botToken;

  if (!chainChatId) {
    throw new Error('createDispatcher: chainChatId is required');
  }
  if (!masterChatId) {
    log.warn('masterChatId not provided — high-conviction forwarding disabled');
  }

  return async function dispatch(alert) {
    const out = {};
    // A candidate whose security axis couldn't be verified (e.g. GoPlus
    // outage) must never reach the "pay attention now" master feed — the
    // high-conviction promise is that the security checks actually passed,
    // not that they were skipped. The chain channel still gets the alert
    // (degraded, with the flag) so a human can judge it (B8/F11).
    const safetyUnverified =
      Array.isArray(alert.flags) && alert.flags.includes('safety-unverified');
    // Provisional alerts (B2/F1) are fast, pre-min-age pings that have NOT
    // passed the full confirmation gate stack. Only a `confirmed`-phase alert
    // may reach the master feed, so a fresh pool can't present as
    // high-conviction before it has survived the min-age confirmation pass.
    const isProvisional =
      alert.phase === 'provisional' ||
      (Array.isArray(alert.flags) && alert.flags.includes('provisional'));
    const isHighConviction =
      masterChatId && !safetyUnverified && !isProvisional &&
      Number.isFinite(alert.riskScore) && alert.riskScore >= threshold;

    // High-conviction copy goes out FIRST and on its OWN throttle queue so a
    // backlog of routine per-chain alerts can never delay the "pay attention
    // now" master feed (F6). The two sends target different chats, so running
    // them on independent queues stays within Telegram's per-chat limits.
    if (isHighConviction) {
      log.info('forwarding to high-conviction feed', {
        chain: alert.chain, symbol: alert.symbol, score: alert.riskScore, threshold,
      });
      out.master = await sendAlert(masterChatId, alert, {
        botToken, queueKey: 'high-conviction',
      });
    }

    out.chain = await sendAlert(chainChatId, alert, { botToken });
    return out;
  };
}

module.exports = { createDispatcher, DEFAULT_THRESHOLD };
