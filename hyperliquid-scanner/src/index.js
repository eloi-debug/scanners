'use strict';

/**
 * index.js — Hyperliquid scanner entrypoint.
 *
 * Boots both surfaces:
 *   - HyperCore (HIP-1): WS + spotMeta poller + per-pair TokenWatcher
 *   - HyperEVM       : WS listener + LiquidityWatcher
 * and a single Pipeline that scores + dispatches alerts.
 *
 * Three-way Telegram fan-out
 * ──────────────────────────
 *   HYPERLIQUID_ALPHA_CHAT_ID      — ALL HyperCore alerts
 *                                    + HyperEVM alerts with riskScore ≥ 75
 *   HYPERLIQUID_EVM_CHAT_ID        — ALL HyperEVM alerts
 *   HIGH_CONVICTION_CHAT_ID        — ANY alert with riskScore ≥ 80
 *                                    (cross-chain master feed)
 *
 * All three sends go through the throttled sendAlert queue in shared/telegram.js
 * so we never exceed Telegram's global rate limit even when one alert fires
 * to all three channels.
 *
 * Exit codes:
 *   0 — clean shutdown via SIGTERM/SIGINT
 *   1 — fatal startup error (missing env, etc.)
 */

const config       = require('./config');
const { Storage }     = require('./storage');
const { Heartbeat }   = require('./heartbeat');
const { Pipeline }    = require('./pipeline');

const { HyperCoreWs }     = require('./hypercore/ws');
const { SpotMetaPoller }  = require('./hypercore/spotMetaPoller');
const { TokenWatcher }    = require('./hypercore/tokenWatcher');

const { HyperEvmListener } = require('./hyperevm/listener');
const { LiquidityWatcher } = require('./hyperevm/liquidityWatcher');

const { sendAlert, sendText } = require('../../shared/telegram');
const { createLogger } = require('../../shared/logger');

// digest recorder is loaded lazily so smoke tests can run in environments
// where the digest service's `better-sqlite3` native module isn't built.
// The recorder itself is a no-op on init; the lazy load only matters here
// because requiring it eagerly would pull better-sqlite3 at process start.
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

const log = createLogger('hyperliquid-scanner');

let storage, heartbeat, pipeline;
let coreWs, spotPoller, tokenWatcher;
let evmListener, liqWatcher;
let shuttingDown = false;
let keepAlive    = null;

// ─── Dispatcher: 3-way fan-out ─────────────────────────────────────────────
function makeDispatcher() {
  const {
    alphaChatId,
    evmChatId,
    highConvictionChatId,
    highConvictionThreshold,
    hyperEvmThresholds,
    telegramBotToken,
  } = config;

  const evmAlphaFloor = hyperEvmThresholds.minScoreForAlpha; // default 75

  return async function dispatch(alert, surface) {
    // 1. Local digest record (never throws).
    recordAlert(alert);

    const out = {};
    const score = Number.isFinite(alert.riskScore) ? alert.riskScore : 0;

    try {
      if (surface === 'hypercore') {
        // ALL HyperCore alerts → alpha channel.
        out.alpha = await sendAlert(alphaChatId, alert, { botToken: telegramBotToken });
      } else if (surface === 'hyperevm') {
        // ALL HyperEVM alerts → EVM channel.
        out.evm = await sendAlert(evmChatId, alert, { botToken: telegramBotToken });
        // High-score HyperEVM → alpha as well.
        if (score >= evmAlphaFloor) {
          out.alpha = await sendAlert(alphaChatId, alert, { botToken: telegramBotToken });
        }
      } else {
        log.warn('unknown surface', { surface });
      }

      // High-conviction master feed (cross-chain).
      if (highConvictionChatId && score >= highConvictionThreshold) {
        out.master = await sendAlert(highConvictionChatId, alert, { botToken: telegramBotToken });
      }
    } catch (err) {
      log.error('dispatch failed', { surface, error: err.message, symbol: alert.symbol });
    }
    return out;
  };
}

// ─── Main ──────────────────────────────────────────────────────────────────
async function main() {
  log.info('starting hyperliquid-scanner', {
    chainId  : config.chainId,
    dryRun   : config.dryRun,
    coreFloors: config.hyperCoreThresholds,
    evmFloors : config.hyperEvmThresholds,
  });

  // 1. Storage
  storage = new Storage({
    filePath     : config.paths.seenJson,
    cooldownHours: config.cooldownHours,
  });
  storage.load();

  // 2. Heartbeat
  heartbeat = new Heartbeat({ filePath: config.paths.heartbeat, chain: config.chain });
  heartbeat.start();

  // 3. Dispatcher
  const dispatcher = makeDispatcher();

  // 4. Pipeline (stateless beyond storage; safe to instantiate before feeds)
  pipeline = new Pipeline({ config, storage, dispatch: dispatcher });
  pipeline.start();

  // 5. HyperCore stack
  //    a) WS first — feeds priceBridge from allMids; needed by EVM enricher too.
  coreWs = new HyperCoreWs({ url: config.hyperCore.wsUrl });
  coreWs.start();

  //    b) Per-pair watcher listens for trades/l2Book from coreWs.
  tokenWatcher = new TokenWatcher({ ws: coreWs });
  tokenWatcher.on('ready', (payload) => {
    pipeline.processHyperCoreReady(payload).catch((err) =>
      log.error('processHyperCoreReady threw', { error: err.message, pairName: payload?.pairName }));
  });

  //    c) Spot-meta poller emits `pair` events for new HIP-1 listings.
  spotPoller = new SpotMetaPoller({
    httpUrl    : config.hyperCore.httpInfoUrl,
    intervalMs : config.hyperCore.pollIntervalMs,
  });
  spotPoller.on('pair', (pairEvt) => {
    // Watch the new pair for 5 minutes, then evaluate.
    try {
      tokenWatcher.watch(pairEvt.pair.name, pairEvt);
    } catch (err) {
      log.warn('tokenWatcher.watch threw', { error: err.message, pair: pairEvt?.pair?.name });
    }
  });
  spotPoller.on('token', (tokenEvt) => {
    log.info('new HIP-1 token (no pair yet)', { name: tokenEvt.token?.name });
  });
  await spotPoller.start();

  // 6. HyperEVM stack
  //    a) Liquidity watcher first so the listener has a `watch` target ready.
  liqWatcher = new LiquidityWatcher({
    httpUrl        : config.hyperEvm.httpUrl,
    chain          : 'hyperliquid',
    watchWindowMs  : config.watcher.watchWindowMs,
    watchIntervalMs: config.watcher.watchIntervalMs,
    timeoutMs      : config.watcher.timeoutMs,
  });
  liqWatcher.on('ready',   (payload) => pipeline.onLiquidityReady(payload));
  liqWatcher.on('expired', ({ pool }) => log.info('liquidity watch expired', { pool }));
  liqWatcher.start();

  //    b) Listener fans out 5 factory subscriptions over 3 event variants.
  evmListener = new HyperEvmListener({
    wsUrl    : config.hyperEvm.wsUrl,
    factories: config.factories,
  });
  evmListener.on('pool', async (evt) => {
    const payload = pipeline.prepareForWatch(evt);
    if (payload) await liqWatcher.watch(payload.pool, payload);
  });
  evmListener.on('connected',    () => log.info('hyperevm listener connected'));
  evmListener.on('disconnected', (info) => log.warn('hyperevm listener disconnected', info));
  evmListener.start();

  // 7. Status ping — best-effort.
  try {
    if (!config.dryRun) {
      await sendText(config.alphaChatId,
        `⚫ Hyperliquid scanner online (${new Date().toISOString()}, HyperCore depth≥$${config.hyperCoreThresholds.minOrderBookDepthUsd}, HyperEVM liq≥$${config.hyperEvmThresholds.minLiquidityUsd})`,
        { botToken: config.telegramBotToken });
    }
  } catch (err) {
    log.warn('startup ping failed', { error: err.message });
  }

  // Belt-and-suspenders keep-alive (mirrors base-scanner; prevents silent exit
  // during transient WS 1006 windows when no other refs are alive).
  keepAlive = setInterval(() => { /* heartbeat */ }, 60_000);

  log.info('hyperliquid-scanner ready');
}

// ─── Shutdown ──────────────────────────────────────────────────────────────
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
  try { if (evmListener)  evmListener.stop(); }   catch (err) { log.warn('evmListener stop',  { error: err.message }); }
  try { if (liqWatcher)   liqWatcher.stop(); }    catch (err) { log.warn('liqWatcher stop',   { error: err.message }); }
  try { if (spotPoller)   spotPoller.stop(); }    catch (err) { log.warn('spotPoller stop',   { error: err.message }); }
  try { if (tokenWatcher) tokenWatcher.stop(); }  catch (err) { log.warn('tokenWatcher stop', { error: err.message }); }
  try { if (coreWs)       coreWs.stop(); }        catch (err) { log.warn('coreWs stop',       { error: err.message }); }
  try { if (pipeline)     pipeline.stop(); }      catch (err) { log.warn('pipeline stop',     { error: err.message }); }
  try { if (heartbeat)    heartbeat.stop(); }     catch (err) { log.warn('heartbeat stop',    { error: err.message }); }
  try { if (storage)      storage.stop(); }       catch (err) { log.warn('storage stop',      { error: err.message }); }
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

// Re-export for tests / smoke
module.exports = { makeDispatcher, main };
