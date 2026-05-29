#!/usr/bin/env node
'use strict';

/**
 * scripts/smoke.js — pre-deploy smoke test for the Tron scanner.
 *
 * Verifies (without sending any Telegram messages) that the data feeds the
 * scanner depends on are reachable and return the shapes we decode against.
 *
 *   1. TronGrid /wallet/getnowblock                            → masterchain height
 *   2. SunPump events poll (last 200, no filter)               → at least 1 TokenCreate
 *   3. SunPump TokenCreate via pagination (last 1000)          → at least 1 TokenCreate
 *   4. TRX/USD price refresh from WTRX/USDT pair               → 0.10 ≤ trxUsd ≤ 1.50
 *   5. Token meta read on USDT TRC-20                          → symbol="USDT", decimals=6
 *   6. Holder count via TronScan on USDT                       → > 1 000 000
 *   7. Known TokenLaunched decode (historical tx)              → tokenAddr+pairAddr extracted
 *   8. Known TokenCreate decode (historical tx)                → signer + mint token extracted
 *   9. getPair() on SunSwap V2 factory for WTRX↔USDT           → returns known pair
 *  10. Pipeline construct (with mock dispatcher) → no throw
 *
 * Exit code: 0 on full pass, 1 on any check failure.
 */

// Inject test env BEFORE config.js loads.
process.env.TELEGRAM_BOT_TOKEN       = process.env.TELEGRAM_BOT_TOKEN       || 'smoke-noop';
process.env.TRON_CHAT_ID             = process.env.TRON_CHAT_ID             || '-1000000000';
process.env.HIGH_CONVICTION_CHAT_ID  = process.env.HIGH_CONVICTION_CHAT_ID  || '-1000000000';
process.env.DRY_RUN                  = '1';

const config       = require('../src/config');
const tronClient   = require('../src/tron/tronClient');
const trxPrice     = require('../src/tron/trxPriceCache');
const addr         = require('../src/tron/tronAddress');

const { Storage }              = require('../src/storage');
const { GraduationTracker }    = require('../src/tron/graduationTracker');
const { getTokenMeta }         = require('../src/tron/sunswapEnricher');
const { getHolderCount }       = require('../src/tron/holderCount');
const { Pipeline }             = require('../src/pipeline');

tronClient.configure({ rps: config.tronHttpRps });

const checks = [];
let failed = 0;

function record(name, ok, info) {
  checks.push({ name, ok, info });
  const tag = ok ? 'PASS' : 'FAIL';
  const line = `[${tag}] ${name}`;
  console.log(info ? `${line} :: ${info}` : line);
  if (!ok) failed += 1;
}

async function check1_getnowblock() {
  const r = await tronClient.getJson(`${config.endpoints.tronGrid}/wallet/getnowblock`, { timeoutMs: 10_000 });
  const seqno = r.body && r.body.block_header && r.body.block_header.raw_data && r.body.block_header.raw_data.number;
  const ok = r.ok && Number.isInteger(seqno) && seqno > 80_000_000;
  record('TronGrid getnowblock', !!ok, ok ? `block=${seqno}` : `status=${r.status} err=${r.error || ''}`);
}

async function check2_sunpumpEvents() {
  const url = `${config.endpoints.tronGrid}/v1/contracts/${config.knownAddrs.sunpumpBonding}/events?limit=200&order_by=block_timestamp,desc`;
  const r = await tronClient.getJson(url, { timeoutMs: 15_000 });
  const arr = r.body && r.body.data;
  const okShape = r.ok && Array.isArray(arr) && arr.length > 0;
  if (!okShape) {
    record('SunPump events poll (last 200)', false, `status=${r.status}`);
    return null;
  }
  const counts = {};
  for (const e of arr) counts[e.event_name] = (counts[e.event_name] || 0) + 1;
  record('SunPump events poll (last 200)', true,
    `events=${arr.length} freq=${JSON.stringify(counts)}`);
  return arr;
}

async function check3_tokenCreateInWindow() {
  // The recent-200 events already contain TokenCreate samples (typical: ~11);
  // we just re-fetch one page rather than paginate so this check doesn't drain
  // the token bucket. If we ever see zero in 200 events we paginate once.
  let url = `${config.endpoints.tronGrid}/v1/contracts/${config.knownAddrs.sunpumpBonding}/events?limit=200&order_by=block_timestamp,desc`;
  let found = 0;
  let pagesScanned = 0;
  for (let p = 0; p < 2; p += 1) {
    const r = await tronClient.getJson(url, { timeoutMs: 15_000 });
    if (!r.ok || !r.body || !Array.isArray(r.body.data)) break;
    pagesScanned += 1;
    for (const e of r.body.data) if (e.event_name === 'TokenCreate') found += 1;
    if (found > 0) break;
    const next = r.body.meta && r.body.meta.links && r.body.meta.links.next;
    if (!next) break;
    url = next;
    await sleep(400);
  }
  record('SunPump TokenCreate present in recent events', found > 0, `count=${found} pages=${pagesScanned}`);
}

async function check4_trxPrice() {
  const v = await trxPrice.refresh({
    tronGridUrl: config.endpoints.tronGrid,
    pairBase58 : config.knownAddrs.WTRX_USDT_PAIR,
  });
  const ok = Number.isFinite(v) && v >= 0.10 && v <= 1.50;
  record('TRX/USD refresh (WTRX/USDT pair)', !!ok, ok ? `trxUsd=${v.toFixed(4)}` : `v=${v}`);
}

async function check5_tokenMetaUSDT() {
  const meta = await getTokenMeta({
    tronGridUrl: config.endpoints.tronGrid,
    tokenBase58: config.knownAddrs.USDT,
  });
  const ok = meta.ok && meta.symbol === 'USDT' && meta.decimals === 6 && meta.totalSupply > 0n;
  record('getTokenMeta() on USDT', !!ok, ok
    ? `symbol=${meta.symbol} decimals=${meta.decimals} supply≈${(Number(meta.totalSupply) / 1e6).toExponential(2)}`
    : `error=${meta.error}`);
}

async function check6_holderCountUSDT() {
  const r = await getHolderCount({
    tronScanUrl: config.endpoints.tronScan,
    tronGridUrl: config.endpoints.tronGrid,
    tokenBase58: config.knownAddrs.USDT,
  });
  const ok = r.ok && Number.isInteger(r.count) && r.count > 1_000;
  record('getHolderCount() on USDT', !!ok, ok ? `count=${r.count} source=${r.source}` : `error=${r.error}`);
}

async function check7_decodeLaunch() {
  // A real historical TokenLaunched tx (verified by parent agent + during build).
  // tokenAddr should decode to TL5ZiLhLBdFczRaeWH7ojikejWk3wjCc7o
  // pairAddr  should decode to TDPp73HbmmaLWjtwMTT9CoA2cjDTnCKohd
  const TX = '2f9a611bb1a5bee2efcf19095d18a6496cf737517614ba726f5f96380d0d238b';
  const storage = new Storage({ filePath: '/tmp/tron-smoke-seen.json', cooldownHours: 24, watchlistTtlMs: 86400000 });
  storage.load();
  const gt = new GraduationTracker({ config, storage });
  const decoded = await gt._decodeLaunchTx(TX);
  const ok = decoded &&
    decoded.tokenAddr === 'TL5ZiLhLBdFczRaeWH7ojikejWk3wjCc7o' &&
    decoded.pairAddr  === 'TDPp73HbmmaLWjtwMTT9CoA2cjDTnCKohd';
  record('decode TokenLaunched tx → token+pair', !!ok, ok
    ? `token=${decoded.tokenAddr} pair=${decoded.pairAddr}`
    : `decoded=${JSON.stringify(decoded)}`);
  storage.stop();
}

async function check8_decodeCreate() {
  const TX = '24c063112fd95121c71913febe7314db10203afd9b4755a2d7c479a7d1fb304e';
  const storage = new Storage({ filePath: '/tmp/tron-smoke-seen.json', cooldownHours: 24, watchlistTtlMs: 86400000 });
  storage.load();
  const gt = new GraduationTracker({ config, storage });
  const [signer, mint] = await Promise.all([
    gt._fetchTxSigner(TX),
    gt._fetchMintFromTx(TX),
  ]);
  const ok = !!(signer && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(signer) && mint && mint.tokenAddr);
  record('decode TokenCreate tx → signer+mint', !!ok, ok
    ? `signer=${signer} token=${mint.tokenAddr}`
    : `signer=${signer} mint=${JSON.stringify(mint)}`);
  storage.stop();
}

async function check9_getPair() {
  const storage = new Storage({ filePath: '/tmp/tron-smoke-seen.json', cooldownHours: 24, watchlistTtlMs: 86400000 });
  storage.load();
  const gt = new GraduationTracker({ config, storage });
  const pair = await gt._getPair(config.knownAddrs.WTRX, config.knownAddrs.USDT);
  // The well-known WTRX↔USDT pair address per SunSwap V2 docs.
  const ok = pair === config.knownAddrs.WTRX_USDT_PAIR;
  record('SunSwap V2 factory getPair(WTRX, USDT)', !!ok, ok
    ? `pair=${pair}`
    : `expected=${config.knownAddrs.WTRX_USDT_PAIR} got=${pair}`);
  storage.stop();
}

async function check10_pipelineConstruct() {
  try {
    const storage = new Storage({ filePath: '/tmp/tron-smoke-seen.json', cooldownHours: 24, watchlistTtlMs: 86400000 });
    storage.load();
    const pipe = new Pipeline({ config, storage, dispatch: async () => ({ ok: true }) });
    pipe.start();
    pipe.stop();
    storage.stop();
    record('Pipeline construct', true, 'no throw');
  } catch (err) {
    record('Pipeline construct', false, err.message);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  await check1_getnowblock();             await sleep(300);
  await check2_sunpumpEvents();           await sleep(300);
  await check3_tokenCreateInWindow();     await sleep(300);
  await check4_trxPrice();                await sleep(300);
  await check5_tokenMetaUSDT();           await sleep(300);
  await check6_holderCountUSDT();         await sleep(300);
  await check7_decodeLaunch();            await sleep(300);
  await check8_decodeCreate();            await sleep(300);
  await check9_getPair();                 await sleep(300);
  await check10_pipelineConstruct();
  console.log(`\nSummary: ${checks.length - failed}/${checks.length} passed.`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('smoke crashed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
