'use strict';

/**
 * rpc.js — Alchemy JSON-RPC wrapper with a per-chain compute-unit (CU) governor.
 *
 * Why this exists
 * ───────────────
 * Alchemy's free tier caps total throughput at 500 CU/s per API key. When
 * a burst of new PoolCreated events arrives, the enricher, liquidity
 * watcher, and deployer analyzer can all fire simultaneously, briefly
 * exceeding the cap and getting throttled (HTTP 429). Throttled enrichment
 * looks identical to "DEX Screener doesn't have the pair yet" and gets
 * dropped by the pipeline.
 *
 * Design
 * ──────
 *   - One singleton CuGovernor per chain (keyed by chainId).
 *   - Each governor is a 1-second token bucket with a soft cap of
 *     budgetPerSecond (default 480 CU/s — 20 CU headroom under 500).
 *   - Callers `await governor.acquire(cost)` before making a request.
 *     If the bucket lacks tokens, the call sleeps until the next refill.
 *   - All Alchemy CU costs (per https://docs.alchemy.com/reference/
 *     compute-unit-costs) live in CU_COST below.
 *   - Batched JSON-RPC calls cost the sum of their member methods'
 *     CU. The wrapper handles this transparently.
 *
 * Usage
 * ─────
 *     const { alchemyRpc, getGovernor, CU_COST } = require('shared/rpc');
 *
 *     const r = await alchemyRpc({
 *       url   : `https://base-mainnet.g.alchemy.com/v2/${apiKey}`,
 *       chain : 'base',
 *       method: 'eth_call',
 *       params: [{ to: pool, data: '0x...' }, 'latest'],
 *     });
 *
 *     // Batched: pass `methods` for an array of {method,params} pairs.
 *     const rs = await alchemyRpc({
 *       url   : `https://base-mainnet.g.alchemy.com/v2/${apiKey}`,
 *       chain : 'base',
 *       batch : [
 *         { method: 'eth_call', params: [...] },
 *         { method: 'eth_call', params: [...] },
 *       ],
 *     });
 *
 * Each chain MUST share the same `chain` string for its governor to be
 * effective. Override the per-chain budget via env (e.g. BASE_CU_BUDGET_PER_SEC).
 */

const { createLogger } = require('./logger');
const log = createLogger('rpc');

// ─── CU costs (Alchemy, verified 2026-05-27) ─────────────────────────────
const CU_COST = Object.freeze({
  eth_call                  : 26,
  eth_getLogs               : 60,
  eth_getBlockByNumber      : 20,
  eth_getBlockByHash        : 20,
  eth_getTransactionByHash  : 20,
  eth_getTransactionReceipt : 20,
  eth_getBalance            : 20,
  eth_blockNumber           : 10,
  eth_subscribe             : 10,   // subscribe handshake; events are free
  eth_chainId               : 0,
  alchemy_getAssetTransfers : 120,
  alchemy_getTokenBalances  : 26,
  alchemy_getTokenMetadata  : 26,
});

function cuCost(method) {
  const c = CU_COST[method];
  if (c == null) {
    log.warn('unknown method — assuming 20 CU', { method });
    return 20;
  }
  return c;
}

// ─── Token-bucket governor ──────────────────────────────────────────────
//
// Each governor refills `budgetPerSecond` tokens once per second.
// `acquire(cost)` returns immediately if cost ≤ available; otherwise it
// sleeps `waitMs` and retries, where `waitMs` shrinks adaptively to
// minimize idle wait but stays ≥10ms to avoid CPU churn.
//
class CuGovernor {
  constructor({ chain, budgetPerSecond }) {
    this.chain           = chain;
    this.budgetPerSecond = budgetPerSecond;
    this.tokens          = budgetPerSecond;       // start full
    this.lastRefillMs    = Date.now();
    this.waitersWaiting  = 0;                      // diagnostic only
    this.throttledSince  = 0;
    this.cumulativeSpend = 0;                      // CU spent total
    this.cumulativeWait  = 0;                      // ms blocked total
  }

  _refill() {
    const now      = Date.now();
    const elapsed  = now - this.lastRefillMs;
    if (elapsed <= 0) return;
    // Fractional refill: tokens accumulate proportional to elapsed ms.
    const add = (elapsed / 1000) * this.budgetPerSecond;
    this.tokens = Math.min(this.budgetPerSecond, this.tokens + add);
    this.lastRefillMs = now;
  }

  /** Block until `cost` CU are available, then deduct them. */
  async acquire(cost) {
    if (cost > this.budgetPerSecond) {
      // A single request larger than the bucket can never succeed without
      // borrowing future capacity. Borrow once, but log loudly — the caller
      // should split the request.
      log.warn('request exceeds full second budget — borrowing', {
        chain: this.chain, cost, budget: this.budgetPerSecond,
      });
      this._refill();
      this.tokens -= cost;
      this.cumulativeSpend += cost;
      return;
    }

    const startWait = Date.now();
    while (true) {
      this._refill();
      if (this.tokens >= cost) {
        this.tokens         -= cost;
        this.cumulativeSpend += cost;
        const waited = Date.now() - startWait;
        if (waited > 0) {
          this.cumulativeWait += waited;
          if (waited > 1000) {
            log.info('throttled', { chain: this.chain, waitedMs: waited, cost });
          }
        }
        return;
      }

      // Need to wait. Compute how long until we'd have enough.
      const deficit = cost - this.tokens;
      const waitMs  = Math.max(10, Math.ceil((deficit / this.budgetPerSecond) * 1000));
      this.waitersWaiting += 1;
      await sleep(waitMs);
      this.waitersWaiting -= 1;
    }
  }

  snapshot() {
    return {
      chain           : this.chain,
      budgetPerSecond : this.budgetPerSecond,
      tokensAvailable : Math.round(this.tokens),
      cumulativeSpend : this.cumulativeSpend,
      cumulativeWait  : this.cumulativeWait,
      waitersWaiting  : this.waitersWaiting,
    };
  }
}

const governors = new Map(); // chain -> CuGovernor

function getGovernor(chain, budgetPerSecond = 480) {
  let g = governors.get(chain);
  if (!g) {
    g = new CuGovernor({ chain, budgetPerSecond });
    governors.set(chain, g);
    log.info('governor created', { chain, budgetPerSecond });
  }
  return g;
}

// ─── HTTP layer ─────────────────────────────────────────────────────────

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Make a JSON-RPC call (single or batch) against Alchemy, deducting CU
 * from the chain governor first.
 *
 * Args:
 *   url         : full https endpoint (incl. API key)
 *   chain       : chain id string ('base' | 'bsc' | ...) — governor key
 *   timeoutMs   : default 10_000
 *   single call : pass `method` + `params`. Returns `result` value or throws.
 *   batch call  : pass `batch` = [{ method, params }, ...]. Returns array of
 *                 raw JSON-RPC responses (each {id, result?, error?}) keyed
 *                 by index. Caller handles per-call errors.
 */
async function alchemyRpc({
  url, chain, method, params, batch, timeoutMs = 10_000,
  budgetPerSecond,                                   // optional override (governor init)
}) {
  if (!url)   throw new Error('alchemyRpc: url required');
  if (!chain) throw new Error('alchemyRpc: chain required');

  const governor = getGovernor(chain, budgetPerSecond || 480);

  if (batch) {
    if (!Array.isArray(batch) || batch.length === 0) {
      throw new Error('alchemyRpc: batch must be a non-empty array');
    }
    const totalCu = batch.reduce((s, c) => s + cuCost(c.method), 0);
    await governor.acquire(totalCu);

    const body = batch.map((c, i) => ({
      jsonrpc: '2.0', id: i, method: c.method, params: c.params,
    }));
    const out = await httpPost(url, body, timeoutMs);
    if (!Array.isArray(out)) {
      throw new Error(`alchemyRpc batch: non-array response (${typeof out})`);
    }
    return out;
  }

  if (!method) throw new Error('alchemyRpc: method or batch required');
  await governor.acquire(cuCost(method));
  const body = { jsonrpc: '2.0', id: 1, method, params: params || [] };
  const out  = await httpPost(url, body, timeoutMs);
  if (out && out.error) {
    const e = new Error(`rpc ${method}: ${out.error.message || 'unknown'}`);
    e.code  = out.error.code;
    throw e;
  }
  return out ? out.result : null;
}

async function httpPost(url, body, timeoutMs) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method  : 'POST',
      headers : { 'content-type': 'application/json' },
      body    : JSON.stringify(body),
      signal  : ctrl.signal,
    });
    if (res.status === 429) {
      // Should be rare with governor active, but defend in depth.
      const retryAfter = parseInt(res.headers.get('retry-after') || '1', 10);
      log.warn('alchemy returned 429 — sleeping', { retryAfter });
      await sleep(Math.max(1000, retryAfter * 1000));
      throw new Error('rpc 429 (post-governor)');
    }
    if (!res.ok) throw new Error(`rpc http ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  CU_COST,
  cuCost,
  CuGovernor,
  getGovernor,
  alchemyRpc,
};
