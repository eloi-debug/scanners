'use strict';

/**
 * pipeline.js — Ethereum candidate lifecycle (enrich-then-fire, dual-channel).
 *
 * NEW FLOW (rev: fix firehose firing before enrichment)
 * ─────────────────────────────────────────────────────
 *   listener detects pair
 *      ↓ quote-token allow-list + dedupe
 *   on-chain enricher (reserves/slot0, age, top5, dev share, totalSupply,
 *                      decimals, symbol/name)
 *      ↓
 *   DexScreener fetch ── miss/empty? ──→ retry queue (30s × 10 = 5 min)
 *      ↓ hit                                └── still empty after 5 min? drop silently
 *      ↓
 *   Moralis holder stats (cached 5 min/token)
 *      ↓
 *   build full alert payload
 *      ↓
 *   FIREHOSE alert (ALWAYS, with full data)
 *      ↓
 *   threshold check (liq ≥ MIN_LIQUIDITY_USD AND age ≤ MAX_TOKEN_AGE_MINUTES
 *                    AND effectiveTopPct < MAX_TOP10_HOLDER_PCT)
 *      ↓ pass
 *   ALPHA alert
 *
 * effectiveTopPct: prefers top10HolderPct from Moralis (real data) over the
 * on-chain top5HolderPct proxy. maxTop10HolderPct default = 50 (covers more
 * wallets than top5 so a slightly looser threshold is correct).
 *
 * Mirrors base-scanner: the firehose fires AFTER enrichment, so every alert
 * carries full liquidity / volume / MC / price / holders / top10 / dev / age /
 * txn data — no more `Liq: N/A` or `unenriched` flag spam.
 *
 * The DexScreener retry queue (src/dexscreenerQueue.js) handles pairs that
 * aren't indexed yet: the enrichment continuation is re-driven via onDexHit()
 * once the pair appears. After max attempts the pair is dropped silently.
 */

const { createLogger }     = require('./lib/logger');
const { sendAlert, computeFlags } = require('./lib/telegram');
const { enrichPair }       = require('./enricher');
const { fetchPair }        = require('./lib/dexscreener');
const { DexscreenerQueue } = require('./dexscreenerQueue');
const moralis              = require('./lib/moralis');

class Pipeline {
  constructor({ config, storage }) {
    this.config    = config;
    this.storage   = storage;
    this.log       = createLogger('pipeline');

    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());

    // DexScreener retry queue — continuation re-drives onDexHit().
    this.dexQueue = new DexscreenerQueue({
      retryIntervalMs: config.dexscreener.retryIntervalMs,
      maxAttempts    : config.dexscreener.maxAttempts,
      maxSize        : config.dexscreener.queueMaxSize,
      tickIntervalMs : config.dexscreener.tickIntervalMs,
      fetchPair      : (pairAddress) => fetchPair(pairAddress),
      onHit          : (payload, dexData) => this._continueAfterDex(payload, dexData),
    });

    // Stats (read by heartbeat).
    this.enrichedCount = 0;
    this.alertCount    = 0;   // alpha alerts
    this.firehoseCount = 0;
  }

  start() { this.dexQueue.start(); }
  stop()  { this.dexQueue.stop(); }

  // ─── Stage 1: detection → quote filter + dedupe ─────────────────────────────
  async onPool(evt) {
    const { token0, token1, pool, variant, fee, txHash, blockNumber, detectedAt } = evt;

    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();
    if (!t0 || !t1 || !p) return;

    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    // Exactly one side must be a known quote token.
    if (t0IsQuote === t1IsQuote) {
      this.log.debug('skip: not exactly one quote token', { variant, pool: p });
      return;
    }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;

    const seenKey = `${p}:${tokenAddress}`;
    if (this.storage.hasSeen(seenKey)) {
      this.log.debug('already seen', { seenKey });
      return;
    }
    this.storage.markSeen(seenKey);

    const payload = {
      pool: p, tokenAddress, quoteAddress, token0: t0, token1: t1,
      variant, fee, txHash, blockNumber, detectedAt, seenKey,
    };

    try {
      await this._enrichAndRoute(payload);
    } catch (err) {
      this.log.error('enrich/route failed', { pool: p, tokenAddress, error: err.message });
    }
  }

  // ─── Stage 2: on-chain enrich → DexScreener (queue on miss) ─────────────────
  async _enrichAndRoute(payload) {
    const enr = await enrichPair({
      cfg          : this.config,
      url          : this.config.rpcUrl,
      chain        : this.config.chain,
      pool         : payload.pool,
      tokenAddress : payload.tokenAddress,
      quoteAddress : payload.quoteAddress,
      token0       : payload.token0,
      token1       : payload.token1,
      variant      : payload.variant,
      blockNumber  : payload.blockNumber,
      txHash       : payload.txHash,
    });
    this.enrichedCount += 1;

    if (!enr.ok) {
      // Token metadata couldn't be read on-chain — nothing meaningful to alert.
      this.log.info('enrich miss (on-chain)', { pool: payload.pool, reason: enr.reason });
      return;
    }

    // Carry the on-chain enrichment forward on the payload so the DexScreener
    // retry continuation has it without re-enriching.
    payload.enr = enr;

    const dex = await fetchPair(payload.pool);
    if (!dex.ok) {
      if (dex.reason === 'empty') {
        const queued = this.dexQueue.enqueue(payload);
        this.log.info('dexscreener miss → queued for retry', {
          pool: payload.pool, symbol: enr.symbol, queued, depth: this.dexQueue.queueDepth,
        });
      } else {
        // Transient HTTP/network error — also queue (it'll resolve or drop).
        this.dexQueue.enqueue(payload);
        this.log.debug('dexscreener error → queued for retry', {
          pool: payload.pool, error: dex.reason,
        });
      }
      return;
    }

    await this._continueAfterDex(payload, dex.data);
  }

  // ─── Stage 3: Moralis holders → build payload → firehose → alpha ─────────────
  async _continueAfterDex(payload, dexData) {
    const enr = payload.enr;
    if (!enr) {
      this.log.warn('continuation missing on-chain enrichment', { pool: payload.pool });
      return;
    }

    // Moralis holder stats (cached 5 min/token; all fields null → shown as N/A).
    let holderStats = null;
    try {
      holderStats = await moralis.fetchHolderStats(enr.tokenAddress);
    } catch (err) {
      this.log.debug('moralis holder stats failed', { token: enr.tokenAddress, error: err.message });
    }

    const full = this._buildPayload(enr, dexData, holderStats);

    // Compute display flags from the merged data.
    full.flags = computeFlags(full, this.config.thresholds);

    // Unified riskScore (0-100). The digest recorder normalises through the
    // unified branch when typeof riskScore === 'number' (without this it
    // falls into the solscanner shape and stores chain='solana').
    // shared/scoring.js was built for a 5-min vol sample; ETH only has h1,
    // so divide by 12 as a reasonable proxy.
    const scoring = calculateScore({
      liquidityUsd: full.liquidityUsd,
      volume5mUsd : Number.isFinite(full.volumeH1) ? full.volumeH1 / 12 : 0,
      deployer    : undefined, // ETH path doesn't analyse deployer (neutral 12/25)
      holders     : {
        count    : full.holders,
        topNShare: full.top10HolderPct != null ? full.top10HolderPct / 100 : null,
      },
    });
    full.riskScore = scoring.riskScore;
    full.subScores = scoring.subScores;
    full.reasons   = scoring.reasons;

    // FIREHOSE — ALWAYS, with full data.
    full.tier  = 'firehose';
    full.chain = 'ethereum';
    this.firehoseCount += 1;
    recordAlert(full); // digest record — firehose tier
    await sendAlert(this.config.firehoseChatId, full, { botToken: this.config.telegramBotToken });
    this.log.info('FIREHOSE dispatched', {
      symbol: full.symbol, liq: full.liquidityUsd, age: full.ageSeconds, pool: full.pairAddress,
    });

    // ─── Alpha promotion (defer-and-recheck if under min-age floor) ────────
    this._evaluateAlpha(payload, full);
  }

  /**
   * Alpha-tier gate. Separated from _continueAfterDex so deferred re-checks
   * (when a pool is still under the min-age floor) don't re-fire FIREHOSE.
   */
  async _evaluateAlpha(payload, full) {
    const t = this.config.thresholds;

    // 1. Min-age defer (mirrors BSC/Base/Solana). Pool was already markSeen'd
    //    in onPool(), so we can't drop-and-rediscover — setTimeout the recheck.
    if (t.minAgeMinutes != null && Number.isFinite(full.ageMinutes) && full.ageMinutes < t.minAgeMinutes) {
      const waitSec = Math.ceil((t.minAgeMinutes - full.ageMinutes) * 60);
      const capSec  = Math.max(0, (t.maxAgeMinutes - full.ageMinutes) * 60);
      const sleepSec = Math.min(waitSec, capSec);
      if (sleepSec <= 0) {
        this.log.info('alpha: age window exhausted', {
          symbol: full.symbol, ageMin: full.ageMinutes, pool: full.pairAddress,
        });
        return;
      }
      this.log.info('alpha: defer under min-age floor — will re-evaluate', {
        symbol: full.symbol, ageMin: full.ageMinutes, floor: t.minAgeMinutes, sleepSec,
      });
      setTimeout(() => {
        // Bump age by elapsed sleep. We don't re-fetch DexScreener here;
        // the volume/holder gates check the values we already have. A
        // future improvement would re-enrich here for real-time data.
        const aged = { ...full, ageMinutes: full.ageMinutes + sleepSec / 60 };
        this._evaluateAlpha(payload, aged).catch((err) => {
          this.log.error('deferred alpha evaluation failed', { pool: full.pairAddress, error: err.message });
        });
      }, sleepSec * 1000).unref();
      return;
    }

    // 2. Hard gates.
    const liqOk = Number.isFinite(full.liquidityUsd) && full.liquidityUsd >= t.minLiquidityUsd;
    const ageOk = Number.isFinite(full.ageMinutes)   && full.ageMinutes  <= t.maxAgeMinutes;

    // Volume gate (1h). null = no DexScreener data = reject (matches Base hardening).
    const volOk = Number.isFinite(full.volumeH1) && full.volumeH1 >= t.minVolumeH1Usd;

    // Txn gate (1h, buys + sells). Null = unknown = reject.
    const txTotal = (Number.isFinite(full.txnsH1Buys)  ? full.txnsH1Buys  : 0)
                  + (Number.isFinite(full.txnsH1Sells) ? full.txnsH1Sells : 0);
    const txOk  = txTotal >= t.minTxnsH1;

    // Holder gate. null = unknown = reject (was the "unknown OK" escape hatch).
    const holdersOk = Number.isFinite(full.holders) && full.holders >= t.minHolders;

    // Top10 concentration. null Moralis result now also rejects (no escape hatch).
    const effectiveTopPct = full.top10HolderPct ?? full.top5HolderPct;
    const topOk = Number.isFinite(effectiveTopPct) && effectiveTopPct < t.maxTop10HolderPct;

    if (!(liqOk && ageOk && volOk && txOk && holdersOk && topOk)) {
      this.log.info('below alpha thresholds → firehose only', {
        symbol    : full.symbol,
        liqOk, ageOk, volOk, txOk, holdersOk, topOk,
        liq       : full.liquidityUsd,
        ageMin    : full.ageMinutes,
        volH1     : full.volumeH1,
        txH1Total : txTotal,
        holders   : full.holders,
        top10Real : full.top10HolderPct,
        effective : effectiveTopPct,
      });
      return;
    }

    const alpha = { ...full, tier: 'alpha' };
    this.alertCount += 1;
    recordAlert(alpha); // digest record — alpha tier
    await sendAlert(this.config.alphaChatId, alpha, { botToken: this.config.telegramBotToken });
    this.log.info('PASS → ALPHA dispatched', {
      symbol   : alpha.symbol,
      liq      : alpha.liquidityUsd,
      ageMin   : alpha.ageMinutes,
      volH1    : alpha.volumeH1,
      txH1     : txTotal,
      holders  : alpha.holders,
      top10Real: alpha.top10HolderPct,
      dev      : alpha.devSharePct,
      pool     : alpha.pairAddress,
    });
  }


  // ─── Merge on-chain enrichment + DexScreener + Moralis into full payload ──────
  _buildPayload(enr, dex, holderStats) {
    const stats = holderStats || {};
    return {
      tier         : 'firehose',
      tokenAddress : enr.tokenAddress,
      pairAddress  : enr.pairAddress,
      symbol       : (dex.symbol || enr.symbol || enr.tokenAddress.slice(0, 8)),
      name         : (dex.name   || enr.name   || enr.symbol || 'Unknown'),
      variant      : enr.variant,
      dexId        : dex.dexId,
      labels       : dex.labels,

      // Age — authoritative on-chain age in seconds + minutes.
      ageSeconds   : enr.ageSeconds,
      ageMinutes   : enr.ageMinutes,
      dexPairCreatedAtMs: dex.pairCreatedAtMs,

      // Market data from DexScreener (preferred) with on-chain liquidity as
      // a fallback when DexScreener omits it.
      liquidityUsd : Number.isFinite(dex.liquidityUsd) ? dex.liquidityUsd : enr.liquidityUsd,
      marketCap    : dex.marketCap,
      fdv          : dex.fdv,
      priceUsd     : dex.priceUsd,
      volumeH1     : dex.volumeH1,
      volumeH24    : dex.volumeH24,
      txnsH1Buys   : dex.txnsH1Buys,
      txnsH1Sells  : dex.txnsH1Sells,
      txnsH24Buys  : dex.txnsH24Buys,
      txnsH24Sells : dex.txnsH24Sells,
      priceChangeH1 : dex.priceChangeH1,
      priceChangeH24: dex.priceChangeH24,

      // On-chain holder analytics (proxy — used as fallback when Moralis is null).
      // Moralis top10 is preferred when present (see pipeline threshold logic).
      top5HolderPct: enr.top5HolderPct,
      devSharePct  : enr.devSharePct,

      // Moralis enriched holder data.
      holders         : stats.totalHolders    ?? null,
      holderChangeH1  : stats.holderChangeH1  ?? null,   // {change, changePercent} or null
      holderChangeH24 : stats.holderChangeH24 ?? null,
      acquisitionMix  : stats.acquisitionMix  ?? null,
      top10HolderPct  : stats.top10Pct        ?? null,   // from holderSupply.top10.supplyPercent
      top25HolderPct  : stats.top25Pct        ?? null,

      flags        : [],
      links: {
        explorer    : enr.links.explorer    || `https://etherscan.io/token/${enr.tokenAddress}`,
        dexscreener : (dex.url) || enr.links.dexscreener || `https://dexscreener.com/ethereum/${enr.pairAddress}`,
      },
    };
  }

  stats() {
    const q = this.dexQueue.stats();
    return {
      enriched    : this.enrichedCount,
      alerts      : this.alertCount,
      firehose    : this.firehoseCount,
      dexQueue    : q,
    };
  }
}

module.exports = { Pipeline };
