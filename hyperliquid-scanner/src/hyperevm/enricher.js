'use strict';

/**
 * hyperevm/enricher.js — on-chain enrichment for a HyperEVM pool.
 *
 * Derives { liquidityUsd, volume5mUsd, txns5m, ageMinutes, symbol, name }
 * directly from RPC, mirroring the structure of base-scanner's
 * onchainEnricher.js (no DEX-Screener dependency).
 *
 * Pricing
 * ───────
 *   - HYPE / WHYPE → priceBridge.getHypePriceUsd() (fed by HyperCore allMids).
 *   - USDC, USDT0  → $1 (stables).
 * If the quote token isn't in our allow-list (WHYPE/USDC/USDT0) the pool is
 * rejected at the pipeline level before this function is even called, so we
 * can assume one of the three here.
 *
 * Per-pool CU budget
 * ──────────────────
 *   batch1: eth_getBlockByNumber + 4× eth_call (symbol,name,decimals × 2)  = 124 CU
 *   batch2: eth_blockNumber                                                =  10 CU
 *   batch3: 2× eth_call (balanceOf) + 1× eth_getLogs                       = 112 CU
 *   ──────────────────────────────────────────────────────────────────────────────
 *   Total: ~246 CU per pool. The 480 CU/s governor caps the steady-state
 *   throughput. Bursts are absorbed by the governor's sleep/retry loop.
 */

const { alchemyRpc } = require('../../../shared/rpc');
const { createLogger } = require('../../../shared/logger');
const priceBridge = require('../priceBridge');

const log = createLogger('hevm-enricher');

// Topic hashes
const TOPIC_SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const TOPIC_SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
// Algebra Integral Swap event signature:
//   Swap(address indexed sender, address indexed recipient,
//        int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick)
// Same layout as Uniswap V3 except for an additional 32-byte word (overFee/etc.
// vary by version). We treat it as V3-compatible for amount decoding — the
// first two non-indexed words are still |amount0| / |amount1|.
const TOPIC_SWAP_ALGEBRA = '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83';

// Selectors
const SEL_BALANCE_OF = '0x70a08231';
const SEL_DECIMALS   = '0x313ce567';
const SEL_SYMBOL     = '0x95d89b41';
const SEL_NAME       = '0x06fdde03';

function padAddr(addr) {
  return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, '');
}

function decodeAbiString(hex) {
  if (!hex || hex === '0x') return '';
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length === 0) return '';
  // bytes32 (legacy)
  if (h.length === 64) {
    const trimmed = h.replace(/0+$/, '');
    const evenLen = trimmed.length % 2 === 0 ? trimmed : trimmed + '0';
    return Buffer.from(evenLen, 'hex').toString('utf8').replace(/\0+$/, '').trim();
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
  return BigInt(hex);
}

function decodeUint8(hex) {
  if (!hex || hex === '0x') return 0;
  return Number(BigInt(hex));
}

/**
 * USD value for a wei amount of a known quote token.
 * @param {string} quoteAddr - lowercased
 * @param {bigint} weiAmount
 * @param {object} quoteTokens - config.quoteTokens (lowercased addresses)
 * @returns {number|null}
 */
function quoteToUsd(quoteAddr, weiAmount, quoteTokens) {
  const whype = quoteTokens.WHYPE.toLowerCase();
  const usdc  = quoteTokens.USDC.toLowerCase();
  const usdt0 = quoteTokens.USDT0.toLowerCase();

  if (quoteAddr === whype) {
    const px = priceBridge.getHypePriceUsd();
    if (!Number.isFinite(px) || px <= 0) return null;
    const human = Number(weiAmount) / 1e18; // WHYPE is 18 decimals
    return human * px;
  }
  if (quoteAddr === usdc || quoteAddr === usdt0) {
    return Number(weiAmount) / 1e6; // both are 6 decimals; $1
  }
  return null;
}

function quoteDecimals(quoteAddr, quoteTokens) {
  const whype = quoteTokens.WHYPE.toLowerCase();
  if (quoteAddr === whype) return 18;
  return 6; // USDC, USDT0
}

function swapTopicFor(variant) {
  if (variant === 'hyperswap-v2' || variant === 'hybra-v2')   return TOPIC_SWAP_V2;
  if (variant === 'kitten-algebra')                           return TOPIC_SWAP_ALGEBRA;
  return TOPIC_SWAP_V3;
}

function isV2Variant(variant) {
  return variant === 'hyperswap-v2' || variant === 'hybra-v2';
}

/**
 * @param {object} opts
 *   - url, chain    : Alchemy HTTP + governor chain key ('hyperliquid')
 *   - pool          : pool address (lowercased)
 *   - tokenAddress  : non-quote token address (lowercased)
 *   - token0,token1 : addresses from the event
 *   - quoteAddress  : quote token address (lowercased)
 *   - variant       : 'hyperswap-v2' | 'hyperswap-v3' | 'hybra-v2' | 'hybra-v3' | 'kitten-algebra'
 *   - blockNumber   : creation block number (int)
 *   - quoteTokens   : config.quoteTokens
 * @returns {Promise<{ok:true, ...} | {ok:false, reason:string}>}
 */
async function enrichOnchain({
  url, chain, pool, tokenAddress, token0, token1, quoteAddress, variant,
  blockNumber, quoteTokens,
}) {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  const tokAddr = tokenAddress.toLowerCase();
  const poolAddr = pool.toLowerCase();
  const quoteAddr = quoteAddress.toLowerCase();

  // ─── BATCH 1 ───────────────────────────────────────────────────────────
  const batch1 = await alchemyRpc({
    url, chain,
    batch: [
      { method: 'eth_getBlockByNumber', params: ['0x' + blockNumber.toString(16), false] },
      { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_SYMBOL   }, 'latest'] },
      { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_NAME     }, 'latest'] },
      { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_DECIMALS }, 'latest'] },
      { method: 'eth_call', params: [{ to: quoteAddr,    data: SEL_DECIMALS }, 'latest'] },
    ],
  });

  const blockRes  = batch1[0]?.result;
  const symbolHex = batch1[1]?.result;
  const nameHex   = batch1[2]?.result;
  const tokDecHex = batch1[3]?.result;
  const quoteDecHex = batch1[4]?.result;

  if (!blockRes || !blockRes.timestamp) {
    return { ok: false, reason: 'no_block_data' };
  }
  const blockTs = Number(BigInt(blockRes.timestamp));
  const ageMin  = Math.max(0, Math.floor((Date.now() / 1000 - blockTs) / 60));

  const symbol   = decodeAbiString(symbolHex);
  const name     = decodeAbiString(nameHex) || symbol;
  const tokDec   = decodeUint8(tokDecHex) || 18;
  // Quote decimals: prefer on-chain, fallback to known config value.
  const quoteDecOnchain = decodeUint8(quoteDecHex);
  const quoteDec = quoteDecOnchain || quoteDecimals(quoteAddr, quoteTokens);

  if (!symbol) {
    return { ok: false, reason: 'no_token_metadata' };
  }

  // ─── BATCH 2: balances + recent swap logs ─────────────────────────────
  const latestBlockHex = await alchemyRpc({
    url, chain, method: 'eth_blockNumber', params: [],
  });
  const latestBlock  = parseInt(latestBlockHex, 16);
  const fromBlock    = Math.max(0, latestBlock - 9);
  const fromBlockHex = '0x' + fromBlock.toString(16);
  const toBlockHex   = '0x' + latestBlock.toString(16);
  const swapTopic    = swapTopicFor(variant);

  const batch2 = await alchemyRpc({
    url, chain,
    batch: [
      { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_BALANCE_OF + padAddr(poolAddr) }, 'latest'] },
      { method: 'eth_call', params: [{ to: quoteAddr,    data: SEL_BALANCE_OF + padAddr(poolAddr) }, 'latest'] },
      { method: 'eth_getLogs', params: [{
          address: poolAddr,
          topics : [swapTopic],
          fromBlock: fromBlockHex,
          toBlock  : toBlockHex,
      }] },
    ],
  });

  const tokBalWei   = decodeUint256(batch2[0]?.result);
  const quoteBalWei = decodeUint256(batch2[1]?.result);
  const swapLogs    = Array.isArray(batch2[2]?.result) ? batch2[2].result : [];

  // ─── Liquidity USD ─────────────────────────────────────────────────────
  const quoteUsd = quoteToUsd(quoteAddr, quoteBalWei, quoteTokens);
  if (quoteUsd == null) {
    return { ok: false, reason: 'no_price_for_quote', quote: quoteAddr };
  }
  const liquidityUsd = quoteUsd * 2;

  // ─── Recent swap activity (best-effort ~10 blocks) ─────────────────────
  let volumeUsd = 0;
  let txns      = 0;
  for (const lg of swapLogs) {
    try {
      let usd = 0;
      if (isV2Variant(variant)) {
        const d = lg.data.startsWith('0x') ? lg.data.slice(2) : lg.data;
        if (d.length < 256) continue;
        const a0In  = BigInt('0x' + d.slice(0,   64));
        const a1In  = BigInt('0x' + d.slice(64,  128));
        const a0Out = BigInt('0x' + d.slice(128, 192));
        const a1Out = BigInt('0x' + d.slice(192, 256));
        const quoteIsToken0 = (quoteAddr === t0);
        const amtIn  = quoteIsToken0 ? a0In  : a1In;
        const amtOut = quoteIsToken0 ? a0Out : a1Out;
        const amt    = amtIn > 0n ? amtIn : amtOut;
        usd = quoteToUsd(quoteAddr, amt, quoteTokens) || 0;
      } else {
        // V3 / Algebra: data starts with int256 amount0, int256 amount1.
        const d = lg.data.startsWith('0x') ? lg.data.slice(2) : lg.data;
        if (d.length < 128) continue;
        const quoteIsToken0 = (quoteAddr === t0);
        const rawHex = quoteIsToken0 ? d.slice(0, 64) : d.slice(64, 128);
        let big = BigInt('0x' + rawHex);
        if (big >= (1n << 255n)) big -= (1n << 256n);
        if (big < 0n) big = -big;
        usd = quoteToUsd(quoteAddr, big, quoteTokens) || 0;
      }
      volumeUsd += usd;
      txns      += 1;
    } catch {
      // skip un-decodable log
    }
  }
  const sawAnyLogs = swapLogs.length > 0;

  // ─── Price per new token ───────────────────────────────────────────────
  let priceUsd = 0;
  if (tokBalWei > 0n) {
    const tokHuman = Number(tokBalWei) / Math.pow(10, tokDec);
    if (tokHuman > 0) priceUsd = quoteUsd / tokHuman;
  }

  return {
    ok           : true,
    source       : 'onchain',
    surface      : 'hyperevm',
    pairAddress  : poolAddr,
    tokenAddress : tokAddr,
    symbol,
    name,
    liquidityUsd,
    volume5mUsd  : sawAnyLogs ? volumeUsd : null,
    txns5m       : sawAnyLogs ? txns      : null,
    volumeWindowSec: 20,
    priceUsd,
    ageMinutes   : ageMin,
    pairCreatedAtMs: blockTs * 1000,
    baseToken    : { address: tokAddr, symbol, name, decimals: tokDec },
    quoteToken   : { address: quoteAddr, decimals: quoteDec },
    links: {
      // HyperEVM block explorer (Routescan / HyperEVMScan are the public
      // mirrors today). Using hyperevmscan.io as a stable canonical URL.
      dexscreener: `https://dexscreener.com/hyperevm/${poolAddr}`,
      chart      : `https://dexscreener.com/hyperevm/${poolAddr}?chart=1`,
      explorer   : `https://hyperevmscan.io/address/${tokAddr}`,
    },
    holders      : { count: null, topNShare: null, topAddresses: [] },
  };
}

module.exports = {
  enrichOnchain,
  TOPIC_SWAP_V2,
  TOPIC_SWAP_V3,
  TOPIC_SWAP_ALGEBRA,
  _quoteToUsd: quoteToUsd,
};
