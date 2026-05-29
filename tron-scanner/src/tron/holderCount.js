'use strict';

/**
 * holderCount.js — Best-effort holder count for a freshly-graduated TRC-20.
 *
 * Strategy
 * ────────
 *   1. Primary: TronScan's `/api/token_trc20/holders?contract_address=…` —
 *      no auth required, returns a `total` field giving the exact holder
 *      count (or an aggregate of ≤10 000). Used by the public explorer; no
 *      paid plan needed for the count field.
 *   2. Fallback: TronGrid's `/v1/contracts/{token}/events?event_name=Transfer`
 *      paginated up to 200 entries. We count unique `to_address` values that
 *      received tokens; this is a *floor* on the true holder count (a holder
 *      who later sold to zero is still counted). Flagged with
 *      `holder-count-estimated`.
 *
 * Both calls go through the global tron-http rate limiter.
 */

const { createLogger } = require('../../../shared/logger');
const tronClient = require('./tronClient');
const addr       = require('./tronAddress');

const log = createLogger('holder-count');

/**
 * Fetch a holder count for a TRC-20.
 *
 * @returns {Promise<{ok:boolean, count?:number, source:'tronscan'|'estimated', error?:string}>}
 */
async function getHolderCount({ tronScanUrl, tronGridUrl, tokenBase58 }) {
  // 1. Primary: TronScan.
  try {
    const url = `${tronScanUrl}/token_trc20/holders?contract_address=${encodeURIComponent(tokenBase58)}&limit=1&start=0`;
    const r = await tronClient.getJson(url, { timeoutMs: 10_000 });
    if (r.ok && r.body) {
      // The endpoint shape returns { rangeTotal, total, trc20_tokens: [...] }.
      // `rangeTotal` is the *unfiltered* total; `total` is the response slice.
      const candidate = r.body.rangeTotal ?? r.body.total ?? null;
      if (Number.isInteger(candidate) && candidate >= 0) {
        return { ok: true, count: candidate, source: 'tronscan' };
      }
    } else {
      log.debug('tronscan holders endpoint returned non-OK', { status: r.status });
    }
  } catch (err) {
    log.debug('tronscan holders call threw', { error: err.message });
  }

  // 2. Fallback: count unique to-addresses on the token's Transfer events.
  try {
    const url = `${tronGridUrl}/v1/contracts/${tokenBase58}/events` +
                `?event_name=Transfer&limit=200&order_by=block_timestamp,desc`;
    const r = await tronClient.getJson(url, { timeoutMs: 15_000 });
    if (r.ok && r.body && Array.isArray(r.body.data)) {
      const recipients = new Set();
      for (const ev of r.body.data) {
        const res = ev.result || {};
        const to = res.to || res._to || res['1'];
        if (typeof to === 'string' && to.length > 0) recipients.add(to);
      }
      // Subtract one for the "zero address" if it slipped in as initial-mint recipient.
      recipients.delete('T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'); // dead-address sentinel (rare)
      recipients.delete('0x0000000000000000000000000000000000000000');
      const count = recipients.size;
      if (count > 0) {
        return { ok: true, count, source: 'estimated' };
      }
    }
  } catch (err) {
    log.debug('trongrid transfer fallback threw', { error: err.message });
  }

  return { ok: false, source: 'estimated', error: 'all-sources-failed' };
}

module.exports = { getHolderCount };
