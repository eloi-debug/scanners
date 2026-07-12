'use strict';

/**
 * onchainEnricher.js — derive {liquidityUsd, volume5mUsd, txns5m,
 * ageMinutes, symbol, name} for a Robinhood Chain pool using only Alchemy RPC.
 *
 * Strategy mirrors base-scanner/src/onchainEnricher.js.
 *
 * Quote tokens:
 *   WETH  0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73
 *   USDG  0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
 *
 * Per-pool CU budget (same as Base):
 *   ageMinutes : 1x eth_getBlockByNumber (20 CU)
 *   liquidity  : 2x eth_call balanceOf   (52 CU)
 *   symbol+name: 2x eth_call             (52 CU)
 *   swaps      : 1x eth_getLogs          (60 CU)
 *   Total      : ~184 CU per pool
 */

const { alchemyRpc }    = require('../../shared/rpc');
const { createLogger }  = require('../../shared/logger');

const log = createLogger('robinhood-onchain-enr');

const TOPIC_SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const TOPIC_SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';

const SEL_BALANCE_OF = '0x70a08231';
const SEL_DECIMALS   = '0x313ce567';
const SEL_SYMBOL     = '0x95d89b41';
const SEL_NAME       = '0x06fdde03';

function padAddr(addr) { return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, ''); }

function decodeAbiString(hex) {
  if (!hex || hex === '0x') return '';
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length === 0) return '';
  if (h.length === 64) {
    return Buffer.from(h.replace(/0+$/, '').padEnd(h.length, '0').slice(0, h.replace(/0+$/, '').length), 'hex').toString('utf8').replace(/\0+$/, '').trim();
  }
  if (h.length < 128) return '';
  try {
    const len = parseInt(h.slice(64, 128), 16);
    if (!Number.isFinite(len) || len <= 0 || len > 256) return '';
    return Buffer.from(h.slice(128, 128 + len * 2), 'hex').toString('utf8').replace(/\0+$/, '').trim();
  } catch { return ''; }
}

function decodeUint256(hex) {
  if (!hex || hex === '0x') return 0n;
  return BigInt(hex);
}

function decodeUint8(hex) {
  if (!hex || hex === '0x') return 0;
  return Number(BigInt(hex));
}

async function enrichOnchain({
  chain, url, oracle, pool, tokenAddress, token0, token1, variant,
  blockNumber, lookbackBlocks = 150,
}) {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  const tokAddr  = tokenAddress.toLowerCase();
  const poolAddr = pool.toLowerCase();

  const quoteAddr = (t0 === tokAddr) ? t1 : t0;
  if (!oracle.isWnative(quoteAddr) && !oracle.isUsd(quoteAddr)) {
    return { ok: false, reason: 'unsupported_quote', quote: quoteAddr };
  }

  // ─── BATCH 1: pool age + token metadata ─────────────────────────────────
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

  const blockRes   = batch1[0]?.result;
  const symbolHex  = batch1[1]?.result;
  const nameHex    = batch1[2]?.result;
  const tokDecHex  = batch1[3]?.result;
  const quoteDecHex = batch1[4]?.result;

  if (!blockRes || !blockRes.timestamp) return { ok: false, reason: 'no_block_data' };

  const blockTs  = Number(BigInt(blockRes.timestamp));
  const ageMin   = Math.max(0, Math.floor((Date.now() / 1000 - blockTs) / 60));
  const symbol   = decodeAbiString(symbolHex);
  const name     = decodeAbiString(nameHex) || symbol;
  const tokDec   = decodeUint8(tokDecHex) || 18;
  const quoteDec = decodeUint8(quoteDecHex) || 18;

  if (!symbol) return { ok: false, reason: 'no_token_metadata' };

  // ─── BATCH 2: reserves + recent swap logs ────────────────────────────────
  // Robinhood Chain (Arbitrum Orbit) blocks are ~100ms (measured live), not ~2s like Base.
  // Sample ~30s of history and report the true window so the pipeline's 5-min
  // extrapolation uses the right multiplier.
  const SAMPLE_BLOCKS     = 300;   // ≈30s at 100ms/block
  const SAMPLE_WINDOW_SEC = 30;
  const latestBlockHex = await alchemyRpc({ url, chain, method: 'eth_blockNumber', params: [] });
  const latestBlock    = parseInt(latestBlockHex, 16);
  const fromBlock      = Math.max(0, latestBlock - (SAMPLE_BLOCKS - 1));
  const fromBlockHex   = '0x' + fromBlock.toString(16);
  const toBlockHex     = '0x' + latestBlock.toString(16);
  const swapTopic      = variant === 'uniswap-v2' ? TOPIC_SWAP_V2 : TOPIC_SWAP_V3;

  const batch2 = await alchemyRpc({
    url, chain,
    batch: [
      { method: 'eth_call', params: [{ to: tokenAddress, data: SEL_BALANCE_OF + padAddr(poolAddr) }, 'latest'] },
      { method: 'eth_call', params: [{ to: quoteAddr,    data: SEL_BALANCE_OF + padAddr(poolAddr) }, 'latest'] },
      { method: 'eth_getLogs', params: [{
          address   : poolAddr,
          topics    : [swapTopic],
          fromBlock : fromBlockHex,
          toBlock   : toBlockHex,
      }] },
    ],
  });

  const tokBalWei   = decodeUint256(batch2[0]?.result);
  const quoteBalWei = decodeUint256(batch2[1]?.result);
  const swapLogs    = batch2[2]?.result || [];

  // ─── Liquidity USD ───────────────────────────────────────────────────────
  const quoteUsd = oracle.quoteAmountToUsd(quoteAddr, quoteBalWei);
  if (quoteUsd == null) return { ok: false, reason: 'oracle_no_quote' };
  const liquidityUsd = quoteUsd * 2;

  // ─── Recent swap activity (last 300 blocks ≈ 30s at 100ms/block) ─────────
  let volumeUsd = 0;
  let txns      = 0;
  for (const lg of swapLogs) {
    try {
      let usd = 0;
      if (variant === 'uniswap-v2') {
        const d = lg.data.startsWith('0x') ? lg.data.slice(2) : lg.data;
        if (d.length < 256) continue;
        const a0In  = BigInt('0x' + d.slice(0, 64));
        const a1In  = BigInt('0x' + d.slice(64, 128));
        const a0Out = BigInt('0x' + d.slice(128, 192));
        const a1Out = BigInt('0x' + d.slice(192, 256));
        const quoteIsToken0 = (quoteAddr === t0);
        const amtIn  = quoteIsToken0 ? a0In  : a1In;
        const amtOut = quoteIsToken0 ? a0Out : a1Out;
        const amt    = amtIn > 0n ? amtIn : amtOut;
        usd = oracle.quoteAmountToUsd(quoteAddr, amt) || 0;
      } else {
        const d = lg.data.startsWith('0x') ? lg.data.slice(2) : lg.data;
        if (d.length < 128) continue;
        const quoteIsToken0 = (quoteAddr === t0);
        const rawHex = quoteIsToken0 ? d.slice(0, 64) : d.slice(64, 128);
        let big = BigInt('0x' + rawHex);
        if (big >= (1n << 255n)) big -= (1n << 256n);
        if (big < 0n) big = -big;
        usd = oracle.quoteAmountToUsd(quoteAddr, big) || 0;
      }
      volumeUsd += usd;
      txns      += 1;
    } catch { /* skip un-decodable log */ }
  }
  const sawAnyLogs = swapLogs.length > 0;

  // ─── Price per new token ─────────────────────────────────────────────────
  let priceUsd = 0;
  if (tokBalWei > 0n) {
    const tokHuman = Number(tokBalWei) / Math.pow(10, tokDec);
    if (tokHuman > 0) priceUsd = quoteUsd / tokHuman;
  }

  return {
    ok              : true,
    source          : 'onchain',
    pairAddress     : poolAddr,
    tokenAddress    : tokAddr,
    symbol,
    name,
    liquidityUsd,
    volume5mUsd     : sawAnyLogs ? volumeUsd : null,
    txns5m          : sawAnyLogs ? txns      : null,
    volumeWindowSec : SAMPLE_WINDOW_SEC,
    priceUsd,
    ageMinutes      : ageMin,
    pairCreatedAtMs : blockTs * 1000,
    baseToken       : { address: tokAddr, symbol, name, decimals: tokDec },
    quoteToken      : { address: quoteAddr, decimals: quoteDec },
    links: {
      dexscreener : `https://dexscreener.com/robinhoodchain/${poolAddr}`,
      chart       : `https://dexscreener.com/robinhoodchain/${poolAddr}?chart=1`,
      explorer    : `https://explorer.robinhoodchain.io/token/${tokAddr}`,
    },
    holders : { count: null, topNShare: null, topAddresses: [] },
  };
}

module.exports = { enrichOnchain, TOPIC_SWAP_V2, TOPIC_SWAP_V3 };
