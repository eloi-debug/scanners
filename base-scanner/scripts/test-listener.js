'use strict';

/**
 * Live-test the WS listener for ~90 seconds.
 * Prints subscription confirms and any pool events seen during the window.
 */

require('dotenv').config();
const { BaseListener } = require('../src/listener');

const FACTORIES = {
  aerodromeV2         : '0x420dd381b31aef6683db6b902084cb0ffece40da',
  aerodromeSlipstream : '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a',
  uniswapV3           : '0x33128a8fc17869897dce68ed026d694621f6fdfd',
};

const listener = new BaseListener({
  alchemyApiKey: process.env.ALCHEMY_API_KEY,
  factories    : FACTORIES,
});

let poolCount = 0;
listener.on('pool', (evt) => {
  poolCount += 1;
  console.log('[POOL]', JSON.stringify(evt, null, 2));
});
listener.on('connected',    () => console.log('[CONNECTED]'));
listener.on('disconnected', (info) => console.log('[DISCONNECTED]', info));

console.log('Starting listener — will run for 90s...');
listener.start();

setTimeout(() => {
  console.log(`\nDone. Saw ${poolCount} pool events in 90s.`);
  listener.stop();
  process.exit(0);
}, 90_000);
