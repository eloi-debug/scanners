'use strict';

/**
 * Exercise the pipeline end-to-end with a real Base pair (USDC/WETH) that
 * would normally fail (too old) — we want to verify the pipeline correctly
 * rejects it and logs each filter stage.
 *
 * No Telegram sends — DRY_RUN.
 */

require('dotenv').config();
process.env.DRY_RUN = '1';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || 'test';
process.env.BASE_CHAT_ID = process.env.BASE_CHAT_ID || '-1';
process.env.HIGH_CONVICTION_CHAT_ID = process.env.HIGH_CONVICTION_CHAT_ID || '-2';

const config  = require('../src/config');
const { Storage }  = require('../src/storage');
const { Pipeline } = require('../src/pipeline');

const storage = new Storage({ filePath: config.paths.seenJson, cooldownHours: config.cooldownHours });
storage.load();

// Fake dispatcher (just records what would have been sent)
const sent = [];
const dispatch = async (alert) => {
  sent.push(alert);
  console.log('\n[DISPATCH would have been sent]:');
  console.log(JSON.stringify(alert, null, 2));
};

const pipeline = new Pipeline({ config, storage, dispatch });

// Feed a fake "PoolCreated" event for a real, well-established USDC/WETH pair.
// Pipeline will queue it, then 90s later try to evaluate. We shrink the delay
// to 1s by mutating the config object inside this script. (Config is frozen,
// but the consumed value is the captured `this.config.evaluationDelayMs` at
// tick time — let's instead just bypass the delay by calling _evaluate directly.)

const fakeEvt = {
  token0: '0x4200000000000000000000000000000000000006',           // WETH
  token1: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',           // USDC
  pool  : '0xd0b53d9277642d899df5c87a3966a349a798f224',           // a real v3 pool
  variant: 'uniswap-v3', stable: false, fee: 500,
  txHash: '0xfaketx',
  blockNumber: 46200000,
  detectedAt: new Date().toISOString(),
};

console.log('--- TEST: pipeline.onPool() should reject this (both tokens are quote) ---');
pipeline.onPool(fakeEvt);
console.log('Storage after onPool:', storage.stats());

// Try a single-quote variant (WETH + a fake token). Should queue.
const fakeEvt2 = {
  ...fakeEvt,
  token1: '0x1111111111111111111111111111111111111111', // fake non-quote
  pool  : '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};
console.log('\n--- TEST: pipeline.onPool() with one quote, one fake token — should queue ---');
pipeline.onPool(fakeEvt2);
console.log('Storage after second onPool:', storage.stats());

// Force evaluation: synthetic payload that goes through full pipeline with a real pair
console.log('\n--- TEST: forced _evaluate against a real established USDC/WETH pool (will be rejected for age) ---');
(async () => {
  await pipeline._evaluate({
    pool        : '0xd0b53d9277642d899df5c87a3966a349a798f224',
    tokenAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC
    quoteAddress: '0x4200000000000000000000000000000000000006', // WETH
    variant     : 'uniswap-v3',
    stable      : false,
    fee         : 500,
    txHash      : '0xfake',
    blockNumber : 46200000,
    detectedAt  : new Date().toISOString(),
  });
  console.log('\nDispatched count:', sent.length, '(expected 0 — pool is too old)');
  storage.stop();
  process.exit(0);
})().catch((err) => { console.error('Threw:', err); process.exit(1); });
