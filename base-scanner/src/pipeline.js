'use strict';

/**
 * pipeline.js — orchestrates the candidate lifecycle.
 *
 * Flow:
 *   1. Listener emits `pool` → quickFilter (quote token allow-list, dedupe).
 *   2. If accepted, store as "pending" with full payload.
 *   3. After `evaluationDelayMs` (default 90s) the tick loop pulls it back,
 *      enriches via DEX Screener + Alchemy, runs GoPlus, runs deployer,
 *      scores, builds the unified alert, validates, dispatches.
 *
 * One pool per evaluation pass. We deliberately do not retry — a pool that
 * does not meet thresholds at the 90s mark almost never recovers in a window
 * that would still pass the `ageMinutes ≤ 20` rule, and re-evaluation noise
 * is the #1 cause of duplicate-alert spam in this kind of system.
 */

const { createLogger } = require('../../shared/logger');
const { calculateScore } = require('../../shared/scoring');
const { checkToken: goPlusCheck } = require('../../shared/goplus');
const { analyzeDeployer } = require('../../shared/deployer');
const { validateAlert } = require('../../shared/alertSchema');
const { enrichPair } = require('./enricher');

class Pipeline {
  constructor({ config, storage, dispatch }) {
    this.config   = config;
    this.storage  = storage;
    this.dispatch = dispatch; // async (alert) → void
    this.log      = createLogger('pipeline');
    this.tickTimer = null;
    this.tickInFlight = false;

    // Pre-compute quote-token allow-list (lowercased)
    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());
  }

  start() {
    // No tick loop needed — evaluations are now scheduled directly by the
    // liquidity watcher's `ready` event. Kept for API symmetry.
  }

  stop() {
    if (this.tickTimer) clearInterval(this.tickTimer);
  }

  // ─── Stage 1: quick filter (synchronous) ─────────────────────────────────
  /**
   * Called by the listener for each new pool event.
   * Decides if the pool is worth handing to the liquidity watcher.
   * Returns the prepared payload for the watcher (or null to drop).
   */
  prepareForWatch(evt) {
    const { token0, token1, pool, variant, stable, fee, txHash, blockNumber, detectedAt } = evt;

    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();

    if (!t0 || !t1 || !p) return;

    // Quote token must be WETH or USDC.
    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    if (!t0IsQuote && !t1IsQuote) {
      this.log.debug('skip non-quote pair', { variant, pool: p });
      return;
    }
    // Reject quote/quote pairs (e.g. WETH/USDC) — not memecoin candidates.
    if (t0IsQuote && t1IsQuote) {
      this.log.debug('skip quote/quote pair', { variant, pool: p });
      return;
    }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;

    const seenKey = `${p}:${tokenAddress}`;
    if (this.storage.hasSeen(seenKey)) {
      this.log.debug('already seen', { seenKey });
      return null;
    }
    this.storage.markSeen(seenKey);

    const payload = {
      pool: p,
      tokenAddress,
      quoteAddress,
      variant,
      stable,
      fee,
      txHash,
      blockNumber,
      detectedAt,
      seenKey,
    };
    this.log.info('watching for liquidity', {
      variant, pool: p, tokenAddress, quoteAddress,
    });
    return payload;
  }

  /**
   * Called by the liquidity watcher once a pool has confirmed on-chain
   * liquidity. Wait briefly for DEX Screener to index, then evaluate.
   */
  async onLiquidityReady(payload) {
    // DEX Screener typically lags on-chain by 30-120s. Wait the configured
    // buffer before the first enrichment call.
    const indexerLagMs = this.config.indexerLagMs || 30_000;
    setTimeout(async () => {
      try {
        await this._evaluate(payload);
      } catch (err) {
        this.log.error('evaluation failed', {
          pool: payload.pool, tokenAddress: payload.tokenAddress, error: err.message,
        });
      }
    }, indexerLagMs).unref();
  }

  // ─── Stage 2: full evaluation (called by watcher → onLiquidityReady) ────
  async _evaluate(payload) {
    const { pool, tokenAddress, quoteAddress, variant } = payload;
    const t = this.config.thresholds;

    const enrichOpts = {
      pairAddress  : pool,
      tokenAddress,
      alchemyApiKey: this.config.alchemyApiKey,
    };
    let enr = await enrichPair(enrichOpts);

    // Retry loop. DexScreener indexing on Base lags real time; one quick
    // retry rarely catches it. Loop up to `enrichRetryAttempts` times with
    // `enrichRetryMs` between attempts.
    const retryMs       = this.config.enrichRetryMs       || 0;
    const retryAttempts = this.config.enrichRetryAttempts || 0;
    for (let attempt = 1; !enr.ok && retryMs > 0 && attempt <= retryAttempts; attempt++) {
      this.log.info('enrich miss — retrying', {
        pool, reason: enr.reason, retryMs, attempt, maxAttempts: retryAttempts,
      });
      await new Promise((r) => setTimeout(r, retryMs));
      enr = await enrichPair(enrichOpts);
    }

    if (!enr.ok) {
      this.log.info('reject: enrichment miss', { pool, reason: enr.reason });
      return;
    }

    // Hard threshold gates — bail early if any fail.
    if (enr.ageMinutes !== null && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.debug('age too old', { pool, ageMinutes: enr.ageMinutes });
      return;
    }
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.debug('liq below floor', { pool, liquidityUsd: enr.liquidityUsd });
      return;
    }
    if (!(enr.volume5mUsd >= t.minVolume5mUsd)) {
      this.log.debug('vol below floor', { pool, volume5mUsd: enr.volume5mUsd });
      return;
    }
    if (!(enr.txns5m >= t.minTxns5m)) {
      this.log.debug('txns below floor', { pool, txns5m: enr.txns5m });
      return;
    }
    if (enr.holders.topNShare !== null && enr.holders.topNShare * 100 > t.maxTop5HoldersPct) {
      this.log.debug('top5 concentration too high', {
        pool, topNSharePct: (enr.holders.topNShare * 100).toFixed(1),
      });
      return;
    }

    // GoPlus security check
    const security = await goPlusCheck(this.config.chainId, tokenAddress);
    const flags = [];
    if (security && !security.error) {
      if (security.isHoneypot)       { this.log.info('reject: honeypot', { tokenAddress, symbol: enr.symbol }); return; }
      if (security.sellTax > 10)     { this.log.info('reject: sell tax > 10%', { tokenAddress, symbol: enr.symbol, sellTax: security.sellTax }); return; }
      if (security.buyTax > 10)      flags.push(`buy tax ${security.buyTax}%`);
      if (security.sellTax > 5)      flags.push(`sell tax ${security.sellTax}%`);
      if (security.isMintable)       flags.push('mintable');
      if (!security.lpLocked)        flags.push('LP not locked');
      if (!security.ownerRenounced)  flags.push('owner not renounced');
    } else if (security && security.error) {
      flags.push('GoPlus unavailable');
      this.log.warn('goplus error', { tokenAddress, error: security.error });
    }

    // Deployer analysis — we need the deployer wallet, not the token contract.
    // For now we approximate by passing the token address; the deployer module
    // looks up the wallet that funded/created the token via Alchemy transfer
    // history. If we can't resolve, score will be neutral 12.
    const deployer = await analyzeDeployer(this.config.chainId, tokenAddress);
    if (deployer.ageDays !== null && deployer.ageDays < t.minDeployerAgeDays) {
      this.log.info('reject: deployer too young', {
        tokenAddress, symbol: enr.symbol, ageDays: deployer.ageDays, floor: t.minDeployerAgeDays,
      });
      return;
    }
    if (deployer.hasRugHistory) {
      this.log.info('reject: deployer rug history', { tokenAddress, symbol: enr.symbol });
      return;
    }

    // Compute holder count (DEX Screener doesn't expose it on Base)
    const holderCount = Number.isInteger(enr.holders.count) ? enr.holders.count : null;

    // Score
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd,
      deployer,
      holders     : { count: holderCount, topNShare: enr.holders.topNShare },
      tiers       : this.config.tiers,
    });

    // Build the unified alert
    const alert = {
      chain        : 'base',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      volume5mUsd  : enr.volume5mUsd,
      txns5m       : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      flags        : [variant, ...flags],
      links        : {
        dexscreener: enr.links.dexscreener,
        explorer   : enr.links.explorer || `https://basescan.org/token/${tokenAddress}`,
        chart      : enr.links.chart    || enr.links.dexscreener,
      },
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) {
      this.log.error('alert failed schema validation', { errors, pool, tokenAddress });
      return;
    }

    this.log.info('PASS → dispatching alert', {
      symbol      : alert.symbol,
      riskScore   : alert.riskScore,
      liquidityUsd: alert.liquidityUsd,
      volume5mUsd : alert.volume5mUsd,
      txns5m      : alert.txns5m,
      ageMinutes  : alert.ageMinutes,
      pool,
    });
    await this.dispatch(alert);
  }
}

module.exports = { Pipeline };
