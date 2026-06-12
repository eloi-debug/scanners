'use strict';

/**
 * enricher.js — pull live market + holder data for a Base pair.
 *
 * Two sources, both free:
 *   1. DEX Screener     — pair metadata: symbol/name, age, liquidity,
 *                         5m volume, 5m tx count.
 *   2. Alchemy (Base)   — holder distribution. We pull recent Transfer events
 *                         for the token (no eth_getLogs needed; we use
 *                         alchemy_getAssetTransfers with category=['erc20']),
 *                         aggregate by recipient, sort, and compute the
 *                         top-5 supply share.
 *
 * All calls are timeout-bound and never throw — return null fields on failure.
 *
 * Note on holder data accuracy:
 *   alchemy_getAssetTransfers only sees on-chain Transfer events. For a brand-
 *   new token (≤20 minutes old), this is fine: every holder got there via an
 *   ERC-20 transfer. We sum incoming − outgoing per address to approximate
 *   the current balance, then ask Alchemy for `eth_call(balanceOf)` on the
 *   top 5 candidates to get exact balances. This costs at most 5 RPC calls
 *   per evaluation.
 */

const { createLogger } = require('../../shared/logger');
const { alchemyRpc: governedAlchemyRpc } = require('../../shared/rpc');

const log = createLogger('enricher');

const DEX_SCREENER_TIMEOUT_MS = 6_000;
const ALCHEMY_TIMEOUT_MS      = 8_000;
const HOLDER_TRANSFER_LIMIT   = 1000; // max Transfer events we fetch
const TOP_N_HOLDERS           = 5;

// ─── Generic timeout helper ─────────────────────────────────────────────────

async function fetchJson(url, opts = {}, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { ok: await res.json() };
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

// ─── DEX Screener ───────────────────────────────────────────────────────────

/**
 * Look up the pair on DEX Screener by pair address.
 * @returns {{liquidityUsd, volume5mUsd, txns5m, symbol, name, priceUsd,
 *             pairCreatedAtMs, baseToken, quoteToken, links} | {error}}
 */
async function fetchDexScreenerPair(pairAddress) {
  const url = `https://api.dexscreener.com/latest/dex/pairs/base/${pairAddress}`;
  const res = await fetchJson(url, {}, DEX_SCREENER_TIMEOUT_MS);
  if (res.error) return { error: `dexscreener:${res.error}` };

  const pairs = res.ok && (res.ok.pairs || (res.ok.pair ? [res.ok.pair] : []));
  if (!pairs || pairs.length === 0) return { error: 'no_pair_data' };
  const p = pairs[0];

  const liquidityUsd  = Number(p.liquidity?.usd ?? 0);
  const volume5mUsd   = Number(p.volume?.m5    ?? 0);
  const txns5m        = Number((p.txns?.m5?.buys ?? 0) + (p.txns?.m5?.sells ?? 0));
  const baseToken     = p.baseToken    || null;
  const quoteToken    = p.quoteToken   || null;
  const symbol        = baseToken?.symbol || '';
  const name          = baseToken?.name   || '';
  const priceUsd      = Number(p.priceUsd ?? 0);
  const pairCreatedAtMs = p.pairCreatedAt ? Number(p.pairCreatedAt) : null;
  const links = {
    dexscreener: p.url || `https://dexscreener.com/base/${pairAddress}`,
    chart      : p.url || `https://dexscreener.com/base/${pairAddress}`,
    explorer   : baseToken?.address ? `https://basescan.org/token/${baseToken.address}` : '',
  };

  return {
    liquidityUsd, volume5mUsd, txns5m, symbol, name, priceUsd,
    pairCreatedAtMs, baseToken, quoteToken, links,
  };
}

// ─── Alchemy holder derivation ──────────────────────────────────────────────

// Route through the shared CU governor (shared/rpc.js) so these calls draw
// from the same per-chain budget as the rest of the scanner instead of
// hitting Alchemy ungoverned. Preserves the {ok}/{error} never-throw contract.
async function alchemyRpc(apiKey, method, params) {
  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
  try {
    const result = await governedAlchemyRpc({
      url, chain: 'base', method, params, timeoutMs: ALCHEMY_TIMEOUT_MS,
    });
    return { ok: result };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Fetch up to N Transfer events for `tokenAddress`, aggregate per-wallet net
 * flow, and return the top-5 wallets by net inflow. Net inflow ≈ balance for
 * brand-new tokens with few or no burns.
 *
 * Returns { count, topNShare, topAddresses } or { error }.
 *
 * For each top wallet we then call `balanceOf` to get the exact balance, and
 * call `totalSupply()` once to compute fractional share. If those calls fail
 * we fall back to net-inflow approximation.
 */
async function deriveHolderConcentration(apiKey, tokenAddress) {
  // 1) Pull recent erc20 transfers TO this token (i.e., incoming holders).
  const trRes = await alchemyRpc(apiKey, 'alchemy_getAssetTransfers', [{
    fromBlock        : '0x0',
    toBlock          : 'latest',
    contractAddresses: [tokenAddress],
    category         : ['erc20'],
    maxCount         : '0x' + HOLDER_TRANSFER_LIMIT.toString(16),
    order            : 'asc',
    withMetadata     : false,
    excludeZeroValue : true,
  }]);
  if (trRes.error) return { error: `alchemy:transfers:${trRes.error}` };
  const transfers = (trRes.ok && trRes.ok.transfers) || [];
  if (transfers.length === 0) {
    return { count: 0, topNShare: null, topAddresses: [] };
  }

  // 2) Aggregate net flow per address.
  const balances = new Map();
  for (const t of transfers) {
    const v = Number(t.value || 0);
    if (!Number.isFinite(v) || v === 0) continue;
    const to   = (t.to   || '').toLowerCase();
    const from = (t.from || '').toLowerCase();
    if (to)   balances.set(to,   (balances.get(to)   || 0) + v);
    if (from) balances.set(from, (balances.get(from) || 0) - v);
  }
  // Drop zero/negative balances and the zero address.
  for (const [addr, bal] of balances) {
    if (bal <= 0 || addr === '0x0000000000000000000000000000000000000000') {
      balances.delete(addr);
    }
  }

  const ranked = [...balances.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, TOP_N_HOLDERS);
  const count = ranked.length;

  // 3) Get exact balances via balanceOf for the top N, plus totalSupply.
  const [totalSupplyRes, ...balanceResults] = await Promise.all([
    alchemyRpc(apiKey, 'eth_call', [{
      to: tokenAddress, data: '0x18160ddd' /* totalSupply() */,
    }, 'latest']),
    ...top.map(([addr]) => alchemyRpc(apiKey, 'eth_call', [{
      to: tokenAddress,
      data: '0x70a08231' /* balanceOf(address) */ + addr.replace(/^0x/, '').toLowerCase().padStart(64, '0'),
    }, 'latest'])),
  ]);

  let totalSupply = null;
  if (!totalSupplyRes.error && totalSupplyRes.ok && totalSupplyRes.ok !== '0x') {
    try { totalSupply = BigInt(totalSupplyRes.ok); } catch (_) { /* leave null */ }
  }

  const exactBalances = [];
  for (let i = 0; i < top.length; i += 1) {
    const r = balanceResults[i];
    if (r.error || !r.ok || r.ok === '0x') { exactBalances.push(null); continue; }
    try { exactBalances.push(BigInt(r.ok)); } catch (_) { exactBalances.push(null); }
  }

  let topNShare = null;
  if (totalSupply && totalSupply > 0n && exactBalances.every((b) => b !== null)) {
    let sum = 0n;
    for (const b of exactBalances) sum += b;
    topNShare = Number(sum * 10_000n / totalSupply) / 10_000;
  } else if (count > 0) {
    // Fallback: use net-inflow approximation
    const sumTop = top.reduce((a, [, bal]) => a + bal, 0);
    const sumAll = ranked.reduce((a, [, bal]) => a + bal, 0);
    if (sumAll > 0) topNShare = sumTop / sumAll;
  }

  return {
    count,
    topNShare,
    topAddresses: top.map(([addr]) => addr),
  };
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Enrich a candidate pool.
 * @param {object} opts
 * @param {string} opts.pairAddress
 * @param {string} opts.tokenAddress  - the non-quote (base) token
 * @param {string} opts.alchemyApiKey
 * @returns {Promise<object>} — merged enrichment data
 */
async function enrichPair({ pairAddress, tokenAddress, alchemyApiKey }) {
  const dex = await fetchDexScreenerPair(pairAddress);
  if (dex.error) {
    log.debug('dexscreener miss', { pairAddress, error: dex.error });
    return { ok: false, reason: dex.error, pairAddress, tokenAddress };
  }

  let holders = { count: null, topNShare: null, topAddresses: [] };
  try {
    const derived = await deriveHolderConcentration(alchemyApiKey, tokenAddress);
    if (derived.error) {
      log.warn('holder derivation failed', { tokenAddress, error: derived.error });
    } else {
      holders = derived;
    }
  } catch (err) {
    log.warn('holder derivation threw', { tokenAddress, error: err.message });
  }

  const ageMinutes = dex.pairCreatedAtMs
    ? Math.max(0, Math.floor((Date.now() - dex.pairCreatedAtMs) / 60_000))
    : null;

  return {
    ok          : true,
    pairAddress,
    tokenAddress,
    symbol      : dex.symbol,
    name        : dex.name,
    liquidityUsd: dex.liquidityUsd,
    volume5mUsd : dex.volume5mUsd,
    txns5m      : dex.txns5m,
    priceUsd    : dex.priceUsd,
    ageMinutes,
    pairCreatedAtMs: dex.pairCreatedAtMs,
    baseToken   : dex.baseToken,
    quoteToken  : dex.quoteToken,
    links       : dex.links,
    holders,
  };
}

module.exports = { enrichPair, deriveHolderConcentration, fetchDexScreenerPair };
