'use strict';

/**
 * config.js — BSC scanner configuration.
 *
 * PDF thresholds for BSC (chainId 56):
 *   - age ≤30m
 *   - liquidity ≥$10k
 *   - 5m volume ≥$1k, 5m tx ≥15
 *   - LP-lock ≥80% (locked + burned, via GoPlus is_locked flag — see pipeline.js)
 *   - sell_tax ≤5%
 *   - top10 holders <50%
 *   - quote token must be WBNB/USDT/BUSD
 *   - deployer wallet age ≥30 days
 */

require('dotenv').config();

const path = require('path');

function requireEnv(name) {
  const v = process.env[name];
  if (v == null || v === '') throw new Error(`[config] missing required env var: ${name}`);
  return v;
}
function intEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`[config] ${name} not int: "${v}"`);
  return n;
}
function floatEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) throw new Error(`[config] ${name} not number: "${v}"`);
  return n;
}
function boolEnv(name, def) {
  const v = process.env[name];
  if (v == null || v === '') return def;
  return v === '1' || v.toLowerCase() === 'true';
}

const ROOT = path.resolve(__dirname, '..');

const config = Object.freeze({
  // Identity
  chain   : 'bsc',
  chainId : 56,

  // Secrets
  telegramBotToken      : requireEnv('TELEGRAM_BOT_TOKEN'),
  bscChatId             : requireEnv('BSC_CHAT_ID'),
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
  // BSC_CU_BUDGET_PER_SEC if the scanners run on separate keys.
  cuBudgetPerSec        : intEnv('BSC_CU_BUDGET_PER_SEC', 240),

  // Thresholds (PDF defaults for BSC)
  thresholds: Object.freeze({
    minLiquidityUsd     : floatEnv('BSC_MIN_LIQUIDITY_USD',      3_000),
    minVolume5mUsd      : floatEnv('BSC_MIN_VOLUME_5M_USD',      1_000),
    minTxns5m           : intEnv  ('BSC_MIN_TXNS_5M',               15),
    // 2026-05-28: added min age floor at 30m (was: only max). The 0-min floor
    // was letting rug-bait through in the 3-min window. Matches the Solana
    // scanner's behaviour — give the launch time to settle before alerting.
    minAgeMinutes       : intEnv  ('BSC_MIN_AGE_MINUTES',           30),
    maxAgeMinutes       : intEnv  ('BSC_MAX_AGE_MINUTES',           90),
    maxTop10HoldersPct  : floatEnv('BSC_MAX_TOP10_HOLDERS_PCT',     50),
    maxSellTaxPct       : floatEnv('BSC_MAX_SELL_TAX_PCT',           5),
    // 2026-05-28: keep hard floor at 30 (already in place), but pipeline now
    // also HARD rejects when GoPlus returns no LP data at all (was: soft flag).
    // That `lp-unknown` path was the dominant leak in the 28-05 rug flood.
    minLpLockedPct      : floatEnv('BSC_MIN_LP_LOCKED_PCT',         30),
    // 2026-05-28: 0 → 3 revert. The 3→0 relaxation on 2026-05-27 invited every
    // fresh-wallet rug deployer. Restoring the 3-day floor; <7d still flagged.
    minDeployerAgeDays  : intEnv  ('BSC_MIN_DEPLOYER_AGE_DAYS',      3),
  }),

  // Pipeline timing — buffer for DEX Screener indexer after liquidity arrives.
  // BSC funnel diagnosis (2026-05-21, 12h sample, 421 funded pools): 82% of
  // funded pools were not indexed by DEX Screener within 30s. Bumped to 90s.
  indexerLagMs          : intEnv('BSC_INDEXER_LAG_MS', 90_000),
  // If first enrichment still misses, retry up to enrichRetryAttempts times
  // with this delay between attempts. PancakeSwap floods DexScreener with
  // many new pools per minute; some take >60s to be indexed.
  enrichRetryMs         : intEnv('BSC_ENRICH_RETRY_MS', 120_000),
  enrichRetryAttempts   : intEnv('BSC_ENRICH_RETRY_ATTEMPTS', 2),
  // If GoPlus indexed the token but lp_holders[] is missing, refetch once
  // after this delay so we can still apply the LP-lock gate.
  goplusLpRetryMs       : intEnv('BSC_GOPLUS_LP_RETRY_MS', 60_000),
  cooldownHours         : intEnv('BSC_COOLDOWN_HOURS', 24),

  // Liquidity watcher
  watcher: Object.freeze({
    watchWindowMs   : intEnv('BSC_WATCH_WINDOW_MS',   5 * 60_000),  // 5 min
    watchIntervalMs : intEnv('BSC_WATCH_INTERVAL_MS',     30_000),  // 30 s
    timeoutMs       : intEnv('BSC_WATCH_TIMEOUT_MS',      10_000),  // 10 s per RPC
  }),

  // High-conviction master feed
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // Quote-token allow-list on BSC (lowercased)
  // WBNB / USDT / BUSD per PDF
  quoteTokens: Object.freeze({
    WBNB : '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    USDT : '0x55d398326f99059ff775485246999027b3197955',
    BUSD : '0xe9e7cea3dedca5984780bafc599bd69add087d56',
  }),

  // PancakeSwap factories (lowercased)
  factories: Object.freeze({
    pancakeV2 : '0xca143ce32fe78f1f7019d7d551a6402fc5350c73',
    pancakeV3 : '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
  }),

  // Scoring tiers — Base used $8k as floor; BSC uses $10k.
  tiers: Object.freeze({
    liquidityLadder: [10_000, 25_000, 75_000, 200_000, 750_000],
    topNHolders    : 10,
  }),
});

module.exports = config;
