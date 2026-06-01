'use strict';

/**
 * config.js — Ethereum mainnet scanner configuration.
 *
 * Loads .env (from the scanner root), validates required secrets, applies the
 * thresholds specified in the project brief for Ethereum mainnet (chainId 1),
 * and exposes a frozen config object. Throws on first require if any required
 * env var is missing — the process is meant to crash early in that case, not
 * start silently broken.
 *
 * ETH-specific: Alchemy free tier caps eth_getLogs at MAX_BLOCK_RANGE (10)
 * blocks per request on mainnet, so the listener polls every POLL_INTERVAL_MS
 * and reads logs in ≤10-block chunks (see listener.js).
 */

const path = require('path');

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

const alchemyApiKey  = requireEnv('ETH_ALCHEMY_API_KEY');
const moralisApiKey   = process.env.MORALIS_API_KEY || '';
if (!moralisApiKey) {
  // Logged once at startup — fetchHolderStats will return all nulls gracefully.
  // eslint-disable-next-line no-console
  console.warn('[config] MORALIS_API_KEY not set — holders data will be N/A');
}

const config = Object.freeze({
  // Identity
  chain   : 'ethereum',
  chainId : 1,

  // Secrets
  telegramBotToken     : requireEnv('TELEGRAM_BOT_TOKEN'),
  alchemyApiKey,
  moralisApiKey,
  alphaChatId          : requireEnv('ETH_ALPHA_CHAT_ID'),
  firehoseChatId       : requireEnv('ETH_FIREHOSE_CHAT_ID'),
  highConvictionChatId : process.env.HIGH_CONVICTION_CHAT_ID || '',

  // Runtime
  dryRun   : boolEnv('DRY_RUN', false),
  logLevel : process.env.LOG_LEVEL || 'info',

  // Endpoints
  rpcUrl : `https://eth-mainnet.g.alchemy.com/v2/${alchemyApiKey}`,
  wssUrl : `wss://eth-mainnet.g.alchemy.com/v2/${alchemyApiKey}`,

  // Thresholds (brief — exact, do not change)
  thresholds: Object.freeze({
    minLiquidityUsd    : floatEnv('MIN_LIQUIDITY_USD',      8000),
    // Min-age floor (mirrors BSC/Base/Solana defer pattern). Pools younger
    // than this are deferred and re-evaluated past the floor. Kills the
    // Lobstar-class 13s-old / $0-vol / 1-holder garbage that was leaking
    // into ALPHA when only liq+age+top10 were checked.
    minAgeMinutes      : intEnv  ('ETH_MIN_AGE_MINUTES',      30),
    maxAgeMinutes      : intEnv  ('MAX_TOKEN_AGE_MINUTES',   120),
    maxTop5HolderPct   : floatEnv('MAX_TOP5_HOLDER_PCT',      40),
    maxTop10HolderPct  : floatEnv('MAX_TOP10_HOLDER_PCT',     50),
    maxDevSharePct     : floatEnv('MAX_DEV_SHARE_PCT',        10),
    // Liquidity-without-activity is the Lobstar tell. Require a minimum
    // 1h DexScreener volume + txn count + holders before promoting to ALPHA.
    minVolumeH1Usd     : floatEnv('ETH_MIN_VOLUME_H1_USD',   500),
    minTxnsH1          : intEnv  ('ETH_MIN_TXNS_H1',           5),
    minHolders         : intEnv  ('ETH_MIN_HOLDERS',          10),
  }),

  // Polling / chunking (ETH-specific — Alchemy free tier caps eth_getLogs
  // at 10 blocks per request on mainnet).
  poll: Object.freeze({
    intervalMs      : intEnv('POLL_INTERVAL_MS', 30_000),
    maxBlockRange   : intEnv('MAX_BLOCK_RANGE',      10),
    maxCatchupChunks: intEnv('MAX_CATCHUP_CHUNKS',   30),
    chunkDelayMs    : intEnv('CHUNK_DELAY_MS',      200),
  }),

  // ETH price fallback for WETH-quoted liquidity valuation (USDC/USDT = 1:1).
  ethPriceUsd : floatEnv('ETH_PRICE_USD', 3000),

  // DexScreener enrichment + retry queue.
  dexscreener: Object.freeze({
    retryIntervalMs : intEnv('DEXSCREENER_RETRY_INTERVAL_MS', 30_000),
    maxAttempts     : intEnv('DEXSCREENER_MAX_ATTEMPTS',          10),
    queueMaxSize    : intEnv('DEXSCREENER_QUEUE_MAX_SIZE',       500),
    tickIntervalMs  : intEnv('DEXSCREENER_TICK_INTERVAL_MS',    5000),
  }),

  // Moralis holder stats enrichment.
  moralisHoldersCacheMs : intEnv('MORALIS_HOLDERS_CACHE_MS', 300_000),
  moralisMinIntervalMs  : intEnv('MORALIS_MIN_INTERVAL_MS',     200),

  // Cooldown for the seen-dedupe prune (hours).
  cooldownHours : intEnv('COOLDOWN_HOURS', 24),

  // File paths
  paths: Object.freeze({
    seenJson  : path.join(ROOT, 'data', 'seen.json'),
    heartbeat : path.join(ROOT, '.heartbeat'),
  }),

  // Quote-token allow-list on Ethereum (lowercased). A pair is "of interest"
  // only if exactly ONE side is a known quote token.
  quoteTokens: Object.freeze({
    WETH : '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    USDC : '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    USDT : '0xdac17f958d2ee523a2206206994597c13d831ec7',
  }),

  // Quote-token decimals (lowercased address → decimals).
  quoteDecimals: Object.freeze({
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 18, // WETH
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 6,  // USDC
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 6,  // USDT
  }),

  // Uniswap factories on Ethereum mainnet (lowercased, verified live).
  factories: Object.freeze({
    uniswapV2 : '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f',
    uniswapV3 : '0x1f98431c8ad98523631ae4a59f267346ea31f984',
  }),

  // Uniswap V2 router (used for honeypot simulation via eth_call getAmountsOut).
  router: Object.freeze({
    uniswapV2 : '0x7a250d5630b4cf539739df2c5dacb4c659f2488d',
  }),

  // Event topic0 signatures (brief).
  topics: Object.freeze({
    pairCreated : '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9',
    poolCreated : '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118',
  }),
});

module.exports = config;
