'use strict';

/**
 * trxPriceCache.js — Maintain a TRX/USD price by reading the SunSwap V2
 * WTRX/USDT pair's reserves and refreshing every 5 minutes.
 *
 * The reference pair is well-known and documented in SunSwap's V2 PDF:
 *   pair  : TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ
 *   token0: WTRX (6 decimals)
 *   token1: USDT (6 decimals)
 *
 * Both sides are 6 decimals, so the math collapses to:
 *   trxUsd = reserve1 / reserve0     (USDT / WTRX, dimensionless after cancel)
 *
 * Fallback: if the very first refresh fails, we serve $0.30 (TRX has traded
 * in the $0.20–0.40 band for years). Subsequent failures keep serving the
 * previous good value.
 */

const { createLogger } = require('../../../shared/logger');
const tronClient = require('./tronClient');
const addr       = require('./tronAddress');

const log = createLogger('trx-price');

let trxUsd        = null;
let lastUpdatedAt = 0;
let refreshTimer  = null;
const FALLBACK_TRX_USD = 0.30;

function getTrxUsd() {
  return trxUsd != null ? trxUsd : FALLBACK_TRX_USD;
}

function isFresh(maxAgeMs) {
  return trxUsd != null && (Date.now() - lastUpdatedAt) < maxAgeMs;
}

function lastUpdated() {
  return lastUpdatedAt;
}

/**
 * Read reserves of the WTRX/USDT pair via triggerconstantcontract.
 *
 * @returns {Promise<number|null>}
 */
async function refreshOnce({ tronGridUrl, pairBase58 }) {
  const pairHex21 = addr.base58ToHex21(pairBase58);
  const r = await tronClient.postJson(
    `${tronGridUrl}/wallet/triggerconstantcontract`,
    {
      owner_address    : '410000000000000000000000000000000000000000',
      contract_address : pairHex21,
      function_selector: 'getReserves()',
    },
    { timeoutMs: 8_000 },
  );
  if (!r.ok || !r.body) {
    log.warn('trx price refresh failed', { status: r.status, error: r.error });
    return null;
  }
  const cr = Array.isArray(r.body.constant_result) ? r.body.constant_result[0] : null;
  if (typeof cr !== 'string' || cr.length < 192) {
    log.warn('trx price refresh: unexpected response shape', { cr });
    return null;
  }
  // getReserves() returns (uint112 reserve0, uint112 reserve1, uint32 ts)
  // packed into 3 × 32-byte words.
  const r0 = BigInt('0x' + cr.slice(0, 64));
  const r1 = BigInt('0x' + cr.slice(64, 128));
  if (r0 === 0n) return null;
  // Both sides 6 decimals → ratio is the price directly.
  // Convert to Number through string division to keep precision.
  const numerator   = Number(r1);
  const denominator = Number(r0);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  const price = numerator / denominator;
  if (!Number.isFinite(price) || price <= 0) return null;
  return price;
}

async function refresh(opts) {
  const v = await refreshOnce(opts);
  if (v != null) {
    trxUsd = v;
    lastUpdatedAt = Date.now();
    log.info('trx/usd refreshed', { trxUsd: v.toFixed(6) });
  } else if (trxUsd == null) {
    log.warn('trx/usd unavailable, serving fallback', { fallback: FALLBACK_TRX_USD });
  }
  return v;
}

/**
 * Kick off the periodic refresher.
 */
function start({ tronGridUrl, pairBase58, refreshMs }) {
  // Fire-and-track: the first refresh runs immediately, subsequent on interval.
  refresh({ tronGridUrl, pairBase58 }).catch((err) =>
    log.warn('initial refresh threw', { error: err.message }),
  );
  refreshTimer = setInterval(() => {
    refresh({ tronGridUrl, pairBase58 }).catch((err) =>
      log.warn('periodic refresh threw', { error: err.message }),
    );
  }, refreshMs).unref();
}

function stop() {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}

module.exports = {
  start, stop,
  refresh, refreshOnce,
  getTrxUsd, isFresh, lastUpdated,
  FALLBACK_TRX_USD,
};
