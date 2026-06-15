'use strict';

/**
 * deployer.js
 * Deployer-wallet heuristics for EVM chains, $0/month edition.
 *
 *   - analyzeDeployer(chainId, deployerAddress) → { ageDays, priorContracts,
 *       hasRugHistory, score (0..25), source, cached?, error? }
 *   - Primary backend : Alchemy (alchemy_getAssetTransfers)  via ALCHEMY_API_KEY
 *   - Fallback backend: Ankr  (ankr_getTransactionsByAddress) via ANKR_API_KEY
 *   - Caches results to ~/scanners/.cache/deployer-{chainId}.json with 24h TTL.
 *   - Designed to never throw — returns a neutral { score: 12 } on total failure
 *     so the scanner keeps running.
 *
 * Background:
 *   Etherscan deprecated its v1 endpoints (2025) and gated Base / BSC behind a
 *   paid API plan in v2. We replaced the Etherscan dependency with Alchemy +
 *   Ankr (both free-tier) per the project's $0/month constraint.
 *
 *   `hasRugHistory` is heuristic only: flagged when ≥5 contract creations from
 *   the same wallet land within a 24h window (fragmented-rug signature). Real
 *   on-chain rug labelling is deferred to Phase 2.
 *
 * Chain map:
 *   8453 (Base) → alchemy: base-mainnet  | ankr: base
 *   56   (BSC)  → alchemy: bnb-mainnet   | ankr: bsc
 *   Other chains → neutral { score: 12, source: 'no_explorer_for_<chainId>' }.
 */

const fs   = require('fs');
const path = require('path');
const { createLogger } = require('./logger');
const { alchemyRpc }   = require('./rpc');

const log = createLogger('deployer');

const ROOT_DIR   = path.resolve(__dirname, '..');
const CACHE_DIR  = path.join(ROOT_DIR, '.cache');
const TTL_MS     = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = parseInt(process.env.EXPLORER_TIMEOUT_MS, 10) || 6000;

const CHAINS = {
  8453: { name: 'base', alchemySub: 'base-mainnet', ankrChain: 'base', governorKey: 'base' },
  56  : { name: 'bsc',  alchemySub: 'bnb-mainnet',  ankrChain: 'bsc',  governorKey: 'bsc'  },
};

// ─── Cache ───────────────────────────────────────────────────────────────────

function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function cachePath(chainId) {
  return path.join(CACHE_DIR, `deployer-${chainId}.json`);
}

function loadCache(chainId) {
  try {
    const p = cachePath(chainId);
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    log.warn('cache load failed', { chainId, error: err.message });
    return {};
  }
}

function saveCache(chainId, cache) {
  try {
    ensureCacheDir();
    const tmp = cachePath(chainId) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, cachePath(chainId));
  } catch (err) {
    log.warn('cache save failed', { chainId, error: err.message });
  }
}

function fresh(entry) {
  return entry && entry.cachedAt && (Date.now() - entry.cachedAt < TTL_MS);
}

// ─── HTTP helper ─────────────────────────────────────────────────────────────

async function postJson(url, body) {
  const ctrl = new AbortController();
  const timeoutHandle = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify(body),
      signal : ctrl.signal,
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const json = await res.json();
    if (json.error) return { error: json.error.message || JSON.stringify(json.error) };
    return { ok: json.result };
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// ─── Alchemy backend ─────────────────────────────────────────────────────────

/**
 * Fetch the earliest outbound transfer for a wallet (≈ wallet birth) and the
 * full list of contract-creation transfers (toAddress === null in Alchemy).
 * Returns { ageDays, creationTimestamps[] } or { error }.
 *
 * Alchemy is rate-limited; we issue 2 calls per analysis and cache for 24h.
 */
async function viaAlchemy(chain, address) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return { error: 'no_alchemy_key' };
  const url = `https://${chain.alchemySub}.g.alchemy.com/v2/${apiKey}`;

  // Both calls below cost 120 CU each — they go through the per-chain CU
  // governor (shared/rpc.js) so the deployer module can't blow past the
  // 480 CU/s ceiling when many evaluations land at once.

  // 1) First outbound external tx, ascending — wallet age proxy.
  let transfers;
  try {
    const result = await alchemyRpc({
      url, chain: chain.governorKey, timeoutMs: TIMEOUT_MS,
      method: 'alchemy_getAssetTransfers',
      params: [{
        fromAddress: address,
        category   : ['external'],
        order      : 'asc',
        maxCount   : '0x1',
        withMetadata: true,
      }],
    });
    transfers = (result && result.transfers) || [];
  } catch (err) {
    return { error: `alchemy:firstTx:${err.message}` };
  }

  let ageDays = null;
  if (transfers.length && transfers[0].metadata && transfers[0].metadata.blockTimestamp) {
    const tsMs = Date.parse(transfers[0].metadata.blockTimestamp);
    if (Number.isFinite(tsMs)) ageDays = Math.floor((Date.now() - tsMs) / 86400000);
  }

  // 2) Contract creations = external transfers where `to` is null.
  // Alchemy returns these in the same `external` category — we ask for up to 100.
  let all;
  try {
    const result = await alchemyRpc({
      url, chain: chain.governorKey, timeoutMs: TIMEOUT_MS,
      method: 'alchemy_getAssetTransfers',
      params: [{
        fromAddress: address,
        category   : ['external'],
        order      : 'asc',
        maxCount   : '0x64', // 100
        withMetadata: true,
      }],
    });
    all = (result && result.transfers) || [];
  } catch (err) {
    return { error: `alchemy:creations:${err.message}` };
  }

  const creationTimestamps = all
    .filter((t) => t.to == null || t.to === '' || t.to === '0x')
    .map((t) => (t.metadata && t.metadata.blockTimestamp)
                  ? Math.floor(Date.parse(t.metadata.blockTimestamp) / 1000)
                  : null)
    .filter((ts) => Number.isFinite(ts));

  return { ageDays, creationTimestamps };
}

// ─── Ankr fallback backend ───────────────────────────────────────────────────

/**
 * Fallback: Ankr Advanced API. ankr_getTransactionsByAddress returns full tx
 * objects; contract creations have `to: ""` (empty string).
 */
async function viaAnkr(chain, address) {
  const apiKey = process.env.ANKR_API_KEY;
  if (!apiKey) return { error: 'no_ankr_key' };
  const url = `https://rpc.ankr.com/multichain/${apiKey}`;

  // 1) Earliest tx (ascending) → wallet age.
  const firstRes = await postJson(url, {
    jsonrpc: '2.0', id: 1, method: 'ankr_getTransactionsByAddress',
    params: { blockchain: [chain.ankrChain], address, pageSize: 1, descOrder: false },
  });
  if (firstRes.error) return { error: `ankr:firstTx:${firstRes.error}` };

  const firstTxs = (firstRes.ok && firstRes.ok.transactions) || [];
  let ageDays = null;
  if (firstTxs.length && firstTxs[0].timestamp) {
    const tsSec = parseInt(firstTxs[0].timestamp, firstTxs[0].timestamp.toString().startsWith('0x') ? 16 : 10);
    if (Number.isFinite(tsSec) && tsSec > 0) ageDays = Math.floor((Date.now() / 1000 - tsSec) / 86400);
  }

  // 2) Sample up to 100 outbound txs and filter contract creations.
  const sampleRes = await postJson(url, {
    jsonrpc: '2.0', id: 2, method: 'ankr_getTransactionsByAddress',
    params: { blockchain: [chain.ankrChain], address, pageSize: 100, descOrder: false },
  });
  if (sampleRes.error) return { error: `ankr:sample:${sampleRes.error}` };

  const sample = (sampleRes.ok && sampleRes.ok.transactions) || [];
  const creationTimestamps = sample
    .filter((tx) => (tx.from || '').toLowerCase() === address.toLowerCase()
                 && (!tx.to || tx.to === '' || tx.to === '0x'))
    .map((tx) => {
      if (!tx.timestamp) return null;
      const ts = parseInt(tx.timestamp, tx.timestamp.toString().startsWith('0x') ? 16 : 10);
      return Number.isFinite(ts) ? ts : null;
    })
    .filter((ts) => ts !== null);

  return { ageDays, creationTimestamps };
}

// ─── Heuristic scoring (0..25) ───────────────────────────────────────────────

/**
 * Sub-score for the "deployer credibility" axis (0..25).
 * Conservative ladder — full credit reserved for genuinely seasoned wallets.
 */
function scoreDeployer({ ageDays, priorContracts, hasRugHistory }) {
  if (hasRugHistory) return 0;
  let score = 0;

  // Age
  if (ageDays >= 365)      score += 12;
  else if (ageDays >= 90)  score += 9;
  else if (ageDays >= 30)  score += 6;
  else if (ageDays >= 14)  score += 3;
  else if (ageDays >= 7)   score += 1;

  // Prior contracts (some history is good; mass-spawning is bad)
  if (priorContracts === 0)                            score += 4;
  else if (priorContracts >= 1 && priorContracts <= 5) score += 13;
  else if (priorContracts <= 15)                       score += 8;
  else                                                 score += 2; // serial deployer

  return Math.max(0, Math.min(25, score));
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Analyse a deployer wallet on a given EVM chain.
 * Cached in a per-chain JSON file for 24h.
 *
 * @param {number|string} chainId
 * @param {string} deployerAddress - 0x...
 * @returns {Promise<{ageDays:number|null, priorContracts:number|null,
 *                    hasRugHistory:boolean, score:number, source:string,
 *                    cached?:boolean, error?:string}>}
 */
async function analyzeDeployer(chainId, deployerAddress) {
  if (!deployerAddress || !/^0x[a-fA-F0-9]{40}$/.test(deployerAddress)) {
    return { ageDays: null, priorContracts: null, hasRugHistory: false, score: 12,
             source: 'invalid_address', error: 'invalid_address' };
  }

  const chain = CHAINS[chainId];
  if (!chain) {
    return { ageDays: null, priorContracts: null, hasRugHistory: false, score: 12,
             source: `no_explorer_for_${chainId}` };
  }

  const cache = loadCache(chainId);
  const key = deployerAddress.toLowerCase();
  if (fresh(cache[key])) {
    return { ...cache[key].value, source: cache[key].source || 'cache', cached: true };
  }

  // Try Alchemy first
  let providerData = await viaAlchemy(chain, deployerAddress);
  let usedSource = 'alchemy';

  if (providerData.error) {
    log.warn('alchemy failed, falling back to ankr', {
      chainId, address: deployerAddress, error: providerData.error,
    });
    providerData = await viaAnkr(chain, deployerAddress);
    usedSource = 'ankr';
  }

  if (providerData.error) {
    log.error('all providers failed', {
      chainId, address: deployerAddress, error: providerData.error,
    });
    // Distinct outage marker: both Alchemy AND Ankr failed, so the neutral 12
    // score reflects "we couldn't check" — NOT "we checked and it's average".
    // The pipeline surfaces this as a flag so a reader knows the deployer axis
    // is unverified. We still never throw; the scanner keeps running.
    return { ageDays: null, priorContracts: null, hasRugHistory: false, score: 12,
             source: usedSource, error: providerData.error, outage: true };
  }

  const ageDays = providerData.ageDays != null ? providerData.ageDays : 0;
  const creations = providerData.creationTimestamps || [];
  const priorContracts = Math.max(0, creations.length - 1); // subtract current

  // Heuristic rug-history flag: ≥5 creations within a 24h window.
  let hasRugHistory = false;
  if (creations.length >= 5) {
    const sorted = creations.slice().sort((a, b) => a - b);
    // Sliding window — any 5-in-a-row inside 24h triggers the flag.
    for (let i = 0; i + 4 < sorted.length; i += 1) {
      if (sorted[i + 4] - sorted[i] < 86400) { hasRugHistory = true; break; }
    }
  }

  const score = scoreDeployer({ ageDays, priorContracts, hasRugHistory });

  const value = { ageDays, priorContracts, hasRugHistory, score };
  cache[key] = { cachedAt: Date.now(), value, source: usedSource };
  saveCache(chainId, cache);

  return { ...value, source: usedSource, cached: false };
}

module.exports = { analyzeDeployer, scoreDeployer };
