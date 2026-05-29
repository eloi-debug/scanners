'use strict';

/**
 * holderConcentration.js — Top-5 holder concentration via TonAPI.
 *
 * Calls /v2/jettons/{address}/holders?limit=5 and divides sum-of-balances by
 * total_supply. Returns:
 *
 *   {
 *     ok            : boolean,
 *     topNShare     : 0..1   share held by top 5
 *     deployerShare : 0..1|null  share held by the deployer (if its address
 *                                 is supplied), used for the "dev wallet >25%"
 *                                 soft flag.
 *     holders       : [{ address, ownerAddress, balance }],
 *     reason?       : string (when !ok)
 *   }
 */

const tonClient = require('./tonClient');
const { createLogger } = require('../../../shared/logger');

const log = createLogger('holders');

async function getHolderConcentration(tonApiBase, jettonAddr, totalSupplyStr, deployerAddr) {
  if (!jettonAddr) return { ok: false, reason: 'no jetton address' };

  const url = `${tonApiBase}/jettons/${encodeURIComponent(jettonAddr)}/holders?limit=5`;
  const res = await tonClient.getJson(url);
  if (!res.ok || !res.body || !Array.isArray(res.body.addresses)) {
    log.debug('holders fetch failed', { jetton: jettonAddr, status: res.status, error: res.error });
    return { ok: false, reason: res.error || `http ${res.status}` };
  }

  let totalSupply;
  try { totalSupply = BigInt(totalSupplyStr || '0'); } catch { totalSupply = 0n; }
  if (totalSupply <= 0n) return { ok: false, reason: 'total_supply is zero' };

  let topSum = 0n;
  let deployerBalance = 0n;
  const holders = [];

  for (const h of res.body.addresses) {
    let bal = 0n;
    try { bal = BigInt(h.balance || '0'); } catch { bal = 0n; }
    topSum += bal;

    const ownerAddr = h.owner && h.owner.address ? h.owner.address : null;
    if (deployerAddr && ownerAddr && sameAddr(ownerAddr, deployerAddr)) {
      deployerBalance += bal;
    }
    holders.push({
      address     : h.address,
      ownerAddress: ownerAddr,
      balance     : h.balance,
    });
  }

  // BigInt division loses precision — go via Number after dividing in millionths.
  const ratio = (num, den) => Number((num * 1_000_000n) / den) / 1_000_000;
  const topNShare = ratio(topSum, totalSupply);
  const deployerShare = deployerAddr ? ratio(deployerBalance, totalSupply) : null;

  return {
    ok           : true,
    topNShare,
    deployerShare,
    holders,
  };
}

/**
 * Compare two TON addresses regardless of UQ.../EQ.../0:... form.
 * We normalize by stripping the workchain prefix `0:` / `-1:` and lowercasing
 * the rest; for base64-form addresses we compare verbatim.
 */
function sameAddr(a, b) {
  if (!a || !b) return false;
  const norm = (s) => {
    const idx = s.indexOf(':');
    if (idx !== -1) return s.slice(idx + 1).toLowerCase();
    return s;
  };
  return norm(a) === norm(b);
}

module.exports = { getHolderConcentration, _sameAddr: sameAddr };
