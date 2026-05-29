'use strict';

/**
 * hypercore/enricher.js — final shaping of a HIP-1 spot candidate for the pipeline.
 *
 * Inputs:
 *   - meta             : { pair, baseToken, quoteToken, snapshotAt }
 *   - metrics          : output of TokenWatcher snapshot (volume5mUsd,
 *                        txns5m, orderBookDepthUsd, midPrice, ...)
 *   - httpInfoUrl      : POST endpoint for /info to pull 24h notional volume
 *
 * Output: a fully-formed enrichment object the pipeline can score & alert on,
 * with the same shape (where applicable) as the on-chain enricher in
 * base-scanner/onchainEnricher.js — `ageMinutes`, `liquidityUsd` (here =
 * orderBookDepthUsd), `volume5mUsd`, `txns5m`, etc.
 *
 * 24h volume is a soft signal — if the asset context fetch fails we still
 * pass enrichment with `volume24hUsd = null` and the pipeline will add the
 * `vol24h-unknown` flag (matching the user's "5m + soft 24h" decision).
 *
 * Cost: 1 free HTTP POST. No Alchemy CU consumed.
 */

const { createLogger } = require('../../../shared/logger');

const log = createLogger('hc-enricher');

const FETCH_TIMEOUT_MS = 8_000;

async function fetchAssetCtxs(httpInfoUrl) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(httpInfoUrl, {
      method : 'POST',
      headers: { 'content-type': 'application/json' },
      body   : JSON.stringify({ type: 'spotMetaAndAssetCtxs' }),
      signal : ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Response is [spotMeta, assetCtxs[]]
    if (!Array.isArray(data) || data.length < 2) return [];
    return Array.isArray(data[1]) ? data[1] : [];
  } catch (err) {
    log.warn('spotMetaAndAssetCtxs fetch failed', { error: err.message });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {object} opts
 * @param {string} opts.httpInfoUrl
 * @param {object} opts.meta
 * @param {object} opts.metrics
 * @returns {Promise<{ok:true, ...} | {ok:false, reason:string}>}
 */
async function enrichHyperCore({ httpInfoUrl, meta, metrics }) {
  const { pair, baseToken, quoteToken, snapshotAt } = meta || {};
  if (!pair || !baseToken) {
    return { ok: false, reason: 'missing_pair_metadata' };
  }

  const pairName  = pair.name;
  const baseName  = baseToken.name;
  const quoteName = quoteToken ? quoteToken.name : 'USDC';

  // Pull 24h notional volume + supply from the asset ctxs. Soft signal — we
  // continue if the call fails.
  const ctxs = await fetchAssetCtxs(httpInfoUrl);
  let volume24hUsd     = null;
  let circulatingSupply = null;
  let totalSupply      = null;
  let markPx           = null;

  for (const c of ctxs) {
    if (c && c.coin === pairName) {
      const vlm = parseFloat(c.dayNtlVlm);
      if (Number.isFinite(vlm) && vlm >= 0) volume24hUsd = vlm;
      const cs = parseFloat(c.circulatingSupply);
      if (Number.isFinite(cs) && cs >= 0) circulatingSupply = cs;
      const ts = parseFloat(c.totalSupply);
      if (Number.isFinite(ts) && ts >= 0) totalSupply = ts;
      const mp = parseFloat(c.markPx);
      if (Number.isFinite(mp) && mp > 0) markPx = mp;
      break;
    }
  }

  // Age: spotMeta detection time (snapshotAt) is the closest signal we have
  // to "moment the pair went live". The user's PDF describes a Dutch-auction
  // entry mechanism — the auction itself can last hours, but the pair only
  // becomes addressable to the WS layer once meta lists it.
  const ageMinutes = Math.max(0,
    Math.floor((Date.now() - (snapshotAt || Date.now())) / 60_000));

  // Holder distribution from spotMeta is not exposed at the public /info
  // surface today — we leave topNShare null and the pipeline tolerates it
  // (same null-flagged pattern used by base-scanner's on-chain enricher).
  const holders = { count: null, topNShare: null, topAddresses: [] };

  return {
    ok          : true,
    source      : 'hypercore',
    surface     : 'hypercore',
    pairName,
    tokenName   : baseName,
    quoteName,
    tokenId     : baseToken.tokenId,
    tokenIndex  : baseToken.index,
    pairIndex   : pair.index,
    isCanonical : !!pair.isCanonical,

    // Aligned with the EVM enricher shape (these are the fields the scoring
    // layer + alert builder read directly).
    symbol      : baseName,
    name        : baseToken.fullName || baseName,
    ageMinutes,
    // "liquidityUsd" axis for scoring = orderBookDepthUsd (HIP-1 has no AMM).
    liquidityUsd   : metrics.orderBookDepthUsd,
    volume5mUsd    : metrics.volume5mUsd,
    txns5m         : metrics.txns5m,
    volume24hUsd,
    midPrice       : metrics.midPrice,
    markPx,
    circulatingSupply,
    totalSupply,
    orderBookDepthUsd: metrics.orderBookDepthUsd,

    // The HIP-1 token also has an EVM contract address; the user may want
    // to surface it in the alert links. The on-chain decimals offset is
    // recorded for completeness.
    evmContract : baseToken.evmContract || null,

    holders,

    links: {
      // Hyperliquid's public app exposes spot pair pages at /trade/<pair>.
      // We use the URL-friendly pair name (HL accepts both forms).
      dexscreener: `https://app.hyperliquid.xyz/trade/${encodeURIComponent(pairName)}`,
      chart      : `https://app.hyperliquid.xyz/trade/${encodeURIComponent(pairName)}`,
      explorer   : baseToken.evmContract && baseToken.evmContract.address
        ? `https://hyperevmscan.io/address/${baseToken.evmContract.address}`
        : `https://app.hyperliquid.xyz/explorer/address/${baseToken.tokenId || ''}`,
    },
  };
}

module.exports = { enrichHyperCore, fetchAssetCtxs };
