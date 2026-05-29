'use strict';

/**
 * devWalletShare.js — Compute the creator wallet's percentage of a token's
 * total supply, post-graduation.
 *
 * "Creator wallet" = the signer of the SunPump TokenCreate transaction
 * (see graduationTracker → _fetchTxSigner). After the bonding-curve completes,
 * the dev's share is whatever balance they retained from their seed buy(s).
 * Per the PDF: if this is ≥ 10% post-graduation, REJECT.
 *
 * We compute it with one `balanceOf(creator)` call against the token and one
 * `totalSupply()` if the caller didn't already pass it in.
 */

const { createLogger } = require('../../../shared/logger');
const tronClient = require('./tronClient');
const addr       = require('./tronAddress');

const log = createLogger('dev-share');

/**
 * @param {object} args
 * @param {string} args.tronGridUrl
 * @param {string} args.tokenBase58
 * @param {string} args.creatorBase58
 * @param {bigint} [args.totalSupply]  — if known from prior enrichment
 * @returns {Promise<{ok:boolean, share?:number, balance?:bigint, totalSupply?:bigint, error?:string}>}
 */
async function getDevWalletShare({ tronGridUrl, tokenBase58, creatorBase58, totalSupply }) {
  let tokenHex21, creatorHex20;
  try {
    tokenHex21   = addr.base58ToHex21(tokenBase58);
    creatorHex20 = addr.base58ToHex21(creatorBase58).slice(2);
  } catch {
    return { ok: false, error: 'bad-addr' };
  }

  // balanceOf(address) selector + 32-byte left-padded address.
  const balanceParam = creatorHex20.padStart(64, '0');

  const reqs = [
    tronClient.postJson(`${tronGridUrl}/wallet/triggerconstantcontract`, {
      owner_address     : '410000000000000000000000000000000000000000',
      contract_address  : tokenHex21,
      function_selector : 'balanceOf(address)',
      parameter         : balanceParam,
    }, { timeoutMs: 10_000 }),
  ];
  if (totalSupply == null) {
    reqs.push(tronClient.postJson(`${tronGridUrl}/wallet/triggerconstantcontract`, {
      owner_address     : '410000000000000000000000000000000000000000',
      contract_address  : tokenHex21,
      function_selector : 'totalSupply()',
    }, { timeoutMs: 10_000 }));
  }

  const [balanceR, supplyR] = await Promise.all(reqs);
  if (!balanceR || !balanceR.ok || !balanceR.body) {
    return { ok: false, error: 'balance-call-failed' };
  }
  const balanceCr = Array.isArray(balanceR.body.constant_result) ? balanceR.body.constant_result[0] : null;
  if (typeof balanceCr !== 'string' || balanceCr.length < 64) {
    return { ok: false, error: 'balance-decode-failed' };
  }
  let balance;
  try { balance = BigInt('0x' + balanceCr.slice(0, 64)); }
  catch { return { ok: false, error: 'balance-bigint-failed' }; }

  let supply = totalSupply;
  if (supply == null) {
    if (!supplyR || !supplyR.ok || !supplyR.body) {
      return { ok: false, error: 'supply-call-failed' };
    }
    const supplyCr = Array.isArray(supplyR.body.constant_result) ? supplyR.body.constant_result[0] : null;
    if (typeof supplyCr !== 'string' || supplyCr.length < 64) {
      return { ok: false, error: 'supply-decode-failed' };
    }
    try { supply = BigInt('0x' + supplyCr.slice(0, 64)); }
    catch { return { ok: false, error: 'supply-bigint-failed' }; }
  }

  if (supply === 0n) return { ok: false, error: 'zero-supply' };

  // Share in [0, 1]. We compute with float because supply / balance fit in
  // ~10^28 → 10^9 well within IEEE 754's representable integers when first
  // scaled by 1e6.
  const SCALE = 1_000_000n;
  const scaled = (balance * SCALE) / supply;     // integer in [0, SCALE]
  const share  = Number(scaled) / Number(SCALE); // float in [0, 1]

  log.debug('dev share computed', {
    tokenBase58, creatorBase58, balance: balance.toString(), supply: supply.toString(),
    sharePct: (share * 100).toFixed(3),
  });
  return { ok: true, share, balance, totalSupply: supply };
}

module.exports = { getDevWalletShare };
