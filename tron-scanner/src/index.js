'use strict';

/**
 * index.js — Tron scanner entrypoint.
 *
 *   SunPump bonding-contract event poller (TokenCreate only)
 *      │
 *      └──► graduationTracker.onTokenCreate    (watchlist += new token)
 *
 *   Periodic watchlist sweep inside graduationTracker calls
 *   SunSwapV2Factory.getPair(token, WTRX). A non-zero return = the token
 *   graduated → pipeline.onGraduation → dispatch.
 *
 *   (There is no on-chain graduation event on the SunPump bonding contract;
 *   the factory-sweep is the canonical graduation signal.)
 *
 * Telegram fan-out
 * ────────────────
 *   TRON_CHAT_ID                — every passing alert
 *   HIGH_CONVICTION_CHAT_ID     — alerts with riskScore ≥ HIGH_CONVICTION_THRESHOLD (default 80)
 *
 * Both sends go through the throttled sendAlert queue in shared/telegram.js,
 * so a single alert that triggers both never trips Telegram's global rate
 * limit. Per scanner-shared convention.
 *
 * Exit codes:
 *   0 — clean shutdown via SIGTERM/SIGINT
 *   1 — fatal startup error (missing env, etc.)
 */

const config         = require('./config');
const { Storage }    = require('./storage');
const { Heartbeat }  = require('./heartbeat');
const { Pipeline }   = require('./pipeline');

const tronClient            = require('./tron/tronClient');
const trxPrice              = require('./tron/trxPriceCache');
const { SunpumpWatcher }    = require('./tron/sunpumpWatcher');
const { GraduationTracker } = require('./tron/graduationTracker');

const { sendAlert, sendText } = require('../../shared/telegram');
const { createLogger } = require('../../shared/logger');

// Lazy digest recorder — never throws if the digest module isn't compiled.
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

const log = createLogger('tron-scanner');

let storage, heartbeat, pipeline;
let watcher, tracker;
let shuttingDown = false;
let keepAlive    = null;

// ─── Dispatcher: 2-way fan-out ─────────────────────────────────────────────
function makeDispatcher() {
  const {
    tronChatId,
    highConvictionChatId,
    highConvictionThreshold,
    telegramBotToken,
  } = config;

  return async function dispatch(alert) {
    recordAlert(alert);

    const out = {};
    const score = Number.isFinite(alert.riskScore) ? alert.riskScore : 0;
    try {
      // Primary Tron channel — every passing alert.
      out.tron = await sendAlert(tronChatId, alert, { botToken: telegramBotToken });
      // High-conviction master feed.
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
  log.info('starting tron-scanner', {
    dryRun     : config.dryRun,
    thresholds : config.thresholds,
    tronHttpRps: config.tronHttpRps,
    pollMs     : config.sunpumpPollMs,
    sweepMs    : config.watchlistSweepMs,
  });

  // 1. HTTP rate limiter
  tronClient.configure({ rps: config.tronHttpRps });

  // 2. Storage
  storage = new Storage({
    filePath       : config.paths.seenJson,
    cooldownHours  : config.cooldownHours,
    watchlistTtlMs : config.watchlistTtlMs,
  });
  storage.load();

  // 3. Heartbeat
  heartbeat = new Heartbeat({ filePath: config.paths.heartbeat, chain: config.chain });
  heartbeat.start();

  // 4. TRX/USD price cache — kicked off so liquidity calcs have a price.
  trxPrice.start({
    tronGridUrl: config.endpoints.tronGrid,
    pairBase58 : config.knownAddrs.WTRX_USDT_PAIR,
    refreshMs  : config.trxPriceRefreshMs,
  });

  // 5. Dispatcher + pipeline
  const dispatcher = makeDispatcher();
  pipeline = new Pipeline({ config, storage, dispatch: dispatcher });
  pipeline.start();

  // 6. Graduation tracker (consumes both event types from watcher; also
  //    runs the watchlist getPair() sweep as a safety net).
  tracker = new GraduationTracker({ config, storage });
  tracker.on('graduation', (g) => pipeline.onGraduation(g));
  tracker.start();

  // 7. SunPump event poller
  watcher = new SunpumpWatcher({
    tronGridUrl     : config.endpoints.tronGrid,
    bondingContract : config.knownAddrs.sunpumpBonding,
    intervalMs      : config.sunpumpPollMs,
    storage,
  });
  watcher.on('tokenCreate',   (ev) => tracker.onTokenCreate(ev));
  await watcher.start();

  // 8. Startup ping — best-effort, never fatal.
  try {
    if (!config.dryRun) {
      await sendText(
        config.tronChatId,
        `🔴 Tron scanner online (${new Date().toISOString()}, liq ≥ $${config.thresholds.minLiquidityUsd}, age ≤ ${config.thresholds.maxAgeMinutes}m, holders ≥ ${config.thresholds.minHolders}, dev share < ${config.thresholds.maxDevWalletPct}%)`,
        { botToken: config.telegramBotToken },
      );
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  // Belt-and-suspenders keep-alive (matches base/bsc/hyperliquid/ton pattern).
  keepAlive = setInterval(() => { /* heartbeat */ }, 60_000);

  log.info('tron-scanner ready');
}

// ─── Shutdown ──────────────────────────────────────────────────────────────
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  try { if (watcher)    watcher.stop();    } catch (err) { log.warn('watcher stop',    { error: err.message }); }
  try { if (tracker)    tracker.stop();    } catch (err) { log.warn('tracker stop',    { error: err.message }); }
  try { if (pipeline)   pipeline.stop();   } catch (err) { log.warn('pipeline stop',   { error: err.message }); }
  try { trxPrice.stop(); }                   catch (err) { log.warn('trxPrice stop',   { error: err.message }); }
  try { if (heartbeat)  heartbeat.stop();  } catch (err) { log.warn('heartbeat stop',  { error: err.message }); }
  try { if (storage)    storage.stop();    } catch (err) { log.warn('storage stop',    { error: err.message }); }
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
