'use strict';

/**
 * config.js — Tron scanner configuration.
 *
 * Loads scanner-local .env at ~/scanners/tron-scanner/.env regardless of CWD.
 * Same convention as base/bsc/hyperliquid/ton: each scanner owns its own .env.
 * systemd EnvironmentFile= still wins because process.env is set before dotenv.
 *
 * Surfaces
 * ────────
 *   - SunPump bonding contract (`TTfvyrAz86hbZk5iDpKD78pqLGgi8C7AAw`) — we
 *     poll its event stream and react to two event names:
 *        • `TokenCreate`    → record the new token + its dev (signer) wallet
 *        • `TokenLaunched`  → the bonding curve has hit 100% and a SunSwap V2
 *                             pair has just been minted. This IS the trigger.
 *   - SunSwap V2 factory (`TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY`) — we don't
 *     poll it; we discover the new pair address from the TokenLaunched tx's
 *     logs (PairCreated topic 0x0d3648bd…). The factory is referenced only
 *     for the belt-and-suspenders watchlist `getPair(token, WTRX)` sweep.
 *
 * All HTTP traffic for Tron goes through `tron/tronClient.js` — its in-process
 * token bucket enforces the TRON_HTTP_RPS ceiling so we stay under TronGrid's
 * anonymous 5-QPS limit (we default to 4 RPS with burst 4 to leave headroom).
 */

const path = require('path');
// Load scanner-local .env at ~/scanners/tron-scanner/.env regardless of CWD.
// (Bare require('dotenv').config() is forbidden — see the Hyperliquid deploy
// post-mortem; that picked up the wrong .env when CWD was the repo root.)
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

// ─── Helpers ────────────────────────────────────────────────────────────────

function requireEnv(name) {
  const v = process.env[name];
  if (v == null || v === '') {
    throw new Error(`[config] missing required env var: ${name}`);
  }
  return v;
}

function intEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`[config] env var ${name} is not an integer: "${v}"`);
  }
  return n;
}

function floatEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) {
    throw new Error(`[config] env var ${name} is not a number: "${v}"`);
  }
  return n;
}

function boolEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  return v === '1' || v.toLowerCase() === 'true';
}

// ─── Config ─────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..');

const config = Object.freeze({
  chain   : 'tron',

  // Secrets
  telegramBotToken      : requireEnv('TELEGRAM_BOT_TOKEN'),
  tronChatId            : requireEnv('TRON_CHAT_ID'),
  highConvictionChatId  : requireEnv('HIGH_CONVICTION_CHAT_ID'),

  // Runtime
  dryRun                : boolEnv('DRY_RUN', false),
  logLevel              : process.env.LOG_LEVEL || 'info',

  // Endpoints (no auth required; free tier).
  endpoints: Object.freeze({
    tronGrid : 'https://api.trongrid.io',
    tronScan : 'https://apilist.tronscanapi.com/api',
  }),

  // Rate limit (token bucket inside tronClient.js).
  // TronGrid anonymous tier soft-caps at ~5 QPS sustained; we run at 4 with
  // burst capacity 4 so a brief enrichment fan-out can't 429 us.
  tronHttpRps           : floatEnv('TRON_HTTP_RPS', 4),

  // Poll cadences (ms).
  sunpumpPollMs         : intEnv('TRON_SUNPUMP_POLL_MS', 20_000),
  watchlistSweepMs      : intEnv('TRON_WATCHLIST_SWEEP_MS', 60_000),
  trxPriceRefreshMs     : intEnv('TRON_TRX_PRICE_REFRESH_MS', 300_000),

  // Thresholds (defaults are the PDF spec values — DO NOT change without
  // changing the PDF spec).
  thresholds: Object.freeze({
    minLiquidityUsd      : floatEnv('TRON_MIN_LIQUIDITY_USD', 8_000),
    maxAgeMinutes        : intEnv('TRON_MAX_AGE_MINUTES', 10),
    minHolders           : intEnv('TRON_MIN_HOLDERS', 50),
    maxDevWalletPct      : floatEnv('TRON_MAX_DEV_WALLET_PCT', 10),
    minScoreForAlert     : intEnv('TRON_MIN_SCORE_FOR_ALERT', 0),  // every pass goes to TRON_CHAT_ID
  }),

  // Cross-chain master feed.
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // Cooldown for the seen.json (default 24h).
  cooldownHours         : intEnv('TRON_COOLDOWN_HOURS', 24),

  // Watchlist window: how long after a TokenCreate we keep checking for a
  // graduation via the factory sweep. 24h covers virtually every successful
  // bonding-curve completion; tokens older than this almost never graduate.
  watchlistTtlMs        : 24 * 60 * 60_000,

  // Known Tron addresses (TronLink base58 form).
  knownAddrs: Object.freeze({
    // SunPump bonding curve "factory". This is what we poll.
    sunpumpBonding     : 'TTfvyrAz86hbZk5iDpKD78pqLGgi8C7AAw',
    // SunSwap V2 factory (per https://www.sunswap.com/docs/sunswapV2-interfaces_en.pdf).
    sunswapV2Factory   : 'TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY',
    // SunSwap V2 router (informational — used for explorer links).
    sunswapV2Router    : 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
    // Wrapped TRX (token0 of every fresh SunPump → SunSwap pair).
    WTRX               : 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR',
    // USDT TRC-20 (used for the TRX/USD price reference pool).
    USDT               : 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    // Live SunSwap V2 WTRX/USDT pair — getReserves() gives us TRX/USD.
    WTRX_USDT_PAIR     : 'TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ',
  }),

  // Topic hashes (keccak256 of the event signature, 32-byte hex, no 0x).
  // The bonding contract's `result` field is empty on TronGrid's /v1 events
  // feed (Tron doesn't decode ABI-less SCs), so we ALSO match by topic when
  // reading inner transaction logs.
  topics: Object.freeze({
    // PairCreated(address,address,address,uint256)  — SunSwap V2 factory
    pairCreated         : '0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9',
    // Transfer(address,address,uint256)             — TRC-20 standard
    transfer            : 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  }),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // Scoring tiers (passed to shared/scoring.calculateScore).
  // PDF specifies an $8K liquidity floor — ladder is anchored there.
  // 5-min volume is informational only for Tron (pair is ≤10 min old, so the
  // shared engine's volume/liquidity ratio just isn't meaningful yet); we
  // award the band's mid-tier when liquidity is healthy and treat that
  // sub-score as a "fresh-pair credit" rather than a churn signal.
  tronTiers: Object.freeze({
    liquidityLadder: [8_000, 15_000, 30_000, 60_000, 120_000],
    // We grade dev-wallet share instead of top-5 (PDF says < 10% dev share).
    // The shared engine still expects topNHolders, so we map our single dev
    // share into that slot.
    topNHolders    : 1,
    holderRules    : {
      excellentMax: 0.05,   // <=5% dev share → full 15
      goodMax     : 0.08,   // <=8%  → 10
      okMax       : 0.10,   // <=10% (the hard gate) → 5
      countTiers  : [50, 100, 500],
    },
  }),
});

module.exports = config;
