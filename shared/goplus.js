'use strict';

/**
 * goplus.js
 * GoPlus Security API client (EVM token safety check).
 *
 *   - No auth required (free, open API).
 *   - https://api.gopluslabs.io/api/v1/token_security/{chainId}?contract_addresses=0x...
 *   - Returns canonicalised flags: { isHoneypot, buyTax, sellTax, isMintable, lpLocked,
 *     ownerRenounced, raw } or { error: true, reason } on failure.
 *   - 3-second timeout, ONE retry with backoff, then graceful fallback. The scanner
 *     must NEVER crash because of a GoPlus blip.
 *   - Used by Base + BSC. Hyperliquid/TON/Tron skip this module entirely.
 *
 * Chain-ID map (matches GoPlus docs):
 *   ethereum=1, bsc=56, base=8453, arbitrum=42161, optimism=10, polygon=137 ...
 */

const { createLogger } = require('./logger');
const log = createLogger('goplus');

const API_BASE     = 'https://api.gopluslabs.io/api/v1/token_security';
const TIMEOUT_MS   = parseInt(process.env.GOPLUS_TIMEOUT_MS, 10) || 3000;
const RETRY_DELAY  = parseInt(process.env.GOPLUS_RETRY_DELAY_MS, 10) || 500;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** GoPlus returns string '1'/'0' for booleans. Normalise. */
function asBool(v) {
  if (v === '1' || v === 1 || v === true)  return true;
  if (v === '0' || v === 0 || v === false) return false;
  return null; // unknown / not_supported
}

/** GoPlus tax fields are strings like "0.05" meaning 5%. Return as fraction or null. */
function asTax(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

async function fetchOnce(chainId, tokenAddress) {
  const url = `${API_BASE}/${chainId}?contract_addresses=${tokenAddress.toLowerCase()}`;
  const ctrl = new AbortController();
  const timeoutHandle = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return { error: true, reason: `HTTP ${res.status}` };
    const json = await res.json();
    // Top-level shape: { code, message, result: { '<addr-lowercase>': {...token-fields} } }
    if (json.code !== 1 && json.code !== 200) {
      return { error: true, reason: json.message || `code ${json.code}` };
    }
    const result = json.result || {};
    const key = tokenAddress.toLowerCase();
    const tokenData = result[key];
    if (!tokenData) return { error: true, reason: 'no_data' };
    return { ok: true, raw: tokenData };
  } catch (err) {
    if (err.name === 'AbortError') return { error: true, reason: 'timeout' };
    return { error: true, reason: err.message };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * Check an EVM token's safety.
 * @param {number|string} chainId
 * @param {string} tokenAddress - 0x-prefixed
 * @returns {Promise<{
 *   isHoneypot:boolean|null,
 *   buyTax:number|null,
 *   sellTax:number|null,
 *   isMintable:boolean|null,
 *   lpLocked:boolean|null,
 *   ownerRenounced:boolean|null,
 *   raw:object
 * } | { error:true, reason:string }>}
 */
async function checkToken(chainId, tokenAddress) {
  if (!tokenAddress || !/^0x[a-fA-F0-9]{40}$/.test(tokenAddress)) {
    return { error: true, reason: 'invalid_address' };
  }

  let r = await fetchOnce(chainId, tokenAddress);
  if (r.error && r.reason !== 'invalid_address') {
    log.warn('goplus first attempt failed; retrying once', { chainId, tokenAddress, reason: r.reason });
    await sleep(RETRY_DELAY);
    r = await fetchOnce(chainId, tokenAddress);
  }
  if (r.error) {
    log.error('goplus check failed', { chainId, tokenAddress, reason: r.reason });
    return { error: true, reason: r.reason };
  }

  const tokenData = r.raw;
  // Canonicalised view. We pick the fields the scoring engine actually uses.
  // `lp_locked` is composite: GoPlus exposes `lp_holders` array and `is_in_dex`.
  // A practical "locked" signal is lp_holders[*].is_locked === '1' OR locked_total_supply > 0.
  const lpLockedByHolders = Array.isArray(tokenData.lp_holders) &&
    tokenData.lp_holders.some((h) => h && (h.is_locked === '1' || h.is_locked === 1));

  return {
    isHoneypot     : asBool(tokenData.is_honeypot),
    buyTax         : asTax(tokenData.buy_tax),
    sellTax        : asTax(tokenData.sell_tax),
    isMintable     : asBool(tokenData.is_mintable),
    lpLocked       : (lpLockedByHolders || null),
    ownerRenounced : (asBool(tokenData.can_take_back_ownership) === false) ||
                     (tokenData.owner_address === '0x0000000000000000000000000000000000000000') ||
                     null,
    raw: tokenData,
  };
}

module.exports = { checkToken };
