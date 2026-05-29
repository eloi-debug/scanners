'use strict';

/**
 * sunswapEnricher.js — For a graduated token & its newly-minted SunSwap V2
 * pair, compute liquidity USD and basic token metadata.
 *
 * Liquidity USD
 * ─────────────
 *   Every graduation pair is `token` + `WTRX`. We call `getReserves()`,
 *   identify which side is WTRX via `token0()`/`token1()`, then:
 *     usdValueWtrxSide = wtrxReserve / 1e6 × trxUsd
 *     liquidityUsd     = usdValueWtrxSide × 2
 *
 *   (For a constant-product AMM at any state, the two sides are worth the
 *   same in USD by definition of the AMM price. ×2 is the standard "TVL"
 *   convention.)
 *
 * Token metadata
 * ──────────────
 *   We also fetch `name()`, `symbol()`, `decimals()`, `totalSupply()` for
 *   the new token. These feed both the alert payload (name/symbol) and the
 *   downstream dev-wallet-share calculation (totalSupply).
 *
 * All ABI returns are simple — we decode by string slicing on the hex
 * `constant_result[0]`. No ABI library needed.
 */

const { createLogger } = require('../../../shared/logger');
const tronClient = require('./tronClient');
const addr       = require('./tronAddress');
const trxPrice   = require('./trxPriceCache');

const log = createLogger('enricher');

// ─── Low-level helpers ─────────────────────────────────────────────────────

async function constantCall({ tronGridUrl, contractHex21, selector, parameter }) {
  const url = `${tronGridUrl}/wallet/triggerconstantcontract`;
  const body = {
    owner_address     : '410000000000000000000000000000000000000000',
    contract_address  : contractHex21,
    function_selector : selector,
  };
  if (parameter) body.parameter = parameter;
  // Two-shot: triggerconstantcontract counts against TronGrid's anonymous
  // POST budget separately from the GET budget, and a fast burst can 429 us
  // even when the token bucket says we're under our local cap. The first
  // attempt goes through the bucket; on 429 we wait 2s and retry once more.
  let r = await tronClient.postJson(url, body, { timeoutMs: 10_000, retryDelayMs: 1_800 });
  if (!r.ok || !r.body || !Array.isArray(r.body.constant_result)) {
    if (r.status === 429) {
      await new Promise((res) => setTimeout(res, 2_500));
      r = await tronClient.postJson(url, body, { timeoutMs: 10_000, retryDelayMs: 2_500 });
    }
    if (!r.ok || !r.body) return null;
  }
  const cr = Array.isArray(r.body.constant_result) ? r.body.constant_result[0] : null;
  if (typeof cr !== 'string' || cr.length === 0) return null;
  return cr;
}

function decodeAddress(word) {
  if (typeof word !== 'string' || word.length < 64) return null;
  const hex20 = word.slice(24, 64);
  if (/^0+$/.test(hex20)) return null;
  try { return addr.hex20ToBase58(hex20); }
  catch { return null; }
}

function decodeUint(word, offset = 0) {
  if (typeof word !== 'string') return 0n;
  const chunk = word.slice(offset, offset + 64);
  if (chunk.length !== 64) return 0n;
  try { return BigInt('0x' + chunk); }
  catch { return 0n; }
}

/**
 * Decode a Solidity-ABI string return.
 * Layout: [0..32]=offset (always 0x20), [32..64]=length, [64..]=utf8 padded.
 */
function decodeString(word) {
  if (typeof word !== 'string' || word.length < 128) return null;
  const len = Number(BigInt('0x' + word.slice(64, 128)));
  if (!Number.isInteger(len) || len <= 0 || len > 256) return null;
  const dataHex = word.slice(128, 128 + len * 2);
  if (dataHex.length !== len * 2) return null;
  try { return Buffer.from(dataHex, 'hex').toString('utf8').replace(/\0+$/, ''); }
  catch { return null; }
}

// ─── Public ────────────────────────────────────────────────────────────────

/**
 * Fetch token metadata for a TRC-20.
 *
 * @returns {Promise<{ok:boolean, name?:string, symbol?:string, decimals?:number, totalSupply?:bigint, error?:string}>}
 */
async function getTokenMeta({ tronGridUrl, tokenBase58 }) {
  let tokenHex21;
  try { tokenHex21 = addr.base58ToHex21(tokenBase58); }
  catch (err) { return { ok: false, error: 'bad-token-addr' }; }

  // Serialised — burst of 4 POSTs against TronGrid can 429 even at 4 RPS
  // (the token-bucket allows the burst, but TronGrid's anonymous tier has
  // its own per-second budget). Sequential keeps us comfortably under.
  const nameRaw        = await constantCall({ tronGridUrl, contractHex21: tokenHex21, selector: 'name()' });
  const symbolRaw      = await constantCall({ tronGridUrl, contractHex21: tokenHex21, selector: 'symbol()' });
  const decimalsRaw    = await constantCall({ tronGridUrl, contractHex21: tokenHex21, selector: 'decimals()' });
  const totalSupplyRaw = await constantCall({ tronGridUrl, contractHex21: tokenHex21, selector: 'totalSupply()' });
  const name        = nameRaw   ? (decodeString(nameRaw)   || nameRaw)   : null;
  const symbol      = symbolRaw ? (decodeString(symbolRaw) || symbolRaw) : null;
  const decimals    = decimalsRaw  ? Number(decodeUint(decimalsRaw))     : 18;
  const totalSupply = totalSupplyRaw ? decodeUint(totalSupplyRaw)        : 0n;

  if (!symbol) {
    return { ok: false, error: 'no-symbol' };
  }
  return {
    ok          : true,
    name        : name || symbol,
    symbol,
    decimals    : Number.isFinite(decimals) ? decimals : 18,
    totalSupply,
  };
}

/**
 * For a pair address, identify which side is WTRX and compute liquidity USD.
 *
 * @returns {Promise<{ok:boolean, liquidityUsd?:number, wtrxReserve?:bigint, tokenReserve?:bigint, wtrxSide?:0|1, error?:string}>}
 */
async function getPairLiquidity({ tronGridUrl, pairBase58, wtrxBase58 }) {
  let pairHex21;
  try { pairHex21 = addr.base58ToHex21(pairBase58); }
  catch { return { ok: false, error: 'bad-pair-addr' }; }
  const wtrxHex20 = addr.base58ToHex21(wtrxBase58).slice(2);

  const token0Raw   = await constantCall({ tronGridUrl, contractHex21: pairHex21, selector: 'token0()' });
  const token1Raw   = await constantCall({ tronGridUrl, contractHex21: pairHex21, selector: 'token1()' });
  const reservesRaw = await constantCall({ tronGridUrl, contractHex21: pairHex21, selector: 'getReserves()' });
  if (!token0Raw || !token1Raw || !reservesRaw) {
    return { ok: false, error: 'pair-not-readable' };
  }
  const token0Hex20 = (token0Raw.slice(24, 64) || '').toLowerCase();
  const token1Hex20 = (token1Raw.slice(24, 64) || '').toLowerCase();

  let wtrxSide, wtrxReserve, tokenReserve;
  if (token0Hex20 === wtrxHex20) {
    wtrxSide     = 0;
    wtrxReserve  = decodeUint(reservesRaw, 0);
    tokenReserve = decodeUint(reservesRaw, 64);
  } else if (token1Hex20 === wtrxHex20) {
    wtrxSide     = 1;
    wtrxReserve  = decodeUint(reservesRaw, 64);
    tokenReserve = decodeUint(reservesRaw, 0);
  } else {
    return { ok: false, error: 'pair-has-no-wtrx-side' };
  }

  if (wtrxReserve === 0n) {
    return { ok: false, error: 'zero-wtrx-reserve' };
  }

  // WTRX has 6 decimals. wtrxReserve / 1e6 gives whole WTRX.
  const wtrxWhole = Number(wtrxReserve) / 1e6;
  const trxUsd    = trxPrice.getTrxUsd();
  const oneSideUsd = wtrxWhole * trxUsd;
  const liquidityUsd = oneSideUsd * 2;

  log.debug('pair liquidity computed', {
    pair: pairBase58, wtrxSide, wtrxWhole, trxUsd, liquidityUsd,
  });

  return {
    ok           : true,
    liquidityUsd,
    wtrxReserve,
    tokenReserve,
    wtrxSide,
  };
}

module.exports = { getTokenMeta, getPairLiquidity, _internals: { decodeAddress, decodeUint, decodeString } };
