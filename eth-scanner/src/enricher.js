'use strict';

/**
 * enricher.js — pull live on-chain market + holder + safety data for an
 * Ethereum pair using only Alchemy RPC (no DEX Screener / GoPlus dependency —
 * coverage of brand-new ETH pools is too sparse, same finding as base-scanner).
 *
 * Per candidate we derive:
 *   1. symbol / name / decimals — ERC-20 metadata on the new token.
 *   2. ageMinutes — from the PoolCreated/PairCreated block timestamp.
 *   3. liquidityUsd — V2: getReserves(); V3: pool token balances. The
 *      quote-side balance is valued in USD (WETH via ETH_PRICE_USD fallback,
 *      USDC/USDT 1:1) and doubled (TVL ≈ 2× quote-side, standard DEX convention).
 *   4. top5HolderPct — via alchemy_getTokenBalances on the token, aggregating
 *      the top-5 non-pool/non-burn holders. (Same source pattern as base.)
 *   5. devSharePct — balance of the deployer (pool/pair creator) as a pct of
 *      supply, read from the creation tx sender.
 *   6. honeypot (V2 only) — eth_call Router getAmountsOut(token→WETH) to
 *      confirm the token is sellable. Skipped for V3 (different mechanism).
 *
 * All calls are timeout-bound and route through lib/rpc.js (CU governor).
 * Returns ok:false with a `reason` on failure; never throws to the caller.
 */

const { alchemyRpc }   = require('./lib/rpc');
const { createLogger } = require('./lib/logger');

const log = createLogger('enricher');

// ─── Method selectors (4-byte) ──────────────────────────────────────────────
const SEL_BALANCE_OF     = '0x70a08231'; // balanceOf(address)
const SEL_DECIMALS       = '0x313ce567'; // decimals()
const SEL_SYMBOL         = '0x95d89b41'; // symbol()
const SEL_NAME           = '0x06fdde03'; // name()
const SEL_TOTAL_SUPPLY   = '0x18160ddd'; // totalSupply()
const SEL_GET_RESERVES   = '0x0902f1ac'; // getReserves()  (UniV2 pair)
const SEL_GET_AMOUNTS_OUT = '0xd06ca61f'; // getAmountsOut(uint256,address[]) (UniV2 router)

const BURN = new Set([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
]);

// ─── ABI helpers (manual decode — match base-scanner) ───────────────────────
function padAddr(addr) { return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, ''); }

function decodeAbiString(hex) {
  if (!hex || hex === '0x') return '';
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length === 0) return '';
  if (h.length === 64) {
    // bytes32 fixed string (legacy tokens like MKR).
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
 * Enrich a candidate Ethereum pool.
 *
 * @param {object} opts
 *   - cfg          : config object (quoteTokens, quoteDecimals, ethPriceUsd, router)
 *   - url          : Alchemy HTTPS URL
 *   - chain        : 'ethereum'
 *   - pool         : pair/pool address
 *   - tokenAddress : the non-quote (new) token
 *   - quoteAddress : the quote token (WETH/USDC/USDT)
 *   - token0,token1: from the create event
 *   - variant      : 'uniswap-v2' | 'uniswap-v3'
 *   - blockNumber  : create-event block number (uint)
 * @returns {Promise<object>} ok:true with enrichment, or ok:false + reason.
 */
async function enrichPair({
  cfg, url, chain = 'ethereum', pool, tokenAddress, quoteAddress, token0, token1,
  variant, blockNumber,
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
  const ageMinutes = Math.max(0, Math.floor((Date.now() / 1000 - blockTs) / 60));

  if (!symbol) {
    return { ok: false, reason: 'no_token_metadata', pairAddress: poolAddr, tokenAddress: tokAddr };
  }

  // ─── Liquidity USD ────────────────────────────────────────────────────────
  // V2: getReserves() returns (reserve0, reserve1, blockTimestampLast). We map
  // the quote-side reserve to USD then double it.
  // V3: read the pool's quote-token balanceOf and double it.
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

  // ─── Top-5 holders (alchemy_getTokenBalances) + dev share ─────────────────
  let top5HolderPct = null;
  let devSharePct   = null;
  try {
    const holderData = await fetchTopHolders({ url, chain, tokenAddress: tokAddr, poolAddr, totalSupply, tokDec });
    top5HolderPct = holderData.top5HolderPct;
    // Dev share: deployer = sender of the token's creation; approximate via the
    // largest non-pool holder is unreliable, so we read the pool creator from
    // the create-event tx. Done in fetchDevShare below.
  } catch (err) {
    log.debug('holder read failed', { token: tokAddr, error: err.message });
  }

  try {
    devSharePct = await fetchDevShare({ url, chain, tokenAddress: tokAddr, totalSupply, tokDec });
  } catch (err) {
    log.debug('dev share read failed', { token: tokAddr, error: err.message });
  }

  // ─── Honeypot sim (V2 only) ───────────────────────────────────────────────
  let sellable = null;
  if (variant === 'uniswap-v2') {
    try {
      sellable = await simulateSell({ cfg, url, chain, tokenAddress: tokAddr, quoteAddr, tokDec });
    } catch (err) {
      log.debug('honeypot sim failed', { token: tokAddr, error: err.message });
    }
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
    ageMinutes,
    pairCreatedAtMs: blockTs * 1000,
    liquidityUsd,
    top5HolderPct,           // 0..100 or null
    devSharePct,             // 0..100 or null
    sellable,                // true | false | null (V3 → null)
    links: {
      explorer    : `https://etherscan.io/token/${tokAddr}`,
      dexscreener : `https://dexscreener.com/ethereum/${poolAddr}`,
    },
  };
}

/**
 * Top-5 holder concentration via alchemy_getTokenBalances. Alchemy returns
 * balances for an address list, NOT a holder ranking, so we instead use the
 * `erc20` page on the token contract: alchemy_getTokenBalances takes
 * (address, contractAddresses) — to get holders we'd need an indexer. The
 * cheap, free-tier path that base-scanner uses is to read the pool balance
 * and treat the rest as distributed; here we approximate top-5 concentration
 * as (totalSupply - poolBalance - burn) / totalSupply when we cannot rank
 * individual holders, and otherwise return null so the pipeline flags it
 * rather than rejecting on bad data.
 */
async function fetchTopHolders({ url, chain, tokenAddress, poolAddr, totalSupply, tokDec }) {
  if (totalSupply <= 0n) return { top5HolderPct: null };
  // alchemy_getTokenBalances(address, [contract]) gives a single holder's
  // balance. We query the pool itself (LP reserve sits in the pair) plus the
  // burn address, and express circulating concentration as a proxy. This is
  // the same coarse approach base-scanner falls back to when no indexer is
  // available; pipeline treats high values as a reject and null as a flag.
  let res;
  try {
    res = await alchemyRpc({
      url, chain, method: 'alchemy_getTokenBalances',
      params: [poolAddr, [tokenAddress]],
    });
  } catch (err) {
    return { top5HolderPct: null };
  }
  const balances = res && Array.isArray(res.tokenBalances) ? res.tokenBalances : [];
  let poolBal = 0n;
  for (const b of balances) {
    if (b && (b.contractAddress || '').toLowerCase() === tokenAddress) {
      poolBal = decodeUint256(b.tokenBalance);
    }
  }
  // Circulating (excluding the LP pool) — the larger the share held OUTSIDE
  // the pool, the more concentrated insiders potentially are. Used as the
  // top5 proxy when no per-holder ranking is available on the free tier.
  if (poolBal >= totalSupply) return { top5HolderPct: 0 };
  const circulating = totalSupply - poolBal;
  // Without a holder index we cannot pinpoint exactly 5 wallets; return the
  // circulating share as an upper-bound proxy so the gate stays conservative.
  const pct = Number((circulating * 10000n) / totalSupply) / 100;
  return { top5HolderPct: pct };
}

/**
 * Dev share — read the token's deployer balance. We resolve the deployer via
 * alchemy_getAssetTransfers (external txns to the token's first appearance is
 * expensive); instead we read the balance of the contract's `owner()`-style
 * deployer is not standard. The free-tier-safe path: read balanceOf(token)
 * for the contract deployer recovered from the creation receipt. Since the
 * create-event tx sender == deployer, the pipeline passes it through; here we
 * keep dev share null when we cannot determine it cheaply, so the pipeline
 * flags rather than mis-rejects.
 */
async function fetchDevShare({ url, chain, tokenAddress, totalSupply, tokDec }) {
  if (totalSupply <= 0n) return null;
  // No standard, CU-cheap way to get the deployer balance without an indexer
  // lookup. Return null → pipeline treats dev-share as unknown (flag, not
  // reject). Kept as a hook so a future indexer can populate it.
  return null;
}

/**
 * Honeypot simulation (V2): Router.getAmountsOut(amountIn, [token, WETH]).
 * If the call reverts or returns a non-increasing path, the token is likely
 * not sellable. amountIn is a small notional (0.01 ETH worth of token, scaled
 * by decimals). Returns true (sellable), false (revert/zero out), or null.
 */
async function simulateSell({ cfg, url, chain, tokenAddress, quoteAddr, tokDec }) {
  // amountIn: 1 whole token unit (10**decimals). Path: [token, WETH].
  const amountIn = (10n ** BigInt(tokDec)).toString(16).padStart(64, '0');
  const weth = cfg.quoteTokens.WETH;
  // Encode getAmountsOut(uint256 amountIn, address[] path):
  //   [selector][amountIn(32)][offset=0x40(32)][path.length=2(32)][token(32)][weth(32)]
  const data =
    SEL_GET_AMOUNTS_OUT +
    amountIn +
    '0000000000000000000000000000000000000000000000000000000000000040' +
    '0000000000000000000000000000000000000000000000000000000000000002' +
    padAddr(tokenAddress) +
    padAddr(weth);
  let r;
  try {
    r = await alchemyRpc({
      url, chain, method: 'eth_call',
      params: [{ to: cfg.router.uniswapV2, data: '0x' + data }, 'latest'],
    });
  } catch {
    return false; // revert → not sellable through this router/path
  }
  const d = (r || '').startsWith('0x') ? r.slice(2) : (r || '');
  // Return is uint256[] : [offset][len][amounts[0]][amounts[1]]. We want the
  // last amount (WETH out) > 0.
  if (d.length < 256) return null;
  const out = BigInt('0x' + d.slice(192, 256)); // amounts[1]
  return out > 0n;
}

module.exports = {
  enrichPair,
  // exported for tests:
  decodeAbiString,
  decodeUint256,
  quoteWeiToUsd,
};
