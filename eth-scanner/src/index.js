'use strict';

/**
 * index.js — Ethereum mainnet scanner entrypoint.
 *
 * Federated, process-independent: no Redis, no shared queue, no orchestrator,
 * no cross-scanner imports. Local JSON file storage only.
 *
 * Wires together:
 *   - config            : env + thresholds (chainId 1)
 *   - storage           : seen / pending / block-cursor JSON store
 *   - heartbeat         : liveness file + 5-min activity summary
 *   - listener          : 30s polling of UniV2 + UniV3 factories, chunked
 *                         eth_getLogs (≤10 blocks), per-factory cursors
 *   - liquidityWatcher  : borderline-pair liquidity watch
 *   - pipeline          : detect → FIREHOSE → enrich → threshold → ALPHA
 *
 * Startup pings BOTH channels (alpha + firehose).
 *
 * Exit codes:
 *   0 — clean shutdown via SIGTERM/SIGINT
 *   1 — fatal startup error (missing env, etc.)
 */

const config               = require('./config');
const { Storage }          = require('./storage');
const { Heartbeat }        = require('./heartbeat');
const { EthListener }      = require('./listener');
const { LiquidityWatcher } = require('./liquidityWatcher');
const { Pipeline }         = require('./pipeline');
const { sendText }         = require('./lib/telegram');
const { createLogger }     = require('./lib/logger');

const log = createLogger('eth-scanner');

let storage, heartbeat, listener, pipeline, watcher;
let shuttingDown = false;
let keepAlive    = null;

async function main() {
  log.info('starting eth-scanner', {
    chainId   : config.chainId,
    dryRun    : config.dryRun,
    thresholds: config.thresholds,
    poll      : config.poll,
  });

  // 1. Storage
  storage = new Storage({
    filePath     : config.paths.seenJson,
    cooldownHours: config.cooldownHours,
  });
  storage.load();

  // 2. Liquidity watcher (borderline pairs)
  watcher = new LiquidityWatcher({ url: config.rpcUrl, chain: config.chain });
  watcher.start();

  // 3. Pipeline (detect → firehose → enrich → threshold → alpha)
  pipeline = new Pipeline({ config, storage, watcher });
  pipeline.start();
  watcher.on('ready',   (payload)  => pipeline.onLiquidityReady(payload));
  watcher.on('expired', ({ pool }) => log.info('watch expired (no liquidity)', { pool }));

  // 4. Listener — polling, chunked eth_getLogs (≤MAX_BLOCK_RANGE blocks)
  listener = new EthListener({
    url      : config.rpcUrl,
    chain    : config.chain,
    factories: config.factories,
    topics   : config.topics,
    poll     : config.poll,
  });
  listener.setStorage(storage);
  listener.on('pool', (evt) => {
    pipeline.onPool(evt).catch((err) => log.error('onPool failed', { error: err.message }));
  });
  listener.on('connected',    () => log.debug('listener poll ok'));
  listener.on('disconnected', (info) => log.warn('listener poll error', info));
  listener.start();

  // 5. Heartbeat (liveness file + 5-min activity summary)
  heartbeat = new Heartbeat({
    filePath: config.paths.heartbeat,
    chain   : config.chain,
    listener, pipeline, watcher,
  });
  heartbeat.start();

  // 6. Startup ping to BOTH channels (best-effort — does not block startup).
  const startupMsg =
    `🟢 ETH scanner online | V2+V3 | thresholds: liq≥$${config.thresholds.minLiquidityUsd}, ` +
    `age≤${config.thresholds.maxAgeMinutes}m, top5<${config.thresholds.maxTop5HolderPct}%`;
  try {
    if (!config.dryRun) {
      await sendText(config.alphaChatId,    startupMsg, { botToken: config.telegramBotToken });
      await sendText(config.firehoseChatId, startupMsg, { botToken: config.telegramBotToken });
    } else {
      log.info('DRY_RUN — startup ping suppressed', { startupMsg });
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  // Belt-and-suspenders: keep the event loop alive (all other timers are
  // .unref()'d, including the listener poll which is ref'd by setInterval but
  // we guard regardless). This ref'd timer guarantees the process can't
  // silently exit between poll cycles.
  keepAlive = setInterval(() => { /* keepalive */ }, 60_000);

  log.info('eth-scanner ready');
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  try { if (listener)  listener.stop(); }  catch (err) { log.warn('listener stop',  { error: err.message }); }
  try { if (watcher)   watcher.stop(); }   catch (err) { log.warn('watcher stop',   { error: err.message }); }
  try { if (pipeline)  pipeline.stop(); }  catch (err) { log.warn('pipeline stop',  { error: err.message }); }
  try { if (heartbeat) heartbeat.stop(); } catch (err) { log.warn('heartbeat stop', { error: err.message }); }
  try { if (storage)   storage.stop(); }   catch (err) { log.warn('storage stop',   { error: err.message }); }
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
