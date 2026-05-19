# Base scanner

Single-chain scanner for Base (chainId **8453**). Watches three factory
contracts in real time over Alchemy WebSocket and surfaces brand-new
WETH/USDC-quoted pools that pass strict liquidity, volume, holder, and
deployer filters.

---

## What it does

1. **Listens** to `PoolCreated` events on:
   - Aerodrome v2 PoolFactory (`0x420dd...e40da`)
   - Aerodrome Slipstream Factory (`0x5e7bb...6809a`)
   - Uniswap v3 Factory on Base (`0x33128...6fdfd`)
2. **Queues** any pool whose non-quote side is a new token (quote must be WETH
   or USDC). Duplicates and pairs already seen within `BASE_COOLDOWN_HOURS`
   are dropped.
3. **Waits 90 seconds** so DEX Screener can index the pair.
4. **Enriches** via DEX Screener (liquidity, 5m volume, 5m txns, symbol,
   pair-created-at) plus Alchemy-derived holder concentration (top-5 supply
   share computed from on-chain ERC-20 transfers + `balanceOf` + `totalSupply`).
5. **Filters** against hard thresholds (defaults below — override via env):
   - `BASE_MIN_LIQUIDITY_USD=8000`
   - `BASE_MIN_VOLUME_5M_USD=750`
   - `BASE_MIN_TXNS_5M=12`
   - `BASE_MAX_AGE_MINUTES=20`
   - `BASE_MAX_TOP5_HOLDERS_PCT=40`
   - `BASE_MIN_DEPLOYER_AGE_DAYS=14`
6. **Runs GoPlus** to drop honeypots / >10% sell tax.
7. **Runs deployer analysis** (Alchemy primary, Ankr fallback) to drop
   wallets younger than 14d or with rug-history patterns.
8. **Scores** via `shared/scoring.js` (0–100, four 0–25 sub-scores).
9. **Dispatches** to the Base Telegram channel; if `riskScore ≥ 80` the alert
   is also forwarded to the high-conviction master feed.

---

## Files

```
base-scanner/
├── base-scanner.service     systemd unit
├── package.json             two deps: dotenv, ws
├── .env.example             env template (copy to .env)
├── data/                    seen.json + cooldown state (gitignored)
├── .heartbeat               liveness timestamp (gitignored)
└── src/
    ├── index.js             entrypoint, lifecycle, signal handling
    ├── config.js            env parsing, thresholds, frozen config object
    ├── listener.js          WS subscriptions to 3 factories
    ├── enricher.js          DEX Screener + Alchemy holder derivation
    ├── pipeline.js          filter → enrich → security → score → alert
    ├── storage.js           seen + pending JSON store
    └── heartbeat.js         periodic mtime writer
```

---

## VM setup

```bash
# 1. Pull the latest scanners repo
cd ~ && git clone https://github.com/eloi-debug/scanners.git
# or, if already cloned:
cd ~/scanners && git pull --rebase

cd ~/scanners/base-scanner

# 2. Install deps (npm install runs once; node_modules is gitignored)
npm install --omit=dev

# 3. Configure secrets
cp .env.example .env
nano .env          # fill TELEGRAM_BOT_TOKEN, BASE_CHAT_ID, HIGH_CONVICTION_CHAT_ID,
                   # ALCHEMY_API_KEY, ANKR_API_KEY

# 4. Smoke test (dry-run, no Telegram sends)
DRY_RUN=1 npm start
# Expect: "starting base-scanner" → "connected — subscribing" → "subscribed" x3.
# Ctrl-C to stop.

# 5. Install systemd unit
sudo cp base-scanner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now base-scanner
sudo systemctl status base-scanner

# 6. Tail logs
sudo journalctl -u base-scanner -f
# or, if StandardOutput=append is in effect:
tail -f /var/log/base-scanner.log
```

---

## Operating notes

- **Memory:** budget is ≤60 MB; `MemoryMax=256M` is the systemd hard ceiling.
- **Heartbeat:** `monitor.js` (in the repo root) expects `.heartbeat` to be
  written within the last 90 s. The scanner writes every 30 s.
- **Restart safety:** state lives in `data/seen.json`. Restarts preserve
  cooldown windows; nothing is lost.
- **Dry run:** set `DRY_RUN=1` to log alerts to stdout instead of sending
  to Telegram. Useful when validating threshold changes.
- **Threshold tuning:** override any threshold via env var without touching
  code. See `.env.example` for the list.
- **High-conviction forwarding:** controlled by `HIGH_CONVICTION_THRESHOLD`
  (default 80). Alerts ≥ this score are forwarded to
  `HIGH_CONVICTION_CHAT_ID` in addition to the Base channel.

---

## Known limitations (Phase 1)

- **Deployer wallet detection** approximates by analysing the token contract
  address itself rather than the EOA that created it. We will revisit this
  when we add factory-call tracing in a later phase.
- **Holder counts** are estimated from Transfer events; very high-volume
  tokens may have a small undercount. Top-5 *share* (the gating signal) is
  exact because we read `balanceOf` directly.
- **No backfill on reconnect.** WebSocket reconnects do not replay events
  that fired during the outage. If you suspect a missed window, restart the
  process and accept the 90 s warm-up. Backfill is a Phase 2 feature.

---

## Production readiness checklist

- [x] All env vars validated at startup; missing required vars crash early
- [x] WS reconnect with exponential backoff (2s → 60s)
- [x] Pipeline never throws — every error path logged + scored neutral
- [x] Atomic JSON writes for `seen.json`
- [x] Schema validation on every outgoing alert
- [x] Heartbeat every 30 s; monitor.js threshold 90 s
- [x] systemd unit with `MemoryMax=256M`, `Restart=on-failure`, hardening
