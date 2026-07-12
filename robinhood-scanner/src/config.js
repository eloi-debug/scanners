'use strict';

/**
 * config.js — Robinhood Chain scanner configuration.
 *
 * Chain: Robinhood Chain (EVM, Arbitrum Orbit L2)
 * Chain ID: 4663
 * Primary DEX: Uniswap v2 + v3
 * Native wrapped token: WETH  0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73
 * Native stable: USDG          0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
 */

require('dotenv').config();
const path = require('path');

// ─── Helpers ────────────────────────────────────────────────────────────────

function requireEnv(name) {
  const v = process.env[name];
  if (v == null || v === '') throw new Error(`[config] missing required env var: ${name}`);
  return v;
}

function intEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`[config] env var ${name} is not an integer: "${v}"`);
  return n;
}

function floatEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) throw new Error(`[config] env var ${name} is not a number: "${v}"`);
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
  chain   : 'robinhood',
  chainId : 4663,

  // Secrets
  telegramBotToken     : requireEnv('TELEGRAM_BOT_TOKEN'),
  robinhoodChatId      : requireEnv('ROBINHOOD_CHAT_ID'),
  highConvictionChatId : requireEnv('HIGH_CONVICTION_CHAT_ID'),
  alchemyApiKey        : requireEnv('ALCHEMY_API_KEY'),

  // Runtime
  dryRun   : boolEnv('DRY_RUN', false),
  logLevel : process.env.LOG_LEVEL || 'info',

  // Alchemy CU budget per second for this process's governor.
  // Raised 240 -> 400 for this chain's throughput (~325 new pools/hour); reduces
  // 429/timeout pressure. Env ROBINHOOD_CU_BUDGET_PER_SEC still overrides.
  cuBudgetPerSec : intEnv('ROBINHOOD_CU_BUDGET_PER_SEC', 400),

  // Thresholds
  thresholds: Object.freeze({
    minLiquidityUsd    : floatEnv('ROBINHOOD_MIN_LIQUIDITY_USD',  8000),
    minVolume5mUsd     : floatEnv('ROBINHOOD_MIN_VOLUME_5M_USD',  750),
    minTxns5m          : intEnv('ROBINHOOD_MIN_TXNS_5M',          12),
    minAgeMinutes      : intEnv('ROBINHOOD_MIN_AGE_MINUTES',       30),
    maxAgeMinutes      : intEnv('ROBINHOOD_MAX_AGE_MINUTES',       120),
    maxTop5HoldersPct  : floatEnv('ROBINHOOD_MAX_TOP5_HOLDERS_PCT', 40),
    minDeployerAgeDays : intEnv('ROBINHOOD_MIN_DEPLOYER_AGE_DAYS', 0),
  }),

  // Pipeline timing
  indexerLagMs        : intEnv('ROBINHOOD_INDEXER_LAG_MS',        90_000),
  enrichRetryMs       : intEnv('ROBINHOOD_ENRICH_RETRY_MS',       120_000),
  enrichRetryAttempts : intEnv('ROBINHOOD_ENRICH_RETRY_ATTEMPTS', 2),
  evaluationDelayMs   : intEnv('ROBINHOOD_EVALUATION_DELAY_MS',   90_000),
  cooldownHours       : intEnv('ROBINHOOD_COOLDOWN_HOURS',        24),

  // High-conviction master feed
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // Quote-token allow-list (lowercased)
  // WETH  — wrapped native ETH on Robinhood Chain
  // USDG  — Robinhood's canonical USD stablecoin on-chain
  quoteTokens: Object.freeze({
    WETH : '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
    USDG : '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  }),

  // Uniswap v2 + v3 factory addresses on Robinhood Chain
  // Sources: https://developers.uniswap.org/docs/protocols/v2/deployments
  //          https://developers.uniswap.org/docs/protocols/v3/deployments/v3-robinhood-chain-deployments
  factories: Object.freeze({
    uniswapV2 : '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f',
    uniswapV3 : '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
  }),

  // Scoring tiers
  tiers: Object.freeze({
    liquidityLadder : [8_000, 20_000, 50_000, 150_000, 500_000],
    topNHolders     : 5,
  }),
});

module.exports = config;
