'use strict';

/**
 * pipeline.js — TON pool candidate lifecycle.
 *
 *   Poller → onNewPool() → defer if too young (briefly) → _evaluate() →
 *   enrich (liquidity, vol5m, tx5m) → fetch jetton meta → holder concentration
 *   → creator wallet age → social check (soft) → threshold gate → scoring →
 *   alert dispatch.
 *
 * The scoring uses `shared/scoring.calculateScore`, whose 4×25 sub-score layout
 * is what `shared/alertSchema` insists on. Mapping from the PDF's components:
 *
 *   shared sub-score      ← TON-scanner concept
 *   ──────────────────    ──────────────────────────────────────────────────
 *   liquidity (0..25)     ← liquidity tier vs. tonTiers.liquidityLadder
 *   volumeRatio (0..25)   ← 5m vol / liquidity ratio (catches wash too)
 *   deployer  (0..25)     ← creator-wallet-age tier (7d/14d/30d/90d)
 *   holders   (0..25)     ← top-5 concentration vs. tonTiers.holderRules
 *
 * Bonuses (+5 verified Jetton, +5 tg-found) are added post-score and the total
 * is clamped to 100 — the schema's riskScore upper bound.
 */

const { createLogger }    = require('../../shared/logger');
const { calculateScore }  = require('../../shared/scoring');
const { validateAlert }   = require('../../shared/alertSchema');

const { enrichPool }              = require('./ton/enricher');
const { getJettonMeta }           = require('./ton/jettonMetadata');
const { getHolderConcentration }  = require('./ton/holderConcentration');
const { getWalletAgeDays }        = require('./ton/creatorWalletAge');
const { checkJettonSocial }       = require('./ton/socialCheck');

// Defer evaluation by 60s after first sight so 5-min stats have something
// to count. Pair-age budget is 15 min so the defer leaves 14 min of headroom.
const EVALUATE_DEFER_MS = 60_000;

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
   * Public entrypoint. Called by stonfi/dedust pollers on `newPool`.
   * Records the first-seen time and schedules evaluation after a brief defer.
   */
  onNewPool(evt) {
    const { source, pool } = evt || {};
    if (!source || !pool || !pool.address) return;

    const key = `${source}:${pool.address}`;
    if (this.storage.hasSeen(key)) {
      this.log.debug('pool already seen, skipping', { key });
      return;
    }
    this.storage.markSeen(key);

    this.log.info('new pool detected — deferring eval', {
      source, pool: pool.address, deferMs: EVALUATE_DEFER_MS,
    });

    setTimeout(() => {
      this._evaluate(evt).catch((err) => {
        this.log.error('evaluation threw', {
          source, pool: pool.address, error: err.message, stack: err.stack,
        });
      });
    }, EVALUATE_DEFER_MS).unref();
  }

  // ════════════════════════════════════════════════════════════════════════
  // Evaluation
  // ════════════════════════════════════════════════════════════════════════

  async _evaluate(evt) {
    const { source, pool } = evt;
    const t = this.config.thresholds;
    const key = `${source}:${pool.address}`;
    const firstSeenAt = this.storage.firstSeenAt(key) || Date.now();
    const ageMinutes  = (Date.now() - firstSeenAt) / 60_000;

    // ── Age cap ───────────────────────────────────────────────────────────
    if (ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: pool too old', { source, pool: pool.address, ageMinutes });
      return;
    }

    // ── Resolve token0/1 metadata (skip native TON sentinel) ──────────────
    const tonApi = this.config.endpoints.tonApi;
    const isNativeSide = (a) => a === this.config.knownAssets.pTONSentinel || a === 'native:ton';

    const [m0r, m1r] = await Promise.all([
      isNativeSide(pool.token0) ? Promise.resolve({ ok: true, meta: null }) : getJettonMeta(tonApi, pool.token0),
      isNativeSide(pool.token1) ? Promise.resolve({ ok: true, meta: null }) : getJettonMeta(tonApi, pool.token1),
    ]);
    const token0Meta = m0r.ok ? m0r.meta : null;
    const token1Meta = m1r.ok ? m1r.meta : null;

    // ── Enrich (liquidity USD, 5m vol, 5m tx) ─────────────────────────────
    const enr = await enrichPool({ config: this.config, pool, token0Meta, token1Meta, source });
    if (!enr.ok) {
      this.log.info('reject: enrichment failed', { source, pool: pool.address, reason: enr.reason });
      return;
    }

    const flags = [source, `dex:${source}${pool.version ? '-' + pool.version : ''}`];
    if (enr.quoteSide === 'TON' && !enr.liquidityUsd) flags.push('missing-ton-price');

    // ── Hard gate: liquidity ──────────────────────────────────────────────
    if (!(enr.liquidityUsd >= t.minLiquidityUsd)) {
      this.log.info('reject: liquidity below floor', {
        source, pool: pool.address, liquidityUsd: enr.liquidityUsd, floor: t.minLiquidityUsd,
      });
      return;
    }

    // ── Hard gate: 5m vol & tx (with vol-unknown leniency only when count = 0 too) ─
    if (enr.volume5mUsd === null) {
      flags.push('vol-unknown');
    } else if (!(enr.volume5mUsd >= t.minVolume5mUsd)) {
      this.log.info('reject: 5m vol below floor', {
        source, pool: pool.address, vol: enr.volume5mUsd, floor: t.minVolume5mUsd,
      });
      return;
    }
    if (enr.txns5m === null) {
      flags.push('tx-unknown');
    } else if (!(enr.txns5m >= t.minTxns5m)) {
      this.log.info('reject: 5m tx below floor', {
        source, pool: pool.address, txns: enr.txns5m, floor: t.minTxns5m,
      });
      return;
    }

    // ── Base Jetton meta (the non-quote side) ─────────────────────────────
    const baseMeta = enr.baseMeta;
    if (!baseMeta || !baseMeta.symbol) {
      this.log.info('reject: base jetton metadata unavailable', {
        source, pool: pool.address, baseAddr: enr.baseJettonAddr,
      });
      return;
    }

    // ── Holder concentration (hard gate) + dev-wallet flag ────────────────
    const hc = await getHolderConcentration(
      tonApi, baseMeta.address, baseMeta.totalSupply, baseMeta.adminAddress,
    );
    let topNShare = null;
    let deployerShare = null;
    if (!hc.ok) {
      flags.push('holders-unknown');
    } else {
      topNShare = hc.topNShare;
      deployerShare = hc.deployerShare;
      if (topNShare !== null && topNShare * 100 > t.maxTop5HoldersPct) {
        this.log.info('reject: top5 concentration', {
          source, pool: pool.address, topNSharePct: (topNShare * 100).toFixed(1),
        });
        return;
      }
      if (deployerShare !== null && deployerShare * 100 > t.devWalletFlagPct) {
        flags.push('dev-wallet-heavy');
      }
    }

    // ── Creator wallet age (hard gate: ≥ 7 days) ──────────────────────────
    let creatorAgeDays = null;
    if (baseMeta.adminAddress) {
      const w = await getWalletAgeDays(tonApi, baseMeta.adminAddress);
      creatorAgeDays = w.ok ? w.ageDays : null;
      if (creatorAgeDays !== null && creatorAgeDays < t.minCreatorAgeDays) {
        this.log.info('reject: creator wallet too young', {
          source, pool: pool.address, ageDays: creatorAgeDays, floor: t.minCreatorAgeDays,
        });
        return;
      }
      if (creatorAgeDays === null) flags.push('creator-age-unknown');
    } else {
      // No admin → renounced or unset; not a rejection but worth flagging.
      flags.push('no-admin');
    }

    // ── Social check (SOFT; never rejects) ────────────────────────────────
    try {
      const tag = await checkJettonSocial(this.config.telegramBotToken, baseMeta.symbol);
      flags.push(tag);
    } catch (err) {
      flags.push('tg-check-failed');
    }
    if (baseMeta.verification === 'whitelist') flags.push('verified-jetton');

    // ── Score (shared scoring engine, 4×25; bonuses applied after) ────────
    const deployerSubScore = mapCreatorAgeToScore(creatorAgeDays);
    const scoring = calculateScore({
      liquidityUsd: enr.liquidityUsd,
      volume5mUsd : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      deployer    : { score: deployerSubScore, ageDays: creatorAgeDays },
      holders     : { count: baseMeta.holdersCount, topNShare },
      tiers       : this.config.tonTiers,
    });

    let riskScore = scoring.riskScore;
    const bonuses = [];
    if (flags.includes('tg-found'))         { riskScore += 5; bonuses.push('+5 tg-found'); }
    if (flags.includes('verified-jetton'))  { riskScore += 5; bonuses.push('+5 verified-jetton'); }
    if (riskScore > 100) riskScore = 100;
    if (bonuses.length) scoring.reasons = scoring.reasons.concat(bonuses);

    // ── Build alert ───────────────────────────────────────────────────────
    const alert = {
      chain        : 'ton',
      tokenAddress : baseMeta.address,
      pairAddress  : pool.address,
      symbol       : baseMeta.symbol,
      name         : baseMeta.name || baseMeta.symbol,
      ageMinutes   : Math.max(0, ageMinutes),
      liquidityUsd : enr.liquidityUsd,
      volume5mUsd  : enr.volume5mUsd == null ? 0 : enr.volume5mUsd,
      txns5m       : enr.txns5m == null ? 0 : Math.trunc(enr.txns5m),
      holderCount  : Number.isInteger(baseMeta.holdersCount) ? baseMeta.holdersCount : null,
      riskScore,
      subScores    : scoring.subScores,
      reasons      : scoring.reasons,
      flags,
      links        : buildLinks(source, baseMeta.address, pool.address),
      detectedAt   : new Date().toISOString(),
    };

    const { valid, errors } = validateAlert(alert);
    if (!valid) {
      this.log.error('alert failed schema validation', {
        errors, source, pool: pool.address, baseAddr: baseMeta.address,
      });
      return;
    }

    this.log.info('TON PASS → dispatching', {
      symbol: alert.symbol, riskScore: alert.riskScore, liquidityUsd: alert.liquidityUsd,
      volume5mUsd: alert.volume5mUsd, txns5m: alert.txns5m, flags: alert.flags,
    });
    await this.dispatch(alert);
  }
}

/**
 * Map creator-wallet age (days) to the 0..25 deployer sub-score.
 * PDF says: 7d=40, 14d=60, 30d=80, 90d=100 (on a 0..100 component).
 * Scaled to the shared engine's 0..25:
 *   <7d        → 0     (hard-gated out earlier; still safe here)
 *   7..14d     → 10    (≈40/100 × 25)
 *   14..30d    → 15    (≈60/100 × 25)
 *   30..90d    → 20    (≈80/100 × 25)
 *   ≥90d       → 25
 *   unknown    → 12    (neutral, matches shared scoring's default)
 */
function mapCreatorAgeToScore(ageDays) {
  if (ageDays === null || ageDays === undefined) return 12;
  if (ageDays < 7)  return 0;
  if (ageDays < 14) return 10;
  if (ageDays < 30) return 15;
  if (ageDays < 90) return 20;
  return 25;
}

function buildLinks(source, baseAddr, poolAddr) {
  const dex = source === 'stonfi'
    ? `https://app.ston.fi/swap?ft=TON&tt=${baseAddr}`
    : `https://dedust.io/swap/TON/${baseAddr}`;
  return {
    dexscreener: `https://dexscreener.com/ton/${poolAddr}`,
    explorer   : `https://tonviewer.com/${baseAddr}`,
    chart      : dex,
  };
}

module.exports = { Pipeline, _mapCreatorAgeToScore: mapCreatorAgeToScore };
