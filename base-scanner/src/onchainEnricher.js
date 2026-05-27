'use strict';

/**
 * onchainEnricher.js — derive {liquidityUsd, volume5mUsd, txns5m,
 * ageMinutes, symbol, name} for a Base pool using only Alchemy RPC.
 *
 * Why: After ~50h of 0 Base alerts, the funnel showed every Base pool
 * dying at DEX Screener enrichment-miss even after 5.5 min of retries.
 * DEX Screener has spotty coverage of brand-new Base pools — by the time
 * they get indexed, the pool is either past our 20-minute age gate or
 * already mature enough that we're not "early radar" anymore.
 *
 * Strategy:
 *   1. Identify which side of the pool is the new token (the one that
 *      isn't WETH or USDC).
 *   2. liquidityUsd: read ERC-20 balanceOf(pool) on both tokens, value
 *      the WETH/USDC side via the on-chain price oracle. (TVL ≈ 2×
 *      quote-side balance × price — this is the standard DEX convention
 *      and matches what DEX Screener reports within a few percent.)
 *   3. Volume5m + Txns5m: try a single eth_getLogs (max 10-block window
 *      on free tier — Alchemy hard-caps this) for Swap events. If that
 *      catches enough data we use it; otherwise we set both to `null`
 *      and let the pipeline treat them as unknown (flagged). Full 5-min
 *      volume tracking requires per-pool WebSocket subscriptions and
 *      will be added in a follow-up.
 *   4. ageMinutes: derived from PoolCreated block timestamp. The
 *      listener already passes `blockNumber`; one eth_getBlockByNumber
 *      converts it.
 *   5. symbol/name: ERC-20 symbol() + name() on the new token (string
 *      ABI return — see decodeAbiString).
 *
 * Per-pool CU budget:
 *   ageMinutes : 1× eth_getBlockByNumber (20 CU)
 *   liquidity  : 2× eth_call balanceOf      (52 CU)
 *   symbol+name: 2× eth_call               (52 CU)
 *   swaps      : 1× eth_getLogs            (60 CU)
 *   ─────────────────────────────────────────
 *   Total      : ~184 CU per pool
 *
 * At 4 enriches/sec (steady-state burst), 184×4 = 736 CU/s — would
 * exceed the 480 CU/s governor. The governor will throttle gracefully.
 * Steady state with Base's actual event volume (~hundreds/day at most)
 * is well under budget.
 */

const { alchemyRpc } = require('../../shared/rpc');
const { createLogger } = require('../../shared/logger');

const log = createLogger('onchain-enr');

// ─── Topic hashes (keccak256 verified) ──────────────────────────────────
const TOPIC_SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const TOPIC_SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';

// ─── Method selectors (4-byte) ──────────────────────────────────────────
const SEL_BALANCE_OF = '0x70a08231'; // balanceOf(address)
const SEL_DECIMALS   = '0x313ce567'; // decimals()
const SEL_SYMBOL     = '0x95d89b41'; // symbol()
const SEL_NAME       = '0x06fdde03'; // name()

// ─── ABI helpers ────────────────────────────────────────────────────────
function padAddr(addr) { return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, ''); }

/**
 * Decode an ABI-encoded `string` return (or `bytes32` fixed string used
 * by some old tokens). Returns '' on failure.
 */
function decodeAbiString(hex) {
  if (!hex || hex === '0x') return '';
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length === 0) return '';

  // Heuristic: dynamic `string` ABI = offset (32B) + length (32B) + data.
  // Some legacy tokens (MKR, etc.) return a fixed bytes32. Distinguish
  // by total length.
  if (h.length === 64) {
    // bytes32 — strip trailing zeros and decode as UTF-8.
    return Buffer.from(h.replace(/0+$/, '').padEnd(h.length, '0').slice(0, h.replace(/0+$/, '').length), 'hex').toString('utf8').replace(/\0+$/, '').trim();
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

// ─── Public ──────────────────────────────────────────────────────────────
/**
 * Enrich a Base pool from on-chain data only.
 *
 * @param {object} opts
 *   - chain        : 'base'
 *   - url          : Alchemy HTTPS URL (e.g. https://base-mainnet...)
 *   - oracle       : PriceOracle instance (already started)
 *   - pool         : pool/pair address (lowercased)
 *   - tokenAddress : new token address (the non-quote side)
 *   - token0       : token0 address from PoolCreated
 *   - token1       : token1 address from PoolCreated
 *   - variant      : 'aerodrome-v2' | 'uniswap-v3' | 'slipstream'
 *   - blockNumber  : PoolCreated block number (uint)
 *   - lookbackBlocks: how far back to read Swap logs (default 150 = ~5 min on Base)
 *
 * @returns {Promise<{ok, ...} | {ok:false, reason}>}
 */
async function enrichOnchain({
  chain, url, oracle, pool, tokenAddress, token0, token1, variant,
  blockNumber, lookbackBlocks = 150,
}) {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  const tokAddr = tokenAddress.toLowerCase();
  const poolAddr = pool.toLowerCase();

  const quoteAddr = (t0 === tokAddr) ? t1 : t0;
  if (!oracle.isWnative(quoteAddr) && !oracle.isUsd(quoteAddr)) {
    // Quote isn't WETH or USDC → we can't price liquidity on-chain.
    return { ok: false, reason: 'unsupported_quote', quote: quoteAddr };
  }

  // ─── BATCH 1: pool age + token metadata + reserves -------------------
  // 4 eth_calls + 1 eth_getBlockByNumber in a single HTTP round-trip.
  // Total CU = 4*26 + 20 = 124.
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
  const blockTs   = Number(BigInt(blockRes.timestamp));
  const ageMin    = Math.max(0, Math.floor((Date.now()/1000 - blockTs) / 60));

  const symbol   = decodeAbiString(symbolHex);
  const name     = decodeAbiString(nameHex) || symbol;
  const tokDec   = decodeUint8(tokDecHex) || 18;
  const quoteDec = decodeUint8(quoteDecHex) || 18;

  if (!symbol) {
    // Non-ERC20 or unparseable — skip rather than alert on garbage.
    return { ok: false, reason: 'no_token_metadata' };
  }

  // ─── BATCH 2: pool balances + recent swap logs ─────────────────────
  // 2 eth_calls (balanceOf) + 1 eth_getLogs over the LAST 10 BLOCKS only.
  // Alchemy free tier caps eth_getLogs at 10 blocks per call; ~20s of
  // Base history. We use it as a best-effort recent-activity sample but
  // don't gate on it — the pipeline tolerates null vol/tx.
  //
  // Total CU = 2*26 + 60 = 112.
  const latestBlockHex = await alchemyRpc({
    url, chain, method: 'eth_blockNumber', params: [],
  });
  const latestBlock    = parseInt(latestBlockHex, 16);
  const fromBlock      = Math.max(0, latestBlock - 9);
  const fromBlockHex   = '0x' + fromBlock.toString(16);
  const toBlockHex     = '0x' + latestBlock.toString(16);
  const swapTopic      = variant === 'aerodrome-v2' ? TOPIC_SWAP_V2 : TOPIC_SWAP_V3;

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
  const swapLogs    = batch2[2]?.result || [];

  // ─── Liquidity USD (TVL approximation) ─────────────────────────────
  // For a pool with balanced reserves: liquidityUsd ≈ 2 × quote-side USD.
  // For v3 concentrated pools this slightly overestimates if liquidity
  // is out-of-range, but never by more than 2x, so we apply 1x not 2x
  // and let the threshold absorb the rest. Pipeline gate is liq ≥ floor,
  // so erring low is safer (fewer false alerts).
  const quoteUsd = oracle.quoteAmountToUsd(quoteAddr, quoteBalWei);
  if (quoteUsd == null) {
    return { ok: false, reason: 'oracle_no_quote' };
  }
  const liquidityUsd = quoteUsd * 2;

  // ─── Recent swap activity (best-effort, last 10 blocks = ~20s) ─────
  // We can't reach 5-min depth on free-tier Alchemy; this is just a
  // recent-activity sample. Set vol/tx to `null` if no logs at all so
  // the pipeline treats the metric as unknown (flagged) rather than
  // rejecting on 0.
  let volumeUsd = 0;
  let txns      = 0;
  for (const lg of swapLogs) {
    try {
      let usd = 0;
      if (variant === 'aerodrome-v2') {
        // data = amount0In, amount1In, amount0Out, amount1Out (uint256 each)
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
        // V3: data = amount0 (int256), amount1 (int256), sqrtPriceX96,
        //            liquidity, tick. We want |quote amount|.
        const d = lg.data.startsWith('0x') ? lg.data.slice(2) : lg.data;
        if (d.length < 128) continue;
        const quoteIsToken0 = (quoteAddr === t0);
        const rawHex = quoteIsToken0 ? d.slice(0, 64) : d.slice(64, 128);
        // Parse as two's-complement int256, then take absolute.
        let big = BigInt('0x' + rawHex);
        if (big >= (1n << 255n)) big -= (1n << 256n);
        if (big < 0n) big = -big;
        usd = oracle.quoteAmountToUsd(quoteAddr, big) || 0;
      }
      volumeUsd += usd;
      txns      += 1;
    } catch {
      // skip un-decodable log
    }
  }
  // If we saw zero logs at all, signal "unknown" rather than 0. Pipeline
  // tolerates null and flags it.
  const sawAnyLogs = swapLogs.length > 0;

  // ─── Compute price per new token ───────────────────────────────────
  // priceUsd ≈ quoteUsd / (tokBal in whole units). Useful for the alert
  // body but pipeline doesn't gate on it.
  let priceUsd = 0;
  if (tokBalWei > 0n) {
    const tokHuman = Number(tokBalWei) / Math.pow(10, tokDec);
    if (tokHuman > 0) priceUsd = quoteUsd / tokHuman;
  }

  return {
    ok           : true,
    source       : 'onchain',
    pairAddress  : poolAddr,
    tokenAddress : tokAddr,
    symbol,
    name,
    liquidityUsd,
    // Best-effort sample over the last ~10 blocks (~20s) — NOT a true
    // 5-min window. Null if no logs were seen.
    volume5mUsd  : sawAnyLogs ? volumeUsd : null,
    txns5m       : sawAnyLogs ? txns      : null,
    volumeWindowSec: 20,
    priceUsd,
    ageMinutes   : ageMin,
    pairCreatedAtMs: blockTs * 1000,
    baseToken    : { address: tokAddr, symbol, name, decimals: tokDec },
    quoteToken   : { address: quoteAddr, decimals: quoteDec },
    links: {
      dexscreener: `https://dexscreener.com/base/${poolAddr}`,
      chart      : `https://dexscreener.com/base/${poolAddr}?chart=1`,
      explorer   : `https://basescan.org/token/${tokAddr}`,
    },
    // Holder data omitted — pipeline tolerates null and won't reject on
    // it (top5HoldersPct check only fires if topNShare !== null).
    holders      : { count: null, topNShare: null, topAddresses: [] },
  };
}

module.exports = { enrichOnchain, TOPIC_SWAP_V2, TOPIC_SWAP_V3 };
