'use strict';

/**
 * test-listener.js — live-test the polling listener for ~60 seconds.
 *
 * Uses a fresh in-memory storage stub (cold-start cursor) so we exercise the
 * chunked eth_getLogs path against live Ethereum mainnet without persisting.
 * Prints every detected pool event and a summary at the end.
 */

const config = require('../src/config');
const { EthListener } = require('../src/listener');

// In-memory storage stub — implements just the cursor API the listener needs.
const cursors = { 'uniswap-v2': 0, 'uniswap-v3': 0 };
const storageStub = {
  getLastScannedBlock: (v) => cursors[v] || 0,
  setLastScannedBlock: (v, b) => { cursors[v] = b; },
};

const listener = new EthListener({
  url      : config.rpcUrl,
  chain    : config.chain,
  factories: config.factories,
  topics   : config.topics,
  poll     : config.poll,
});
listener.setStorage(storageStub);

let poolCount = 0;
listener.on('pool', (evt) => {
  poolCount += 1;
  console.log('[POOL]', JSON.stringify(evt));
});
listener.on('connected',    () => console.log('[POLL OK]'));
listener.on('disconnected', (info) => console.log('[POLL ERR]', info));

console.log('Starting listener — will run for ~60s...');
listener.start();

setTimeout(() => {
  console.log(`\nDone. Saw ${poolCount} pool events. Listener stats:`, listener.stats());
  console.log('Cursors:', cursors);
  listener.stop();
  process.exit(0);
}, 60_000);
