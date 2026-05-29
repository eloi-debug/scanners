'use strict';

/**
 * scripts/smoke.js — pre-deploy smoke test for the Hyperliquid scanner.
 *
 * Verifies (without sending any Telegram messages) that the two surfaces
 * the scanner depends on are reachable and produce the data shapes we
 * decoded the listener/enricher against.
 *
 * Required env (set in shell or .env at runtime):
 *   HYPERLIQUID_ALCHEMY_API_KEY
 *
 * Optional (only needed by the dispatcher; not by smoke itself):
 *   TELEGRAM_BOT_TOKEN, HYPERLIQUID_ALPHA_CHAT_ID,
 *   HYPERLIQUID_EVM_CHAT_ID, HIGH_CONVICTION_CHAT_ID
 *
 * Exit code: 0 on full pass, 1 on any check failure.
 *
 * Checks
 *   1. HyperEVM eth_chainId returns 0x3e7 (999)
 *   2. HyperEVM WS newHeads subscription receives a block within 30s
 *   3. HyperCore spotMeta returns ≥ 100 tokens
 *   4. HyperCore allMids streams a HYPE price within 10s
 *   5. Topic-0 hashes computed by keccak.js match hardcoded V2/V3 constants
 *   6. WHYPE symbol() returns "WHYPE"
 *   7. priceBridge has a HYPE/USD price after the WS warmup
 *   8. Pipeline constructs cleanly (sanity check on the wiring)
 *   9. makeDispatcher returns a function (without actually sending)
 */

require('dotenv').config();

const WebSocket = require('ws');
const path = require('path');

// Inject the smoke env BEFORE config.js is required, since config validates on load.
process.env.TELEGRAM_BOT_TOKEN        = process.env.TELEGRAM_BOT_TOKEN        || 'smoke-noop';
process.env.HYPERLIQUID_ALPHA_CHAT_ID = process.env.HYPERLIQUID_ALPHA_CHAT_ID || '-5282122659';
process.env.HYPERLIQUID_EVM_CHAT_ID   = process.env.HYPERLIQUID_EVM_CHAT_ID   || '-5133903336';
process.env.HIGH_CONVICTION_CHAT_ID   = process.env.HIGH_CONVICTION_CHAT_ID   || '-1000000000';
process.env.DRY_RUN                   = '1';

if (!process.env.HYPERLIQUID_ALCHEMY_API_KEY) {
  console.error('FATAL: HYPERLIQUID_ALCHEMY_API_KEY is not set');
  process.exit(1);
}

const checks = [];
let failed = 0;

function record(name, ok, info) {
  checks.push({ name, ok, info });
  const tag = ok ? '✓ PASS' : '✗ FAIL';
  console.log(`${tag}  ${name}${info ? '  — ' + info : ''}`);
  if (!ok) failed += 1;
}

async function timeout(ms, message = 'timeout') {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref());
}

async function httpPost(url, body, timeoutMs = 10_000) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method : 'POST',
      headers: { 'content-type': 'application/json' },
      body   : JSON.stringify(body),
      signal : ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ─── Check 5: keccak topic table ───────────────────────────────────────────
async function checkKeccak() {
  try {
    const { keccak256 } = require('../src/hyperevm/keccak');
    const {
      TOPIC_PAIR_CREATED_V2, TOPIC_POOL_CREATED_V3, TOPIC_POOL_ALGEBRA,
    } = require('../src/hyperevm/listener');

    const v2 = keccak256('PairCreated(address,address,address,uint256)');
    const v3 = keccak256('PoolCreated(address,address,uint24,int24,address)');
    const al = keccak256('Pool(address,address,address)');

    const ok =
      v2 === TOPIC_PAIR_CREATED_V2 &&
      v3 === TOPIC_POOL_CREATED_V3 &&
      al === TOPIC_POOL_ALGEBRA;

    record('5. keccak topic table matches listener constants', ok, ok
      ? `v2=${v2.slice(0,10)}.. v3=${v3.slice(0,10)}.. algebra=${al.slice(0,10)}..`
      : `mismatch v2=${v2} vs ${TOPIC_PAIR_CREATED_V2}; v3=${v3} vs ${TOPIC_POOL_CREATED_V3}`);
  } catch (err) {
    record('5. keccak topic table matches listener constants', false, err.message);
  }
}

// ─── Check 1: eth_chainId ──────────────────────────────────────────────────
async function checkChainId() {
  const url = `https://hyperliquid-mainnet.g.alchemy.com/v2/${process.env.HYPERLIQUID_ALCHEMY_API_KEY}`;
  try {
    const r = await httpPost(url, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    const ok = r && r.result === '0x3e7';
    record('1. HyperEVM eth_chainId = 0x3e7', ok, `got ${r?.result}`);
  } catch (err) {
    record('1. HyperEVM eth_chainId = 0x3e7', false, err.message);
  }
}

// ─── Check 2: WS newHeads ──────────────────────────────────────────────────
async function checkWsNewHeads() {
  const wsUrl = `wss://hyperliquid-mainnet.g.alchemy.com/v2/${process.env.HYPERLIQUID_ALCHEMY_API_KEY}`;
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let received = false;
    const timer = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      record('2. HyperEVM WS newHeads block within 30s', received,
        received ? '' : 'no head received');
      resolve();
    }, 30_000);

    ws.on('open', () => {
      ws.send(JSON.stringify({ jsonrpc:'2.0', id:1, method:'eth_subscribe', params:['newHeads'] }));
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.method === 'eth_subscription' && msg.params?.result?.number) {
          received = true;
          clearTimeout(timer);
          const blk = parseInt(msg.params.result.number, 16);
          try { ws.close(); } catch (_) {}
          record('2. HyperEVM WS newHeads block within 30s', true, `block #${blk}`);
          resolve();
        }
      } catch (_) { /* ignore parse */ }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      record('2. HyperEVM WS newHeads block within 30s', false, err.message);
      try { ws.close(); } catch (_) {}
      resolve();
    });
  });
}

// ─── Check 3: spotMeta token count ─────────────────────────────────────────
async function checkSpotMeta() {
  try {
    const r = await httpPost('https://api.hyperliquid.xyz/info', { type: 'spotMeta' });
    const n = Array.isArray(r?.tokens) ? r.tokens.length : 0;
    const u = Array.isArray(r?.universe) ? r.universe.length : 0;
    const ok = n >= 100;
    record('3. HyperCore spotMeta returns ≥ 100 tokens', ok, `${n} tokens / ${u} pairs`);
  } catch (err) {
    record('3. HyperCore spotMeta returns ≥ 100 tokens', false, err.message);
  }
}

// ─── Check 4 & 7: allMids streams + priceBridge has HYPE/USD ───────────────
async function checkAllMidsAndBridge() {
  const { HyperCoreWs } = require('../src/hypercore/ws');
  const priceBridge = require('../src/priceBridge');
  const ws = new HyperCoreWs({ url: 'wss://api.hyperliquid.xyz/ws' });
  ws.start();
  let gotHype = false;
  ws.on('mids', ({ mids }) => {
    // `mids` is a Map<coin, number>.
    const px = mids && typeof mids.get === 'function' ? mids.get('HYPE') : null;
    if (Number.isFinite(px) && px > 0) gotHype = true;
  });
  await new Promise((r) => setTimeout(r, 10_000));
  record('4. HyperCore allMids streams HYPE price within 10s', gotHype,
    gotHype ? `mid=${ws.getMid('HYPE')}` : 'no HYPE mid seen');

  // priceBridge warmup
  await new Promise((r) => setTimeout(r, 5_000));
  const px = priceBridge.getHypePriceUsd();
  const okPx = Number.isFinite(px) && px > 0;
  record('7. priceBridge has HYPE/USD after WS warmup', okPx,
    okPx ? `$${px}` : 'no price');

  try { ws.stop(); } catch (_) {}
}

// ─── Check 6: WHYPE.symbol() ───────────────────────────────────────────────
async function checkWhypeSymbol() {
  const url = `https://hyperliquid-mainnet.g.alchemy.com/v2/${process.env.HYPERLIQUID_ALCHEMY_API_KEY}`;
  const SEL_SYMBOL = '0x95d89b41';
  const WHYPE = '0x5555555555555555555555555555555555555555';
  try {
    const r = await httpPost(url, { jsonrpc:'2.0', id:1, method:'eth_call',
      params: [{ to: WHYPE, data: SEL_SYMBOL }, 'latest'] });
    const hex = r?.result || '';
    let symbol = '';
    if (hex.length >= 130) {
      // dynamic string: offset@0, length@32, data@64
      const len = parseInt(hex.slice(66, 130), 16);
      symbol = Buffer.from(hex.slice(130, 130 + len*2), 'hex').toString('utf8');
    } else if (hex.length === 66) {
      symbol = Buffer.from(hex.slice(2).replace(/0+$/,'').padEnd(2,'0'), 'hex').toString('utf8').replace(/\0+$/,'').trim();
    }
    const ok = /whype/i.test(symbol);
    record('6. WHYPE.symbol() returns "WHYPE"', ok, `got "${symbol}"`);
  } catch (err) {
    record('6. WHYPE.symbol() returns "WHYPE"', false, err.message);
  }
}

// ─── Check 8: Pipeline construction ────────────────────────────────────────
async function checkPipeline() {
  try {
    const config = require('../src/config');
    const { Storage }  = require('../src/storage');
    const { Pipeline } = require('../src/pipeline');
    const storage = new Storage({
      filePath: path.join(__dirname, '..', 'data', 'seen.json'),
      cooldownHours: config.cooldownHours,
    });
    storage.load();
    const dispatch = async () => ({});
    const pipeline = new Pipeline({ config, storage, dispatch });
    pipeline.start();
    pipeline.stop();
    storage.stop();
    record('8. Pipeline constructs cleanly', true, 'OK');
  } catch (err) {
    record('8. Pipeline constructs cleanly', false, err.message);
  }
}

// ─── Check 9: makeDispatcher exposes a function ────────────────────────────
async function checkDispatcher() {
  try {
    const { makeDispatcher } = require('../src/index');
    const fn = makeDispatcher();
    const ok = typeof fn === 'function';
    record('9. makeDispatcher returns a function', ok, ok ? 'typeof === function' : `got ${typeof fn}`);
  } catch (err) {
    record('9. makeDispatcher returns a function', false, err.message);
  }
}

// ─── Run ───────────────────────────────────────────────────────────────────
(async () => {
  console.log('hyperliquid-scanner smoke test\n');
  try {
    await checkKeccak();
    await checkChainId();
    await checkSpotMeta();
    await checkWhypeSymbol();
    // Concurrent: WS newHeads + allMids+priceBridge (longest legs)
    await Promise.all([
      checkWsNewHeads(),
      checkAllMidsAndBridge(),
    ]);
    await checkPipeline();
    await checkDispatcher();
  } catch (err) {
    console.error('smoke runner threw:', err.message);
    failed += 1;
  }

  console.log('\n────────────────────────────────────────');
  console.log(`Smoke result: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} checks)`);
  process.exit(failed === 0 ? 0 : 1);
})();
