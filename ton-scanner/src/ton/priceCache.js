'use strict';

/**
 * priceCache.js — TON/USD price, derived from STON.fi pool snapshots.
 *
 * The STON.fi /v1/pools poll already pulls the entire pool list. Inside the
 * STON.fi-USDT/TON pool record we have:
 *   - token0 = USDT master   (decimals 6)
 *   - token1 = pTON sentinel (decimals 9)
 *   - reserve0 (USDT base units)
 *   - reserve1 (TON nanotons)
 *   - lp_total_supply_usd, volume_24h_usd       (already in USD)
 *
 * Rather than parse the reserves, we use the `lp_price_usd` / `reserve` ratio
 * from any pool whose pair contains USDT × pTON-sentinel; pTON has 9 decimals
 * and USDT has 6, so:
 *
 *   tonUsd = (reserve0 / 1e6) / (reserve1 / 1e9)
 *
 * On boot the value is `null` until the STON.fi poller calls `setFromPools`.
 * Pipeline gates that depend on TON-USD pricing fall back to a "missing-price"
 * flag instead of crashing.
 */

const { createLogger } = require('../../../shared/logger');

const log = createLogger('price-cache');

let tonUsd = null;
let lastUpdatedAt = 0;

function getTonUsd() {
  return tonUsd;
}

function lastUpdated() {
  return lastUpdatedAt;
}

/**
 * Scan a STON.fi pool snapshot for a USDT/TON pool and update the cache.
 * Picks the pool with the largest LP USD value (deepest pool → tightest peg).
 *
 * @param {Array<object>} poolList
 * @param {object} known     { USDT_MASTER, pTONSentinel }
 */
function setFromPools(poolList, known) {
  if (!Array.isArray(poolList)) return;
  let best = null;
  for (const p of poolList) {
    const t0 = p.token0_address, t1 = p.token1_address;
    if (!t0 || !t1) continue;

    const isUSDT_TON = (t0 === known.USDT_MASTER && t1 === known.pTONSentinel) ||
                       (t1 === known.USDT_MASTER && t0 === known.pTONSentinel);
    if (!isUSDT_TON) continue;
    if (p.deprecated) continue;

    const lp = parseFloat(p.lp_total_supply_usd);
    if (!Number.isFinite(lp)) continue;

    if (!best || lp > best.lp) best = { p, lp };
  }

  if (!best) return;

  const p = best.p;
  const usdtSide = p.token0_address === known.USDT_MASTER ? 'reserve0' : 'reserve1';
  const tonSide  = p.token0_address === known.USDT_MASTER ? 'reserve1' : 'reserve0';

  let usdt, ton;
  try { usdt = BigInt(p[usdtSide]); ton = BigInt(p[tonSide]); } catch { return; }
  if (ton === 0n) return;

  // (usdt / 10^6) / (ton / 10^9) = usdt * 10^3 / ton ; do as Number after scaling.
  const usdtScaled = Number(usdt) / 1e6;
  const tonScaled  = Number(ton)  / 1e9;
  if (!Number.isFinite(usdtScaled) || !Number.isFinite(tonScaled) || tonScaled === 0) return;

  const price = usdtScaled / tonScaled;
  if (price > 0 && price < 1_000) {     // sanity (TON is sub-$10 in 2024-25)
    tonUsd = price;
    lastUpdatedAt = Date.now();
    log.debug('ton/usd updated', { price: Number(price.toFixed(4)), pool: p.address, lpUsd: best.lp });
  }
}

module.exports = { getTonUsd, lastUpdated, setFromPools };
