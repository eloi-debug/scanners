'use strict';

/**
 * enricher.js — on-chain enrichment for an Ethereum pair using Alchemy RPC.
 *
 * This is the FIRST stage of enrichment (before DexScreener / Etherscan). It
 * reads everything that lives directly on-chain so the pipeline always has a
 * baseline even when DexScreener hasn't indexed the pair yet:
 *
 *   1. symbol / name / decimals / totalSupply — ERC-20 metadata on the token.
 *   2. ageSeconds / ageMinutes — from the PairCreated/PoolCreated block
 *      timestamp (authoritative on-chain age, cross-checked later against
 *      DexScreener's pairCreatedAt).
 *   3. liquidityUsd — V2: getReserves(); V3: pool's quote-token balanceOf.
 *      Quote side valued in USD (WETH via ETH_PRICE_USD, USDC/USDT 1:1) ×2.
 *   4. top5HolderPct — derived from recent ERC-20 Transfer events
 *      (alchemy_getAssetTransfers), aggregating net inflow per wallet,
 *      excluding the pool + burn addresses, then confirming the top-5 with
 *      exact balanceOf calls against totalSupply.
 *   5. devSharePct — deployer balance / totalSupply. Deployer = sender of the
 *      pair-creation transaction (resolved via eth_getTransactionByHash).
 *
 * All RPC routes through lib/rpc.js (CU governor, key 'ethereum'). Returns
 * ok:false + reason on metadata failure; never throws to the caller.
 */

const { alchemyRpc }   = require('./lib/rpc');
const { createLogger } = require('./lib/logger');

const log = createLogger('enricher');

// ─── Method selectors (4-byte) ──────────────────────────────────────────────
const SEL_BALANCE_OF   = '0x70a08231'; // balanceOf(address)
const SEL_DECIMALS     = '0x313ce567'; // decimals()
const SEL_SYMBOL       = '0x95d89b41'; // symbol()
const SEL_NAME         = '0x06fdde03'; // name()
const SEL_TOTAL_SUPPLY = '0x18160ddd'; // totalSupply()
const SEL_GET_RESERVES = '0x0902f1ac'; // getReserves()  (UniV2 pair)

const BURN = new Set([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
]);

const TOP_N_HOLDERS         = 5;
const HOLDER_TRANSFER_LIMIT = 1000;

// ─── ABI helpers (manual decode) ────────────────────────────────────────────
function padAddr(addr) { return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, ''); }

function decodeAbiString(hex) {
  if (!hex || hex === '0x') return '';
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length === 0) return '';
  if (h.length === 64) {
    const trimmed = h.replace(/0+$/, '');
    return Buffer.from(trimmed, 'hex').toString('utf8').replace(/\0+$/, '').trim();
  }
  if (h.length < 128) return '';
  try {
    const len = parseInt(h.slice(64, 128), 16);
    if (!Number.isFinite(len) || len <= 0 || len > 256) return '';
    const dataHex = h.slice(128, 128 + len * 2);
    return Buffer.from(dataHex, 'hex').toString('utf8').replace(/\0+$/, '').trim();
  } catch {
    return '';
  }
}

function decodeUint256(hex) {
  if (!hex || hex === '0x') return 0n;
  try { return BigInt(hex); } catch { return 0n; }
}

function decodeUint8(hex) {
  if (!hex || hex === '0x') return 0;
  try { return Number(BigInt(hex)); } catch { return 0; }
}

/**
 * Value a quote-token wei balance in USD.
 *   WETH → (wei / 1e18) * ethPriceUsd
 *   USDC / USDT → (wei / 1e6) * 1 (treated 1:1 with USD)
 */
function quoteWeiToUsd(quoteAddr, weiBig, cfg) {
  const q = quoteAddr.toLowerCase();
  const dec = cfg.quoteDecimals[q];
  if (dec == null) return null;
  const human = Number(weiBig) / Math.pow(10, dec);
  if (q === cfg.quoteTokens.WETH) return human * cfg.ethPriceUsd;
  return human; // USDC / USDT ≈ $1
}

// ─── Public API ─────────────────────────────────────────────────────────────
/**
 * Enrich a candidate Ethereum pool from on-chain data only.
 *
 * @param {object} opts — cfg, url, chain, pool, tokenAddress, quoteAddress,
 *                        token0, token1, variant, blockNumber, txHash
 * @returns {Promise<object>} ok:true with enrichment, or ok:false + reason.
 */
async function enrichPair({
  cfg, url, chain = 'ethereum', pool, tokenAddress, quoteAddress, token0, token1,
  variant, blockNumber, txHash,
}) {
  const poolAddr  = pool.toLowerCase();
  const tokAddr   = tokenAddress.toLowerCase();
  const quoteAddr = quoteAddress.toLowerCase();

  // ─── BATCH 1: token metadata + supply + block timestamp ───────────────────
  let batch1;
  try {
    batch1 = await alchemyRpc({
      url, chain,
      batch: [
        { method: 'eth_getBlockByNumber', params: ['0x' + Number(blockNumber).toString(16), false] },
        { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_SYMBOL       }, 'latest'] },
        { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_NAME         }, 'latest'] },
        { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_DECIMALS     }, 'latest'] },
        { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_TOTAL_SUPPLY }, 'latest'] },
      ],
    });
  } catch (err) {
    return { ok: false, reason: `batch1:${err.message}`, pairAddress: poolAddr, tokenAddress: tokAddr };
  }

  const blockRes    = batch1[0]?.result;
  const symbol      = decodeAbiString(batch1[1]?.result);
  const name        = decodeAbiString(batch1[2]?.result) || symbol;
  const tokDec      = decodeUint8(batch1[3]?.result) || 18;
  const totalSupply = decodeUint256(batch1[4]?.result);

  if (!blockRes || !blockRes.timestamp) {
    return { ok: false, reason: 'no_block_data', pairAddress: poolAddr, tokenAddress: tokAddr };
  }
  const blockTs    = Number(BigInt(blockRes.timestamp));
  const ageSeconds = Math.max(0, Math.floor(Date.now() / 1000 - blockTs));
  const ageMinutes = Math.floor(ageSeconds / 60);

  if (!symbol) {
    return { ok: false, reason: 'no_token_metadata', pairAddress: poolAddr, tokenAddress: tokAddr };
  }

  // ─── Liquidity USD ────────────────────────────────────────────────────────
  let liquidityUsd = null;
  try {
    if (variant === 'uniswap-v2') {
      const r = await alchemyRpc({
        url, chain, method: 'eth_call',
        params: [{ to: poolAddr, data: SEL_GET_RESERVES }, 'latest'],
      });
      const d = (r || '').startsWith('0x') ? r.slice(2) : (r || '');
      if (d.length >= 128) {
        const r0 = BigInt('0x' + d.slice(0, 64));
        const r1 = BigInt('0x' + d.slice(64, 128));
        const quoteIsToken0 = quoteAddr === (token0 || '').toLowerCase();
        const quoteReserve  = quoteIsToken0 ? r0 : r1;
        const quoteUsd = quoteWeiToUsd(quoteAddr, quoteReserve, cfg);
        if (quoteUsd != null) liquidityUsd = quoteUsd * 2;
      }
    } else {
      // V3: read the pool's quote-token balance (≈ active + idle liquidity on
      // the quote side) and double it for a TVL proxy.
      const r = await alchemyRpc({
        url, chain, method: 'eth_call',
        params: [{ to: quoteAddr, data: SEL_BALANCE_OF + padAddr(poolAddr) }, 'latest'],
      });
      const quoteBal = decodeUint256(r);
      const quoteUsd = quoteWeiToUsd(quoteAddr, quoteBal, cfg);
      if (quoteUsd != null) liquidityUsd = quoteUsd * 2;
    }
  } catch (err) {
    log.debug('liquidity read failed', { pool: poolAddr, variant, error: err.message });
  }

  // ─── Deployer (for dev share) ─────────────────────────────────────────────
  let deployer = null;
  if (txHash) {
    try {
      const tx = await alchemyRpc({
        url, chain, method: 'eth_getTransactionByHash', params: [txHash],
      });
      if (tx && tx.from) deployer = tx.from.toLowerCase();
    } catch (err) {
      log.debug('deployer lookup failed', { txHash, error: err.message });
    }
  }

  // ─── Top-5 holders + dev share (Transfer-event derivation) ────────────────
  let top5HolderPct = null;
  let devSharePct   = null;
  try {
    const h = await deriveHolders({
      url, chain, tokenAddress: tokAddr, poolAddr, deployer, totalSupply,
    });
    top5HolderPct = h.top5HolderPct;
    devSharePct   = h.devSharePct;
  } catch (err) {
    log.debug('holder derivation failed', { token: tokAddr, error: err.message });
  }

  return {
    ok           : true,
    source       : 'onchain',
    pairAddress  : poolAddr,
    tokenAddress : tokAddr,
    quoteAddress : quoteAddr,
    variant,
    symbol,
    name,
    decimals     : tokDec,
    totalSupply  : totalSupply.toString(),
    ageSeconds,
    ageMinutes,
    pairCreatedAtMs: blockTs * 1000,
    liquidityUsd,
    top5HolderPct,           // 0..100 or null
    devSharePct,             // 0..100 or null
    deployer,
    links: {
      explorer    : `https://etherscan.io/token/${tokAddr}`,
      dexscreener : `https://dexscreener.com/ethereum/${poolAddr}`,
    },
  };
}

/**
 * Derive top-5 holder concentration + dev share from recent ERC-20 Transfer
 * events. Net inflow per wallet ≈ current balance for brand-new tokens. We
 * confirm the top 5 with exact balanceOf calls; the pool LP balance and burn
 * addresses are excluded from "holder" concentration.
 *
 * Returns { top5HolderPct, devSharePct } (each 0..100 or null).
 */
async function deriveHolders({ url, chain, tokenAddress, poolAddr, deployer, totalSupply }) {
  if (totalSupply <= 0n) return { top5HolderPct: null, devSharePct: null };

  let transfers = [];
  try {
    const res = await alchemyRpc({
      url, chain, method: 'alchemy_getAssetTransfers',
      params: [{
        fromBlock        : '0x0',
        toBlock          : 'latest',
        contractAddresses: [tokenAddress],
        category         : ['erc20'],
        maxCount         : '0x' + HOLDER_TRANSFER_LIMIT.toString(16),
        order            : 'asc',
        withMetadata     : false,
        excludeZeroValue : true,
      }],
    });
    transfers = (res && res.transfers) || [];
  } catch (err) {
    log.debug('getAssetTransfers failed', { token: tokenAddress, error: err.message });
    return { top5HolderPct: null, devSharePct: null };
  }

  if (transfers.length === 0) return { top5HolderPct: null, devSharePct: null };

  // Aggregate net inflow per wallet (rawContract.value is hex wei).
  const balances = new Map();
  for (const t of transfers) {
    let v = 0n;
    try {
      const raw = t.rawContract && t.rawContract.value;
      if (raw) v = BigInt(raw);
    } catch { v = 0n; }
    if (v === 0n) continue;
    const to   = (t.to   || '').toLowerCase();
    const from = (t.from || '').toLowerCase();
    if (to)   balances.set(to,   (balances.get(to)   || 0n) + v);
    if (from) balances.set(from, (balances.get(from) || 0n) - v);
  }

  // Exclude the LP pool + burn + zero addresses from holder concentration.
  for (const addr of [...balances.keys()]) {
    const bal = balances.get(addr);
    if (bal <= 0n || addr === poolAddr || BURN.has(addr)) balances.delete(addr);
  }
  if (balances.size === 0) return { top5HolderPct: null, devSharePct: null };

  const ranked = [...balances.entries()].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
  const top    = ranked.slice(0, TOP_N_HOLDERS);

  // Confirm exact balances for top-5 (+ deployer) via balanceOf.
  const wallets = top.map(([addr]) => addr);
  const needDeployer = deployer && !BURN.has(deployer) && deployer !== poolAddr;
  if (needDeployer && !wallets.includes(deployer)) wallets.push(deployer);

  let exact = new Map();
  try {
    const batch = wallets.map((addr) => ({
      method: 'eth_call',
      params: [{ to: tokenAddress, data: SEL_BALANCE_OF + padAddr(addr) }, 'latest'],
    }));
    const out = await alchemyRpc({ url, chain, batch });
    for (let i = 0; i < wallets.length; i += 1) {
      const r = out[i];
      if (r && r.result) exact.set(wallets[i], decodeUint256(r.result));
    }
  } catch (err) {
    log.debug('balanceOf batch failed', { token: tokenAddress, error: err.message });
  }

  // Top-5 share: prefer exact balances, fall back to net-inflow estimate.
  let top5Sum = 0n;
  let haveExactForAllTop = true;
  for (const [addr, est] of top) {
    if (exact.has(addr)) top5Sum += exact.get(addr);
    else { top5Sum += est; haveExactForAllTop = false; }
  }
  let top5HolderPct = Number((top5Sum * 10000n) / totalSupply) / 100;
  if (!Number.isFinite(top5HolderPct)) top5HolderPct = null;
  else if (top5HolderPct > 100) top5HolderPct = 100;
  if (!haveExactForAllTop) {
    log.debug('top5 used net-inflow fallback for some wallets', { token: tokenAddress });
  }

  // Dev share: deployer balance / totalSupply.
  let devSharePct = null;
  if (needDeployer) {
    let devBal = null;
    if (exact.has(deployer)) devBal = exact.get(deployer);
    else if (balances.has(deployer)) devBal = balances.get(deployer);
    if (devBal != null && devBal > 0n) {
      devSharePct = Number((devBal * 10000n) / totalSupply) / 100;
      if (!Number.isFinite(devSharePct)) devSharePct = null;
      else if (devSharePct > 100) devSharePct = 100;
    } else if (devBal != null) {
      devSharePct = 0;
    }
  }

  return { top5HolderPct, devSharePct };
}

module.exports = {
  enrichPair,
  deriveHolders,
  // exported for tests:
  decodeAbiString,
  decodeUint256,
  quoteWeiToUsd,
};
