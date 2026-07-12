'use strict';

/**
 * priceOracle.js — Quote token USD price from on-chain Uniswap-v3 slot0.
 *
 * Goal: avoid every 3rd-party price API. The price oracle resolves the
 * canonical USDC pool for a chain's wrapped native asset (WETH on Base,
 * WBNB on BSC) at startup, then re-reads `slot0()` every refreshMs and
 * caches the result.
 *
 * Cost budget:
 *   - Startup: 1× eth_call to factory.getPool (26 CU)
 *   - Each refresh: 1× eth_call to pool.slot0 (26 CU)
 *   - Default refresh = 5 min → 26 / 300s = 0.087 CU/s amortized.
 *
 * Math:
 *   Uniswap v3 stores price as a Q64.96 sqrt fixed-point. Convert:
 *     price (token1/token0) = (sqrtPriceX96 / 2^96)^2
 *   Adjust for the two tokens' decimals:
 *     humanPrice = price * 10^(token0Decimals - token1Decimals)
 *   Then orient: we want USD per native token. If the v3 pool is
 *   (USDC, WETH) ordered, token0 = USDC; pool returns WETH per USDC,
 *   so price-of-WETH-in-USDC = 1 / humanPrice. If pool is (WETH, USDC)
 *   ordered, the value already is USDC per WETH.
 *
 * Falls back to a hardcoded "last known good" price if the chain refresh
 * fails — better to over/underestimate USD by a few % than to drop the
 * pool. Logs WARN every time the fallback is used.
 */

const { alchemyRpc } = require('./rpc');
const { createLogger } = require('./logger');

const log = createLogger('price');

// ─── Per-chain constants ─────────────────────────────────────────────────
// All token addresses lowercased. Pool fee = 500 (0.05%) — the canonical
// majors tier for stable/major pairs on Uniswap v3 deployments.

const CHAINS = Object.freeze({
  base: {
    wnative          : '0x4200000000000000000000000000000000000006', // WETH (Base)
    wnativeSymbol    : 'WETH',
    wnativeDecimals  : 18,
    usdc             : '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    usdcDecimals     : 6,
    factory          : '0x33128a8fc17869897dce68ed026d694621f6fdfd', // Uniswap v3 factory
    fee              : 500,
    fallbackUsdPrice : 3800, // last-known WETH price; overrideable via env
  },
  bsc: {
    wnative          : '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', // WBNB
    wnativeSymbol    : 'WBNB',
    wnativeDecimals  : 18,
    usdc             : '0x55d398326f99059ff775485246999027b3197955', // USDT (more liquid pair than USDC on BSC)
    usdcDecimals     : 18,
    // PancakeSwap v3 factory (BSC). We hardcode the canonical USDT/WBNB
    // 0.01% pool instead since PCS layout differs from Uniswap.
    // Pool address verified 2026-05-27: 0x172fcd...849 (USDT/WBNB 0.01%).
    factory          : null,
    poolOverride     : '0x172fcd41e0913e95784454622d1c3724f546f849',
    fee              : 100,
    fallbackUsdPrice : 650, // last-known WBNB price
  },
  robinhood: {
    // Robinhood Chain (chain ID 4663, Arbitrum Orbit L2)
    wnative          : '0x0bd7d308f8e1639fab988df18a8011f41eacad73', // WETH
    wnativeSymbol    : 'WETH',
    wnativeDecimals  : 18,
    usdc             : '0x5fc5360d0400a0fd4f2af552add042d716f1d168', // USDG
    usdcDecimals     : 6,
    factory          : '0x1f7d7550b1b028f7571e69a784071f0205fd2efa', // Uniswap v3
    fee              : 500,
    fallbackUsdPrice : 1800, // ≈ verified ~$1817 ETH; avoids 2.1x overvaluation on stale oracle
  },
});

// ─── Selectors ───────────────────────────────────────────────────────────
// IUniswapV3Factory.getPool(address tokenA, address tokenB, uint24 fee) view returns (address)
const SEL_GET_POOL = '0x1698ee82';
// IUniswapV3Pool.slot0()
//   returns (uint160 sqrtPriceX96, int24 tick, uint16 obsIdx, uint16 obsCard,
//            uint16 obsCardNext, uint8 feeProtocol, bool unlocked)
const SEL_SLOT0    = '0x3850c7bd';
// IUniswapV3Pool.token0()
const SEL_TOKEN0   = '0x0dfe1681';

function padAddr(addr) { return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, ''); }
function padUint(n)    { return n.toString(16).padStart(64, '0'); }

// ─── Resolve canonical pool address at startup ──────────────────────────
async function resolvePool({ url, chain, cfg }) {
  if (cfg.poolOverride) return cfg.poolOverride.toLowerCase();
  if (!cfg.factory) throw new Error(`priceOracle: no factory or override for ${chain}`);

  // factory.getPool(tokenA, tokenB, fee) — order of tokenA/tokenB is
  // unimportant; factory normalises (smaller address first). Try the
  // configured fee tier first, then fall back across the common tiers so a
  // drained/missing pool at one tier doesn't force the hardcoded fallback price.
  const a = cfg.wnative;
  const b = cfg.usdc;
  const fees = [cfg.fee, 500, 3000, 10000, 100].filter(
    (f, i, arr) => f != null && arr.indexOf(f) === i,
  );

  for (const fee of fees) {
    const callData =
      SEL_GET_POOL +
      padAddr(a) +
      padAddr(b) +
      padUint(fee);

    const r = await alchemyRpc({
      url, chain,
      method: 'eth_call',
      params: [{ to: cfg.factory, data: callData }, 'latest'],
    });
    if (r && r !== '0x' && r !== '0x' + '00'.repeat(32)) {
      // Last 20 bytes of the 32-byte word.
      const pool = '0x' + r.slice(-40);
      if (fee !== cfg.fee) log.info('oracle resolved via fallback fee tier', { chain, fee });
      return pool.toLowerCase();
    }
  }
  throw new Error(`priceOracle: factory.getPool returned zero for ${chain} across fee tiers ${fees.join(',')}`);
}

// ─── Determine token ordering inside the pool ───────────────────────────
async function readToken0({ url, chain, pool }) {
  const r = await alchemyRpc({
    url, chain,
    method: 'eth_call',
    params: [{ to: pool, data: SEL_TOKEN0 }, 'latest'],
  });
  // Last 20 bytes of the 32-byte word
  return ('0x' + r.slice(-40)).toLowerCase();
}

// ─── Read slot0 + compute USD-per-wnative ───────────────────────────────
async function readSlot0Price({ url, chain, pool, cfg, wnativeIsToken0 }) {
  const r = await alchemyRpc({
    url, chain,
    method: 'eth_call',
    params: [{ to: pool, data: SEL_SLOT0 }, 'latest'],
  });
  if (!r || r.length < 2 + 64) {
    throw new Error('slot0: short result');
  }
  // First 32-byte word = sqrtPriceX96 (uint160, top 12 bytes zero-padded).
  const sqrtPriceX96 = BigInt('0x' + r.slice(2, 66));

  if (sqrtPriceX96 === 0n) throw new Error('slot0: zero sqrtPrice');

  // price(token1/token0) = (sqrtPriceX96 / 2^96)^2
  // To stay in BigInt + integer math, scale up: priceRaw = sqrtPriceX96^2 / 2^192.
  // We need the result as a JS float in the end, so scale numerator by 1e18
  // for precision, then convert.
  const SCALE = 10n ** 18n;
  const numerator   = sqrtPriceX96 * sqrtPriceX96 * SCALE;
  const denominator = 1n << 192n;
  const ratioScaled = numerator / denominator;            // = price(t1/t0) * 1e18
  let priceT1PerT0  = Number(ratioScaled) / 1e18;          // float, token1 per token0

  // Adjust for token decimals: 1 unit of token0 (10^d0 wei) → priceT1PerT0
  // wei of token1 (10^d1). Human price = priceT1PerT0 * 10^(d0-d1).
  let humanPriceT1PerT0;
  let d0;
  let d1;
  if (wnativeIsToken0) {
    d0 = cfg.wnativeDecimals;
    d1 = cfg.usdcDecimals;
  } else {
    d0 = cfg.usdcDecimals;
    d1 = cfg.wnativeDecimals;
  }
  humanPriceT1PerT0 = priceT1PerT0 * Math.pow(10, d0 - d1);

  // USD per wnative:
  //   If wnative is token0: humanPriceT1PerT0 = USDC per WETH directly.
  //   If wnative is token1: humanPriceT1PerT0 = WETH per USDC → invert.
  const usdPerWnative = wnativeIsToken0
    ? humanPriceT1PerT0
    : (1 / humanPriceT1PerT0);

  if (!Number.isFinite(usdPerWnative) || usdPerWnative <= 0) {
    throw new Error(`slot0: nonsense price ${usdPerWnative}`);
  }
  return usdPerWnative;
}

// ─── Public oracle interface ────────────────────────────────────────────
class PriceOracle {
  constructor({ chain, url, refreshMs = 5 * 60_000, fallbackUsdPrice }) {
    const cfg = CHAINS[chain];
    if (!cfg) throw new Error(`priceOracle: unsupported chain '${chain}'`);
    this.chain     = chain;
    this.url       = url;
    this.cfg       = cfg;
    this.refreshMs = refreshMs;
    this.fallback  = fallbackUsdPrice || cfg.fallbackUsdPrice;
    this.lastPrice = this.fallback;
    this.lastOk    = 0;
    this.pool      = null;
    this.wnativeIsToken0 = null;
    this.timer     = null;
  }

  /** One-shot: resolve pool, token ordering, and do the first read. */
  async start() {
    try {
      this.pool = await resolvePool({ url: this.url, chain: this.chain, cfg: this.cfg });
      const token0 = await readToken0({ url: this.url, chain: this.chain, pool: this.pool });
      this.wnativeIsToken0 = (token0 === this.cfg.wnative);
      await this._refresh();
      log.info('oracle started', {
        chain: this.chain, pool: this.pool, wnativeIsToken0: this.wnativeIsToken0,
        usdPrice: this.lastPrice.toFixed(2),
      });
    } catch (err) {
      log.warn('oracle start failed — using fallback', {
        chain: this.chain, error: err.message, fallback: this.fallback,
      });
    }
    this.timer = setInterval(() => this._refresh().catch(() => {}), this.refreshMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async _refresh() {
    if (!this.pool || this.wnativeIsToken0 === null) {
      // Pool resolution failed at startup; try once more, then leave it.
      try {
        this.pool = await resolvePool({ url: this.url, chain: this.chain, cfg: this.cfg });
        const token0 = await readToken0({ url: this.url, chain: this.chain, pool: this.pool });
        this.wnativeIsToken0 = (token0 === this.cfg.wnative);
      } catch (err) {
        log.warn('oracle pool resolve still failing — using fallback', { chain: this.chain });
        return;
      }
    }
    try {
      const price = await readSlot0Price({
        url: this.url, chain: this.chain, pool: this.pool, cfg: this.cfg,
        wnativeIsToken0: this.wnativeIsToken0,
      });
      this.lastPrice = price;
      this.lastOk    = Date.now();
    } catch (err) {
      log.warn('oracle refresh failed', { chain: this.chain, error: err.message });
    }
  }

  /** Current USD price of the wrapped native token (e.g. WETH/WBNB). */
  getUsdPerWnative() {
    return this.lastPrice;
  }

  /**
   * True when the cached price hasn't been refreshed from chain recently —
   * either the oracle never succeeded (still on the hardcoded fallback) or
   * the last successful refresh is older than `maxAgeMs`. Callers surface
   * this on alerts so a reader knows USD figures may be off. Default
   * staleness window is 2× the refresh interval (one missed cycle).
   */
  isStale(maxAgeMs = this.refreshMs * 2) {
    if (!this.lastOk) return true;
    return (Date.now() - this.lastOk) > maxAgeMs;
  }

  /** True iff `addr` (lowercased) is the chain's wrapped native token. */
  isWnative(addr) {
    return addr && addr.toLowerCase() === this.cfg.wnative;
  }

  /** True iff `addr` (lowercased) is the canonical USD-pegged token. */
  isUsd(addr) {
    return addr && addr.toLowerCase() === this.cfg.usdc;
  }

  /**
   * Convert a quote-token amount (wei) into USD, given the quote-token
   * address. Supports wnative + USD-pegged tokens. Returns null for any
   * other quote (caller should fall back to DexScreener).
   */
  quoteAmountToUsd(quoteAddrLower, amountWei) {
    if (this.isUsd(quoteAddrLower)) {
      return Number(amountWei) / Math.pow(10, this.cfg.usdcDecimals);
    }
    if (this.isWnative(quoteAddrLower)) {
      const native = Number(amountWei) / Math.pow(10, this.cfg.wnativeDecimals);
      return native * this.lastPrice;
    }
    return null;
  }
}

module.exports = { PriceOracle, CHAINS };
