#!/usr/bin/env node
'use strict';

/**
 * scripts/smoke.js — pre-deploy smoke test for the TON scanner.
 *
 * Verifies (without sending any Telegram messages) that the data feeds the
 * scanner depends on are reachable and return the shapes the runtime decoded
 * against.
 *
 *   1. TonCenter v2 /getMasterchainInfo                   → masterchain seqno
 *   2. TonAPI /jettons/{USDT}                             → metadata fields
 *   3. TonAPI /jettons/{USDT}/holders?limit=5             → addresses[]
 *   4. STON.fi /v1/pools                                  → pool_list[] count
 *   5. DeDust  /v2/pools                                  → array count
 *   6. TonAPI /accounts/{STON.fi router}/events?limit=10  → events[] count
 *   7. Pipeline.{enricher,scoring} end-to-end against a mocked new pool
 *
 * Exit code: 0 on full pass, 1 on any check failure.
 */

// Inject test env BEFORE config.js loads (config requireEnv would otherwise throw).
process.env.TELEGRAM_BOT_TOKEN       = process.env.TELEGRAM_BOT_TOKEN       || 'smoke-noop';
process.env.TON_ALPHA_CHAT_ID        = process.env.TON_ALPHA_CHAT_ID        || '-1000000000';
process.env.HIGH_CONVICTION_CHAT_ID  = process.env.HIGH_CONVICTION_CHAT_ID  || '-1000000000';
process.env.DRY_RUN                  = '1';

const config       = require('../src/config');
const tonClient    = require('../src/ton/tonClient');
const priceCache   = require('../src/ton/priceCache');
const { enrichPool } = require('../src/ton/enricher');
const { calculateScore } = require('../../shared/scoring');
const { validateAlert }  = require('../../shared/alertSchema');
const { _mapCreatorAgeToScore } = require('../src/pipeline');

tonClient.configure({ rps: config.tonHttpRps });

const checks = [];
let failed = 0;

function record(name, ok, info) {
  checks.push({ name, ok, info });
  const tag = ok ? 'PASS' : 'FAIL';
  const line = `[${tag}] ${name}`;
  console.log(info ? `${line} :: ${info}` : line);
  if (!ok) failed += 1;
}

async function check1_tonCenter() {
  const r = await tonClient.getJson(`${config.endpoints.tonCenter}/getMasterchainInfo`, { timeoutMs: 10_000 });
  const ok = r.ok && r.body && r.body.ok === true && r.body.result && r.body.result.last;
  record('TonCenter getMasterchainInfo', !!ok,
    ok ? `seqno=${r.body.result.last.seqno}` : `status=${r.status} err=${r.error || ''}`);
}

async function check2_jettonMeta() {
  const usdt = config.knownAssets.USDT_MASTER;
  const r = await tonClient.getJson(`${config.endpoints.tonApi}/jettons/${encodeURIComponent(usdt)}`, { timeoutMs: 10_000 });
  const meta = r.body && r.body.metadata;
  const ok = r.ok && meta && meta.symbol && (meta.decimals === '6' || meta.decimals === 6) && r.body.total_supply;
  record('TonAPI /jettons/{USDT}', !!ok,
    ok ? `symbol=${meta.symbol} verification=${r.body.verification} holders=${r.body.holders_count}` : `status=${r.status}`);
}

async function check3_holders() {
  const usdt = config.knownAssets.USDT_MASTER;
  const r = await tonClient.getJson(`${config.endpoints.tonApi}/jettons/${encodeURIComponent(usdt)}/holders?limit=5`, { timeoutMs: 10_000 });
  const ok = r.ok && r.body && Array.isArray(r.body.addresses) && r.body.addresses.length > 0;
  record('TonAPI /jettons/{USDT}/holders?limit=5', !!ok,
    ok ? `top1=${r.body.addresses[0].balance}` : `status=${r.status}`);
}

async function check4_stonfiPools() {
  const r = await tonClient.getJson(config.endpoints.stonfiPools, { timeoutMs: 30_000 });
  const list = r.body && r.body.pool_list;
  const ok = r.ok && Array.isArray(list) && list.length > 100;
  record('STON.fi /v1/pools', !!ok,
    ok ? `pools=${list.length}` : `status=${r.status} err=${r.error || ''}`);
  // Side-effect: warm the price cache so check7 has a TON/USD value.
  if (ok) {
    priceCache.setFromPools(list, config.knownAssets);
    record('priceCache TON/USD derived from STON.fi snapshot', priceCache.getTonUsd() != null,
      priceCache.getTonUsd() != null ? `tonUsd=${priceCache.getTonUsd().toFixed(4)}` : 'no USDT/TON pool matched');
  }
  return ok ? list : null;
}

async function check5_dedustPools() {
  const r = await tonClient.getJson(config.endpoints.dedustPools, { timeoutMs: 30_000 });
  const ok = r.ok && Array.isArray(r.body) && r.body.length > 100;
  record('DeDust /v2/pools', !!ok,
    ok ? `pools=${r.body.length}` : `status=${r.status} err=${r.error || ''}`);
  return ok ? r.body : null;
}

async function check6_routerEvents() {
  // The on-chain (workchain 0) form of the STON.fi v1 router.
  const router = config.stonfiRouters.v1;
  const r = await tonClient.getJson(`${config.endpoints.tonApi}/accounts/${encodeURIComponent(router)}/events?limit=10`, { timeoutMs: 10_000 });
  const ok = r.ok && r.body && Array.isArray(r.body.events) && r.body.events.length > 0;
  record('TonAPI /accounts/{stonfi-router}/events?limit=10', !!ok,
    ok ? `events=${r.body.events.length}` : `status=${r.status}`);
}

async function check7_endToEnd(stonfiList) {
  if (!stonfiList) { record('end-to-end enrich+score on real pool', false, 'no STON.fi list'); return; }

  // Pick the first USDT/TON pool from the snapshot (most stable for enrichment).
  const known = config.knownAssets;
  const pick = stonfiList.find((p) =>
    (p.token0_address === known.USDT_MASTER && p.token1_address === known.pTONSentinel) ||
    (p.token1_address === known.USDT_MASTER && p.token0_address === known.pTONSentinel),
  );
  if (!pick) { record('end-to-end enrich+score on real pool', false, 'no USDT/TON pool in snapshot'); return; }

  // Normalize like stonfiPoller would, then feed enricher.
  const pool = {
    address    : pick.address,
    router     : pick.router_address,
    version    : pick.router_address === config.stonfiRouters.v1 ? 'v1'
              : pick.router_address === config.stonfiRouters.v2 ? 'v2' : 'unknown',
    token0     : pick.token0_address,
    token1     : pick.token1_address,
    reserve0   : pick.reserve0,
    reserve1   : pick.reserve1,
  };

  // Mock the two token metas so we don't burn an extra TonAPI call.
  const tokenMeta = (sym, addr) => ({
    address: addr, name: sym, symbol: sym, decimals: sym === 'USDT' ? 6 : 9,
    totalSupply: '1000000000000', holdersCount: 100, verification: 'whitelist',
    adminAddress: null, mintable: false, raw: {},
  });
  const t0Meta = pick.token0_address === known.USDT_MASTER ? tokenMeta('USDT', pick.token0_address) : tokenMeta('TON', pick.token0_address);
  const t1Meta = pick.token1_address === known.USDT_MASTER ? tokenMeta('USDT', pick.token1_address) : tokenMeta('TON', pick.token1_address);

  const enr = await enrichPool({
    config, pool, token0Meta: t0Meta, token1Meta: t1Meta, source: 'stonfi',
  });
  if (!enr.ok) { record('end-to-end enrich+score on real pool', false, `enrich failed: ${enr.reason}`); return; }

  const scoring = calculateScore({
    liquidityUsd: enr.liquidityUsd,
    volume5mUsd : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
    deployer    : { score: _mapCreatorAgeToScore(120) },     // pretend 120-day-old wallet
    holders     : { count: 100, topNShare: 0.10 },           // healthy
    tiers       : config.tonTiers,
  });

  const alert = {
    chain        : 'ton',
    tokenAddress : pick.token0_address === known.USDT_MASTER ? pick.token1_address : pick.token0_address,
    pairAddress  : pool.address,
    symbol       : 'SMOKE',
    name         : 'SmokePool',
    ageMinutes   : 1,
    liquidityUsd : enr.liquidityUsd,
    volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
    txns5m       : enr.txns5m == null ? 0 : Math.trunc(enr.txns5m),
    holderCount  : 100,
    riskScore    : Math.min(100, scoring.riskScore),
    subScores    : scoring.subScores,
    reasons      : scoring.reasons,
    flags        : ['stonfi', 'smoke'],
    links        : {
      dexscreener: `https://dexscreener.com/ton/${pool.address}`,
      explorer   : `https://tonviewer.com/${pool.address}`,
      chart      : 'https://app.ston.fi/',
    },
    detectedAt   : new Date().toISOString(),
  };

  const { valid, errors } = validateAlert(alert);
  record('end-to-end enrich + score + alertSchema', valid && enr.liquidityUsd > 0,
    `liquidityUsd=${Math.round(enr.liquidityUsd)} vol5m=${enr.volume5mUsd} tx5m=${enr.txns5m} score=${alert.riskScore}${valid ? '' : ' errors=' + JSON.stringify(errors)}`);
}

async function check8_pipelineConstruct() {
  // Verify the Pipeline + Storage objects construct without throwing — same
  // sanity check the hyperliquid smoke uses.
  const { Pipeline } = require('../src/pipeline');
  const { Storage }  = require('../src/storage');
  const path = require('path');
  const tmpStore = new Storage({
    filePath     : path.join(__dirname, '..', 'data', '.smoke-seen.json'),
    cooldownHours: 1,
  });
  tmpStore.load();
  const p = new Pipeline({
    config, storage: tmpStore,
    dispatch: async () => ({ smoke: true }),
  });
  p.start();
  p.stop();
  tmpStore.stop();
  record('Pipeline construct + start/stop', true, 'no throw');
}

(async () => {
  console.log('── TON scanner smoke test ──');
  try {
    await check1_tonCenter();
    await check2_jettonMeta();
    await check3_holders();
    const stonfiList = await check4_stonfiPools();
    await check5_dedustPools();
    await check6_routerEvents();
    await check7_endToEnd(stonfiList);
    await check8_pipelineConstruct();
  } catch (err) {
    console.error('smoke threw unexpectedly:', err.stack || err.message);
    process.exit(1);
  }

  const total = checks.length;
  const passed = total - failed;
  console.log(`\n── ${passed}/${total} passed ──`);
  process.exit(failed > 0 ? 1 : 0);
})();
