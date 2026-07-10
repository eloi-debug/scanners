'use strict';

/**
 * index.js — Robinhood Chain scanner entrypoint.
 *
 * Wires together:
 *   - config          : env + thresholds (chain 4663)
 *   - storage         : seen / pending JSON store
 *   - heartbeat       : liveness file for monitor.js
 *   - listener        : WS subscriptions to Uniswap v2 + v3 factories
 *   - liquidityWatcher: polls new pools for confirmed reserves
 *   - pipeline        : filter → enrich → score → alert
 *   - dispatcher      : Telegram (chain channel + high-conviction master)
 *
 * Mirrors base-scanner/src/index.js — only chain-specific values differ.
 */

const config = require('./config');
const { Storage }              = require('./storage');
const { Heartbeat }            = require('./heartbeat');
const { RobinhoodListener }    = require('./listener');
const { LiquidityWatcher }     = require('./liquidityWatcher');
const { Pipeline }             = require('./pipeline');
const { createDispatcher }     = require('../../shared/highConviction');
const { sendText }             = require('../../shared/telegram');
const { createLogger }         = require('../../shared/logger');
const { recordAlert }          = require('../../digest/src/recorder');
const { PriceOracle }          = require('../../shared/priceOracle');
const { getGovernor }          = require('../../shared/rpc');

const log = createLogger('robinhood-scanner');

let storage, heartbeat, listener, pipeline, watcher, oracle;
let shuttingDown = false;
let keepAlive    = null;

async function main() {
  log.info('starting robinhood-scanner', {
    chainId    : config.chainId,
    dryRun     : config.dryRun,
    thresholds : config.thresholds,
  });

  getGovernor(config.chain, config.cuBudgetPerSec);

  // 1. Storage
  storage = new Storage({
    filePath     : config.paths.seenJson,
    cooldownHours: config.cooldownHours,
  });
  storage.load();

  // 2. Heartbeat
  heartbeat = new Heartbeat({
    filePath : config.paths.heartbeat,
    chain    : config.chain,
    liveness : () => (listener ? listener.liveness() : {}),
  });
  heartbeat.start();

  // 3. Dispatcher
  const rawDispatcher = createDispatcher({
    chainChatId  : config.robinhoodChatId,
    masterChatId : config.highConvictionChatId,
    threshold    : config.highConvictionThreshold,
    botToken     : config.telegramBotToken,
  });
  const dispatcher = async (alert) => {
    recordAlert(alert);
    return rawDispatcher(alert);
  };

  // 4. Price oracle — Uniswap v3 WETH/USDG slot0, refresh every 5 min.
  //    The oracle needs to know about both quote tokens for liquidity pricing.
  const alchemyUrl = `https://robinhood-mainnet.g.alchemy.com/v2/${config.alchemyApiKey}`;
  oracle = new PriceOracle({ chain: 'robinhood', url: alchemyUrl });
  await oracle.start();

  // 5. Pipeline
  pipeline = new Pipeline({
    config, storage, dispatch: dispatcher, oracle, alchemyUrl,
  });
  pipeline.start();

  // 6. Liquidity watcher
  watcher = new LiquidityWatcher({ alchemyApiKey: config.alchemyApiKey });
  watcher.on('ready',   (payload)      => pipeline.onLiquidityReady(payload));
  watcher.on('expired', ({ pool })     => log.info('watch expired (no liquidity)', { pool }));
  watcher.start();

  // 7. Listener
  listener = new RobinhoodListener({
    alchemyApiKey : config.alchemyApiKey,
    factories     : config.factories,
  });
  listener.on('pool', async (evt) => {
    const payload = pipeline.prepareForWatch(evt);
    if (payload) await watcher.watch(payload.pool, payload);
  });
  listener.on('connected',    ()     => log.info('listener connected'));
  listener.on('disconnected', (info) => log.warn('listener disconnected', info));
  listener.start();

  // 8. Startup ping
  try {
    if (!config.dryRun) {
      await sendText(
        config.robinhoodChatId,
        `🟢 Robinhood Chain scanner online (${new Date().toISOString()}, chainId: ${config.chainId}, liq≥$${config.thresholds.minLiquidityUsd}, vol≥$${config.thresholds.minVolume5mUsd}, age≤${config.thresholds.maxAgeMinutes}m)`,
        { botToken: config.telegramBotToken },
      );
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  keepAlive = setInterval(() => {}, 60_000);
  log.info('robinhood-scanner ready');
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
