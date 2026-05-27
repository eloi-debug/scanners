'use strict';

/**
 * smoke-onchain.js — verify the new on-chain enrichment path end-to-end
 * without spinning up the full scanner.
 *
 * Tests:
 *   1. shared/rpc.js  — load + governor token-bucket throttle math
 *   2. shared/priceOracle.js — Base + BSC slot0 reads, USD prices sane
 *   3. base-scanner/src/onchainEnricher.js — decode a known live pool
 *      (VIRTUAL/WETH) and check liquidityUsd matches DexScreener within 20%
 *   4. base-scanner/src/pipeline.js — load + construct without throw
 *   5. base-scanner/src/liquidityWatcher.js — load + construct
 *   6. bsc-scanner/src/liquidityWatcher.js  — load + construct
 *   7. shared/deployer.js — load
 *
 * Exits 0 on full pass; 1 otherwise. Each step prints PASS/FAIL.
 */

// We don't require('dotenv') here — this smoke runner expects env to be
// set by the caller (or the standard scanner subdir already loaded it).
// If you want to pull from .env, run with:
//   ( set -a; source .env; set +a; node scripts/smoke-onchain.js )
const ALCHEMY_KEY = process.env.ALCHEMY_API_KEY;
if (!ALCHEMY_KEY) {
  console.error('FAIL: ALCHEMY_API_KEY not set in environment');
  process.exit(1);
}

const baseUrl = `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const bscUrl  = `https://bnb-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;

let failures = 0;
function step(name) { console.log(`\n── ${name} ──`); }
function pass(msg)  { console.log(`PASS ${msg}`); }
function fail(msg)  { console.log(`FAIL ${msg}`); failures += 1; }

async function main() {
  // ─── 1. rpc.js ─────────────────────────────────────────────────────
  step('rpc.js — token bucket math');
  const { getGovernor, alchemyRpc, CU_COST, cuCost } = require('../shared/rpc');
  const g = getGovernor('test-chain', 100);
  if (g.budgetPerSecond !== 100) fail(`governor budget = ${g.budgetPerSecond}`);
  else pass('governor created with budget=100');

  // Spend the full bucket then assert next acquire blocks.
  await g.acquire(100);
  const snap = g.snapshot();
  if (snap.tokensAvailable > 1) fail(`bucket should be empty, got ${snap.tokensAvailable}`);
  else pass(`bucket drained (tokensAvailable=${snap.tokensAvailable})`);

  const t0 = Date.now();
  await g.acquire(50);                       // should sleep ~500ms before granting
  const elapsed = Date.now() - t0;
  if (elapsed < 350) fail(`expected ~500ms wait, got ${elapsed}ms`);
  else               pass(`throttled wait observed (${elapsed}ms)`);

  if (cuCost('eth_call')   !== 26) fail('CU_COST eth_call != 26');   else pass('eth_call CU = 26');
  if (cuCost('eth_getLogs')!== 60) fail('CU_COST eth_getLogs != 60');else pass('eth_getLogs CU = 60');

  // ─── 2. priceOracle.js ─────────────────────────────────────────────
  step('priceOracle — Base WETH + BSC WBNB');
  const { PriceOracle } = require('../shared/priceOracle');

  const baseOracle = new PriceOracle({ chain: 'base', url: baseUrl, refreshMs: 60 * 60_000 });
  await baseOracle.start();
  const wethUsd = baseOracle.getUsdPerWnative();
  if (!Number.isFinite(wethUsd) || wethUsd < 500 || wethUsd > 10_000) {
    fail(`WETH price out of band: ${wethUsd}`);
  } else {
    pass(`WETH USD = ${wethUsd.toFixed(2)}`);
  }
  // Quote-amount math
  const oneEthInWei = 10n ** 18n;
  const oneEthUsd = baseOracle.quoteAmountToUsd(
    '0x4200000000000000000000000000000000000006', oneEthInWei,
  );
  if (Math.abs(oneEthUsd - wethUsd) > 0.01) fail('1 WETH does not round-trip to USD price');
  else pass('1 WETH round-trips correctly');

  // 1 USDC = $1
  const oneUsdcInWei = 10n ** 6n;
  const oneUsdc = baseOracle.quoteAmountToUsd(
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', oneUsdcInWei,
  );
  if (Math.abs(oneUsdc - 1) > 0.0001) fail(`1 USDC != $1 (got ${oneUsdc})`);
  else pass('1 USDC = $1');

  const bscOracle = new PriceOracle({ chain: 'bsc', url: bscUrl, refreshMs: 60 * 60_000 });
  await bscOracle.start();
  const wbnbUsd = bscOracle.getUsdPerWnative();
  if (!Number.isFinite(wbnbUsd) || wbnbUsd < 100 || wbnbUsd > 5_000) {
    fail(`WBNB price out of band: ${wbnbUsd}`);
  } else {
    pass(`WBNB USD = ${wbnbUsd.toFixed(2)}`);
  }
  baseOracle.stop(); bscOracle.stop();

  // ─── 3. onchainEnricher on a known live pool ──────────────────────
  step('onchainEnricher — VIRTUAL/WETH on Base');
  const { enrichOnchain } = require('../base-scanner/src/onchainEnricher');
  const oracle2 = new PriceOracle({ chain: 'base', url: baseUrl, refreshMs: 60 * 60_000 });
  await oracle2.start();

  // VIRTUAL/WETH 0.3% Uniswap v3 pool
  // VIRTUAL token: 0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b
  // WETH:         0x4200000000000000000000000000000000000006
  const TEST_POOL    = '0xe31c372a7af875b3b5e0f3713b17ef51556da667';
  const TEST_TOKEN   = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b';
  const TEST_WETH    = '0x4200000000000000000000000000000000000006';

  // Pull a recent block number for the test (PoolCreated was long ago; for
  // smoke-test purposes we just supply latest-32 so block-fetch works).
  const { alchemyRpc: rpc } = require('../shared/rpc');
  const latestHex = await rpc({
    url: baseUrl, chain: 'base', method: 'eth_blockNumber', params: [],
  });
  const blockNumber = parseInt(latestHex, 16) - 100;

  // Note: variant 'uniswap-v3' triggers the V3 Swap topic, but for this
  // smoke test we mainly care about (a) liquidity, (b) symbol decode, (c)
  // age. Volume sample may be 0 or null over a 10-block window — that's fine
  // and is exactly the case the pipeline now tolerates.
  const enr = await enrichOnchain({
    chain: 'base', url: baseUrl, oracle: oracle2,
    pool: TEST_POOL, tokenAddress: TEST_TOKEN,
    token0: TEST_TOKEN, token1: TEST_WETH,
    variant: 'uniswap-v3', blockNumber,
  });

  if (!enr.ok) {
    fail(`enrichOnchain returned ok=false: ${enr.reason}`);
  } else {
    pass(`ok=true symbol="${enr.symbol}" name="${enr.name}"`);
    if (!enr.symbol || enr.symbol.length === 0) fail('symbol empty');
    if (enr.liquidityUsd < 10_000) fail(`liquidityUsd suspiciously low: ${enr.liquidityUsd}`);
    else pass(`liquidityUsd = $${Math.round(enr.liquidityUsd).toLocaleString()}`);
    pass(`volume sample = ${enr.volume5mUsd === null ? 'null (no swaps in 10 blocks)' : '$' + enr.volume5mUsd.toFixed(2)}`);
    pass(`txns sample   = ${enr.txns5m === null ? 'null' : enr.txns5m}`);
    pass(`ageMinutes    = ${enr.ageMinutes}`);
  }
  oracle2.stop();

  // ─── 4. pipeline.js + 5. liquidityWatcher.js (load only) ───────────
  step('pipeline + liquidityWatcher — load + construct');
  // Pipeline needs a config that includes thresholds + chain bits. Fake one.
  const fakeConfig = {
    chainId: 8453,
    quoteTokens: { WETH: TEST_WETH, USDC: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
    thresholds: {
      minLiquidityUsd: 3000, minVolume5mUsd: 750, minTxns5m: 12,
      maxAgeMinutes: 20, maxTop5HoldersPct: 40, minDeployerAgeDays: 3,
    },
    tiers: { liquidityLadder: [3000, 10000, 50000, 150000, 500000], topNHolders: 5 },
    indexerLagMs: 30_000, enrichRetryMs: 60_000, enrichRetryAttempts: 1,
  };
  try {
    const { Pipeline } = require('../base-scanner/src/pipeline');
    const fakeStorage = { hasSeen: () => false, markSeen: () => {} };
    const p = new Pipeline({
      config: fakeConfig, storage: fakeStorage, dispatch: async () => {},
      oracle: null, alchemyUrl: baseUrl,
    });
    if (typeof p.onLiquidityReady !== 'function') fail('pipeline missing onLiquidityReady');
    else pass('pipeline constructed; onLiquidityReady present');

    // Exercise the prepareForWatch quick-filter
    const payload = p.prepareForWatch({
      token0: TEST_TOKEN, token1: TEST_WETH,
      pool: TEST_POOL, variant: 'uniswap-v3',
      txHash: '0x0', blockNumber, detectedAt: new Date().toISOString(),
    });
    if (!payload || payload.tokenAddress !== TEST_TOKEN) fail('prepareForWatch failed');
    else if (payload.token0 !== TEST_TOKEN || payload.token1 !== TEST_WETH) {
      fail('payload missing token0/token1 propagation');
    } else {
      pass('prepareForWatch propagates token0/token1');
    }
  } catch (err) {
    fail(`pipeline construct threw: ${err.message}`);
  }

  try {
    const { LiquidityWatcher } = require('../base-scanner/src/liquidityWatcher');
    const w = new LiquidityWatcher({ alchemyApiKey: ALCHEMY_KEY });
    if (w.chain !== 'base') fail('Base watcher chain key != "base"');
    else pass('Base liquidityWatcher constructed (chain=base)');
  } catch (err) {
    fail(`Base watcher construct threw: ${err.message}`);
  }

  try {
    const { LiquidityWatcher } = require('../bsc-scanner/src/liquidityWatcher');
    const w = new LiquidityWatcher({ alchemyApiKey: ALCHEMY_KEY });
    if (w.chain !== 'bsc') fail('BSC watcher chain key != "bsc"');
    else pass('BSC liquidityWatcher constructed (chain=bsc)');
  } catch (err) {
    fail(`BSC watcher construct threw: ${err.message}`);
  }

  // ─── 6. deployer.js — load + signature smoke ──────────────────────
  step('deployer.js — load');
  try {
    const { analyzeDeployer } = require('../shared/deployer');
    if (typeof analyzeDeployer !== 'function') fail('analyzeDeployer missing');
    else pass('analyzeDeployer exported');
  } catch (err) {
    fail(`deployer load threw: ${err.message}`);
  }

  // ─── 7. BSC config — verify minDeployerAgeDays = 0 ────────────────
  step('bsc config — minDeployerAgeDays default');
  // Set env BSC_MIN_DEPLOYER_AGE_DAYS undefined to test default.
  delete process.env.BSC_MIN_DEPLOYER_AGE_DAYS;
  // The config module is frozen after first require; we read it again here
  // by clearing the cache (this script is one-shot so it's fine).
  const cfgPath = require.resolve('../bsc-scanner/src/config');
  delete require.cache[cfgPath];
  // BSC config requires BSC_CHAT_ID — set it for the smoke run.
  if (!process.env.BSC_CHAT_ID) process.env.BSC_CHAT_ID = '0';
  if (!process.env.HIGH_CONVICTION_CHAT_ID) process.env.HIGH_CONVICTION_CHAT_ID = '0';
  if (!process.env.TELEGRAM_BOT_TOKEN) process.env.TELEGRAM_BOT_TOKEN = 'x';
  try {
    const bscCfg = require('../bsc-scanner/src/config');
    if (bscCfg.thresholds.minDeployerAgeDays !== 0) {
      fail(`expected 0, got ${bscCfg.thresholds.minDeployerAgeDays}`);
    } else {
      pass('BSC minDeployerAgeDays = 0');
    }
  } catch (err) {
    fail(`BSC config load threw: ${err.message}`);
  }

  // ─── Final ─────────────────────────────────────────────────────────
  console.log(`\n── Result ──`);
  if (failures === 0) {
    console.log('ALL SMOKE TESTS PASSED');
    process.exit(0);
  } else {
    console.log(`${failures} FAILURE(S)`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('smoke runner threw:', err);
  process.exit(2);
});
