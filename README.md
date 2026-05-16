# federated-multichain-scanners

Federated per-chain token discovery for Base, BSC, Hyperliquid, TON, and Tron.

Each chain runs as its own Node.js systemd service. They share zero process
state and zero queues. They share **only** the `shared/` utility library
(Telegram sender, GoPlus client, scoring engine, deployer heuristics, alert
schema, logger, high-conviction dispatcher).

```
scanners/
├── shared/              # require('../shared') from every chain scanner
├── base-scanner/        # Phase 1 — Uniswap v3 + Aerodrome on Base
├── bsc-scanner/         # Phase 2 — PancakeSwap v2 + v3 on BNB Chain
├── hyperliquid-scanner/ # Phase 3 — native CLOB, no AMM
├── ton-scanner/         # Phase 4 — DeDust + STON.fi via TonCenter SSE
├── tron-scanner/        # Phase 5 — SunPump graduation events
├── deploy-all.sh        # pull + restart every active scanner
├── monitor.js           # heartbeat freshness check (exit 1 on stale)
└── README.md            # this file
```

Build order is **strict**: Base → BSC → Hyperliquid → TON → Tron. Each phase
runs in production for at least 24h before the next begins.

---

## Architecture overview

- **Federated, not unified.** Each chain has its own Node process, its own
  WebSocket / SSE connection, its own filter thresholds, and its own Telegram
  channel. One chain's listener crashing never affects the others.
- **Shared code in `shared/`, not npm-published.** Each chain scanner depends
  on it via `"scanner-shared": "file:../shared"`. Edit once, applies to all.
- **No Redis, no SQLite, no database.** Per-scanner dedup is a JSON file on
  disk. Cross-chain correlation is Phase 2 (not built yet) and will be a
  separate consumer service.
- **One Telegram bot, six chats.** All five chain channels + one
  "high-conviction" master feed (alerts with `riskScore >= 80` get forwarded).
- **Free tier only.** Alchemy (free, primary), Ankr (free, fallback), GoPlus
  (no auth), DEX Screener (no auth), TonCenter (public), Hyperliquid public
  API (no auth), TronGrid (public).
  - **Deployer analysis** uses Alchemy `alchemy_getAssetTransfers` for wallet
    age and contract-creation history, with Ankr `ankr_getTransactionsByAddress`
    as fallback. Etherscan/Basescan/BscScan were dropped from the design when
    Etherscan deprecated its v1 API and gated Base/BSC in v2 behind a paid
    plan (early 2025). The deployer module never throws — total provider
    failure returns a neutral 12/25 score so scanners stay live.

---

## Prerequisites (VM-side)

```bash
# Node 20+ (you have it if EarlyRadar runs)
node --version

# Repo location
mkdir -p ~/scanners-workspace && cd ~/scanners-workspace
git clone <REPO_URL> scanners
cd scanners
```

The `~/scanners` directory and its `.cache/` are written to by the scanners
themselves; never run as root.

---

## One-time setup per scanner

When a chain enters its build phase, do this once:

```bash
# 1. Install deps for shared/ and that chain
cd ~/scanners
(cd shared && npm install --omit=dev --no-fund --no-audit)
(cd <chain>-scanner && npm install --omit=dev --no-fund --no-audit)

# 2. Configure env
cp <chain>-scanner/.env.example <chain>-scanner/.env
$EDITOR <chain>-scanner/.env   # fill in TELEGRAM_BOT_TOKEN, *_CHAT_ID, etc.

# 3. Smoke-test in foreground
cd <chain>-scanner && node src/index.js
# Watch for: "[BOOT] <chain> scanner started"
# Ctrl-C when satisfied.

# 4. Install systemd unit
sudo cp deploy/<chain>-scanner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now <chain>-scanner.service

# 5. Verify
sudo systemctl status <chain>-scanner --no-pager
sudo journalctl -u <chain>-scanner -f
```

Each per-chain directory ships its own `.env.example` and `deploy/*.service`
when that chain reaches its phase.

---

## Day-to-day operations

### Start / stop / restart a single scanner

```bash
sudo systemctl start   base-scanner
sudo systemctl stop    base-scanner
sudo systemctl restart base-scanner
sudo systemctl status  base-scanner --no-pager
```

### Tail logs

```bash
# Live (Ctrl-C to stop)
sudo journalctl -u base-scanner -f

# Last 200 lines, no pager
sudo journalctl -u base-scanner -n 200 --no-pager

# Errors only
sudo journalctl -u base-scanner -p err --no-pager
```

### Deploy a code update (all chains)

```bash
cd ~/scanners
./deploy-all.sh
# OR a subset:
./deploy-all.sh base bsc
# OR config-only (no git pull):
SKIP_PULL=1 ./deploy-all.sh base
```

`deploy-all.sh` pulls the monorepo, runs `npm install` in `shared/` and each
target chain dir, and `systemctl restart`s every chain whose `.service` is
installed. Missing chains (not yet built) are silently skipped.

### Heartbeat / health check

Each scanner writes `~/scanners/<chain>-scanner/.heartbeat` (JSON: `ts`,
`rssMb`, `chain`) every 60s. To check the full fleet:

```bash
node ~/scanners/monitor.js
```

Exit 0 = healthy, exit 1 = at least one scanner has not written a heartbeat in
90 seconds. Wire it into cron if you want an external watchdog:

```cron
*/2 * * * * /usr/bin/node /home/agencyboldsights/scanners/monitor.js >> /tmp/scanner-monitor.log 2>&1
```

---

## Telegram channel layout

| Channel                    | Used by               | Volume profile                    |
| -------------------------- | --------------------- | --------------------------------- |
| `BASE_CHAT_ID`             | base-scanner          | medium                            |
| `BSC_CHAT_ID`              | bsc-scanner           | high (BSC is noisy)               |
| `HYPERLIQUID_CHAT_ID`      | hyperliquid-scanner   | low (curated listings)            |
| `TON_CHAT_ID`              | ton-scanner           | medium                            |
| `TRON_CHAT_ID`             | tron-scanner          | medium-high (graduation events)   |
| `HIGH_CONVICTION_CHAT_ID`  | all of the above      | LOW — only `riskScore >= 80`      |

The high-conviction master feed is your "pay attention now" inbox. It receives
a duplicate of any alert from any chain that scores ≥ 80. Tune the threshold
per-scanner via `HIGH_CONVICTION_THRESHOLD` in the chain `.env`.

---

## Memory budget

Current VM: e2-small (1976 MB total, ~1300 MB free under existing workloads).

Estimated per-scanner footprint (RSS):

| Scanner       | Target RSS | Notes                                      |
| ------------- | ---------- | ------------------------------------------ |
| base-scanner  | 60–80 MB   | viem + websocket + DEX Screener cache      |
| bsc-scanner   | 60–80 MB   | same shape as base                         |
| hyperliquid   | 50–70 MB   | native ws, no SDK                          |
| ton-scanner   | 70–90 MB   | @ton/ton heavier than viem                 |
| tron-scanner  | 60–80 MB   | tronweb                                    |
| **Total**     | ~320–400 MB|                                            |

Sits comfortably alongside existing solscanner + rugscan. If a single scanner
exceeds 150 MB RSS, treat as a bug — file an issue and inspect with
`node --inspect` and `/proc/<pid>/status`.

### Escalation path (when memory becomes tight)

1. Check `free -m` and `monitor.js` output — identify which scanner is over budget.
2. Trim in-process caches (deployer cache TTL is already 24h on disk; check
   that no in-memory Map is unbounded).
3. If unavoidable, move TON or Tron to a second free-tier e2-micro VM and
   point both scanners' bots at the same Telegram channels — they don't share
   state, so two-VM deployment is "free" architecturally.
4. Only as a last resort, upgrade to e2-medium (~$24/mo) or e2-standard-2.

---

## Sudoers setup (one-time)

For `deploy-all.sh` to restart units without prompting:

```bash
sudo visudo -f /etc/sudoers.d/scanners
# Add (replace agencyboldsights if your user differs):
agencyboldsights ALL=(root) NOPASSWD: /bin/systemctl restart base-scanner.service, /bin/systemctl restart bsc-scanner.service, /bin/systemctl restart hyperliquid-scanner.service, /bin/systemctl restart ton-scanner.service, /bin/systemctl restart tron-scanner.service, /bin/systemctl is-active *
```

---

## Phase status

- [x] **Phase 0** — Scaffolding (`shared/`, `deploy-all.sh`, `monitor.js`, `README.md`).
- [ ] **Phase 1** — Base scanner.
- [ ] **Phase 2** — BSC scanner.
- [ ] **Phase 3** — Hyperliquid scanner.
- [ ] **Phase 4** — TON scanner.
- [ ] **Phase 5** — Tron scanner.

Each phase's success criteria are defined in the original project brief and
the strategic research report.

---

## Reference documents

- `Multi-Chain-Token-Scanner-Intelligence-Report.pdf` — per-chain thresholds,
  free-tier API selections, scam patterns. **Authoritative for chain config.**
- `Recommended-Action-Plan.pdf` — architecture decisions: separate scanners,
  shared utilities, high-conviction master feed, monitor.js, deploy-all.sh.
