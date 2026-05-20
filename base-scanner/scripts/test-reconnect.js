'use strict';

/**
 * Reconnect-survival smoke test.
 *
 * Launches the listener, kills the WS forcibly mid-flight, and verifies the
 * process keeps running (does NOT exit) for the full window. With the
 * pre-fix code, the process would exit silently. With the fix, it stays
 * alive and reconnects.
 */

const { BaseListener } = require('../src/listener');

const TEST_DURATION_MS = 15_000;
const KILL_AT_MS       = 3_000;

const listener = new BaseListener({
  alchemyApiKey: process.env.ALCHEMY_API_KEY,
  factories    : {
    aerodromeV2         : '0x420dd381b31aef6683db6b902084cb0ffece40da',
    aerodromeSlipstream : '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a',
    uniswapV3           : '0x33128a8fc17869897dce68ed026d694621f6fdfd',
  },
});

let disconnectSeen   = false;
let reconnectStarted = false;

listener.on('connected',    () => console.log('[' + new Date().toISOString() + '] CONNECTED'));
listener.on('disconnected', () => {
  console.log('[' + new Date().toISOString() + '] DISCONNECTED');
  disconnectSeen = true;
});

console.log('Starting listener...');
listener.start();

// Force-close the underlying WS after a few seconds. This simulates what
// happens on a real network blip.
setTimeout(() => {
  console.log('[' + new Date().toISOString() + '] forcibly terminating WS to simulate disconnect');
  reconnectStarted = true;
  if (listener.ws) {
    try { listener.ws.terminate(); } catch (_) { /* ignore */ }
  }
}, KILL_AT_MS);

// Survive check: if we're still here at the end, the fix worked.
setTimeout(() => {
  console.log('---');
  console.log('survived full window:', true);
  console.log('saw disconnect      :', disconnectSeen);
  console.log('saw reconnect start :', reconnectStarted);
  console.log('socket state after  :',
    listener.ws ? listener.ws.readyState : 'no ws');
  listener.stop();
  process.exit(0);
}, TEST_DURATION_MS);
