# tron-scanner

Bonding-curve graduation tracker for the Tron blockchain. Detects tokens that
have just completed the **SunPump** bonding curve and been launched as
**SunSwap V2** pairs, then runs the PDF spec's hard filters and dispatches
Telegram alerts.

| Phase                  | Source                                            |
| ---------------------- | ------------------------------------------------- |
| **Graduation trigger** | `TokenLaunched` event on SunPump bonding contract |
| **Pair discovery**     | `PairCreated` log inside the graduation tx        |
| **Enrichment**         | TronGrid `triggerconstantcontract` (`getReserves`, `token0`/`token1`, `name`/`symbol`/`decimals`/`totalSupply`, `balanceOf`) |
| **Holders**            | TronScan `/api/token_trc20/holders` (primary); TronGrid Transfer-event fallback |
| **TRX/USD**            | SunSwap V2 WTRX/USDT pair `getReserves()` (cached 5 min) |

All HTTP traffic for Tron — TronGrid and TronScan — goes through one shared
token-bucket rate limiter in `src/tron/tronClient.js` (default 4 RPS, well
under the anonymous TronGrid 5 QPS soft cap).

## Memory & cost budget

- **Node**: 22.x, CommonJS, no TypeScript, no bundlers.
- **Memory target**: ~60 MB (e2-small VM, shared with five other scanners).
- **APIs**: all free-tier, no API keys, no paid services.
- **State**: a single JSON file at `data/seen.json` — no Redis, no SQLite.

## Graduation detection strategy — research summary

Per the build-time research:

1. **Last 200 events on `TTfvyrAz86hbZk5iDpKD78pqLGgi8C7AAw`** : 124 `TokenSold`,
   65 `TokenPurchased`, 11 `TokenCreate` — no graduation event observed in
   this window because graduations are infrequent (≈1–10 per day).
2. **Paginating one more page back** : surfaced `TokenLaunched` and
   `LaunchPending` events. Sample tx
   `2f9a611bb1a5bee2efcf19095d18a6496cf737517614ba726f5f96380d0d238b`.

The chosen strategy is **Strategy 1 from the brief** — poll the SunPump
contract for `TokenLaunched` events. The brief allowed three options;
Strategy 1 was picked because:

- The event is emitted **exactly once per graduation**, on the same tx that
  mints the SunSwap pair, so there's no race.
- TronGrid's `/v1/contracts/.../events` returns `result: {}` for SunPump
  events (the ABI isn't decoded), but the inner tx logs include the
  SunSwap V2 factory's `PairCreated` log
  (topic0 = `0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9`)
  with `token0`, `token1`, and the new pair address. That's all we need.
- One graduation = one `gettransactioninfobyid` call to decode token + pair.
  Tiny HTTP footprint vs. polling the entire factory's event stream.

A **belt-and-suspenders watchlist sweep** (Strategy 3) runs every 60 s on the
side: for every TokenCreate seen in the last 24 h that hasn't graduated yet,
we call `SunSwapV2Factory.getPair(token, WTRX)`. A non-zero return means the
pair appeared — emit a synthetic graduation. This catches edge cases where a
`TokenLaunched` event slips past our poll window (e.g. a process restart that
takes longer than the SunPump event ring size to come back online).

## Channel routing

| Channel                   | What goes there                                          |
| ------------------------- | -------------------------------------------------------- |
| `TRON_CHAT_ID`            | Every Tron graduation that passes all hard filters       |
| `HIGH_CONVICTION_CHAT_ID` | Cross-chain master feed — any alert with `riskScore ≥ HIGH_CONVICTION_THRESHOLD` (default 80) |

Both sends go through the throttled `sendAlert` queue in
`shared/telegram.js`, so an alert that triggers both never trips Telegram's
global rate limit.

## Thresholds (defaults match the PDF spec — DO NOT change)

| Parameter                     | Default | Env override                |
| ----------------------------- | ------- | --------------------------- |
| Min liquidity at SunSwap (USD)| $8,000  | `TRON_MIN_LIQUIDITY_USD`    |
| Time since SunSwap listing    | 10 min  | `TRON_MAX_AGE_MINUTES`      |
| Min holder count              | 50      | `TRON_MIN_HOLDERS`          |
| Max dev wallet share          | 10 %    | `TRON_MAX_DEV_WALLET_PCT`   |

Anything failing any of the four is dropped — no alert.

## Scoring (0–100)

Built on `shared/scoring.calculateScore`. The 4×25 sub-score layout is
mapped as follows:

| Sub-score (0–25) | Tron-scanner concept                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| `liquidity`      | tier vs `tronTiers.liquidityLadder` (`[8k, 15k, 30k, 60k, 120k]`)       |
| `volumeRatio`    | always 0 — fresh pair has no meaningful 5m-vs-prior-5m ratio            |
| `deployer`       | maps dev wallet share to 25/20/15/10/5 at <2/<5/<7/<9/≥9% boundaries    |
| `holders`        | dev share → topNShare slot, plus holder-count tier bonus                |

Bonuses (added after the base score, total clamped at 100):
- `+5` if dev wallet share < 5%
- `+5` if holder count > 100

## Smoke test

```
$ node scripts/smoke.js
[PASS] TronGrid getnowblock :: block=83121746
[PASS] SunPump events poll (last 200) :: events=200 freq={"TokenSold":124,"TokenPurchased":65,"TokenCreate":11}
[PASS] SunPump TokenCreate present in recent events :: count=11 pages=1
[PASS] TRX/USD refresh (WTRX/USDT pair) :: trxUsd=0.3510
[PASS] getTokenMeta() on USDT :: symbol=USDT decimals=6 supply≈8.94e+10
[PASS] getHolderCount() on USDT :: count=74618791 source=tronscan
[PASS] decode TokenLaunched tx → token+pair :: token=TL5ZiLhLBdFczRaeWH7ojikejWk3wjCc7o pair=TDPp73HbmmaLWjtwMTT9CoA2cjDTnCKohd
[PASS] decode TokenCreate tx → signer+mint :: signer=TDTheW7BeVvRGnXYPmRxSB5ojC7RvZGUSz token=TC5bBjViAHukxPFqctJnr469wVCN3PVb76
[PASS] SunSwap V2 factory getPair(WTRX, USDT) :: pair=TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ
[PASS] Pipeline construct :: no throw
Summary: 10/10 passed.
```

## Deploy (copy-paste one-shot)

On the VM (`~/scanners`):

```bash
cd ~/scanners
git fetch origin
git checkout main
git pull --ff-only
cd tron-scanner
cp .env.example .env
# Edit .env: TELEGRAM_BOT_TOKEN, TRON_CHAT_ID, HIGH_CONVICTION_CHAT_ID
nano .env
npm install --omit=dev --no-fund --no-audit

# Sanity check before wiring systemd
DRY_RUN=true node scripts/smoke.js   # all 10 checks should PASS

# Install + start the systemd unit (file already present in repo root or
# copy from a sibling scanner — same pattern as base-scanner.service)
sudo cp /etc/systemd/system/base-scanner.service /etc/systemd/system/tron-scanner.service
sudo sed -i \
  -e 's|base-scanner|tron-scanner|g' \
  -e 's|/home/.*/scanners/base-scanner|/home/scanner/scanners/tron-scanner|g' \
  /etc/systemd/system/tron-scanner.service
sudo systemctl daemon-reload
sudo systemctl enable --now tron-scanner.service
sudo journalctl -u tron-scanner.service -f
```

Or, from the repo root (uses `deploy-all.sh`'s pattern):

```bash
cd ~/scanners
./deploy-all.sh tron
```

## File layout

```
tron-scanner/
├── package.json
├── README.md
├── .env.example
├── scripts/
│   └── smoke.js               # 10-check end-to-end sanity test
└── src/
    ├── config.js              # requireEnv + scanner-local .env loader
    ├── storage.js             # local JSON (seen, watchlist, lastEventTimestamp)
    ├── heartbeat.js           # 30 s health file
    ├── index.js               # entry point + dispatcher
    ├── pipeline.js            # PDF hard-gate, scoring, alert build
    └── tron/
        ├── tronClient.js      # HTTP wrapper + token-bucket rate limiter
        ├── tronAddress.js     # base58 ↔ hex helpers (dependency-free)
        ├── sunpumpWatcher.js  # SunPump event poller
        ├── graduationTracker.js  # TokenLaunched decoder + watchlist sweep
        ├── sunswapEnricher.js # token meta + pair liquidity
        ├── holderCount.js     # TronScan + TronGrid fallback
        ├── devWalletShare.js  # balanceOf(creator) / totalSupply()
        └── trxPriceCache.js   # WTRX/USDT reserves → TRX/USD (5 min cache)
```
