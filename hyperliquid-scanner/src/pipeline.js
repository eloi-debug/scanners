'use strict';

/**
 * pipeline.js — Hyperliquid dual-surface candidate lifecycle.
 *
 * Two independent code paths share a single dispatcher:
 *
 *   HyperCore (HIP-1)
 *   ─────────────────
 *     TokenWatcher emits `ready` (5-minute aggregation snapshot) →
 *     processHyperCoreReady(payload) → enrichHyperCore (24h vol fetch) →
 *     threshold gate (coreThresholds) → scoring (coreTiers) → alert.
 *     ALL HyperCore alerts dispatch to alphaChatId.
 *
 *   HyperEVM
 *   ────────
 *     Listener emits `pool` → prepareForWatch (quote allow-list + dedupe) →
 *     LiquidityWatcher emits `ready` → onLiquidityReady() schedules
 *     _evaluateEvm() after indexerLagMs → enrichOnchain → honeypotSim →
 *     deployer (neutral on chainId 999) → threshold gate (evmThresholds) →
 *     scoring (evmTiers) → alert.
 *     EVM alerts dispatch to evmChatId always; if riskScore ≥
 *     hyperEvmThresholds.minScoreForAlpha, they're ALSO sent to alphaChatId.
 *
 *   The shared dispatcher additionally fans out to highConvictionChatId
 *   for any alert with riskScore ≥ highConvictionThreshold (default 80).
 *
 * The pipeline is intentionally stateless beyond `storage` and the in-flight
 * watcher map — restart cleanly recovers the seen set from data/seen.json.
 */

const { createLogger }    = require('../../shared/logger');
const { calculateScore }  = require('../../shared/scoring');
const { analyzeDeployer } = require('../../shared/deployer');
const { validateAlert }   = require('../../shared/alertSchema');
const { enrichOnchain }   = require('./hyperevm/enricher');
const { simulateSell }    = require('./hyperevm/honeypotSim');
const { enrichHyperCore } = require('./hypercore/enricher');

class Pipeline {
  constructor({ config, storage, dispatch }) {
    this.config   = config;
    this.storage  = storage;
    this.dispatch = dispatch;
    this.log      = createLogger('pipeline');

    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());
  }

  start() { /* no tick loop — event-driven */ }
  stop()  { /* no-op */ }

  // ════════════════════════════════════════════════════════════════════════
  // HyperCore branch
  // ════════════════════════════════════════════════════════════════════════

  /**
   * Called by TokenWatcher when a HIP-1 pair finishes its 5-minute evaluation
   * window. Builds an alert, scores it, dispatches.
   *
   * @param {object} payload    { pairName, meta, metrics }
   */
  async processHyperCoreReady(payload) {
    const { pairName, meta, metrics } = payload || {};
    if (!pairName || !meta || !metrics) {
      this.log.warn('hypercore ready: missing payload fields', { has: Object.keys(payload || {}) });
      return;
    }

    const baseTokenName = meta.baseToken && meta.baseToken.name;
    if (!baseTokenName) {
      this.log.warn('hypercore ready: no base token name', { pairName });
      return;
    }

    // Dedupe at the token level so we don't re-alert on the same HIP-1 token
    // if the pair re-surfaces (rare, but the cooldown window handles it).
    if (this.storage.hasSeenCore(baseTokenName)) {
      this.log.debug('hypercore: token already seen', { token: baseTokenName });
      return;
    }

    // Enrich (single free HTTP POST for 24h notional).
    const enr = await enrichHyperCore({
      httpInfoUrl: this.config.hyperCore.httpInfoUrl,
      meta,
      metrics,
    });
    if (!enr.ok) {
      this.log.info('hypercore reject: enrichment failed', { pairName, reason: enr.reason });
      return;
    }

    const t = this.config.hyperCoreThresholds;
    const flags = ['hypercore'];

    // ── Hard gates ────────────────────────────────────────────────────────
    if (Number.isFinite(enr.ageMinutes) && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('hypercore reject: age', { pairName, ageMinutes: enr.ageMinutes });
      return;
    }
    if (!Number.isFinite(enr.liquidityUsd) || enr.liquidityUsd < t.minOrderBookDepthUsd) {
      this.log.info('hypercore reject: order-book depth', {
        pairName, depth: enr.liquidityUsd, floor: t.minOrderBookDepthUsd,
      });
      return;
    }
    if (enr.volume5mUsd === null) {
      flags.push('vol-unknown');
    } else if (enr.volume5mUsd < t.minVolume5mUsd) {
      this.log.info('hypercore reject: 5m volume', {
        pairName, vol: enr.volume5mUsd, floor: t.minVolume5mUsd,
      });
      return;
    }
    if (!Number.isInteger(enr.txns5m) || enr.txns5m < t.minTxns5m) {
      this.log.info('hypercore reject: 5m txns', {
        pairName, txns: enr.txns5m, floor: t.minTxns5m,
      });
      return;
    }
    if (enr.volume24hUsd === null) {
      flags.push('vol24h-unknown');
    } else if (enr.volume24hUsd < t.minVolume24hUsd) {
      this.log.info('hypercore reject: 24h volume', {
        pairName, vol24h: enr.volume24hUsd, floor: t.minVolume24hUsd,
      });
      return;
    }
    if (!enr.isCanonical) flags.push('non-canonical');

    // ── Score ─────────────────────────────────────────────────────────────
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      deployer    : { score: 12 }, // HIP-1 has no EVM deployer — neutral
      holders     : { count: null, topNShare: null },
      tiers       : this.config.coreTiers,
    });

    // ── Build alert (Hyperliquid: pairAddress=null per CLOB convention) ───
    const tokenAddress = enr.evmContract && enr.evmContract.address
      ? enr.evmContract.address.toLowerCase()
      // Synthetic but stable token-address: prefix the canonical pair name.
      // Required because alertSchema demands a non-empty string.
      : `hl-spot-${baseTokenName}`.toLowerCase();

    const alert = {
      chain        : 'hyperliquid',
      tokenAddress,
      pairAddress  : null,
      symbol       : enr.symbol || baseTokenName,
      name         : enr.name   || baseTokenName,
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      txns5m       : Number.isInteger(enr.txns5m) ? enr.txns5m : 0,
      holderCount  : null,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      flags,
      links        : {
        dexscreener: enr.links.dexscreener,
        explorer   : enr.links.explorer,
        chart      : enr.links.chart,
      },
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) {
      this.log.error('hypercore alert failed schema validation', { errors, pairName });
      return;
    }

    this.storage.markSeenCore(baseTokenName);

    this.log.info('HYPERCORE PASS → dispatching', {
      symbol      : alert.symbol,
      riskScore   : alert.riskScore,
      depthUsd    : alert.liquidityUsd,
      volume5mUsd : alert.volume5mUsd,
      txns5m      : alert.txns5m,
    });
    await this.dispatch(alert, 'hypercore');
  }

  // ════════════════════════════════════════════════════════════════════════
  // HyperEVM branch
  // ════════════════════════════════════════════════════════════════════════

  /**
   * Synchronous quick filter on `pool` events. Returns a payload for the
   * liquidity watcher or null if the pool is rejected outright.
   */
  prepareForWatch(evt) {
    const { token0, token1, pool, variant, stable, fee, txHash, blockNumber, detectedAt, factory } = evt;

    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();
    if (!t0 || !t1 || !p) return null;

    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    if (!t0IsQuote && !t1IsQuote) {
      this.log.debug('hyperevm skip non-quote pair', { variant, pool: p });
      return null;
    }
    if (t0IsQuote && t1IsQuote) {
      this.log.debug('hyperevm skip quote/quote pair', { variant, pool: p });
      return null;
    }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;

    if (this.storage.hasSeenEvm(p, tokenAddress)) {
      this.log.debug('hyperevm already seen', { pool: p, tokenAddress });
      return null;
    }
    this.storage.markSeenEvm(p, tokenAddress);

    const payload = {
      pool         : p,
      tokenAddress,
      quoteAddress,
      token0       : t0,
      token1       : t1,
      variant,
      stable,
      fee,
      factory,
      txHash,
      blockNumber,
      detectedAt,
    };
    this.log.info('hyperevm watching for liquidity', {
      variant, pool: p, tokenAddress, quoteAddress,
    });
    return payload;
  }

  /**
   * Called by the LiquidityWatcher once a pool has on-chain liquidity. Wait
   * indexerLagMs to let the first-block swaps settle, then evaluate.
   */
  async onLiquidityReady(payload) {
    const indexerLagMs = this.config.indexerLagMs || 60_000;
    setTimeout(async () => {
      try {
        await this._evaluateEvm(payload);
      } catch (err) {
        this.log.error('hyperevm evaluation failed', {
          pool: payload.pool, tokenAddress: payload.tokenAddress, error: err.message,
        });
      }
    }, indexerLagMs).unref();
  }

  async _evaluateEvm(payload) {
    const { pool, tokenAddress, quoteAddress, variant, token0, token1, blockNumber, factory } = payload;
    const t = this.config.hyperEvmThresholds;

    const enrichOpts = {
      url          : this.config.hyperEvm.httpUrl,
      chain        : 'hyperliquid',
      pool,
      tokenAddress,
      token0,
      token1,
      quoteAddress,
      variant,
      blockNumber,
      quoteTokens  : this.config.quoteTokens,
    };

    let enr = await enrichOnchain(enrichOpts);

    const retryMs       = this.config.enrichRetryMs       || 0;
    const retryAttempts = this.config.enrichRetryAttempts || 0;
    for (let attempt = 1; !enr.ok && retryMs > 0 && attempt <= retryAttempts; attempt++) {
      this.log.info('hyperevm enrich miss — retrying', {
        pool, reason: enr.reason, retryMs, attempt, maxAttempts: retryAttempts,
      });
      await new Promise((r) => setTimeout(r, retryMs));
      enr = await enrichOnchain(enrichOpts);
    }

    if (!enr.ok) {
      this.log.info('hyperevm reject: enrichment miss', { pool, reason: enr.reason });
      return;
    }

    const flags = [variant];

    // ── Hard gates ────────────────────────────────────────────────────────
    if (Number.isFinite(enr.ageMinutes) && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('hyperevm reject: age', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
      return;
    }
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.info('hyperevm reject: liq below floor', {
        pool, symbol: enr.symbol, liquidityUsd: enr.liquidityUsd, floor: t.minLiquidityUsd,
      });
      return;
    }
    if (enr.volume5mUsd === null) {
      flags.push('vol-unknown');
    } else if (!(enr.volume5mUsd >= t.minVolume5mUsd)) {
      this.log.info('hyperevm reject: vol below floor', {
        pool, symbol: enr.symbol, volume5mUsd: enr.volume5mUsd, floor: t.minVolume5mUsd,
      });
      return;
    }
    if (enr.txns5m === null) {
      flags.push('tx-unknown');
    } else if (!(enr.txns5m >= t.minTxns5m)) {
      this.log.info('hyperevm reject: txns below floor', {
        pool, symbol: enr.symbol, txns5m: enr.txns5m, floor: t.minTxns5m,
      });
      return;
    }

    // Holder concentration unknown on free tier — record flag and skip gate.
    if (enr.holders.topNShare === null) flags.push('holders-unknown');
    else if (enr.holders.topNShare * 100 > t.maxTop5HoldersPct) {
      this.log.info('hyperevm reject: top5 concentration', {
        pool, symbol: enr.symbol, topNSharePct: (enr.holders.topNShare * 100).toFixed(1),
      });
      return;
    }

    // ── Honeypot sim (V2 only — V3/Algebra flagged unchecked) ────────────
    const hp = await simulateSell({
      url          : this.config.hyperEvm.httpUrl,
      chain        : 'hyperliquid',
      router       : this.config.hyperswapV2Router,
      tokenAddress,
      weth         : this.config.quoteTokens.WHYPE,
      variant,
    });
    if (hp.applicable) {
      if (hp.isHoneypot) {
        this.log.info('hyperevm reject: honeypot', {
          pool, symbol: enr.symbol, reason: hp.reason,
        });
        return;
      }
    } else {
      flags.push('honeypot-unchecked');
    }

    // ── Deployer analysis (chainId 999 → neutral 12, no_explorer_for_999) ─
    const deployer = await analyzeDeployer(this.config.chainId, tokenAddress);
    if (deployer.ageDays !== null && deployer.ageDays < t.minDeployerAgeDays) {
      this.log.info('hyperevm reject: deployer too young', {
        tokenAddress, ageDays: deployer.ageDays, floor: t.minDeployerAgeDays,
      });
      return;
    }
    if (deployer.hasRugHistory) {
      this.log.info('hyperevm reject: deployer rug history', { tokenAddress });
      return;
    }
    if (deployer.source && deployer.source.startsWith('no_explorer_for_')) {
      flags.push('deployer-unchecked');
    }

    // ── Score ─────────────────────────────────────────────────────────────
    const holderCount = Number.isInteger(enr.holders.count) ? enr.holders.count : null;
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      deployer,
      holders     : { count: holderCount, topNShare: enr.holders.topNShare },
      tiers       : this.config.evmTiers,
    });

    // ── Build alert ───────────────────────────────────────────────────────
    const alert = {
      chain        : 'hyperliquid',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m     == null ? 0 : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      flags,
      links        : {
        dexscreener: enr.links.dexscreener,
        explorer   : enr.links.explorer,
        chart      : enr.links.chart,
      },
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) {
      this.log.error('hyperevm alert failed schema validation', { errors, pool, tokenAddress });
      return;
    }

    this.log.info('HYPEREVM PASS → dispatching', {
      symbol      : alert.symbol,
      riskScore   : alert.riskScore,
      liquidityUsd: alert.liquidityUsd,
      volume5mUsd : alert.volume5mUsd,
      txns5m      : alert.txns5m,
      flags       : alert.flags,
      pool,
    });
    await this.dispatch(alert, 'hyperevm');
  }
}

module.exports = { Pipeline };
