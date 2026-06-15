'use strict';

/**
 * pipeline.js — BSC candidate lifecycle.
 *
 * Flow:
 *   1. Listener emits `pool` → prepareForWatch (quote-token allow-list + dedupe).
 *   2. LiquidityWatcher polls the pool on-chain; when reserves arrive it emits
 *      `ready` → onLiquidityReady() schedules _evaluate() after an indexer-lag
 *      buffer.
 *   3. _evaluate() pulls DEX Screener + GoPlus in parallel, then deployer,
 *      runs the threshold gates, scores, builds the unified alert, dispatches.
 *
 * PDF threshold map (BSC, chainId 56):
 *   - age ≤30m
 *   - liquidity ≥$10k
 *   - 5m volume ≥$1k, 5m tx ≥15
 *   - LP-lock 80%+ (sum of GoPlus lp_holders[].percent where is_locked=1
 *                    plus the burn address)
 *   - sell_tax ≤5%
 *   - top10 holders <50%
 *   - quote token ∈ {WBNB, USDT, BUSD}
 *   - deployer wallet age ≥30 days
 *
 * One pool per evaluation pass. No retries.
 */

const { createLogger }   = require('../../shared/logger');
const { calculateScore } = require('../../shared/scoring');
const { analyzeDeployer } = require('../../shared/deployer');
const { validateAlert }  = require('../../shared/alertSchema');
const { enrichPair }     = require('./enricher');

class Pipeline {
  constructor({ config, storage, dispatch }) {
    this.config   = config;
    this.storage  = storage;
    this.dispatch = dispatch;
    this.log      = createLogger('pipeline');

    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());
  }

  start() { /* watcher-driven; no tick loop */ }
  stop()  { /* no-op */ }

  // ─── Stage 1: quick filter ────────────────────────────────────────────────
  prepareForWatch(evt) {
    const { token0, token1, pool, variant, fee, txHash, blockNumber, detectedAt } = evt;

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

    const payload = {
      pool: p,
      tokenAddress,
      quoteAddress,
      variant,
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

  // ─── Stage 2: liquidity confirmed → schedule evaluation ──────────────────
  async onLiquidityReady(payload) {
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

  // ─── Stage 3: full evaluation ─────────────────────────────────────────────
  async _evaluate(payload) {
    const { pool, tokenAddress, variant } = payload;
    const t = this.config.thresholds;

    // 1. Enrich (DEX Screener + GoPlus, in parallel).
    //    If first attempt misses, retry once after BSC_ENRICH_RETRY_MS.
    //    Rationale: BSC PCS launches often appear on DEX Screener 60-120s
    //    after liquidity is added, which is longer than our indexer-lag
    //    buffer can comfortably wait without delaying alerts.
    const enrichOpts = {
      pairAddress    : pool,
      tokenAddress,
      chainId        : this.config.chainId,
      topN           : 10,
      lpRetryDelayMs : this.config.goplusLpRetryMs || 0,
    };
    // Kick off deployer analysis in parallel with enrichment. It's an
    // independent network call (Alchemy/Ankr) that never throws, so starting
    // it now overlaps its latency with DexScreener+GoPlus instead of paying
    // for it serially after the gates. Consumed at the deployer gate below.
    const deployerPromise = analyzeDeployer(this.config.chainId, tokenAddress);
    let enr = await enrichPair(enrichOpts);

    // Retry loop. DexScreener can take >60s to index a brand-new PancakeSwap
    // pool. Loop up to `enrichRetryAttempts` times with `enrichRetryMs`
    // between attempts.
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

    // 2. Hard gates — order from cheapest to most expensive.
    if (enr.ageMinutes !== null && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: age too old', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
      return;
    }
    // 2026-05-28: hard min-age floor. The 0-min lower bound was letting fresh
    // rugs through in the 3-min window. If the pool isn't old enough yet,
    // DEFER — don't reject — because prepareForWatch already markSeen'd it
    // (line 76) and we'd never see it again. Re-run _evaluate after enough
    // time has elapsed to put us past the floor.
    if (t.minAgeMinutes != null && enr.ageMinutes !== null && enr.ageMinutes < t.minAgeMinutes) {
      const waitSec = Math.ceil((t.minAgeMinutes - enr.ageMinutes) * 60);
      // Cap deferral at maxAgeMinutes so we never queue beyond the upper bound.
      const capSec = Math.max(0, (t.maxAgeMinutes - enr.ageMinutes) * 60);
      const sleepSec = Math.min(waitSec, capSec);
      if (sleepSec <= 0) {
        this.log.info('reject: age window exhausted', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
        return;
      }
      this.log.info('defer: under min-age floor — provisional + re-evaluate', {
        pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes,
        floor: t.minAgeMinutes, sleepSec,
      });
      // B2/F1: fast safety-gated provisional alert now, instead of staying
      // silent for the whole min-age floor. enr already carries GoPlus
      // security (DexScreener path), so the provisional pass reuses it.
      if (!payload._provisionalSent) {
        payload._provisionalSent = true;
        this._provisional(payload, enr, deployerPromise).catch((err) => {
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
    if (!(enr.volume5mUsd >= t.minVolume5mUsd)) {
      this.log.info('reject: vol below floor', { pool, symbol: enr.symbol, volume5mUsd: enr.volume5mUsd });
      return;
    }
    if (!(enr.txns5m >= t.minTxns5m)) {
      this.log.info('reject: txns below floor', { pool, symbol: enr.symbol, txns5m: enr.txns5m });
      return;
    }

    // 3. GoPlus security gates
    const sec = enr.security || {};
    const flags = [];
    // GoPlus outage handling (B8/F11): previously a hard reject. But GoPlus is
    // a single 3rd-party dependency, and a transient outage was silently
    // killing EVERY BSC candidate during the window — including legit launches.
    // Degrade instead: skip the GoPlus-dependent gates (honeypot/tax/LP/holder
    // concentration — their data is absent anyway) and surface a
    // `safety-unverified` flag so the reader knows the security axis wasn't
    // checked. highConviction.js excludes safety-unverified alerts from the
    // master feed, so an unverified pool can never present as high-conviction.
    if (sec.error) {
      this.log.warn('goplus unavailable — degrading (safety-unverified)', {
        tokenAddress, symbol: enr.symbol, error: sec.error,
      });
      flags.push('safety-unverified');
    }
    // sec.sellTax is a fraction (0.05 = 5%). Threshold is in pct. Declared
    // outside the gate block so the PASS log can reference them even on the
    // degraded (sec.error) path, where they stay null.
    const sellTaxPct = sec.sellTax != null ? sec.sellTax * 100 : null;
    const buyTaxPct  = sec.buyTax  != null ? sec.buyTax  * 100 : null;
    if (!sec.error) {
    if (sec.isHoneypot === true) {
      this.log.info('reject: honeypot', { tokenAddress, symbol: enr.symbol });
      return;
    }
    if (sellTaxPct !== null && sellTaxPct > t.maxSellTaxPct) {
      this.log.info('reject: sell tax too high', {
        tokenAddress, symbol: enr.symbol, sellTaxPct: sellTaxPct.toFixed(2), floor: t.maxSellTaxPct,
      });
      return;
    }
    // LP-lock gate: if GoPlus didn't return lp_holders[] (even after retry),
    // treat it as a soft warning rather than a hard reject — GoPlus coverage
    // of brand-new BSC pools is sparse and we don't want to silently drop
    // every fresh launch. The flag will appear in the alert so you can
    // manually verify lock status on Bscscan / PinkLock.
    // 2026-05-28: lp-unknown is now a HARD reject. Previously this was a soft
    // flag, but the 28-05 rug flood showed that pools with no GoPlus lock data
    // are overwhelmingly fresh rugs (real launches index within minutes). If
    // you ever need to manually whitelist, set BSC_MIN_LP_LOCKED_PCT=0 and
    // remove this branch in a config-override commit.
    if (sec.lpLockedPct === null) {
      this.log.info('reject: no LP holder data', {
        tokenAddress, symbol: enr.symbol,
      });
      return;
    } else if (sec.lpLockedPct < t.minLpLockedPct) {
      this.log.info('reject: LP lock too low', {
        tokenAddress, symbol: enr.symbol,
        lpLockedPct: sec.lpLockedPct.toFixed(2), floor: t.minLpLockedPct,
      });
      return;
    } else if (sec.lpLockedPct < 80) {
      // Real lock data but below the original PDF floor — warn.
      flags.push(`lp-locked ${sec.lpLockedPct.toFixed(0)}%`);
    }
    // Same treatment for top-N holders.
    if (sec.topNHoldersPct === null) {
      this.log.info('warn: no holder data — continuing with flag', {
        tokenAddress, symbol: enr.symbol,
      });
      flags.push('holders-unknown');
    } else if (sec.topNHoldersPct > t.maxTop10HoldersPct) {
      this.log.info('reject: top10 concentration too high', {
        tokenAddress, symbol: enr.symbol,
        topNHoldersPct: sec.topNHoldersPct.toFixed(2), floor: t.maxTop10HoldersPct,
      });
      return;
    }

    if (buyTaxPct  !== null && buyTaxPct  > t.maxSellTaxPct) flags.push(`buy tax ${buyTaxPct.toFixed(1)}%`);
    if (sec.isMintable === true)                              flags.push('mintable');
    } // end GoPlus-dependent gates (skipped when sec.error → safety-unverified)

    // 4. Deployer analysis (expensive — last gate)
    // Flag-not-reject pattern (mirrors eth-scanner): serious viral launches
    // (e.g. bSTOCKS, 帕鲁家族) routinely use fresh deployer wallets. Hard
    // rejecting on age silently kills the highest-signal pairs. Surface
    // freshness as a warning flag and let the reader judge.
    const deployer = await deployerPromise;
    if (deployer.hasRugHistory) {
      this.log.info('reject: deployer rug history', { tokenAddress, symbol: enr.symbol });
      return;
    }
    if (deployer.ageDays !== null && deployer.ageDays < t.minDeployerAgeDays) {
      flags.push(`deployer-young ${deployer.ageDays}d (floor ${t.minDeployerAgeDays}d)`);
      this.log.info('flag: deployer under floor (no reject)', {
        tokenAddress, symbol: enr.symbol, ageDays: deployer.ageDays, floor: t.minDeployerAgeDays,
      });
    } else if (deployer.ageDays !== null && deployer.ageDays < 7) {
      // Cleared the floor but still <1wk old — softer warning.
      flags.push(`deployer-fresh ${deployer.ageDays}d`);
    }
    // Provider outage: both Alchemy and Ankr failed, so the deployer axis is
    // unverified (neutral 12/25). Surface it so the reader doesn't mistake the
    // neutral score for a clean check.
    if (deployer.outage) flags.push('deployer-unverified');

    // 5. Score
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd,
      deployer,
      holders     : {
        count     : null,                        // GoPlus doesn't expose total count cheaply
        topNShare : sec.topNHoldersPct != null ? sec.topNHoldersPct / 100 : null,
      },
      tiers       : this.config.tiers,
    });

    // 6. Build alert
    const alert = {
      chain        : 'bsc',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      // Entry price at alert time, consumed by the digest recorder so the
      // daily report can compute true-since-alert performance.
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      volume5mUsd  : enr.volume5mUsd,
      txns5m       : Math.trunc(enr.txns5m),
      holderCount  : null,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      // B2/F1: confirmation pass — the only phase allowed into the
      // high-conviction master feed.
      phase        : 'confirmed',
      flags        : [variant, ...flags],
      links        : {
        dexscreener: enr.links.dexscreener,
        explorer   : enr.links.explorer || `https://bscscan.com/token/${tokenAddress}`,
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
      symbol       : alert.symbol,
      riskScore    : alert.riskScore,
      liquidityUsd : alert.liquidityUsd,
      volume5mUsd  : alert.volume5mUsd,
      txns5m       : alert.txns5m,
      ageMinutes   : alert.ageMinutes,
      sellTaxPct   : sellTaxPct?.toFixed(2),
      lpLockedPct  : sec.lpLockedPct?.toFixed(2),
      top10Pct     : sec.topNHoldersPct?.toFixed(2),
      pool,
    });
    await this.dispatch(alert);
  }

  // ─── Provisional (pre-min-age) alert ───────────────────────────────────
  // B2/F1: a fast "🟡 fresh" alert sent while the pool is still under the
  // min-age floor, reusing the enrichment already in hand. Applies only the
  // rug-suppression gates that matter at t≈0 (liquidity floor, GoPlus
  // honeypot/sell-tax, deployer rug history). Always flagged `provisional`,
  // so highConviction.js keeps it out of the master feed. Never throws.
  async _provisional(payload, enr, deployerPromise) {
    const { pool, tokenAddress, variant } = payload;
    const t = this.config.thresholds;

    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.info('provisional skip: liq below floor', { pool, symbol: enr.symbol });
      return;
    }

    const sec = enr.security || {};
    // No GoPlus data on a brand-new pool → can't clear honeypot risk; don't
    // gamble a provisional ping on an unverified fresh token.
    if (sec.error) {
      this.log.info('provisional skip: safety unverified', { tokenAddress, symbol: enr.symbol });
      return;
    }
    if (sec.isHoneypot === true) {
      this.log.info('provisional skip: honeypot', { tokenAddress, symbol: enr.symbol });
      return;
    }
    const sellTaxPct = sec.sellTax != null ? sec.sellTax * 100 : null;
    if (sellTaxPct !== null && sellTaxPct > t.maxSellTaxPct) {
      this.log.info('provisional skip: sell tax too high', { tokenAddress, symbol: enr.symbol });
      return;
    }

    const deployer = await deployerPromise;
    if (deployer.hasRugHistory) {
      this.log.info('provisional skip: deployer rug history', { tokenAddress, symbol: enr.symbol });
      return;
    }

    const flags = ['provisional', `fresh <${t.minAgeMinutes}m`];
    if (sellTaxPct !== null && sellTaxPct > 5) flags.push(`sell tax ${sellTaxPct.toFixed(1)}%`);
    if (sec.isMintable === true) flags.push('mintable');
    if (deployer.outage) flags.push('deployer-unverified');

    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd,
      deployer,
      holders     : {
        count     : null,
        topNShare : sec.topNHoldersPct != null ? sec.topNHoldersPct / 100 : null,
      },
      tiers       : this.config.tiers,
    });

    const alert = {
      chain        : 'bsc',
      tokenAddress,
      pairAddress  : pool,
      symbol       : enr.symbol || tokenAddress.slice(0, 8),
      name         : enr.name   || enr.symbol || 'Unknown',
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      priceUsd     : Number.isFinite(enr.priceUsd) && enr.priceUsd > 0 ? enr.priceUsd : null,
      volume5mUsd  : enr.volume5mUsd,
      txns5m       : Math.trunc(enr.txns5m),
      holderCount  : null,
      riskScore    : scoring.riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      phase        : 'provisional',
      flags        : [variant, ...flags],
      links        : {
        dexscreener: enr.links.dexscreener,
        explorer   : enr.links.explorer || `https://bscscan.com/token/${tokenAddress}`,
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
