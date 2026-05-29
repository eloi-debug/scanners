'use strict';

/**
 * config.js — TON scanner configuration.
 *
 * Loads .env, validates required secrets, exposes a frozen config object.
 *
 * Surface:
 *   - STON.fi  — poll https://api.ston.fi/v1/pools every TON_STONFI_POLL_MS, diff
 *                the address set, emit `newPool` for unseen addresses.
 *   - DeDust   — poll https://api.dedust.io/v2/pools every TON_DEDUST_POLL_MS, use
 *                each pool's `lt` (logical time) as a monotonic cursor.
 *
 * Enrichment uses TonAPI (no auth, ~1 RPS soft limit) for Jetton metadata,
 * holders, and pool swap events. TonCenter v2 is used only for a masterchain
 * heartbeat in the smoke test.
 *
 * All HTTP traffic for TON goes through `tonClient.js` — its in-process token
 * bucket enforces the TON_HTTP_RPS ceiling so we stay on free tiers.
 */

const path = require('path');
// Load scanner-local .env at ~/scanners/ton-scanner/.env regardless of CWD.
// Same convention as base/bsc/hyperliquid (each scanner owns its own .env).
// systemd EnvironmentFile= still wins because process.env is set before dotenv.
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

function optEnv(name) {
  const v = process.env[name];
  return v == null || v === '' ? null : v;
}

// ─── Config ─────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..');

const config = Object.freeze({
  chain   : 'ton',

  // Secrets
  telegramBotToken      : requireEnv('TELEGRAM_BOT_TOKEN'),
  alphaChatId           : requireEnv('TON_ALPHA_CHAT_ID'),
  firehoseChatId        : optEnv('TON_FIREHOSE_CHAT_ID'),     // optional — second-tier feed
  highConvictionChatId  : requireEnv('HIGH_CONVICTION_CHAT_ID'),

  // Runtime
  dryRun                : boolEnv('DRY_RUN', false),
  logLevel              : process.env.LOG_LEVEL || 'info',

  // Endpoints (no auth required; free tier)
  endpoints: Object.freeze({
    tonApi      : 'https://tonapi.io/v2',
    tonCenter   : 'https://toncenter.com/api/v2',
    stonfiPools : 'https://api.ston.fi/v1/pools',
    stonfiAssets: 'https://api.ston.fi/v1/assets',
    dedustPools : 'https://api.dedust.io/v2/pools',
  }),

  // Rate limit (token bucket inside tonClient.js).
  tonHttpRps            : floatEnv('TON_HTTP_RPS', 1),

  // Poll cadences (ms).
  stonfiPollMs          : intEnv('TON_STONFI_POLL_MS', 90_000),
  dedustPollMs          : intEnv('TON_DEDUST_POLL_MS', 90_000),

  // Thresholds (defaults match PDF spec — overridable via env).
  thresholds: Object.freeze({
    maxAgeMinutes        : intEnv('TON_MAX_AGE_MINUTES', 15),
    minLiquidityUsd      : floatEnv('TON_MIN_LIQUIDITY_USD', 5_000),
    minVolume5mUsd       : floatEnv('TON_MIN_VOLUME_5M_USD', 500),
    minTxns5m            : intEnv('TON_MIN_TXNS_5M', 8),
    minCreatorAgeDays    : intEnv('TON_MIN_CREATOR_AGE_DAYS', 7),
    maxTop5HoldersPct    : floatEnv('TON_MAX_TOP5_HOLDERS_PCT', 40),
    devWalletFlagPct     : floatEnv('TON_DEV_WALLET_FLAG_PCT', 25),
    minScoreForAlpha     : intEnv('TON_MIN_SCORE_FOR_ALPHA', 75),
  }),

  // Cross-chain master feed
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // Cooldown for the seen.json (default 24h).
  cooldownHours         : intEnv('TON_COOLDOWN_HOURS', 24),

  // Known TON asset addresses (used for liquidity-side detection).
  // TON Jetton "pTON" (wrapped TON) address pattern: addresses ending in 0xM9c on
  // STON.fi pools represent native TON / pTON. The canonical USDT Jetton master:
  knownAssets: Object.freeze({
    // STON.fi v1 uses this pTON-like sentinel as the TON side in pools.
    pTONSentinel : 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
    USDT_MASTER  : 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
  }),

  // STON.fi routers (well-known public addresses). We don't need to call them —
  // we just identify pools whose router_address matches so we can attribute the
  // pool to STON.fi v1 vs v2 in alerts.
  stonfiRouters: Object.freeze({
    v1: 'EQB3ncyBUTjZUA5EnFKR5_EnOMI9V1tTEAAPaiU71gc4TiUt',
    v2: 'EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3',
  }),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // Scoring tiers (passed to shared/scoring.calculateScore).
  // PDF specifies $5K liquidity floor — the ladder is shifted down accordingly.
  tonTiers: Object.freeze({
    liquidityLadder: [5_000, 10_000, 25_000, 50_000, 100_000],
    topNHolders    : 5,
    holderRules    : {
      excellentMax: 0.20,  // <=20% of supply held by top-5 → full credit
      goodMax     : 0.30,  // <=30% → 10 / 15
      okMax       : 0.40,  // <=40% (the hard gate) → 5 / 15
      countTiers  : [50, 200, 1000],
    },
  }),
});

module.exports = config;
