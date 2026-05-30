'use strict';

/**
 * config.js — Hyperliquid scanner configuration.
 *
 * Loads .env, validates required secrets, and exposes a frozen config object.
 * Throws on first call if any required env var is missing — the process is
 * meant to crash early in that case, not start silently broken.
 *
 * Two surfaces:
 *   - HyperCore (HIP-1 spot)  — token universe via HTTP /info {type:spotMeta}
 *                                + WebSocket allMids / trades / l2Book
 *   - HyperEVM  (chainId 999) — Alchemy WS log subscriptions for 5 factories
 *
 * The CU governor in shared/rpc.js is enforced at the 480 CU/s ceiling per
 * the project's free-tier budget. All Alchemy traffic on this scanner uses
 * `chain: 'hyperliquid'` so the per-chain singleton applies uniformly.
 */

const path = require('path');
// Load scanner-local .env at ~/scanners/hyperliquid-scanner/.env regardless of CWD.
// Matches base/bsc convention (each scanner has its own .env).
// dotenv silently ignores missing file; process.env (set by systemd EnvironmentFile) still wins.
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
  // Identity
  chain          : 'hyperliquid',
  chainId        : 999,             // HyperEVM mainnet
  cuBudgetPerSec : 480,

  // Secrets
  telegramBotToken      : requireEnv('TELEGRAM_BOT_TOKEN'),
  alchemyApiKey         : requireEnv('HYPERLIQUID_ALCHEMY_API_KEY'),
  alphaChatId           : requireEnv('HYPERLIQUID_ALPHA_CHAT_ID'),
  evmChatId             : requireEnv('HYPERLIQUID_EVM_CHAT_ID'),
  highConvictionChatId  : requireEnv('HIGH_CONVICTION_CHAT_ID'),

  // Runtime
  dryRun                : boolEnv('DRY_RUN', false),
  logLevel              : process.env.LOG_LEVEL || 'info',

  // Endpoints
  hyperCore: Object.freeze({
    httpInfoUrl  : 'https://api.hyperliquid.xyz/info',
    wsUrl        : 'wss://api.hyperliquid.xyz/ws',
    pollIntervalMs: intEnv('HL_SPOT_META_POLL_MS', 60_000),
  }),
  hyperEvm: Object.freeze({
    httpUrl      : `https://hyperliquid-mainnet.g.alchemy.com/v2/${requireEnv('HYPERLIQUID_ALCHEMY_API_KEY')}`,
    wsUrl        : `wss://hyperliquid-mainnet.g.alchemy.com/v2/${requireEnv('HYPERLIQUID_ALCHEMY_API_KEY')}`,
  }),

  // HyperCore thresholds (HIP-1 spot — high-signal surface; auction pre-vets entry).
  hyperCoreThresholds: Object.freeze({
    minOrderBookDepthUsd : floatEnv('HL_MIN_ORDER_BOOK_DEPTH_USD', 5_000),
    minVolume5mUsd       : floatEnv('HL_MIN_VOLUME_5M_USD', 500),
    minVolume24hUsd      : floatEnv('HL_MIN_VOLUME_24H_USD', 50_000),
    minTxns5m            : intEnv('HL_MIN_TXNS_5M', 8),
    maxAgeMinutes        : intEnv('HL_MAX_AGE_MINUTES', 60),
    maxTop3HoldersPct    : floatEnv('HL_MAX_TOP3_HOLDERS_PCT', 60),
    minScoreForAlpha     : intEnv('HL_MIN_SCORE_FOR_ALPHA', 75),
  }),

  // HyperEVM thresholds (firehose — looser).
  hyperEvmThresholds: Object.freeze({
    minLiquidityUsd    : floatEnv('HEVM_MIN_LIQUIDITY_USD', 3_000),
    minVolume5mUsd     : floatEnv('HEVM_MIN_VOLUME_5M_USD', 500),
    minTxns5m          : intEnv('HEVM_MIN_TXNS_5M', 10),
    maxAgeMinutes      : intEnv('HEVM_MAX_AGE_MINUTES', 60),
    maxTop5HoldersPct  : floatEnv('HEVM_MAX_TOP5_HOLDERS_PCT', 40),
    minDeployerAgeDays : intEnv('HEVM_MIN_DEPLOYER_AGE_DAYS', 0),
    minScoreForAlpha   : intEnv('HEVM_MIN_SCORE_FOR_ALPHA', 75),
  }),

  // Pipeline / watcher timing (HyperEVM only — HyperCore is event-driven).
  indexerLagMs        : intEnv('HEVM_INDEXER_LAG_MS', 60_000),
  enrichRetryMs       : intEnv('HEVM_ENRICH_RETRY_MS', 120_000),
  enrichRetryAttempts : intEnv('HEVM_ENRICH_RETRY_ATTEMPTS', 2),
  watcher: Object.freeze({
    watchWindowMs   : intEnv('HEVM_WATCH_WINDOW_MS',   5 * 60_000),
    watchIntervalMs : intEnv('HEVM_WATCH_INTERVAL_MS', 30_000),
    timeoutMs       : intEnv('HEVM_WATCH_TIMEOUT_MS',  8_000),
  }),
  cooldownHours       : intEnv('HL_COOLDOWN_HOURS', 24),

  // High-conviction master feed
  highConvictionThreshold: intEnv('HIGH_CONVICTION_THRESHOLD', 80),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // HyperEVM tokens — verified on-chain. Quote-token allow-list (lowercased).
  quoteTokens: Object.freeze({
    WHYPE : '0x5555555555555555555555555555555555555555',
    USDC  : '0xb88339cb7199b77e23db6e890353e22632ba630f',
    USDT0 : '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb',
  }),
  quoteDecimals: Object.freeze({
    '0x5555555555555555555555555555555555555555': 18, // WHYPE
    '0xb88339cb7199b77e23db6e890353e22632ba630f': 6,  // USDC
    '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb': 6,  // USDT0
  }),

  // 5 HyperEVM factories (lowercased) — verified live against
  // @hyperswap-labs/addresses (chainId 999 = HYPEREVM) on 2026-05-30.
  //
  // hyperswap-v2 was previously set to 0x4df0...b79e which is the AREON
  // chain factory address (Hyperswap's docs documented the Areon deployment
  // in the same table). On HyperEVM mainnet that address has zero code.
  // Correct mainnet V2 factory: 0x7244...1C48 (allPairsLength=3059 verified).
  factories: Object.freeze({
    hyperswapV2 : '0x724412c00059bf7d6ee7d4a1d0d5cd4de3ea1c48',
    hyperswapV3 : '0xb1c0fa0b789320044a6f623cfe5ebda9562602e3',
    hybraV2     : '0x9c7397c9c5ecc400992843408d3a283fe9108009',
    hybraV3     : '0x2dc0ec0f0db8baf250ecccf268d7dfbf59346e5e',
    kittenSwap  : '0x5f95e92c338e6453111fc55ee66d4aafcce661a7',
  }),

  // HyperSwap V2 router used for the honeypot eth_call sell simulation.
  // Real HyperEVM V2_ROUTER_ADDRESS from @hyperswap-labs/addresses.
  // (Previous value 0xda0f...39bF9 was the Areon router; empty on HyperEVM.)
  hyperswapV2Router : '0xb4a9c4e6ea8e2191d2fa5b380452a634fb21240a',

  // Scoring tiers — chain-specific overrides for shared/scoring.js.
  // HyperEVM uses the $3K floor (looser than Base $8K, BSC $10K) so the
  // liquidity ladder is shifted down accordingly.
  evmTiers: Object.freeze({
    liquidityLadder: [3_000, 10_000, 30_000, 100_000, 300_000],
    topNHolders    : 5,
  }),
  // HyperCore uses orderBookDepthUsd as its "liquidity" axis (no AMM).
  // Ladder reflects the $5K depth floor.
  coreTiers: Object.freeze({
    liquidityLadder: [5_000, 15_000, 50_000, 150_000, 500_000],
    topNHolders    : 3,
    holderRules    : {
      excellentMax: 0.35,
      goodMax     : 0.50,
      okMax       : 0.65,
      countTiers  : [50, 200, 1000],
    },
  }),
});

module.exports = config;
