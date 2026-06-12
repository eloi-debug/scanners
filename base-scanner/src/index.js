'use strict';

/**
 * index.js — Base scanner entrypoint.
 *
 * Wires together:
 *   - config      : env + thresholds
 *   - storage     : seen / pending JSON store
 *   - heartbeat   : liveness file for monitor.js
 *   - listener    : WS subscriptions to 3 factories
 *   - pipeline    : filter → enrich → score → alert
 *   - dispatcher  : Telegram delivery (chain channel + high-conviction master)
 *
 * Exit codes:
 *   0 — clean shutdown via SIGTERM/SIGINT
 *   1 — fatal startup error (missing env, etc.)
 */

const config = require('./config');
const { Storage }     = require('./storage');
const { Heartbeat }   = require('./heartbeat');
const { BaseListener }      = require('./listener');
const { LiquidityWatcher }  = require('./liquidityWatcher');
const { Pipeline }          = require('./pipeline');
const { createDispatcher } = require('../../shared/highConviction');
const { sendText }    = require('../../shared/telegram');
const { createLogger } = require('../../shared/logger');
const { recordAlert } = require('../../digest/src/recorder');
const { PriceOracle } = require('../../shared/priceOracle');
const { getGovernor } = require('../../shared/rpc');

const log = createLogger('base-scanner');

let storage, heartbeat, listener, pipeline, watcher, oracle;
let shuttingDown = false;
let keepAlive   = null;

async function main() {
  log.info('starting base-scanner', {
    chainId: config.chainId,
    dryRun : config.dryRun,
    thresholds: config.thresholds,
  });

  // 0. Pre-create the per-chain CU governor with this process's configured
  // budget BEFORE any RPC call lazily creates it at the 480 default. Base and
  // BSC share one Alchemy key (500 CU/s per key); a 240/240 split keeps the
  // combined draw under the cap. See config.cuBudgetPerSec.
  getGovernor(config.chain, config.cuBudgetPerSec);

  // 1. Storage
  storage = new Storage({
    filePath     : config.paths.seenJson,
    cooldownHours: config.cooldownHours,
  });
  storage.load();

  // 2. Heartbeat. The liveness closure reads the module-scoped `listener`,
  // which is created later (step 7) — that's fine because the closure is only
  // invoked on each _tick(), long after startup wiring completes. This lets
  // the heartbeat surface pipeline liveness (connected / lastEventTs) so
  // monitor.js can distinguish "process alive but feed dead" from a real
  // outage (B5/F3).
  heartbeat = new Heartbeat({
    filePath: config.paths.heartbeat,
    chain   : config.chain,
    liveness: () => (listener ? listener.liveness() : {}),
  });
  heartbeat.start();

  // 3. Dispatcher (telegram) — wrapped so the digest recorder logs every
  // alert. recordAlert() is sync and never throws, so it cannot break the
  // alert pipeline.
  const rawDispatcher = createDispatcher({
    chainChatId  : config.baseChatId,
    masterChatId : config.highConvictionChatId,
    threshold    : config.highConvictionThreshold,
    botToken     : config.telegramBotToken,
  });
  const dispatcher = async (alert) => {
    recordAlert(alert);
    return rawDispatcher(alert);
  };

  // 4. Price oracle (on-chain WETH/USDC slot0, refresh every 5 min)
  //    Resolved here once and shared with the pipeline so the on-chain
  //    enricher can value liquidity + swap volume in USD without any
  //    3rd-party price API. CU cost: 26 (resolve) + 26 (token0) + 26
  //    (first slot0) at startup, then 26 every 5 minutes ≈ 0.087 CU/s.
  const alchemyUrl = `https://base-mainnet.g.alchemy.com/v2/${config.alchemyApiKey}`;
  oracle = new PriceOracle({ chain: 'base', url: alchemyUrl });
  await oracle.start();

  // 5. Pipeline (needs oracle + alchemyUrl for the on-chain enricher)
  pipeline = new Pipeline({
    config,
    storage,
    dispatch: dispatcher,
    oracle,
    alchemyUrl,
  });
  pipeline.start();

  // 6. Liquidity watcher (sits between listener and pipeline)
  watcher = new LiquidityWatcher({ alchemyApiKey: config.alchemyApiKey });
  watcher.on('ready', (payload) => pipeline.onLiquidityReady(payload));
  watcher.on('expired', ({ pool }) => log.info('watch expired (no liquidity)', { pool }));
  watcher.start();

  // 7. Listener — routes events through pipeline.prepareForWatch → watcher.
  listener = new BaseListener({
    alchemyApiKey: config.alchemyApiKey,
    factories    : config.factories,
  });
  listener.on('pool', async (evt) => {
    const payload = pipeline.prepareForWatch(evt);
    if (payload) await watcher.watch(payload.pool, payload);
  });
  listener.on('connected',    () => log.info('listener connected'));
  listener.on('disconnected', (info) => log.warn('listener disconnected', info));
  listener.start();

  // 8. Status ping (best-effort — does not block startup)
  try {
    if (!config.dryRun) {
      await sendText(config.baseChatId,
        `🔵 Base scanner online (${new Date().toISOString()}, thresholds: liq≥$${config.thresholds.minLiquidityUsd}, vol≥$${config.thresholds.minVolume5mUsd}, age≤${config.thresholds.maxAgeMinutes}m)`,
        { botToken: config.telegramBotToken });
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  // Belt-and-suspenders: ensure the event loop NEVER drains while we're alive.
  // Every other timer in the process is .unref()'d for clean shutdown — this
  // one is intentionally ref'd so the process can't silently exit (as it did
  // on 2026-05-19 during a WS 1006 disconnect window).
  keepAlive = setInterval(() => { /* heartbeat */ }, 60_000);

  log.info('base-scanner ready');
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  try { if (listener)  listener.stop(); }   catch (err) { log.warn('listener stop',  { error: err.message }); }
  try { if (watcher)   watcher.stop(); }    catch (err) { log.warn('watcher stop',   { error: err.message }); }
  try { if (pipeline)  pipeline.stop(); }   catch (err) { log.warn('pipeline stop',  { error: err.message }); }
  try { if (oracle)    oracle.stop(); }     catch (err) { log.warn('oracle stop',    { error: err.message }); }
  try { if (heartbeat) heartbeat.stop(); }  catch (err) { log.warn('heartbeat stop', { error: err.message }); }
  try { if (storage)   storage.stop(); }    catch (err) { log.warn('storage stop',   { error: err.message }); }
  // Give pending IO 2s to drain
  setTimeout(() => process.exit(0), 2_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  log.error('uncaughtException', { error: err.message, stack: err.stack });
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection', { reason: reason && reason.message ? reason.message : String(reason) });
});

main().catch((err) => {
  log.error('fatal startup error', { error: err.message, stack: err.stack });
  process.exit(1);
});
