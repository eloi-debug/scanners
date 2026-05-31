'use strict';

/**
 * pipeline.js — Ethereum candidate lifecycle (dual-channel).
 *
 * Flow:
 *   1. Listener emits `pool` → prepareForWatch():
 *        - quote-token allow-list (exactly ONE side WETH/USDC/USDT)
 *        - dedupe via storage.hasSeen()
 *        - FIREHOSE alert fires immediately on every fresh detection.
 *   2. _evaluate(): on-chain enrich (reserves/slot0, age, holders, honeypot).
 *   3. Threshold gates (brief, exact):
 *        - liquidityUsd ≥ MIN_LIQUIDITY_USD (8000)
 *        - ageMinutes  ≤ MAX_TOKEN_AGE_MINUTES (60)
 *        - top5HolderPct ≤ MAX_TOP5_HOLDER_PCT (40)   [flag if unknown]
 *        - devSharePct  ≤ MAX_DEV_SHARE_PCT (10)      [flag if unknown]
 *        - honeypot (V2): must be sellable                [flag if unknown]
 *   4. Pass all → ALPHA alert (high conviction).
 *   5. Borderline (detected but liquidity below floor) → liquidityWatcher,
 *      which re-emits `ready` when liquidity arrives → re-evaluate.
 *
 * Firehose ALWAYS fires on detection; alpha fires ONLY after enrichment passes
 * every threshold. Dual-channel pattern mirrors base-scanner.
 */

const { createLogger } = require('./lib/logger');
const { sendAlert }    = require('./lib/telegram');
const { enrichPair }   = require('./enricher');

class Pipeline {
  constructor({ config, storage, watcher }) {
    this.config  = config;
    this.storage = storage;
    this.watcher = watcher;
    this.log     = createLogger('pipeline');

    this.quoteTokensLower = Object.values(config.quoteTokens).map((a) => a.toLowerCase());

    // Stats (read by heartbeat).
    this.enrichedCount = 0;
    this.alertCount    = 0;   // alpha alerts
    this.firehoseCount = 0;
  }

  start() { /* listener + watcher driven; no tick loop */ }
  stop()  { /* no-op */ }

  // ─── Stage 1: detection → quote filter + dedupe + FIREHOSE ──────────────────
  async onPool(evt) {
    const { token0, token1, pool, variant, fee, txHash, blockNumber, detectedAt } = evt;

    const t0 = (token0 || '').toLowerCase();
    const t1 = (token1 || '').toLowerCase();
    const p  = (pool   || '').toLowerCase();
    if (!t0 || !t1 || !p) return;

    const t0IsQuote = this.quoteTokensLower.includes(t0);
    const t1IsQuote = this.quoteTokensLower.includes(t1);
    // Exactly one side must be a known quote token.
    if (t0IsQuote === t1IsQuote) {
      this.log.debug('skip: not exactly one quote token', { variant, pool: p });
      return;
    }

    const tokenAddress = t0IsQuote ? t1 : t0;
    const quoteAddress = t0IsQuote ? t0 : t1;

    const seenKey = `${p}:${tokenAddress}`;
    if (this.storage.hasSeen(seenKey)) {
      this.log.debug('already seen', { seenKey });
      return;
    }
    this.storage.markSeen(seenKey);

    const payload = {
      pool: p, tokenAddress, quoteAddress, token0: t0, token1: t1,
      variant, fee, txHash, blockNumber, detectedAt, seenKey,
    };

    // FIREHOSE — fire immediately on every fresh detection (debug stream).
    this.firehoseCount += 1;
    await this._fireFirehose(payload);

    // Kick enrichment + threshold evaluation.
    try {
      await this._evaluate(payload);
    } catch (err) {
      this.log.error('evaluation failed', { pool: p, tokenAddress, error: err.message });
    }
  }

  // ─── Stage 2: enrich + threshold gates → ALPHA ──────────────────────────────
  async _evaluate(payload, isRecheck = false) {
    const { pool, tokenAddress, quoteAddress, token0, token1, variant } = payload;
    const t = this.config.thresholds;

    const enr = await enrichPair({
      cfg          : this.config,
      url          : this.config.rpcUrl,
      chain        : this.config.chain,
      pool, tokenAddress, quoteAddress, token0, token1, variant,
      blockNumber  : payload.blockNumber,
    });
    this.enrichedCount += 1;

    if (!enr.ok) {
      this.log.info('enrich miss', { pool, reason: enr.reason });
      return;
    }

    const flags = [variant];

    // Age gate (cheapest).
    if (enr.ageMinutes != null && enr.ageMinutes > t.maxAgeMinutes) {
      this.log.info('reject: age too old', { pool, symbol: enr.symbol, ageMinutes: enr.ageMinutes });
      return;
    }

    // Liquidity gate. If below floor on first pass, hand to the liquidity
    // watcher (borderline) rather than dropping — it may fill later.
    if (!(enr.liquidityUsd != null && enr.liquidityUsd >= t.minLiquidityUsd)) {
      if (!isRecheck && this.watcher) {
        this.log.info('borderline: liq below floor → watching', {
          pool, symbol: enr.symbol, liquidityUsd: enr.liquidityUsd,
        });
        this.watcher.watch(pool, payload);
      } else {
        this.log.info('reject: liq below floor', {
          pool, symbol: enr.symbol, liquidityUsd: enr.liquidityUsd,
        });
      }
      return;
    }

    // Top-5 holder concentration gate. Unknown → flag, don't reject.
    if (enr.top5HolderPct == null) {
      flags.push('top5-unknown');
    } else if (enr.top5HolderPct > t.maxTop5HolderPct) {
      this.log.info('reject: top5 concentration too high', {
        pool, symbol: enr.symbol, top5HolderPct: enr.top5HolderPct.toFixed(2), floor: t.maxTop5HolderPct,
      });
      return;
    }

    // Dev share gate. Unknown → flag, don't reject.
    if (enr.devSharePct == null) {
      flags.push('dev-share-unknown');
    } else if (enr.devSharePct > t.maxDevSharePct) {
      this.log.info('reject: dev share too high', {
        pool, symbol: enr.symbol, devSharePct: enr.devSharePct.toFixed(2), floor: t.maxDevSharePct,
      });
      return;
    }

    // Honeypot gate (V2 only). Unknown → flag; explicit false → reject.
    if (variant === 'uniswap-v2') {
      if (enr.sellable === false) {
        this.log.info('reject: honeypot (not sellable)', { pool, symbol: enr.symbol });
        return;
      }
      if (enr.sellable == null) flags.push('honeypot-unknown');
    }

    // PASS → alpha alert.
    const alert = this._buildAlert(enr, 'alpha', flags);
    this.alertCount += 1;
    this.log.info('PASS → dispatching ALPHA alert', {
      symbol: alert.symbol, liquidityUsd: alert.liquidityUsd, ageMinutes: alert.ageMinutes,
      top5: enr.top5HolderPct, dev: enr.devSharePct, pool,
    });
    await sendAlert(this.config.alphaChatId, alert, { botToken: this.config.telegramBotToken });
  }

  // Re-evaluate a borderline pair whose liquidity has since arrived.
  async onLiquidityReady(payload) {
    this.log.info('liquidity ready → re-evaluating', { pool: payload.pool });
    try {
      await this._evaluate(payload, true);
    } catch (err) {
      this.log.error('recheck evaluation failed', { pool: payload.pool, error: err.message });
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────
  async _fireFirehose(payload) {
    const alert = {
      tier         : 'firehose',
      tokenAddress : payload.tokenAddress,
      pairAddress  : payload.pool,
      symbol       : payload.tokenAddress.slice(0, 8),
      name         : 'New pair detected',
      variant      : payload.variant,
      ageMinutes   : 0,
      liquidityUsd : null,
      top5HolderPct: null,
      devSharePct  : null,
      flags        : [payload.variant, 'unenriched'],
      links        : {
        explorer    : `https://etherscan.io/token/${payload.tokenAddress}`,
        dexscreener : `https://dexscreener.com/ethereum/${payload.pool}`,
      },
    };
    await sendAlert(this.config.firehoseChatId, alert, { botToken: this.config.telegramBotToken });
  }

  _buildAlert(enr, tier, flags) {
    return {
      tier,
      tokenAddress : enr.tokenAddress,
      pairAddress  : enr.pairAddress,
      symbol       : enr.symbol || enr.tokenAddress.slice(0, 8),
      name         : enr.name || enr.symbol || 'Unknown',
      variant      : enr.variant,
      ageMinutes   : Number.isFinite(enr.ageMinutes) ? enr.ageMinutes : 0,
      liquidityUsd : enr.liquidityUsd,
      top5HolderPct: enr.top5HolderPct,
      devSharePct  : enr.devSharePct,
      flags,
      links        : enr.links,
    };
  }

  stats() {
    return {
      enriched: this.enrichedCount,
      alerts  : this.alertCount,
      firehose: this.firehoseCount,
    };
  }
}

module.exports = { Pipeline };
