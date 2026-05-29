'use strict';

/**
 * hypercore/ws.js — Hyperliquid HyperCore WebSocket manager.
 *
 * Endpoint: wss://api.hyperliquid.xyz/ws
 *
 * Subscriptions
 * ─────────────
 *   - allMids                                — global mid-price stream
 *                                              (kept open for the whole process
 *                                              lifetime; feeds priceBridge.set()
 *                                              for HYPE and the per-pair mid
 *                                              cache for every other coin).
 *   - trades { coin: <pairName> }            — per-pair trade tape; one
 *                                              subscription is added on demand
 *                                              when tokenWatcher.watch() is
 *                                              called for a newly-detected pair.
 *   - l2Book { coin: <pairName> }            — per-pair order-book snapshots;
 *                                              same dynamic-subscribe pattern.
 *
 * Wire format (verified 2026 on api.hyperliquid.xyz):
 *   client → server : {"method":"subscribe",  "subscription":{...}}
 *   client → server : {"method":"unsubscribe","subscription":{...}}
 *   server → client : {"channel":"allMids",   "data":{"mids":{"HYPE":"42.123",...}}}
 *   server → client : {"channel":"trades",    "data":[{coin,side,px,sz,time,...}]}
 *   server → client : {"channel":"l2Book",    "data":{coin,levels:[bids,asks],time}}
 *   server → client : {"channel":"subscriptionResponse","data":{method,subscription}}
 *
 * No paid API — this WS is free. Reconnect strategy mirrors base-scanner's
 * listener: exponential backoff capped at 60s; on reconnect we re-subscribe
 * to allMids plus every per-pair sub that was active.
 *
 * NO Alchemy traffic flows through this module → governor is not invoked.
 */

const WebSocket = require('ws');
const EventEmitter = require('events');
const { createLogger } = require('../../../shared/logger');
const priceBridge = require('../priceBridge');

const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS     = 60_000;
const PING_INTERVAL_MS     = 30_000;

class HyperCoreWs extends EventEmitter {
  constructor({ url, log }) {
    super();
    this.url = url;
    this.log = log || createLogger('hc-ws');

    this.ws            = null;
    this.connected     = false;
    this.stopRequested = false;
    this.reconnectMs   = RECONNECT_INITIAL_MS;
    this.pingTimer     = null;

    // Tracks every active subscription so we can re-subscribe on reconnect.
    // Key: stable string identifier. Value: subscription object.
    this.activeSubs    = new Map();

    // Per-pair mid-price cache populated from allMids.
    this.midsByCoin    = new Map();
    this.midsUpdatedAt = 0;
  }

  start() {
    this._connect();
  }

  stop() {
    this.stopRequested = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
    }
  }

  // ─── Public subscription API ─────────────────────────────────────────────
  subscribeAllMids() {
    const sub = { type: 'allMids' };
    this._track('allMids', sub);
    if (this.connected) this._send({ method: 'subscribe', subscription: sub });
  }

  subscribeTrades(coin) {
    const key = `trades:${coin}`;
    if (this.activeSubs.has(key)) return false;
    const sub = { type: 'trades', coin };
    this._track(key, sub);
    if (this.connected) this._send({ method: 'subscribe', subscription: sub });
    return true;
  }

  subscribeL2Book(coin) {
    const key = `l2Book:${coin}`;
    if (this.activeSubs.has(key)) return false;
    const sub = { type: 'l2Book', coin };
    this._track(key, sub);
    if (this.connected) this._send({ method: 'subscribe', subscription: sub });
    return true;
  }

  unsubscribeCoin(coin) {
    let removed = 0;
    for (const key of [`trades:${coin}`, `l2Book:${coin}`]) {
      const sub = this.activeSubs.get(key);
      if (!sub) continue;
      this.activeSubs.delete(key);
      if (this.connected) this._send({ method: 'unsubscribe', subscription: sub });
      removed += 1;
    }
    return removed;
  }

  // Convenience read accessors
  getMid(coin)         { return this.midsByCoin.get(coin) || null; }
  getMidsSnapshot()    { return Object.fromEntries(this.midsByCoin); }
  isConnected()        { return this.connected; }
  activeSubscriptions() { return [...this.activeSubs.keys()]; }

  // ─── Connection internals ────────────────────────────────────────────────
  _connect() {
    this.log.info('connecting', { url: this.url });
    this.ws = new WebSocket(this.url);

    this.ws.on('open', () => {
      this.connected = true;
      this.reconnectMs = RECONNECT_INITIAL_MS;
      this.log.info('connected — re-subscribing');
      // Always (re-)subscribe to allMids on every (re)connect.
      this._send({ method: 'subscribe', subscription: { type: 'allMids' } });
      this.activeSubs.set('allMids', { type: 'allMids' });
      // Replay any per-pair subs that were active prior to disconnect.
      for (const [key, sub] of this.activeSubs) {
        if (key === 'allMids') continue;
        this._send({ method: 'subscribe', subscription: sub });
      }
      this._startPing();
      this.emit('connected');
    });

    this.ws.on('message', (data) => this._handleMessage(data));
    this.ws.on('error',   (err)  => this.log.warn('socket error', { error: err.message }));
    this.ws.on('close',   (code, reason) => this._handleClose(code, reason?.toString()));
  }

  _scheduleReconnect() {
    if (this.stopRequested) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
    this.log.warn('reconnecting', { delayMs: delay });
    // Deliberately NOT .unref()'d — same rationale as base-scanner listener:
    // while the WS is down this is the only timer keeping the event loop alive.
    setTimeout(() => this._connect(), delay);
  }

  _handleClose(code, reason) {
    this.connected = false;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.log.warn('socket closed', { code, reason });
    this.emit('disconnected', { code, reason });
    this._scheduleReconnect();
  }

  _startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch (_) { /* ignore */ }
      }
    }, PING_INTERVAL_MS).unref();
  }

  _track(key, sub) {
    this.activeSubs.set(key, sub);
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try { this.ws.send(JSON.stringify(obj)); }
    catch (err) { this.log.warn('send failed', { error: err.message }); }
  }

  // ─── Inbound dispatch ────────────────────────────────────────────────────
  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (err) {
      this.log.warn('non-JSON message', { error: err.message });
      return;
    }

    const channel = msg && msg.channel;
    if (!channel) return;

    if (channel === 'subscriptionResponse') {
      this.log.debug('subscription ack', { sub: msg.data?.subscription });
      return;
    }
    if (channel === 'error') {
      this.log.warn('server error frame', { data: msg.data });
      return;
    }
    if (channel === 'pong') return; // server keep-alive

    if (channel === 'allMids') {
      this._handleAllMids(msg.data);
      return;
    }
    if (channel === 'trades') {
      // data is an array of trade records.
      const trades = Array.isArray(msg.data) ? msg.data : [];
      for (const tr of trades) this.emit('trade', tr);
      return;
    }
    if (channel === 'l2Book') {
      this.emit('l2Book', msg.data);
      return;
    }
    // Unknown channel — log once at debug.
    this.log.debug('unknown channel', { channel });
  }

  _handleAllMids(data) {
    if (!data || typeof data !== 'object') return;
    const mids = data.mids;
    if (!mids || typeof mids !== 'object') return;

    this.midsUpdatedAt = Date.now();

    for (const coin of Object.keys(mids)) {
      const raw = mids[coin];
      const px  = typeof raw === 'string' ? parseFloat(raw) : Number(raw);
      if (Number.isFinite(px) && px > 0) {
        this.midsByCoin.set(coin, px);
      }
    }
    // Propagate HYPE → priceBridge.
    const hype = this.midsByCoin.get('HYPE');
    if (hype != null) priceBridge.set(hype, 'allMids');

    this.emit('mids', { mids: this.midsByCoin, updatedAt: this.midsUpdatedAt });
  }
}

module.exports = { HyperCoreWs };
