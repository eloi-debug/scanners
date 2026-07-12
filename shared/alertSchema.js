'use strict';

/**
 * alertSchema.js
 * Validates the unified alert object shape produced by every chain scanner.
 *
 * No external dependency (no ajv, no zod) — keeps memory footprint near zero.
 * Validation is structural + light type-check only; semantic checks belong in
 * the per-chain scoring/filter layer.
 *
 * Canonical shape (see project brief, "Shared Alert Schema"):
 *   {
 *     chain: 'base'|'bsc'|'hyperliquid'|'ton'|'tron',
 *     tokenAddress: string,
 *     pairAddress: string|null,        // null for Hyperliquid (CLOB)
 *     symbol: string,
 *     name: string,
 *     ageMinutes: number,
 *     liquidityUsd: number,
 *     volume5mUsd: number,
 *     txns5m: number,
 *     holderCount: number|null,
 *     riskScore: number,               // 0..100
 *     subScores: {
 *       liquidity: number,             // 0..25
 *       volumeRatio: number,           // 0..25
 *       deployer: number,              // 0..25
 *       holders: number                // 0..25
 *     },
 *     reasons: string[],
 *     flags: string[],
 *     links: { dexscreener: string, explorer: string, chart: string },
 *     detectedAt: string               // ISO-8601
 *   }
 */

const CHAINS = new Set(['base', 'bsc', 'hyperliquid', 'ton', 'tron', 'robinhood']);

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isStr(v) {
  return typeof v === 'string' && v.length > 0;
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function inRange(v, min, max) {
  return isFiniteNum(v) && v >= min && v <= max;
}

function isIsoDate(v) {
  if (typeof v !== 'string') return false;
  const d = new Date(v);
  return !isNaN(d.getTime()) && v.includes('T');
}

/**
 * Validate an alert object.
 * @param {*} a
 * @returns {{valid: boolean, errors: string[]}}
 */
function validateAlert(a) {
  const errors = [];

  if (!a || typeof a !== 'object') {
    return { valid: false, errors: ['alert must be an object'] };
  }

  if (!CHAINS.has(a.chain))           errors.push(`chain must be one of ${[...CHAINS].join('|')}; got "${a.chain}"`);
  if (!isStr(a.tokenAddress))         errors.push('tokenAddress must be a non-empty string');
  if (a.pairAddress !== null && !isStr(a.pairAddress)) {
    errors.push('pairAddress must be a non-empty string or null');
  }
  if (!isStr(a.symbol))               errors.push('symbol must be a non-empty string');
  if (!isStr(a.name))                 errors.push('name must be a non-empty string');
  if (!isFiniteNum(a.ageMinutes) || a.ageMinutes < 0)
                                      errors.push('ageMinutes must be a non-negative number');
  if (!isFiniteNum(a.liquidityUsd) || a.liquidityUsd < 0)
                                      errors.push('liquidityUsd must be a non-negative number');
  if (!isFiniteNum(a.volume5mUsd) || a.volume5mUsd < 0)
                                      errors.push('volume5mUsd must be a non-negative number');
  if (!Number.isInteger(a.txns5m) || a.txns5m < 0)
                                      errors.push('txns5m must be a non-negative integer');
  if (a.holderCount !== null && !(Number.isInteger(a.holderCount) && a.holderCount >= 0)) {
    errors.push('holderCount must be a non-negative integer or null');
  }
  if (!inRange(a.riskScore, 0, 100))  errors.push('riskScore must be 0..100');

  if (!a.subScores || typeof a.subScores !== 'object') {
    errors.push('subScores must be an object');
  } else {
    if (!inRange(a.subScores.liquidity,   0, 25)) errors.push('subScores.liquidity must be 0..25');
    if (!inRange(a.subScores.volumeRatio, 0, 25)) errors.push('subScores.volumeRatio must be 0..25');
    if (!inRange(a.subScores.deployer,    0, 25)) errors.push('subScores.deployer must be 0..25');
    if (!inRange(a.subScores.holders,     0, 25)) errors.push('subScores.holders must be 0..25');
  }

  if (!isStringArray(a.reasons))      errors.push('reasons must be an array of strings');
  if (!isStringArray(a.flags))        errors.push('flags must be an array of strings');

  if (!a.links || typeof a.links !== 'object') {
    errors.push('links must be an object');
  } else {
    if (!isStr(a.links.dexscreener))  errors.push('links.dexscreener must be a non-empty string');
    if (!isStr(a.links.explorer))     errors.push('links.explorer must be a non-empty string');
    if (!isStr(a.links.chart))        errors.push('links.chart must be a non-empty string');
  }

  if (!isIsoDate(a.detectedAt))       errors.push('detectedAt must be an ISO-8601 string');

  return { valid: errors.length === 0, errors };
}

/**
 * Assert-style helper. Throws if invalid. Returns the alert object for chaining.
 * @param {object} alert
 * @returns {object}
 */
function assertAlert(alert) {
  const { valid, errors } = validateAlert(alert);
  if (!valid) {
    const e = new Error(`Invalid alert: ${errors.join('; ')}`);
    e.validationErrors = errors;
    throw e;
  }
  return alert;
}

module.exports = { validateAlert, assertAlert, CHAINS };
