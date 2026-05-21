'use strict';

/**
 * test-watcher.js — smoke test for the BSC LiquidityWatcher.
 *
 * Cases:
 *   1. PancakeSwap v2 WBNB/USDT (active)         → emits 'ready' on first check
 *   2. PancakeSwap v3 CAKE/WBNB  (active)         → emits 'ready' on first check
 *   3. PancakeSwap v2 factory (non-pool, reverts) → emits 'expired'
 *
 * Run:
 *   env ALCHEMY_API_KEY=... node bsc-scanner/scripts/test-watcher.js
 */

const { LiquidityWatcher } = require('../src/liquidityWatcher');

const ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY;
if (!ALCHEMY_API_KEY) { console.error('Missing ALCHEMY_API_KEY'); process.exit(1); }

const PCS_V2_WBNB_USDT  = '0x16b9a82891338f9ba80e2d6970fdda79d1eb0dae';
const PCS_V3_CAKE_WBNB  = '0x172fcd41e0913e95784454622d1c3724f546f849';
const PCS_V2_FACTORY    = '0xca143ce32fe78f1f7019d7d551a6402fc5350c73'; // not a pool

(async () => {
  const watcher = new LiquidityWatcher({
    alchemyApiKey  : ALCHEMY_API_KEY,
    watchWindowMs  : 5_000,
    watchIntervalMs: 2_000,
    timeoutMs      : 8_000,
  });

  const seen = { ready: [], expired: [] };
  watcher.on('ready',   (p) => { seen.ready.push(p.pool);   console.log('[ready]  ', p.pool, p.variant); });
  watcher.on('expired', (e) => { seen.expired.push(e.pool); console.log('[expired]', e.pool); });

  watcher.start();

  await watcher.watch(PCS_V2_WBNB_USDT, {
    pool: PCS_V2_WBNB_USDT,
    variant: 'pancake-v2',
    tokenAddress: '0x0000000000000000000000000000000000000001',
  });

  await watcher.watch(PCS_V3_CAKE_WBNB, {
    pool: PCS_V3_CAKE_WBNB,
    variant: 'pancake-v3',
    tokenAddress: '0x0000000000000000000000000000000000000002',
  });

  await watcher.watch(PCS_V2_FACTORY, {
    pool: PCS_V2_FACTORY,
    variant: 'pancake-v2',
    tokenAddress: '0x0000000000000000000000000000000000000003',
  });

  await new Promise((r) => setTimeout(r, 8_000));
  watcher.stop();

  console.log('\n─── results ───');
  console.log('ready  :', seen.ready);
  console.log('expired:', seen.expired);

  const pcsV2Ready  = seen.ready.includes(PCS_V2_WBNB_USDT);
  const pcsV3Ready  = seen.ready.includes(PCS_V3_CAKE_WBNB);
  const fakeExpired = seen.expired.includes(PCS_V2_FACTORY);

  console.log('PCS v2 active pool detected:', pcsV2Ready  ? 'PASS' : 'FAIL');
  console.log('PCS v3 active pool detected:', pcsV3Ready  ? 'PASS' : 'FAIL');
  console.log('Non-pool expired           :', fakeExpired ? 'PASS' : 'FAIL');

  if (pcsV2Ready && pcsV3Ready && fakeExpired) { console.log('\nALL CHECKS PASSED'); process.exit(0); }
  console.log('\nSOME CHECKS FAILED'); process.exit(1);
})().catch((err) => { console.error('test threw:', err); process.exit(1); });
