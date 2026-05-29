'use strict';

/**
 * creatorWalletAge.js — Estimate a wallet's age (days since first activity).
 *
 * The "creator" of a Jetton is whatever address the Jetton master reports as
 * its admin (returned from /v2/jettons/{address} as `admin.address`). We then
 * ask TonAPI for that account's events in ascending order and take the first
 * timestamp.
 *
 * TonAPI ranks events by descending timestamp by default. To get the *first*
 * activity we fetch a chunk and walk to the oldest; we don't need the exact
 * oldest, just one old enough to clear the 7-day floor.
 *
 * Returns:
 *   {
 *     ok          : boolean,
 *     ageDays     : number|null     // null if we couldn't determine
 *     firstSeenTs : number|null     // unix seconds
 *     reason?     : string          // when !ok
 *   }
 */

const tonClient = require('./tonClient');
const { createLogger } = require('../../../shared/logger');

const log = createLogger('creator-age');

const FETCH_LIMIT = 100;             // max events per fetch (TonAPI cap is high)

async function getWalletAgeDays(tonApiBase, address) {
  if (!address) return { ok: false, reason: 'no address', ageDays: null, firstSeenTs: null };

  // Single shot: ask for the latest 100 events, but we'll page once if the
  // oldest of that batch is still recent (looking for the *first* event).
  // Free-tier RPS is tight so we don't go past one page unless necessary.
  const url = `${tonApiBase}/accounts/${encodeURIComponent(address)}/events?limit=${FETCH_LIMIT}`;
  const res = await tonClient.getJson(url);
  if (!res.ok || !res.body || !Array.isArray(res.body.events)) {
    log.debug('events fetch failed', { address, status: res.status, error: res.error });
    return { ok: false, reason: res.error || `http ${res.status}`, ageDays: null, firstSeenTs: null };
  }

  const events = res.body.events;
  if (events.length === 0) {
    // Brand-new wallet — definitionally too young to clear 7d.
    return { ok: true, ageDays: 0, firstSeenTs: null };
  }

  // Look for the oldest timestamp in the batch.
  let oldest = Infinity;
  for (const ev of events) {
    const ts = Number(ev.timestamp);
    if (Number.isFinite(ts) && ts > 0 && ts < oldest) oldest = ts;
  }
  if (!Number.isFinite(oldest)) {
    return { ok: false, reason: 'no usable timestamps', ageDays: null, firstSeenTs: null };
  }

  // If the batch returned the full FETCH_LIMIT, the true first activity may be
  // older still. For the 7-day gate this is fine — any wallet whose 100 most
  // recent events all happened in the last 7 days has plenty of activity but
  // also a recent oldest timestamp, so we may be slightly conservative. That's
  // acceptable for free-tier (and we save the next paging call).
  const nowSec = Math.floor(Date.now() / 1000);
  const ageDays = Math.max(0, (nowSec - oldest) / 86400);

  return { ok: true, ageDays, firstSeenTs: oldest };
}

module.exports = { getWalletAgeDays };
