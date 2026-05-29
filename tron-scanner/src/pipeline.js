'use strict';

/**
 * pipeline.js — Tron graduation candidate lifecycle.
 *
 *   graduationTracker → onGraduation() → enrich (token meta, liquidity,
 *   holders, dev share) → PDF hard-gate → score → dispatch.
 *
 * PDF hard gates (the only ones — anything that fails is dropped):
 *   • Time since SunSwap listing  ≤ 10 min
 *   • Liquidity USD at listing    ≥ $8,000
 *   • Holder count                ≥ 50    (estimate flagged if exact unknown)
 *   • Dev wallet share            < 10%   (rejection)
 *
 * 5-min volume is not gated for Tron (per task brief): the pair is by
 * definition ≤10 min old at evaluation time so a 5-min window starting from
 * pair creation is effectively the whole life of the market — there's no
 * meaningful "5m vol vs prior 5m" ratio. We pass 0 to the shared scoring
 * engine for the volume sub-score; the engine returns 0 points for the
 * volumeRatio slot. That's intentional: scoring is then weighted on
 * liquidity (25), deployer/dev-share (25), holder count (25), and bonuses.
 *
 * Bonuses (added after the base score, total clamped at 100):
 *   +5  if dev wallet share < 5%
 *   +5  if holder count    > 100
 *
 * Channel routing (done in index.js makeDispatcher):
 *   - TRON_CHAT_ID              — every pass
 *   - HIGH_CONVICTION_CHAT_ID   — score ≥ HIGH_CONVICTION_THRESHOLD (default 80)
 */

const { createLogger }    = require('../../shared/logger');
const { calculateScore }  = require('../../shared/scoring');
const { validateAlert }   = require('../../shared/alertSchema');

const { getTokenMeta, getPairLiquidity } = require('./tron/sunswapEnricher');
const { getHolderCount }       = require('./tron/holderCount');
const { getDevWalletShare }    = require('./tron/devWalletShare');

class Pipeline {
  constructor({ config, storage, dispatch }) {
    this.config   = config;
    this.storage  = storage;
    this.dispatch = dispatch;
    this.log      = createLogger('pipeline');
  }

  start() { /* event-driven */ }
  stop()  { /* no-op */ }

  /**
   * Public entrypoint — called by graduationTracker on each detected
   * graduation (TokenLaunched or watchlist sweep). We dedupe by token
   * address, then run the evaluation immediately (the pair is already
   * live and on the clock against the 10-minute window).
   */
  async onGraduation(evt) {
    const { tokenAddr, pairAddr } = evt;
    if (!tokenAddr || !pairAddr) return;

    if (this.storage.hasSeen(tokenAddr)) {
      this.log.debug('graduation already alerted, skipping', { tokenAddr });
      return;
    }
    // Reserve the dedupe slot up-front so a concurrent retry can't double-fire.
    this.storage.markSeen(tokenAddr);

    try {
      await this._evaluate(evt);
    } catch (err) {
      this.log.error('evaluation threw', {
        tokenAddr, error: err.message, stack: err.stack,
      });
    }
  }

  async _evaluate(evt) {
    const { tokenAddr, pairAddr, creator, gradAt, source, gradTxId } = evt;
    const t = this.config.thresholds;
    const tronGridUrl = this.config.endpoints.tronGrid;
    const tronScanUrl = this.config.endpoints.tronScan;

    // ── Age gate (10-minute window) ───────────────────────────────────────
    const now = Date.now();
    const gradAtMs = Number.isFinite(gradAt) ? gradAt : now;
    const ageMinutes = (now - gradAtMs) / 60_000;
    if (ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: pair too old', { tokenAddr, ageMinutes, max: t.maxAgeMinutes });
      return;
    }

    const flags = [`source:${source || 'TokenLaunched'}`, 'dex:sunswap-v2'];

    // ── Token metadata ────────────────────────────────────────────────────
    const meta = await getTokenMeta({ tronGridUrl, tokenBase58: tokenAddr });
    if (!meta.ok || !meta.symbol) {
      this.log.info('reject: token metadata unavailable', { tokenAddr, error: meta.error });
      return;
    }

    // ── Pair liquidity (hard gate $8k) ────────────────────────────────────
    const liq = await getPairLiquidity({
      tronGridUrl,
      pairBase58 : pairAddr,
      wtrxBase58 : this.config.knownAddrs.WTRX,
    });
    if (!liq.ok || !Number.isFinite(liq.liquidityUsd)) {
      this.log.info('reject: pair liquidity unreadable', { pairAddr, error: liq.error });
      return;
    }
    if (liq.liquidityUsd < t.minLiquidityUsd) {
      this.log.info('reject: liquidity below floor', {
        tokenAddr, liquidityUsd: liq.liquidityUsd, floor: t.minLiquidityUsd,
      });
      return;
    }

    // ── Holder count (hard gate ≥ 50) ─────────────────────────────────────
    const hc = await getHolderCount({ tronScanUrl, tronGridUrl, tokenBase58: tokenAddr });
    let holderCount = null;
    if (hc.ok && Number.isInteger(hc.count)) {
      holderCount = hc.count;
      if (hc.source === 'estimated') flags.push('holder-count-estimated');
      if (holderCount < t.minHolders) {
        this.log.info('reject: holder count below floor', {
          tokenAddr, holderCount, floor: t.minHolders, source: hc.source,
        });
        return;
      }
    } else {
      // Holders unknown → conservative: reject (per PDF "≥ 50 wallets" is a
      // hard gate). Flag it for ops visibility.
      this.log.info('reject: holder count unavailable', { tokenAddr, error: hc.error });
      return;
    }

    // ── Dev wallet share (hard gate < 10%) ────────────────────────────────
    let devShare = null;
    if (creator) {
      const ds = await getDevWalletShare({
        tronGridUrl,
        tokenBase58   : tokenAddr,
        creatorBase58 : creator,
        totalSupply   : meta.totalSupply,
      });
      if (ds.ok) {
        devShare = ds.share;
        if (devShare * 100 >= t.maxDevWalletPct) {
          this.log.info('reject: dev wallet share too high', {
            tokenAddr, creator, devSharePct: (devShare * 100).toFixed(2), floor: t.maxDevWalletPct,
          });
          return;
        }
      } else {
        // Without dev share we can't enforce the PDF gate → reject conservatively.
        this.log.info('reject: dev share unreadable', { tokenAddr, error: ds.error });
        return;
      }
    } else {
      // Without a creator address from TokenCreate, we can't compute share.
      // Per the PDF spec, dev-share is a hard gate — reject and flag.
      this.log.info('reject: creator unknown (likely missed TokenCreate)', { tokenAddr });
      return;
    }

    // ── Scoring ───────────────────────────────────────────────────────────
    // The shared engine wants a `deployer.score` (0..25). We map dev-share
    // to a 25-point sub-score: lower share is healthier.
    const deployerSubScore = mapDevShareToScore(devShare);

    const scoring = calculateScore({
      liquidityUsd: liq.liquidityUsd,
      volume5mUsd : 0,            // see header — vol gating skipped for fresh grads
      deployer    : { score: deployerSubScore },
      holders     : {
        count     : holderCount,
        topNShare : devShare,     // we score the dev share through the holders slot
      },
      tiers       : this.config.tronTiers,
    });

    let riskScore = scoring.riskScore;
    const bonuses = [];
    if (devShare !== null && devShare * 100 < 5)        { riskScore += 5; bonuses.push('+5 dev share < 5%'); }
    if (Number.isFinite(holderCount) && holderCount > 100) { riskScore += 5; bonuses.push('+5 holders > 100'); }
    if (riskScore > 100) riskScore = 100;
    if (bonuses.length) scoring.reasons = scoring.reasons.concat(bonuses);

    // ── Build & validate alert ────────────────────────────────────────────
    const alert = {
      chain        : 'tron',
      tokenAddress : tokenAddr,
      pairAddress  : pairAddr,
      symbol       : sanitizeShort(meta.symbol, 24),
      name         : sanitizeShort(meta.name || meta.symbol, 64),
      ageMinutes   : Math.max(0, ageMinutes),
      liquidityUsd : liq.liquidityUsd,
      volume5mUsd  : 0,
      txns5m       : 0,
      holderCount  : Number.isInteger(holderCount) ? holderCount : null,
      riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      flags        : flags.concat(devShare !== null
        ? [`dev-share:${(devShare * 100).toFixed(2)}%`]
        : []
      ),
      links        : buildLinks({ tokenAddr, pairAddr, gradTxId }),
      detectedAt   : new Date().toISOString(),
    };

    const v = validateAlert(alert);
    if (!v.valid) {
      this.log.error('alert failed schema validation', {
        tokenAddr, errors: v.errors,
      });
      return;
    }

    this.log.info('TRON PASS → dispatching', {
      symbol: alert.symbol, riskScore: alert.riskScore,
      liquidityUsd: alert.liquidityUsd, holderCount: alert.holderCount,
      devSharePct: devShare !== null ? (devShare * 100).toFixed(2) : null,
      ageMinutes: alert.ageMinutes.toFixed(2), source,
    });
    await this.dispatch(alert);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Map dev-wallet share to the 0..25 deployer sub-score.
 *   <  2%  → 25
 *   <  5%  → 20
 *   <  7%  → 15
 *   <  9%  → 10
 *   ≥  9%  → 5         (still under the 10% gate but tight)
 *   null   → 12        (neutral fallback; in this pipeline we never reach
 *                       this path because dev-share-unknown is a rejection)
 */
function mapDevShareToScore(share) {
  if (share == null || !Number.isFinite(share)) return 12;
  const pct = share * 100;
  if (pct < 2) return 25;
  if (pct < 5) return 20;
  if (pct < 7) return 15;
  if (pct < 9) return 10;
  return 5;
}

function sanitizeShort(s, max) {
  const str = String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (str.length === 0) return 'UNKNOWN';
  return str.length > max ? str.slice(0, max) : str;
}

function buildLinks({ tokenAddr, pairAddr, gradTxId }) {
  return {
    dexscreener: `https://dexscreener.com/tron/${pairAddr}`,
    explorer   : `https://tronscan.org/#/token20/${tokenAddr}`,
    chart      : gradTxId
      ? `https://tronscan.org/#/transaction/${gradTxId}`
      : `https://tronscan.org/#/contract/${pairAddr}`,
  };
}

module.exports = { Pipeline, _mapDevShareToScore: mapDevShareToScore };
