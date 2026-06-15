'use strict';

/**
 * pipeline.js — Base candidate lifecycle.
 *
 * Flow:
 *   1. Listener emits `pool` → prepareForWatch (quote-token allow-list + dedupe).
 *   2. LiquidityWatcher polls the pool on-chain; when reserves arrive it emits
 *      `ready` → onLiquidityReady() schedules _evaluate() after an indexer-lag
 *      buffer.
 *   3. _evaluate() pulls on-chain enrichment (PriceOracle + onchainEnricher),
 *      runs GoPlus + deployer analysis, scores, builds the unified alert,
 *      dispatches.
 *
 * Why on-chain enrichment (rev 2026-05-27)
 * ────────────────────────────────────────
 * DEX Screener's coverage of brand-new Base pools is sparse — 43h of live
 * traffic showed every Base pool dying at "enrichment miss" even after 5.5
 * minutes of retries. The on-chain enricher reads liquidity, age, symbol/name
 * directly from the pool + token contract, and samples Swap events from the
 * most recent ~10 blocks for a best-effort recent-activity signal. (Full
 * 5-minute volume requires per-pool WebSocket subscriptions and will be
 * added in a follow-up.) Until then, the pipeline tolerates `null`
 * volume5mUsd / txns5m and flags them with `vol-unknown` / `tx-unknown`.
 *
 * All RPC calls go through `shared/rpc.js::alchemyRpc()` so the per-chain
 * CU governor (480 CU/s per chain) applies uniformly across the listener,
 * watcher, enricher, and deployer modules.
 */

const { createLogger }    = require('../../shared/logger');
const { calculateScore }  = require('../../shared/scoring');
const { checkToken: goPlusCheck } = require('../../shared/goplus');
const { analyzeDeployer } = require('../../shared/deployer');
const { validateAlert }   = require('../../shared/alertSchema');
const { enrichOnchain }   = require('./onchainEnricher');

class Pipeline {
  constructor({ config, storage, dispatch, oracle, alchemyUrl }) {
    this.config     = config;
    this.storage    = storage;
    this.dispatch   = dispatch;
    this.oracle     = oracle;
    this.alchemyUrl = alchemyUrl;
    this.log        = createLogger('pipeline');

    // Pre-compute quote-token allow-list (lowercased)
    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());
  }

  start() { /* watcher-driven; no tick loop */ }
  stop()  { /* no-op */ }

  // ─── Stage 1: quick filter (synchronous) ─────────────────────────────────
  prepareForWatch(evt) {
    const { token0, token1, pool, variant, stable, fee, txHash, blockNumber, detectedAt } = evt;

    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();

    if (!t0 || !t1 || !p) return null;

    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    if (!t0IsQuote && !t1IsQuote) {
      this.log.debug('skip non-quote pair', { variant, pool: p });
      return null;
    }
    if (t0IsQuote && t1IsQuote) {
      this.log.debug('skip quote/quote pair', { variant, pool: p });
      return null;
    }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;

    const seenKey = `${p}:${tokenAddress}`;
    if (this.storage.hasSeen(seenKey)) {
      this.log.debug('already seen', { seenKey });
      return null;
    }
    this.storage.markSeen(seenKey);

    // NOTE: we now propagate token0/token1 through the watcher payload so
    // the on-chain enricher can identify the new-token side without an
    // extra RPC. PoolCreated already gives us the ordering.
    const payload = {
      pool         : p,
      tokenAddress,
      quoteAddress,
      token0       : t0,
      token1       : t1,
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
   * liquidity. Wait briefly to let any first-block swaps settle, then evaluate.
   */
  async onLiquidityReady(payload) {
    // For on-chain enrichment we don't need to wait for DEX Screener to
    // index — we read straight from the chain. A short wait still helps
    // because it lets the initial-swap block confirm, which is required
    // for the Swap-event sample to be non-empty. Use a shorter delay than
    // the old DexScreener flow (which needed 90s).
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

  // ─── Stage 2: full evaluation ──────────────────────────────────────────
  // `phase` is 'confirm' for a normal/confirmation pass (default) — it runs the
  // full gate stack and dispatches the canonical alert. The provisional pass is
  // handled separately in _provisional() below (B2/F1): when a pool is still
  // under the min-age floor we no longer wait ~30 min in silence — we emit a
  // fast, safety-gated provisional alert immediately and schedule this confirm
  // pass for the min-age mark.
  async _evaluate(payload) {
    const { pool, tokenAddress, variant, token0, token1, blockNumber } = payload;
    const t = this.config.thresholds;

    const enrichOpts = {
      chain        : 'base',
      url          : this.alchemyUrl,
      oracle       : this.oracle,
      pool,
      tokenAddress,
      token0,
      token1,
      variant,
      blockNumber,
    };

    let enr = await enrichOnchain(enrichOpts);

    // Retry loop. Brand-new pool symbol() / name() can revert in the first
    // few blocks if the proxy isn't fully initialised yet. Loop up to
    // `enrichRetryAttempts` times with `enrichRetryMs` between attempts.
    const retryMs       = this.config.enrichRetryMs       || 0;
    const retryAttempts = this.config.enrichRetryAttempts || 0;
    for (let attempt = 1; !enr.ok && retryMs > 0 && attempt <= retryAttempts; attempt++) {
      this.log.info('enrich miss — retrying', {
        pool, reason: enr.reason, retryMs, attempt, maxAttempts: retryAttempts,
      });
      await new Promise((r) => setTimeout(r, retryMs));
      enr = await enrichOnchain(enrichOpts);
    }

    if (!enr.ok) {
      this.log.info('reject: enrichment miss', { pool, reason: enr.reason });
      return;
    }

    const flags = [];

    // ─── Hard threshold gates ────────────────────────────────────────────
    if (enr.ageMinutes !== null && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: age too old', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
      return;
    }
    // Min-age floor (mirrors BSC). prepareForWatch already markSeen'd this
    // pool, so we can't drop-and-rediscover — we DEFER and re-evaluate after
    // sleeping past the floor. Cap deferral so we never queue past maxAge.
    if (t.minAgeMinutes != null && enr.ageMinutes !== null && enr.ageMinutes < t.minAgeMinutes) {
      const waitSec = Math.ceil((t.minAgeMinutes - enr.ageMinutes) * 60);
      const capSec  = Math.max(0, (t.maxAgeMinutes - enr.ageMinutes) * 60);
      const sleepSec = Math.min(waitSec, capSec);
      if (sleepSec <= 0) {
        this.log.info('reject: age window exhausted', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
        return;
      }
      this.log.info('defer: under min-age floor — provisional + re-evaluate', {
        pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes,
        floor: t.minAgeMinutes, sleepSec,
      });
      // B2/F1: emit a fast, safety-gated provisional alert now instead of
      // staying silent for the whole floor. _provisional applies the rug-
      // suppression gates (liquidity floor + honeypot + deployer rug history)
      // and dispatches a `provisional`-flagged alert that highConviction.js
      // keeps OUT of the master feed. Fire-and-forget; never blocks the defer.
      if (!payload._provisionalSent) {
        payload._provisionalSent = true;
        this._provisional(payload, enr).catch((err) => {
          this.log.error('provisional alert failed', { pool, error: err.message });
        });
      }
      setTimeout(() => {
        this._evaluate(payload).catch((err) => {
          this.log.error('deferred evaluation failed', { pool, error: err.message });
        });
      }, sleepSec * 1000).unref();
      return;
    }
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.info('reject: liq below floor', { pool, symbol: enr.symbol, liquidityUsd: enr.liquidityUsd });
      return;
    }

    // volume5mUsd / txns5m null = no recent Swap events in our sample window.
    // Past the 30-min min-age floor, a legit project ALWAYS has measurable
    // volume — null here means dead pool. Hard reject (was soft flag pre-
    // 2026-06-01; that escape hatch let trash like Bimpson alert at 1m old).
    if (enr.volume5mUsd === null) {
      this.log.info('reject: vol unknown (post min-age, dead pool)', { pool, symbol: enr.symbol });
      return;
    }
    if (enr.txns5m === null) {
      this.log.info('reject: txns unknown (post min-age, dead pool)', { pool, symbol: enr.symbol });
      return;
    }

    // The on-chain enricher only samples a short window of Swap logs (~20s,
    // enr.volumeWindowSec) — NOT a true 5 minutes. Gating the 5-min floor
    // against a 20s sample understated volume ~15× and silently dropped legit
    // pools (F7). Normalize the sample to a 5-min estimate before gating.
    const windowSec = Number.isFinite(enr.volumeWindowSec) && enr.volumeWindowSec > 0
      ? enr.volumeWindowSec : 300;
    const scaleTo5m = 300 / windowSec;
    const vol5mEst  = enr.volume5mUsd * scaleTo5m;
    const txns5mEst = enr.txns5m * scaleTo5m;
    // Minimum-sample guard: extrapolating from one or two swaps is too noisy
    // to trust. Require at least MIN_SAMPLE_TXNS observed swaps in the window
    // before we believe the estimate; flag short windows so the reader knows
    // the 5m figures are estimated, not measured.
    const MIN_SAMPLE_TXNS = 3;
    if (windowSec < 300) {
      if (enr.txns5m < MIN_SAMPLE_TXNS) {
        this.log.info('reject: volume sample too thin to extrapolate', {
          pool, symbol: enr.symbol, sampleTxns: enr.txns5m, windowSec,
        });
        return;
      }
      flags.push(`vol-est ${windowSec}s→5m`);
    }
    if (!(vol5mEst >= t.minVolume5mUsd)) {
      this.log.info('reject: vol below floor (5m est)', {
        pool, symbol: enr.symbol, vol5mEst: Math.round(vol5mEst), sampleUsd: enr.volume5mUsd, windowSec,
      });
      return;
    }
    if (!(txns5mEst >= t.minTxns5m)) {
      this.log.info('reject: txns below floor (5m est)', {
        pool, symbol: enr.symbol, txns5mEst: Math.round(txns5mEst), sampleTxns: enr.txns5m, windowSec,
      });
      return;
    }

    // Holder concentration is null on the on-chain path (we don't fetch
    // holder data here — too expensive in CU). Skip the gate; the topN
    // share will simply not contribute to the score.
    if (enr.holders.topNShare !== null && enr.holders.topNShare * 100 > t.maxTop5HoldersPct) {
      this.log.info('reject: top5 concentration too high', {
        pool, symbol: enr.symbol,
        topNSharePct: (enr.holders.topNShare * 100).toFixed(1),
      });
      return;
    }
    if (enr.holders.topNShare === null) flags.push('holders-unknown');

    // ─── GoPlus security + deployer analysis (parallel) ──────────────────
    // Both are independent network calls and both never throw, so we fire
    // them concurrently to shave one round-trip off the hot path. The gate
    // logic below still consumes them in the original order.
    const [security, deployer] = await Promise.all([
      goPlusCheck(this.config.chainId, tokenAddress),
      analyzeDeployer(this.config.chainId, tokenAddress),
    ]);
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

    // ─── Deployer gates (analysis already fetched above, in parallel) ────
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
    // Optional soft flag: even a deployer that clears the floor (≥3d on Base)
    // is worth noting if it's still under a week old.
    if (deployer.ageDays !== null && deployer.ageDays < 7) {
      flags.push(`deployer-fresh ${deployer.ageDays}d`);
    }
    // Provider outage: both Alchemy and Ankr failed, so the deployer axis is
    // unverified (neutral 12/25). Surface it so the reader doesn't mistake the
    // neutral score for a clean check.
    if (deployer.outage) flags.push('deployer-unverified');

    // Oracle staleness: liquidity/volume USD figures are valued via the
    // on-chain price oracle. If it hasn't refreshed recently the USD numbers
    // (and the priceUsd entry) may be off — flag it so the reader knows.
    if (this.oracle && typeof this.oracle.isStale === 'function' && this.oracle.isStale()) {
      flags.push('price-stale');
    }

    // ─── Score ───────────────────────────────────────────────────────────
    const holderCount = Number.isInteger(enr.holders.count) ? enr.holders.count : null;
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      // For scoring purposes, treat unknown volume as 0 so the volume axis
      // contributes nothing. Threshold gate is already handled above.
      volume5mUsd : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      // Normalize the short on-chain sample window to a 5-min estimate inside
      // the scorer (mirrors the gate above) so the volume axis isn't graded as
      // if a ~20s sample were a full 5 minutes.
      volumeWindowSec : enr.volumeWindowSec,
      deployer,
      holders     : { count: holderCount, topNShare: enr.holders.topNShare },
      tiers       : this.config.tiers,
    });

    // ─── Build alert ─────────────────────────────────────────────────────
    const alert = {
      chain        : 'base',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      // Entry price at alert time, consumed by the digest recorder so the
      // daily report can compute true-since-alert performance.
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      // Null vol/tx need to be serialised as 0 for the alert schema.
      volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m     == null ? 0 : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      // B2/F1: confirmation pass — the only phase allowed to reach the
      // high-conviction master feed.
      phase        : 'confirmed',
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
      flags       : alert.flags,
      pool,
    });
    await this.dispatch(alert);
  }

  // ─── Provisional (pre-min-age) alert ───────────────────────────────────
  // B2/F1: a fast "🟡 fresh" alert sent while the pool is still under the
  // min-age floor. It reuses the enrichment already in hand and applies only
  // the rug-suppression gates that matter at t≈0 (liquidity floor, GoPlus
  // honeypot, deployer rug history). It is always flagged `provisional` so the
  // high-conviction master feed ignores it — the confirmation pass at min-age
  // is the only thing that can reach that feed. Never throws.
  async _provisional(payload, enr) {
    const { pool, tokenAddress, variant } = payload;
    const t = this.config.thresholds;

    // Liquidity floor still applies — a sub-floor pool isn't worth a ping.
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.info('provisional skip: liq below floor', { pool, symbol: enr.symbol });
      return;
    }

    const flags = ['provisional', `fresh <${t.minAgeMinutes}m`];

    const [security, deployer] = await Promise.all([
      goPlusCheck(this.config.chainId, tokenAddress),
      analyzeDeployer(this.config.chainId, tokenAddress),
    ]);

    // Hard safety gates — these are the rug-suppression checks the min-age
    // floor was a proxy for. If any trips, we stay silent (no provisional).
    if (security && !security.error) {
      if (security.isHoneypot)   { this.log.info('provisional skip: honeypot', { tokenAddress, symbol: enr.symbol }); return; }
      if (security.sellTax > 10) { this.log.info('provisional skip: sell tax > 10%', { tokenAddress, symbol: enr.symbol }); return; }
      if (security.buyTax > 10)  flags.push(`buy tax ${security.buyTax}%`);
      if (security.sellTax > 5)  flags.push(`sell tax ${security.sellTax}%`);
      if (security.isMintable)   flags.push('mintable');
      if (!security.lpLocked)    flags.push('LP not locked');
    } else {
      // No GoPlus safety data on a brand-new pool → can't clear honeypot risk.
      // Don't gamble a provisional ping on an unverified fresh token.
      this.log.info('provisional skip: safety unverified', { tokenAddress, symbol: enr.symbol });
      return;
    }
    if (deployer.hasRugHistory) {
      this.log.info('provisional skip: deployer rug history', { tokenAddress, symbol: enr.symbol });
      return;
    }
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
      chain        : 'base',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m     == null ? 0 : Math.trunc(enr.txns5m),
      holderCount,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      phase        : 'provisional',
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
      this.log.error('provisional alert failed schema validation', { errors, pool, tokenAddress });
      return;
    }

    this.log.info('PROVISIONAL → dispatching', {
      symbol: alert.symbol, riskScore: alert.riskScore, ageMinutes: alert.ageMinutes, pool,
    });
    await this.dispatch(alert);
  }
}

module.exports = { Pipeline };
