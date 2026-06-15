'use strict';

/**
 * config.js — Base scanner configuration.
 *
 * Loads .env, validates required secrets, applies threshold defaults that
 * match the project's research PDF for the Base chain (8453), and exposes a
 * frozen config object. Throws on first call if any required env var is
 * missing — the process is meant to crash early in that case, not start
 * silently broken.
 */

require('dotenv').config();

const path = require('path');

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
  // Identity
  chain        : 'base',
  chainId      : 8453,

  // Secrets
  telegramBotToken      : requireEnv('TELEGRAM_BOT_TOKEN'),
  baseChatId            : requireEnv('BASE_CHAT_ID'),
  highConvictionChatId  : requireEnv('HIGH_CONVICTION_CHAT_ID'),
  alchemyApiKey         : requireEnv('ALCHEMY_API_KEY'),
  ankrApiKey            : process.env.ANKR_API_KEY || '',

  // Runtime
  dryRun                : boolEnv('DRY_RUN', false),
  logLevel              : process.env.LOG_LEVEL || 'info',

  // Alchemy CU budget (per-second) for THIS process's governor. Base and BSC
  // share one Alchemy key whose free cap is 500 CU/s PER KEY (not per process).
  // Two independent 480 CU/s governors sum to 960 CU/s → sustained 429s. We
  // split the key 240/240 so the combined draw stays under 500. Override via
  // BASE_CU_BUDGET_PER_SEC if the scanners run on separate keys.
  cuBudgetPerSec        : intEnv('BASE_CU_BUDGET_PER_SEC', 240),

  // Thresholds (PDF defaults for Base)
  thresholds: Object.freeze({
    minLiquidityUsd     : floatEnv('BASE_MIN_LIQUIDITY_USD', 8000),
    minVolume5mUsd      : floatEnv('BASE_MIN_VOLUME_5M_USD', 750),
    minTxns5m           : intEnv('BASE_MIN_TXNS_5M', 12),
    // 30-min min-age floor (mirrors BSC + Solana scanner). Defers + re-
    // evaluates pools younger than this so we never alert on 1-min-old
    // "Bimpson"-class trash. maxAge bumped to 120 to give the floor room.
    minAgeMinutes       : intEnv('BASE_MIN_AGE_MINUTES', 30),
    maxAgeMinutes       : intEnv('BASE_MAX_AGE_MINUTES', 120),
    maxTop5HoldersPct   : floatEnv('BASE_MAX_TOP5_HOLDERS_PCT', 40),
    // Hard floor at 0 (every brand-new pool has a fresh deployer at t=0).
    // 3-day floor was killing >90% of pools in the 12h sample. Pipeline
    // adds a soft `deployer-fresh Nd` flag when ageDays<7 for context.
    minDeployerAgeDays  : intEnv('BASE_MIN_DEPLOYER_AGE_DAYS', 0),
  }),

  // Pipeline timing
  // Buffer between liquidity-detection and enrichment. DEX Screener lags
  // on-chain by 30-120s; we wait this long before the first enrichment call.
  // Was hardcoded to 30_000 in pipeline.js, now configurable.
  indexerLagMs          : intEnv('BASE_INDEXER_LAG_MS', 90_000),
  // If first enrichment misses, retry up to enrichRetryAttempts times with
  // this delay between attempts. DexScreener indexing of brand-new Base
  // pools is sparse — first sample (8h, 209 enrich-miss rejects) showed 60s
  // is too short to catch index lag. Bumped to 120s + 2 retries (total 3
  // enrichment calls: initial @ indexerLagMs, +120s, +240s).
  enrichRetryMs         : intEnv('BASE_ENRICH_RETRY_MS', 120_000),
  enrichRetryAttempts   : intEnv('BASE_ENRICH_RETRY_ATTEMPTS', 2),
  // Legacy alias — some older code paths may still reference this.
  evaluationDelayMs     : intEnv('BASE_EVALUATION_DELAY_MS', 90_000),
  cooldownHours         : intEnv('BASE_COOLDOWN_HOURS', 24),

  // High-conviction master feed
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // File paths
  paths: Object.freeze({
    seenJson   : path.join(ROOT, 'data', 'seen.json'),
    heartbeat  : path.join(ROOT, '.heartbeat'),
  }),

  // Quote-token allow-list (lowercased)
  quoteTokens: Object.freeze({
    WETH: '0x4200000000000000000000000000000000000006',
    USDC: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  }),

  // Aerodrome + Uniswap factories on Base (lowercased)
  factories: Object.freeze({
    aerodromeV2          : '0x420dd381b31aef6683db6b902084cb0ffece40da',
    aerodromeSlipstream  : '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a',
    uniswapV3            : '0x33128a8fc17869897dce68ed026d694621f6fdfd',
  }),

  // Scoring tiers — passed straight to shared/scoring.js calculateScore().
  // Shape matches DEFAULT_TIERS in scoring.js; only the ladder and topN are
  // overridden so Base's $8K minimum gets full credit at higher tiers.
  tiers: Object.freeze({
    liquidityLadder: [8_000, 20_000, 50_000, 150_000, 500_000],
    topNHolders    : 5,
  }),
});

module.exports = config;
