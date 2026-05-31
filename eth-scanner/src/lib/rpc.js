'use strict';

/**
 * rpc.js — Alchemy JSON-RPC wrapper with a per-chain compute-unit (CU) governor.
 *
 * Local copy for eth-scanner (federated design — NO cross-scanner imports).
 * Mirrors scanners/shared/rpc.js. governor key = 'ethereum'.
 *
 * Why this exists
 * ───────────────
 * Alchemy's free tier caps total throughput at 500 CU/s per API key. The
 * task budget for this chain is < 480 CU/s. A 1-second token bucket with a
 * soft cap of budgetPerSecond (default 480 CU/s — 20 CU headroom under 500)
 * keeps the listener (chunked eth_getLogs) + enricher + watcher under cap.
 *
 * Callers `await governor.acquire(cost)` before making a request; if the
 * bucket lacks tokens the call sleeps until the next refill. Batched calls
 * cost the sum of their member methods' CU.
 */

const { createLogger } = require('./logger');
const log = createLogger('rpc');

// ─── CU costs (Alchemy, per docs.alchemy.com/reference/compute-unit-costs) ──
const CU_COST = Object.freeze({
  eth_call                  : 26,
  eth_getLogs               : 60,
  eth_getBlockByNumber      : 20,
  eth_getBlockByHash        : 20,
  eth_getTransactionByHash  : 20,
  eth_getTransactionReceipt : 20,
  eth_getBalance            : 20,
  eth_blockNumber           : 10,
  eth_subscribe             : 10,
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

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ─── Token-bucket governor ──────────────────────────────────────────────
class CuGovernor {
  constructor({ chain, budgetPerSecond }) {
    this.chain           = chain;
    this.budgetPerSecond = budgetPerSecond;
    this.tokens          = budgetPerSecond; // start full
    this.lastRefillMs    = Date.now();
    this.waitersWaiting  = 0;
    this.cumulativeSpend = 0;
    this.cumulativeWait  = 0;
  }

  _refill() {
    const now     = Date.now();
    const elapsed = now - this.lastRefillMs;
    if (elapsed <= 0) return;
    const add = (elapsed / 1000) * this.budgetPerSecond;
    this.tokens = Math.min(this.budgetPerSecond, this.tokens + add);
    this.lastRefillMs = now;
  }

  /** Block until `cost` CU are available, then deduct them. */
  async acquire(cost) {
    if (cost > this.budgetPerSecond) {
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
        this.tokens          -= cost;
        this.cumulativeSpend += cost;
        const waited = Date.now() - startWait;
        if (waited > 0) {
          this.cumulativeWait += waited;
          if (waited > 1000) log.info('throttled', { chain: this.chain, waitedMs: waited, cost });
        }
        return;
      }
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

/**
 * Make a JSON-RPC call (single or batch) against Alchemy, deducting CU
 * from the chain governor first.
 *
 *   single call : pass `method` + `params`. Returns `result` value or throws.
 *   batch call  : pass `batch` = [{ method, params }, ...]. Returns array of
 *                 raw JSON-RPC responses (each {id, result?, error?}).
 */
async function alchemyRpc({
  url, chain, method, params, batch, timeoutMs = 10_000, budgetPerSecond,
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

module.exports = {
  CU_COST,
  cuCost,
  CuGovernor,
  getGovernor,
  alchemyRpc,
};
