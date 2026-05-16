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
    out.chain = await sendAlert(chainChatId, alert, { botToken });

    if (masterChatId && Number.isFinite(alert.riskScore) && alert.riskScore >= threshold) {
      log.info('forwarding to high-conviction feed', {
        chain: alert.chain, symbol: alert.symbol, score: alert.riskScore, threshold,
      });
      out.master = await sendAlert(masterChatId, alert, { botToken });
    }
    return out;
  };
}

module.exports = { createDispatcher, DEFAULT_THRESHOLD };
