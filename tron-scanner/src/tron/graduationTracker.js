'use strict';

/**
 * graduationTracker.js — Turn raw SunPump events into structured graduation
 * payloads.
 *
 * For each `tokenCreate` event:
 *   1. Fetch the tx via /wallet/gettransactionbyid → the signer
 *      (`raw_data.contract[0].parameter.value.owner_address`) is the dev
 *      wallet that paid the SunPump fee. Per the PDF spec this is the
 *      "creator wallet" we use for the dev-share calculation.
 *   2. Fetch the tx logs via /wallet/gettransactioninfobyid → find the only
 *      TRC-20 `Transfer(0,…)` log on a token contract that is NOT the WTRX
 *      and NOT the SunPump bonding contract. That is the freshly-minted
 *      bonding-curve token.
 *   3. Push { tokenAddr, creator, createdAt } into the watchlist.
 *
 * For each `tokenLaunched` event:
 *   1. Fetch the tx logs.
 *   2. Find the SunSwap V2 factory's `PairCreated` log (topic0 matches
 *      `topics.pairCreated`). That log's data field starts with the new
 *      pair address (a 32-byte word). Topic1 / topic2 are token0 / token1.
 *   3. The non-WTRX side is the token that just graduated. Cross-reference
 *      it with the watchlist to recover { creator, createdAt }; if not
 *      present (e.g. the scanner missed the TokenCreate, or the TokenCreate
 *      happened before this process started), we still proceed — creator is
 *      reconstructable from the TokenCreate later if we ever need it, but
 *      for the immediate dev-share calculation we'll need the creator at
 *      enrichment time. If missing, mark with the `creator-unknown` flag.
 *   4. Emit `graduation` { tokenAddr, pairAddr, creator, createdAt, gradAt,
 *                          gradTxId }.
 *
 * Watchlist sweep (belt-and-suspenders)
 * ─────────────────────────────────────
 *   Some `TokenLaunched` events may be missed (network blip, longer-than-
 *   200-event lag). To recover, every `watchlistSweepMs` (default 60 s) we
 *   walk the watchlist and, for each token, call the SunSwap V2 factory's
 *   `getPair(token, WTRX)`. A non-zero return means the pair exists →
 *   probable graduation. We emit a synthetic `graduation` event using the
 *   factory's response and remove the entry from the watchlist.
 *
 *   This is fully optional but inexpensive (one `triggerconstantcontract`
 *   call per watchlist entry per minute, gated by the same token bucket).
 */

const { EventEmitter } = require('events');
const { createLogger } = require('../../../shared/logger');
const tronClient       = require('./tronClient');
const addr             = require('./tronAddress');

const log = createLogger('graduation');

const ZERO_HEX20 = '0000000000000000000000000000000000000000';

class GraduationTracker extends EventEmitter {
  constructor({
    config,
    storage,
  }) {
    super();
    this.config  = config;
    this.storage = storage;
    this.sweepTimer = null;
    this._sweepRunning = false;
    this._stopped = false;

    // Pre-compute hex forms of the key addresses we compare against.
    this.bondingHex21    = addr.base58ToHex21(config.knownAddrs.sunpumpBonding); // 0x41 + 20
    this.bondingHex20    = this.bondingHex21.slice(2);
    this.wtrxHex20       = addr.base58ToHex21(config.knownAddrs.WTRX).slice(2);
    this.factoryHex20    = addr.base58ToHex21(config.knownAddrs.sunswapV2Factory).slice(2);
    this.factoryHex21    = addr.base58ToHex21(config.knownAddrs.sunswapV2Factory);
  }

  start() {
    // Belt-and-suspenders watchlist sweep.
    this.sweepTimer = setInterval(() => {
      if (this._sweepRunning) return;
      this._sweepWatchlist().catch((err) =>
        log.warn('watchlist sweep threw', { error: err.message }),
      );
    }, this.config.watchlistSweepMs).unref();
    log.info('graduation tracker started', { sweepMs: this.config.watchlistSweepMs });
  }

  stop() {
    this._stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  // ─── Handlers wired from sunpumpWatcher ────────────────────────────────

  /** Called for every SunPump TokenCreate event. */
  async onTokenCreate(ev) {
    const { txId, blockTimestamp } = ev;
    try {
      // 1. Signer = dev wallet.
      const signer = await this._fetchTxSigner(txId);
      // 2. Mint Transfer = new token contract address.
      const mintInfo = await this._fetchMintFromTx(txId);
      if (!mintInfo) {
        log.warn('TokenCreate: no mint log found', { txId });
        return;
      }
      const tokenAddr = mintInfo.tokenAddr;
      this.storage.addToWatchlist(tokenAddr, {
        creator   : signer,
        createdAt : blockTimestamp,
        txId,
      });
      log.info('watchlist += new SunPump token', { tokenAddr, creator: signer, txId });
    } catch (err) {
      log.warn('onTokenCreate failed', { error: err.message, txId });
    }
  }

  /** Called for every SunPump TokenLaunched event. */
  async onTokenLaunched(ev) {
    const { txId, blockTimestamp } = ev;
    try {
      const decoded = await this._decodeLaunchTx(txId);
      if (!decoded) {
        log.warn('TokenLaunched: could not extract pair from tx', { txId });
        return;
      }
      const { tokenAddr, pairAddr } = decoded;

      // Cross-reference watchlist for creator + createdAt.
      const wl = this.storage.getWatchlistEntry(tokenAddr);
      const creator   = wl ? wl.creator   : null;
      const createdAt = wl ? wl.createdAt : null;

      this.emit('graduation', {
        tokenAddr,
        pairAddr,
        creator,
        createdAt,
        gradAt   : blockTimestamp,
        gradTxId : txId,
        source   : 'TokenLaunched',
      });
      // Remove from watchlist so the sweep doesn't double-fire.
      this.storage.removeFromWatchlist(tokenAddr);
    } catch (err) {
      log.warn('onTokenLaunched failed', { error: err.message, txId });
    }
  }

  // ─── tx-log decoders ───────────────────────────────────────────────────

  async _fetchTxSigner(txId) {
    const url = `${this.config.endpoints.tronGrid}/wallet/gettransactionbyid`;
    const r = await tronClient.postJson(url, { value: txId }, { timeoutMs: 10_000 });
    if (!r.ok || !r.body) return null;
    const contract = r.body.raw_data && r.body.raw_data.contract;
    if (!Array.isArray(contract) || contract.length === 0) return null;
    const ownerHex21 = contract[0].parameter && contract[0].parameter.value
      ? contract[0].parameter.value.owner_address
      : null;
    if (typeof ownerHex21 !== 'string' || ownerHex21.length !== 42) return null;
    try { return addr.hex21ToBase58(ownerHex21); }
    catch { return null; }
  }

  async _fetchTxLogs(txId) {
    const url = `${this.config.endpoints.tronGrid}/wallet/gettransactioninfobyid`;
    let r = await tronClient.postJson(url, { value: txId }, { timeoutMs: 12_000, retryDelayMs: 1_800 });
    if (r.status === 429 || !r.ok) {
      await new Promise((res) => setTimeout(res, 2_500));
      r = await tronClient.postJson(url, { value: txId }, { timeoutMs: 12_000, retryDelayMs: 2_500 });
    }
    if (!r.ok || !r.body || !Array.isArray(r.body.log)) return [];
    return r.body.log;
  }

  /**
   * From a TokenCreate transaction, identify the newly-minted TRC-20 contract.
   * The bonding contract performs `mint(0 → bonding-contract, totalSupply)`
   * as the very first action against the new token. We look for a Transfer
   * (topic0 = transfer hash) whose `from` topic (topic1) is all zeros and
   * whose contract address is neither the bonding contract nor WTRX.
   */
  async _fetchMintFromTx(txId) {
    const logs = await this._fetchTxLogs(txId);
    for (const lg of logs) {
      if (!Array.isArray(lg.topics) || lg.topics.length < 3) continue;
      if (lg.topics[0].toLowerCase() !== this.config.topics.transfer) continue;
      const fromHex20 = addr.topicToHex20(lg.topics[1]);
      if (fromHex20 !== ZERO_HEX20) continue;
      const tokenHex20 = (lg.address || '').toLowerCase();
      if (!tokenHex20 || tokenHex20.length !== 40) continue;
      if (tokenHex20 === this.bondingHex20) continue;
      if (tokenHex20 === this.wtrxHex20)    continue;
      try {
        return { tokenAddr: addr.hex20ToBase58(tokenHex20) };
      } catch { /* fall through */ }
    }
    return null;
  }

  /**
   * From a TokenLaunched transaction, locate the SunSwap V2 PairCreated log
   * (emitted by the factory address). Topics:
   *   topic0 = pairCreated hash
   *   topic1 = token0 (the lower-sorted address)
   *   topic2 = token1
   *   data   = pair address (32-byte) + index (32-byte)
   */
  async _decodeLaunchTx(txId) {
    const logs = await this._fetchTxLogs(txId);
    for (const lg of logs) {
      if (!Array.isArray(lg.topics) || lg.topics.length < 3) continue;
      if (lg.topics[0].toLowerCase() !== this.config.topics.pairCreated) continue;
      const emittedHex20 = (lg.address || '').toLowerCase();
      // Sanity: the emitter must be the SunSwap V2 factory.
      if (emittedHex20 !== this.factoryHex20) continue;

      const token0Hex20 = addr.topicToHex20(lg.topics[1]);
      const token1Hex20 = addr.topicToHex20(lg.topics[2]);
      // The non-WTRX side is the graduated token.
      const graduatedHex20 = (token0Hex20 === this.wtrxHex20) ? token1Hex20
                            : (token1Hex20 === this.wtrxHex20) ? token0Hex20
                            : null;
      if (!graduatedHex20) continue;

      // Pair address is the first 32-byte word of data.
      const data = (lg.data || '').toLowerCase();
      if (data.length < 64) continue;
      const pairHex20 = data.slice(24, 64);
      if (pairHex20.length !== 40 || /^0+$/.test(pairHex20)) continue;
      try {
        return {
          tokenAddr : addr.hex20ToBase58(graduatedHex20),
          pairAddr  : addr.hex20ToBase58(pairHex20),
        };
      } catch { /* keep scanning */ }
    }
    return null;
  }

  // ─── Watchlist sweep ───────────────────────────────────────────────────

  async _sweepWatchlist() {
    this._sweepRunning = true;
    try {
      const entries = this.storage.watchlistEntries();
      if (entries.length === 0) {
        log.info('sweep tick', { watchlistSize: 0, checked: 0, graduated: 0 });
        return;
      }

      // We cap the per-tick scan so we don't drain the token bucket. With a
      // 60s sweep and ~1.5 RPS budget left after the main poller, 8 calls per
      // sweep is comfortable.
      const SWEEP_CAP = 8;
      const slice = entries.slice(-SWEEP_CAP);   // oldest first → newest at end
      let checked = 0;
      let graduated = 0;
      for (const entry of slice) {
        if (this._stopped) return;
        checked += 1;
        const pairAddr = await this._getPair(entry.tokenAddr, this.config.knownAddrs.WTRX);
        if (!pairAddr) continue;
        graduated += 1;
        log.info('watchlist sweep: pair appeared (fallback graduation)', {
          tokenAddr: entry.tokenAddr, pairAddr, creator: entry.creator,
        });
        this.emit('graduation', {
          tokenAddr  : entry.tokenAddr,
          pairAddr,
          creator    : entry.creator,
          createdAt  : entry.createdAt,
          gradAt     : Date.now(),    // best we can do — no graduation event exists
          gradTxId   : null,
          source     : 'WatchlistSweep',
        });
        this.storage.removeFromWatchlist(entry.tokenAddr);
      }
      log.info('sweep tick', {
        watchlistSize: entries.length, checked, graduated,
      });
    } finally {
      this._sweepRunning = false;
    }
  }

  /**
   * Call SunSwap V2 factory's `getPair(address,address)`. Returns the pair's
   * base58 address or null if it doesn't exist.
   *
   * Selector for getPair(address,address): keccak256("getPair(address,address)")[:4]
   *   = 0xe6a43905
   */
  async _getPair(tokenA, tokenB) {
    let aHex20, bHex20;
    try {
      aHex20 = addr.base58ToHex21(tokenA).slice(2);
      bHex20 = addr.base58ToHex21(tokenB).slice(2);
    } catch { return null; }

    const parameter = aHex20.padStart(64, '0') + bHex20.padStart(64, '0');

    const url = `${this.config.endpoints.tronGrid}/wallet/triggerconstantcontract`;
    let r = await tronClient.postJson(url, {
      owner_address     : '410000000000000000000000000000000000000000',
      contract_address  : this.factoryHex21,
      function_selector : 'getPair(address,address)',
      parameter,
    }, { timeoutMs: 10_000, retryDelayMs: 1_800 });
    if (r.status === 429 || !r.ok) {
      await new Promise((res) => setTimeout(res, 2_500));
      r = await tronClient.postJson(url, {
        owner_address     : '410000000000000000000000000000000000000000',
        contract_address  : this.factoryHex21,
        function_selector : 'getPair(address,address)',
        parameter,
      }, { timeoutMs: 10_000, retryDelayMs: 2_500 });
    }
    if (!r.ok || !r.body) return null;
    const cr = Array.isArray(r.body.constant_result) ? r.body.constant_result[0] : null;
    if (typeof cr !== 'string' || cr.length < 64) return null;
    const hex20 = cr.slice(24, 64);
    if (/^0+$/.test(hex20)) return null;
    try { return addr.hex20ToBase58(hex20); }
    catch { return null; }
  }
}

module.exports = { GraduationTracker };
