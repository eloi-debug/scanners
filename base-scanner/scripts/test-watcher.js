'use strict';

/**
 * test-watcher.js — smoke test for LiquidityWatcher.
 *
 * Verifies:
 *   1. A known active pool (Aerodrome v2 WETH/USDC) is detected as having
 *      liquidity on the first immediate check → emits `ready`.
 *   2. A known active Uniswap v3 pool emits `ready` (uses liquidity() selector).
 *   3. A non-pool address (the Aerodrome factory itself — eth_call reverts
 *      because there's no matching method) is dropped after the watch window.
 *
 * Run:
 *   env ALCHEMY_API_KEY=... node base-scanner/scripts/test-watcher.js
 *
 * For #3 we shorten the window to 5 seconds and the interval to 2s so the
 * test completes quickly. Real production uses 5min / 30s.
 */

const { LiquidityWatcher } = require('../src/liquidityWatcher');

const ALCHEMY_API_KEY = process.env.ALCHEMY_API_KEY;
if (!ALCHEMY_API_KEY) {
  console.error('Missing ALCHEMY_API_KEY in env');
  process.exit(1);
}

// Known active pools on Base (verified live).
// Aerodrome v2 WETH/USDC pair: extremely high TVL, has reserves > 0.
// Source: https://aerodrome.finance/liquidity
const AERO_V2_WETH_USDC = '0xcdac0d6c6c59727a65f871236188350531885c43';

// Uniswap v3 WETH/USDC pool on Base (well-known 0.05% fee tier).
// Source: https://info.uniswap.org/#/base
const UNI_V3_WETH_USDC = '0xd0b53d9277642d899df5c87a3966a349a798f224';

// A non-pool address — Aerodrome v2 factory. eth_call with selectors meant
// for a pool will return 0x or revert, so should be treated as no liquidity.
const NOT_A_POOL = '0x420dd381b31aef6683db6b902084cb0ffece40da';

(async () => {
  const watcher = new LiquidityWatcher({
    alchemyApiKey  : ALCHEMY_API_KEY,
    watchWindowMs  : 5_000,   // 5s for fast test
    watchIntervalMs: 2_000,   // 2s ticks
    timeoutMs      : 8_000,
  });

  const seen = { ready: [], expired: [] };
  watcher.on('ready',   (p) => { seen.ready.push(p.pool);   console.log('[ready]  ', p.pool, p.variant); });
  watcher.on('expired', (e) => { seen.expired.push(e.pool); console.log('[expired]', e.pool); });

  watcher.start();

  // Case 1 — Aerodrome v2 active pool
  await watcher.watch(AERO_V2_WETH_USDC, {
    pool: AERO_V2_WETH_USDC,
    variant: 'aerodrome-v2',
    tokenAddress: '0x0000000000000000000000000000000000000001',
  });

  // Case 2 — Uniswap v3 active pool
  await watcher.watch(UNI_V3_WETH_USDC, {
    pool: UNI_V3_WETH_USDC,
    variant: 'uniswap-v3',
    tokenAddress: '0x0000000000000000000000000000000000000002',
  });

  // Case 3 — Non-pool, should expire
  await watcher.watch(NOT_A_POOL, {
    pool: NOT_A_POOL,
    variant: 'aerodrome-v2',
    tokenAddress: '0x0000000000000000000000000000000000000003',
  });

  // Wait long enough for window to expire
  await new Promise((r) => setTimeout(r, 8_000));
  watcher.stop();

  console.log('\n─── results ───────────────────────────────────────────');
  console.log('ready  :', seen.ready);
  console.log('expired:', seen.expired);

  const aeroReady   = seen.ready.includes(AERO_V2_WETH_USDC);
  const uniReady    = seen.ready.includes(UNI_V3_WETH_USDC);
  const fakeExpired = seen.expired.includes(NOT_A_POOL);

  console.log('\nAerodrome v2 active pool detected:', aeroReady   ? 'PASS' : 'FAIL');
  console.log('Uniswap v3 active pool detected  :', uniReady    ? 'PASS' : 'FAIL');
  console.log('Non-pool expired (no liquidity)  :', fakeExpired ? 'PASS' : 'FAIL');

  if (aeroReady && uniReady && fakeExpired) {
    console.log('\nALL CHECKS PASSED');
    process.exit(0);
  } else {
    console.log('\nSOME CHECKS FAILED');
    process.exit(1);
  }
})().catch((err) => {
  console.error('test threw:', err);
  process.exit(1);
});
