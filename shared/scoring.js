'use strict';

/**
 * scoring.js
 * Unified 0–100 risk-quality score for new-pair alerts.
 *
 * Four 0–25 sub-scores:
 *   1. liquidity      — depth of USD liquidity vs. chain-specific tiers
 *   2. volumeRatio    — 5m volume / liquidity ratio (healthy churn vs. wash)
 *   3. deployer       — passed through from shared/deployer.js (already 0..25)
 *   4. holders        — top-N concentration vs. holder count
 *
 * The scoring engine is intentionally chain-aware: each scanner passes its own
 * `tiers` (liquidity ladder + top-N config) so the same engine handles Base's
 * $8K floor, BSC's $10K floor, TON's $5K floor, etc.
 *
 * Output:
 *   {
 *     riskScore: number (0..100),
 *     subScores: { liquidity, volumeRatio, deployer, holders },
 *     reasons: string[]   // human-readable, one per non-zero contribution
 *   }
 */

const DEFAULT_TIERS = {
  // Liquidity ladder (USD). Hitting tier N awards N*5 points, capped at 25.
  liquidityLadder: [5_000, 10_000, 25_000, 50_000, 100_000],
  // Volume/liquidity ratio ladder (5m volume / current liquidity).
  // Healthy churn: 0.05–0.5. Wash-trade signal: >2.
  volumeRatioBands: [
    { min: 0.50, max: 2.00, points: 25, reason: '5m vol/liq ratio in ideal band (0.5–2.0)' },
    { min: 0.20, max: 0.50, points: 20, reason: '5m vol/liq ratio healthy (0.2–0.5)' },
    { min: 0.10, max: 0.20, points: 14, reason: '5m vol/liq ratio modest (0.1–0.2)' },
    { min: 0.05, max: 0.10, points: 8,  reason: '5m vol/liq ratio low (0.05–0.1)' },
    { min: 2.00, max: 5.00, points: 8,  reason: '5m vol/liq ratio elevated (2–5×, watch for wash)' },
    { min: 5.00, max: Infinity, points: 2, reason: '5m vol/liq ratio extreme (>5×, likely wash)' },
  ],
  // Holder concentration thresholds. We grade top-N share (N = topNHolders).
  // Default config — chain scanners override topNHolders to match PDF spec.
  topNHolders: 5,
  holderRules: {
    // Top-N share -> deduction profile.
    excellentMax: 0.25,  // <=25% → full 15
    goodMax     : 0.40,  // <=40% → 10
    okMax       : 0.55,  // <=55% → 5
    // Plus a small holder-count bonus (encourages real distribution).
    countTiers  : [50, 200, 1000], // +2 each
  },
};

/**
 * Liquidity sub-score (0..25).
 */
function scoreLiquidity(liquidityUsd, ladder) {
  if (!Number.isFinite(liquidityUsd) || liquidityUsd <= 0) {
    return { score: 0, reason: 'liquidity unknown or zero' };
  }
  let tier = 0;
  for (const floor of ladder) if (liquidityUsd >= floor) tier += 1;
  const score = Math.min(25, tier * 5);
  return { score, reason: `liquidity $${Math.round(liquidityUsd).toLocaleString()} (tier ${tier}/${ladder.length})` };
}

/**
 * Volume/liquidity ratio sub-score (0..25).
 *
 * The bands are defined over a 5-minute volume window. Some chains can only
 * sample a shorter window cheaply (e.g. the Base on-chain enricher reads ~20s
 * of Swap logs). Pass `windowSec` so the sample is normalized to a 5-min
 * estimate before computing the ratio — otherwise a 20s sample is graded as
 * if it were 5 minutes and lands ~15× too low. `windowSec` defaults to 300
 * (no scaling) to preserve behavior for chains that already report 5m volume.
 */
function scoreVolumeRatio(volume5mUsd, liquidityUsd, bands, windowSec = 300) {
  if (!Number.isFinite(volume5mUsd) || !Number.isFinite(liquidityUsd) || liquidityUsd <= 0) {
    return { score: 0, reason: 'volume or liquidity unknown' };
  }
  const w = Number.isFinite(windowSec) && windowSec > 0 ? windowSec : 300;
  const vol5m = w === 300 ? volume5mUsd : volume5mUsd * (300 / w);
  const ratio = vol5m / liquidityUsd;
  const note = w === 300 ? '' : ` [~5m est from ${w}s sample]`;
  for (const band of bands) {
    if (ratio >= band.min && ratio < band.max) {
      return { score: band.points, reason: `${band.reason} (ratio ${ratio.toFixed(2)})${note}` };
    }
  }
  return { score: 0, reason: `5m vol/liq ratio out of band (${ratio.toFixed(2)})${note}` };
}

/**
 * Holder distribution sub-score (0..25).
 *
 * @param {object} holderData
 * @param {number|null} holderData.count
 * @param {number|null} holderData.topNShare - fraction 0..1 of supply held by top N
 * @param {number} topN - which "N" the topNShare refers to (logged for clarity)
 * @param {object} rules - holderRules
 */
function scoreHolders(holderData, topN, rules) {
  const { count, topNShare } = holderData || {};
  if (topNShare === null || topNShare === undefined || !Number.isFinite(topNShare)) {
    // Unknown distribution → conservative middle score; chain may not expose this cheaply.
    return { score: 8, reason: 'holder distribution unknown' };
  }

  let score = 0;
  let reason;
  if (topNShare <= rules.excellentMax) {
    score = 15;
    reason = `top ${topN} concentration ${(topNShare * 100).toFixed(0)}% — healthy`;
  } else if (topNShare <= rules.goodMax) {
    score = 10;
    reason = `top ${topN} concentration ${(topNShare * 100).toFixed(0)}% — acceptable`;
  } else if (topNShare <= rules.okMax) {
    score = 5;
    reason = `top ${topN} concentration ${(topNShare * 100).toFixed(0)}% — elevated`;
  } else {
    score = 0;
    reason = `top ${topN} concentration ${(topNShare * 100).toFixed(0)}% — too high`;
  }

  // Holder count bonus.
  if (Number.isInteger(count) && count > 0) {
    let bonus = 0;
    for (const floor of rules.countTiers) if (count >= floor) bonus += 2;
    if (bonus > 0) reason += `; ${count} holders (+${bonus})`;
    score = Math.min(25, score + bonus);
  }

  return { score, reason };
}

/**
 * Calculate the unified score.
 *
 * @param {object} rawData
 * @param {number}  rawData.liquidityUsd
 * @param {number}  rawData.volume5mUsd
 * @param {number}  [rawData.volumeWindowSec] - actual sample window in seconds
 *                  (default 300). Volume is normalized to 5 min for scoring.
 * @param {object}  rawData.deployer       - { score: 0..25 } from analyzeDeployer
 * @param {object}  rawData.holders        - { count: number|null, topNShare: number|null }
 * @param {object}  [rawData.tiers]        - chain-specific overrides for DEFAULT_TIERS
 * @returns {{riskScore:number, subScores:object, reasons:string[]}}
 */
function calculateScore(rawData) {
  const tiers = { ...DEFAULT_TIERS, ...(rawData.tiers || {}) };
  const holderRules = { ...DEFAULT_TIERS.holderRules, ...(rawData.tiers?.holderRules || {}) };
  const topN = tiers.topNHolders ?? DEFAULT_TIERS.topNHolders;

  const liq = scoreLiquidity(rawData.liquidityUsd, tiers.liquidityLadder);
  const vol = scoreVolumeRatio(
    rawData.volume5mUsd, rawData.liquidityUsd, tiers.volumeRatioBands, rawData.volumeWindowSec);
  const dep = (rawData.deployer && Number.isFinite(rawData.deployer.score))
    ? { score: Math.max(0, Math.min(25, rawData.deployer.score)), reason: deployerReason(rawData.deployer) }
    : { score: 12, reason: 'deployer info unavailable (neutral)' };
  const hld = scoreHolders(rawData.holders || {}, topN, holderRules);

  const subScores = {
    liquidity   : liq.score,
    volumeRatio : vol.score,
    deployer    : dep.score,
    holders     : hld.score,
  };
  const riskScore = subScores.liquidity + subScores.volumeRatio + subScores.deployer + subScores.holders;

  const reasons = [];
  if (liq.score > 0) reasons.push(liq.reason);
  if (vol.score > 0) reasons.push(vol.reason);
  if (dep.score > 0) reasons.push(dep.reason);
  if (hld.score > 0) reasons.push(hld.reason);
  // Always surface high-impact concerns even if they zeroed the sub-score.
  if (liq.score === 0) reasons.push(liq.reason);
  if (rawData.deployer && rawData.deployer.hasRugHistory) reasons.push('deployer has rug-history pattern');

  return { riskScore, subScores, reasons };
}

function deployerReason(deployer) {
  if (deployer.hasRugHistory) return 'deployer flagged: rug-history pattern';
  if (Number.isInteger(deployer.ageDays) && deployer.ageDays > 0) {
    return `deployer wallet ${deployer.ageDays}d old, ${deployer.priorContracts ?? '?'} prior contracts`;
  }
  return `deployer credibility score ${deployer.score}/25`;
}

module.exports = { calculateScore, DEFAULT_TIERS };
