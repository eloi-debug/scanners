'use strict';

/**
 * priceBridge.js — module-scoped HYPE/USD price cache.
 *
 * Why
 * ───
 * Both surfaces need HYPE's USD price:
 *   - HyperCore : pricing 5-min volume + order-book depth for tokens whose
 *                 quote leg is HYPE (some pairs trade vs HYPE on HIP-1).
 *   - HyperEVM  : pricing pool liquidity when the quote token is WHYPE.
 *
 * HyperCore's `allMids` WebSocket stream broadcasts mids for every traded
 * symbol including the literal `"HYPE"` mark price (USD-denominated since
 * the quote token is USDC). One WS feed → one price → both surfaces read it.
 *
 * Lifecycle
 * ─────────
 * `set(price, source)` is called by hypercore/ws.js every time an `allMids`
 * payload contains HYPE. `getHypePriceUsd()` returns the last cached value
 * (or `null` until the first update). Stale-check helper `isStale()` lets
 * callers know if the WS hasn't updated in >60s (we still return the value;
 * the consumer logs the staleness as a flag).
 *
 * This module deliberately holds NO timers and NO network references. It is
 * a pure cache with read/write functions, safe to require from anywhere.
 */

const { createLogger } = require('../../shared/logger');

const log = createLogger('price-bridge');

const STALE_MS = 60_000;

let _priceUsd  = null;   // last known HYPE/USD
let _updatedAt = 0;      // ms epoch of last update
let _source    = null;   // diagnostic only ('allMids' or 'manual')

function set(price, source = 'allMids') {
  if (!Number.isFinite(price) || price <= 0) return;
  const prev = _priceUsd;
  _priceUsd  = price;
  _updatedAt = Date.now();
  _source    = source;
  if (prev === null) {
    log.info('first HYPE price update', { priceUsd: price, source });
  }
}

function getHypePriceUsd() {
  return _priceUsd;
}

function isStale() {
  if (_priceUsd === null) return true;
  return (Date.now() - _updatedAt) > STALE_MS;
}

function snapshot() {
  return {
    priceUsd : _priceUsd,
    updatedAt: _updatedAt,
    ageMs    : _updatedAt ? Date.now() - _updatedAt : null,
    stale    : isStale(),
    source   : _source,
  };
}

/**
 * Wait up to `timeoutMs` for the first non-null price. Returns the price or
 * throws on timeout. Used by the smoke test and any boot-time check that
 * needs to verify the WS warmed up before continuing.
 */
async function waitForFirstPrice(timeoutMs = 10_000) {
  if (_priceUsd !== null) return _priceUsd;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (_priceUsd !== null) return _priceUsd;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`priceBridge: no HYPE price after ${timeoutMs}ms`);
}

module.exports = { set, getHypePriceUsd, isStale, snapshot, waitForFirstPrice, STALE_MS };
