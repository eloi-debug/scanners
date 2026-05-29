'use strict';

/**
 * index.js — TON scanner entrypoint.
 *
 *   STON.fi diff-poller ──┐
 *                          ├──► pipeline.onNewPool ──► dispatch
 *   DeDust  diff-poller ──┘
 *
 * Three-way Telegram fan-out
 * ──────────────────────────
 *   TON_FIREHOSE_CHAT_ID         — every TON pool that passes hard filters (optional)
 *   TON_ALPHA_CHAT_ID            — alerts with riskScore ≥ minScoreForAlpha (default 75)
 *   HIGH_CONVICTION_CHAT_ID      — alerts with riskScore ≥ highConvictionThreshold (default 80)
 *
 * All three sends go through the throttled sendAlert queue in shared/telegram.js,
 * so a single alert that triggers all three never trips Telegram's global rate
 * limit. Per scanner-shared convention.
 *
 * Exit codes:
 *   0 — clean shutdown via SIGTERM/SIGINT
 *   1 — fatal startup error (missing env, etc.)
 */

const config = require('./config');
const { Storage }   = require('./storage');
const { Heartbeat } = require('./heartbeat');
const { Pipeline }  = require('./pipeline');

const tonClient    = require('./ton/tonClient');
const priceCache   = require('./ton/priceCache');
const { StonfiPoller } = require('./ton/stonfiPoller');
const { DedustPoller } = require('./ton/dedustPoller');

const { sendAlert, sendText } = require('../../shared/telegram');
const { createLogger } = require('../../shared/logger');

// Digest recorder is loaded lazily so smoke tests can run in environments
// where the digest service's `better-sqlite3` native module isn't built.
let _recordAlert = null;
function recordAlert(alert) {
  if (_recordAlert === null) {
    try {
      _recordAlert = require('../../digest/src/recorder').recordAlert;
    } catch (err) {
      _recordAlert = () => ({ recorded: false, alertId: null, error: err.message });
    }
  }
  return _recordAlert(alert);
}

const log = createLogger('ton-scanner');

let storage, heartbeat, pipeline;
let stonfi, dedust;
let shuttingDown = false;
let keepAlive    = null;

// ─── Dispatcher: 3-way fan-out ─────────────────────────────────────────────
function makeDispatcher() {
  const {
    alphaChatId,
    firehoseChatId,
    highConvictionChatId,
    highConvictionThreshold,
    thresholds,
    telegramBotToken,
  } = config;

  const alphaFloor = thresholds.minScoreForAlpha; // default 75

  return async function dispatch(alert) {
    // 1. Local digest record (never throws).
    recordAlert(alert);

    const out = {};
    const score = Number.isFinite(alert.riskScore) ? alert.riskScore : 0;

    try {
      // Firehose: every pool that passed hard filters (optional channel).
      if (firehoseChatId) {
        out.firehose = await sendAlert(firehoseChatId, alert, { botToken: telegramBotToken });
      }
      // Alpha: high-quality only.
      if (score >= alphaFloor) {
        out.alpha = await sendAlert(alphaChatId, alert, { botToken: telegramBotToken });
      }
      // High-conviction master feed (cross-chain).
      if (highConvictionChatId && score >= highConvictionThreshold) {
        out.master = await sendAlert(highConvictionChatId, alert, { botToken: telegramBotToken });
      }
    } catch (err) {
      log.error('dispatch failed', { error: err.message, symbol: alert.symbol });
    }
    return out;
  };
}

// ─── Main ──────────────────────────────────────────────────────────────────
async function main() {
  log.info('starting ton-scanner', {
    dryRun     : config.dryRun,
    thresholds : config.thresholds,
    tonHttpRps : config.tonHttpRps,
    firehoseSet: !!config.firehoseChatId,
  });

  // 1. HTTP rate limiter
  tonClient.configure({ rps: config.tonHttpRps });

  // 2. Storage
  storage = new Storage({
    filePath     : config.paths.seenJson,
    cooldownHours: config.cooldownHours,
  });
  storage.load();

  // 3. Heartbeat
  heartbeat = new Heartbeat({ filePath: config.paths.heartbeat, chain: config.chain });
  heartbeat.start();

  // 4. Dispatcher
  const dispatcher = makeDispatcher();

  // 5. Pipeline
  pipeline = new Pipeline({ config, storage, dispatch: dispatcher });
  pipeline.start();

  // 5b. Status ping — fired BEFORE pollers' first cycle so it lands immediately
  //     on boot (mirrors tron-scanner pattern). Best-effort; swallow errors.
  try {
    if (!config.dryRun) {
      await sendText(
        config.alphaChatId,
        `💎 TON scanner online (${new Date().toISOString()}, liq ≥ $${config.thresholds.minLiquidityUsd}, age ≤ ${config.thresholds.maxAgeMinutes}m)`,
        { botToken: config.telegramBotToken },
      );
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  // 6. STON.fi poller — also drives the TON/USD price cache off the same
  //    /v1/pools response (no extra HTTP).
  stonfi = new StonfiPoller({
    url       : config.endpoints.stonfiPools,
    intervalMs: config.stonfiPollMs,
    storage,
    routers   : config.stonfiRouters,
  });
  stonfi.on('snapshot', (poolList) => {
    priceCache.setFromPools(poolList, config.knownAssets);
  });
  stonfi.on('newPool', (evt) => pipeline.onNewPool(evt));
  await stonfi.start();

  // 7. DeDust poller
  dedust = new DedustPoller({
    url       : config.endpoints.dedustPools,
    intervalMs: config.dedustPollMs,
    storage,
  });
  dedust.on('newPool', (evt) => pipeline.onNewPool(evt));
  await dedust.start();

  // Belt-and-suspenders keep-alive (matches base/bsc/hyperliquid pattern).
  keepAlive = setInterval(() => { /* heartbeat */ }, 60_000);

  log.info('ton-scanner ready');
}

// ─── Shutdown ──────────────────────────────────────────────────────────────
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  try { if (dedust)    dedust.stop(); }    catch (err) { log.warn('dedust stop',    { error: err.message }); }
  try { if (stonfi)    stonfi.stop(); }    catch (err) { log.warn('stonfi stop',    { error: err.message }); }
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
  log.error('unhandledRejection', {
    reason: reason && reason.message ? reason.message : String(reason),
  });
});

if (require.main === module) {
  main().catch((err) => {
    log.error('fatal startup error', { error: err.message, stack: err.stack });
    process.exit(1);
  });
}

module.exports = { makeDispatcher, main };
