'use strict';

/**
 * pipeline.js — Robinhood Chain candidate lifecycle.
 *
 * Flow:
 *   1. Listener emits `pool` → prepareForWatch (quote-token check + dedupe).
 *   2. LiquidityWatcher confirms on-chain reserves → onLiquidityReady().
 *   3. _evaluate() → onchain enrich → GoPlus + deployer → score → alert.
 *
 * Mirrors base-scanner/src/pipeline.js exactly; only chain-specific
 * strings (chain name, explorer URL) differ.
 */

const { createLogger }    = require('../../shared/logger');
const { calculateScore }  = require('../../shared/scoring');
const { checkToken: goPlusCheck } = require('../../shared/goplus');
const { analyzeDeployer } = require('../../shared/deployer');
const { validateAlert }   = require('../../shared/alertSchema');
const { enrichOnchain }   = require('./onchainEnricher');

const CHAIN    = 'robinhood';
const EXPLORER = 'https://robinhoodchain.blockscout.com';

class Pipeline {
  constructor({ config, storage, dispatch, oracle, alchemyUrl }) {
    this.config     = config;
    this.storage    = storage;
    this.dispatch   = dispatch;
    this.oracle     = oracle;
    this.alchemyUrl = alchemyUrl;
    this.log        = createLogger('robinhood-pipeline');
    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());
  }

  start() {}
  stop()  {}

  // ─── Stage 1: quick filter ────────────────────────────────────────────────
  prepareForWatch(evt) {
    const { token0, token1, pool, variant, stable, fee, txHash, blockNumber, detectedAt } = evt;
    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();
    if (!t0 || !t1 || !p) return null;

    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    if (!t0IsQuote && !t1IsQuote) { this.log.debug('skip non-quote pair', { variant, pool: p }); return null; }
    if (t0IsQuote && t1IsQuote)   { this.log.debug('skip quote/quote pair', { variant, pool: p }); return null; }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;
    const seenKey      = `${p}:${tokenAddress}`;
    if (this.storage.hasSeen(seenKey)) { this.log.debug('already seen', { seenKey }); return null; }
    this.storage.markSeen(seenKey);

    const payload = { pool: p, tokenAddress, quoteAddress, token0: t0, token1: t1, variant, stable, fee, txHash, blockNumber, detectedAt, seenKey };
    this.log.info('watching for liquidity', { variant, pool: p, tokenAddress, quoteAddress });
    return payload;
  }

  async onLiquidityReady(payload) {
    const indexerLagMs = this.config.indexerLagMs || 30_000;
    setTimeout(async () => {
      try { await this._evaluate(payload); }
      catch (err) { this.log.error('evaluation failed', { pool: payload.pool, error: err.message }); }
    }, indexerLagMs).unref();
  }

  // ─── Stage 2: full evaluation ─────────────────────────────────────────────
  async _evaluate(payload) {
    const { pool, tokenAddress, variant, token0, token1, blockNumber } = payload;
    const t = this.config.thresholds;

    const enrichOpts = { chain: CHAIN, url: this.alchemyUrl, oracle: this.oracle, pool, tokenAddress, token0, token1, variant, blockNumber };
    const retryMs       = this.config.enrichRetryMs       || 0;
    const retryAttempts = this.config.enrichRetryAttempts || 0;
    const runEnrich = async () => {
      try { return await enrichOnchain(enrichOpts); }
      catch (err) { return { ok: false, reason: `rpc_error:${err.message}` }; }
    };
    let enr = await runEnrich();
    for (let attempt = 1; !enr.ok && retryMs > 0 && attempt <= retryAttempts; attempt++) {
      this.log.info('enrich miss — retrying', { pool, reason: enr.reason, retryMs, attempt, maxAttempts: retryAttempts });
      await new Promise((r) => setTimeout(r, retryMs));
      enr = await runEnrich();
    }
    if (!enr.ok) { this.log.info('reject: enrichment miss', { pool, reason: enr.reason }); return; }

    const flags = [];

    if (enr.ageMinutes !== null && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: age too old', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes }); return;
    }
    if (t.minAgeMinutes != null && enr.ageMinutes !== null && enr.ageMinutes < t.minAgeMinutes) {
      const waitSec  = Math.ceil((t.minAgeMinutes - enr.ageMinutes) * 60);
      const capSec   = Math.max(0, (t.maxAgeMinutes - enr.ageMinutes) * 60);
      const sleepSec = Math.min(waitSec, capSec);
      if (sleepSec <= 0) { this.log.info('reject: age window exhausted', { pool, symbol: enr.symbol }); return; }
      this.log.info('defer: under min-age floor — provisional + re-evaluate', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes, floor: t.minAgeMinutes, sleepSec });
      if (!payload._provisionalSent) {
        payload._provisionalSent = true;
        this._provisional(payload, enr).catch((err) => this.log.error('provisional alert failed', { pool, error: err.message }));
      }
      setTimeout(() => {
        this._evaluate(payload).catch((err) => this.log.error('deferred evaluation failed', { pool, error: err.message }));
      }, sleepSec * 1000).unref();
      return;
    }
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) { this.log.info('reject: liq below floor', { pool, symbol: enr.symbol, liquidityUsd: enr.liquidityUsd }); return; }
    if (enr.volume5mUsd === null) { this.log.info('reject: vol unknown (post min-age, dead pool)', { pool, symbol: enr.symbol }); return; }
    if (enr.txns5m === null)      { this.log.info('reject: txns unknown (post min-age, dead pool)', { pool, symbol: enr.symbol }); return; }

    const windowSec  = Number.isFinite(enr.volumeWindowSec) && enr.volumeWindowSec > 0 ? enr.volumeWindowSec : 300;
    const scaleTo5m  = 300 / windowSec;
    const vol5mEst   = enr.volume5mUsd * scaleTo5m;
    const txns5mEst  = enr.txns5m * scaleTo5m;
    const MIN_SAMPLE = 3;
    if (windowSec < 300) {
      if (enr.txns5m < MIN_SAMPLE) { this.log.info('reject: volume sample too thin', { pool, symbol: enr.symbol, sampleTxns: enr.txns5m }); return; }
      flags.push(`vol-est ${windowSec}s→5m`);
    }
    if (!(vol5mEst >= t.minVolume5mUsd))  { this.log.info('reject: vol below floor',  { pool, symbol: enr.symbol, vol5mEst: Math.round(vol5mEst)  }); return; }
    if (!(txns5mEst >= t.minTxns5m))      { this.log.info('reject: txns below floor', { pool, symbol: enr.symbol, txns5mEst: Math.round(txns5mEst) }); return; }
    if (enr.holders.topNShare !== null && enr.holders.topNShare * 100 > t.maxTop5HoldersPct) {
      this.log.info('reject: top5 too high', { pool, symbol: enr.symbol }); return;
    }
    if (enr.holders.topNShare === null) flags.push('holders-unknown');

    const [security, deployer] = await Promise.all([
      goPlusCheck(this.config.chainId, tokenAddress),
      analyzeDeployer(this.config.chainId, tokenAddress),
    ]);
    if (security && !security.error) {
      if (security.isHoneypot)      { this.log.info('reject: honeypot', { tokenAddress }); return; }
      if (security.sellTax > 10)    { this.log.info('reject: sell tax > 10%', { tokenAddress }); return; }
      if (security.buyTax > 10)     flags.push(`buy tax ${security.buyTax}%`);
      if (security.sellTax > 5)     flags.push(`sell tax ${security.sellTax}%`);
      if (security.isMintable)      flags.push('mintable');
      if (!security.lpLocked)       flags.push('LP not locked');
      if (!security.ownerRenounced) flags.push('owner not renounced');
    } else if (security && security.error) {
      flags.push('GoPlus unavailable');
    }
    if (deployer.ageDays !== null && deployer.ageDays < t.minDeployerAgeDays) {
      this.log.info('reject: deployer too young', { tokenAddress }); return;
    }
    if (deployer.hasRugHistory) { this.log.info('reject: deployer rug history', { tokenAddress }); return; }
    if (deployer.ageDays !== null && deployer.ageDays < 7) flags.push(`deployer-fresh ${deployer.ageDays}d`);
    if (deployer.outage) flags.push('deployer-unverified');
    if (this.oracle && typeof this.oracle.isStale === 'function' && this.oracle.isStale()) flags.push('price-stale');

    const holderCount = Number.isInteger(enr.holders.count) ? enr.holders.count : null;
    const scoring = calculateScore({
      liquidityUsd    : enr.liquidityUsd,
      volume5mUsd     : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      volumeWindowSec : enr.volumeWindowSec,
      deployer,
      holders         : { count: holderCount, topNShare: enr.holders.topNShare },
      tiers           : this.config.tiers,
    });

    const alert = {
      chain        : CHAIN,
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      volume5mUsd  : enr.volume5mUsd  == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m       == null ? 0 : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      phase        : 'confirmed',
      flags        : [variant, ...flags],
      links: {
        dexscreener : enr.links.dexscreener,
        explorer    : enr.links.explorer || `${EXPLORER}/token/${tokenAddress}`,
        chart       : enr.links.chart    || enr.links.dexscreener,
      },
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) { this.log.error('alert failed schema validation', { errors, pool, tokenAddress }); return; }

    this.log.info('PASS → dispatching alert', { symbol: alert.symbol, riskScore: alert.riskScore, liquidityUsd: alert.liquidityUsd, pool });
    await this.dispatch(alert);
  }

  // ─── Provisional (pre-min-age) alert ──────────────────────────────────────
  async _provisional(payload, enr) {
    const { pool, tokenAddress, variant } = payload;
    const t = this.config.thresholds;
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) { this.log.info('provisional skip: liq below floor', { pool }); return; }

    const flags = ['provisional', `fresh <${t.minAgeMinutes}m`];
    const [security, deployer] = await Promise.all([
      goPlusCheck(this.config.chainId, tokenAddress),
      analyzeDeployer(this.config.chainId, tokenAddress),
    ]);
    if (security && !security.error) {
      if (security.isHoneypot)   { this.log.info('provisional skip: honeypot', { tokenAddress }); return; }
      if (security.sellTax > 10) { this.log.info('provisional skip: sell tax > 10%', { tokenAddress }); return; }
      if (security.buyTax > 10)  flags.push(`buy tax ${security.buyTax}%`);
      if (security.sellTax > 5)  flags.push(`sell tax ${security.sellTax}%`);
      if (security.isMintable)   flags.push('mintable');
      if (!security.lpLocked)    flags.push('LP not locked');
    } else {
      this.log.info('provisional skip: safety unverified', { tokenAddress }); return;
    }
    if (deployer.hasRugHistory) { this.log.info('provisional skip: deployer rug history', { tokenAddress }); return; }
    if (deployer.outage) flags.push('deployer-unverified');

    const holderCount = Number.isInteger(enr.holders.count) ? enr.holders.count : null;
    const scoring = calculateScore({
      liquidityUsd    : enr.liquidityUsd,
      volume5mUsd     : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      volumeWindowSec : enr.volumeWindowSec,
      deployer,
      holders         : { count: holderCount, topNShare: enr.holders.topNShare },
      tiers           : this.config.tiers,
    });

    const alert = {
      chain        : CHAIN,
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      volume5mUsd  : enr.volume5mUsd  == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m       == null ? 0 : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      phase        : 'provisional',
      flags        : [variant, ...flags],
      links: {
        dexscreener : enr.links.dexscreener,
        explorer    : enr.links.explorer || `${EXPLORER}/token/${tokenAddress}`,
        chart       : enr.links.chart    || enr.links.dexscreener,
      },
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) { this.log.error('provisional schema validation failed', { errors, pool }); return; }

    this.log.info('PROVISIONAL → dispatching', { symbol: alert.symbol, riskScore: alert.riskScore, ageMinutes: alert.ageMinutes, pool });
    await this.dispatch(alert);
  }
}

module.exports = { Pipeline };
