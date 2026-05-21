# bsc-scanner

BSC (chain 56) low-cap token scanner. Subscribes via Alchemy WS to PancakeSwap
v2 + v3 factory events, waits for on-chain liquidity, then enriches via DEX
Screener + GoPlus and dispatches scored alerts to Telegram.

## Architecture

```
[Alchemy WSS  bnb-mainnet]
        │ PairCreated (PCS v2) + PoolCreated (PCS v3)
        ▼
   listener.js  ───────► pipeline.prepareForWatch()
        │                       │ quote=WBNB/USDT/BUSD + dedupe
        │                       ▼
        │                liquidityWatcher  (poll up to 5min, 30s ticks)
        │                       │ getReserves() / liquidity()
        │                       ▼  ready
        │                pipeline.onLiquidityReady()
        │                       │ 30s indexer-lag buffer
        │                       ▼
        │                pipeline._evaluate()
        │                       │ DEX Screener  ─┐
        │                       │ GoPlus        ─┤── parallel
        │                       │ deployer      ─┘
        │                       │ score (shared/scoring.js)
        │                       │ schema validate
        │                       ▼
        │                dispatcher → Telegram (BSC + master)
        ▼
   storage.json  (seen + pending, atomic JSON)
```

## Threshold gates (PDF defaults)

| Gate                 | Default               | Override env                       |
|----------------------|-----------------------|------------------------------------|
| Age                  | ≤30 minutes           | `BSC_MAX_AGE_MINUTES`              |
| Liquidity            | ≥$10,000              | `BSC_MIN_LIQUIDITY_USD`            |
| 5m volume            | ≥$1,000               | `BSC_MIN_VOLUME_5M_USD`            |
| 5m txns              | ≥15                   | `BSC_MIN_TXNS_5M`                  |
| Top-10 holders       | <50%                  | `BSC_MAX_TOP10_HOLDERS_PCT`        |
| Sell tax             | ≤5%                   | `BSC_MAX_SELL_TAX_PCT`             |
| LP locked + burned   | ≥80%                  | `BSC_MIN_LP_LOCKED_PCT`            |
| Deployer wallet age  | ≥30 days              | `BSC_MIN_DEPLOYER_AGE_DAYS`        |
| Quote token          | WBNB / USDT / BUSD    | (hard-coded)                       |

The LP-lock gate sums `lp_holders[].percent` from GoPlus where
`is_locked=1` OR the holder is the burn address (`0x…dead`). GoPlus is the
authoritative LP-safety oracle on BSC; we do **not** query PinkLock/UNCX
directly.

## Required env

```
TELEGRAM_BOT_TOKEN=<bot token>
BSC_CHAT_ID=<destination chat>
HIGH_CONVICTION_CHAT_ID=<master feed chat>
ALCHEMY_API_KEY=<same key as base-scanner; Alchemy supports BNB mainnet>
ANKR_API_KEY=<optional, used by shared/deployer.js as fallback>
```

See `.env.example` for the full list of optional overrides.

## Run

```bash
npm install
DRY_RUN=1 node src/index.js     # local dev — no Telegram dispatch
```

## Deploy to VM

```bash
cd ~/scanners && git pull --rebase
cd bsc-scanner && npm install
sudo cp bsc-scanner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bsc-scanner
sudo journalctl -u bsc-scanner -n 30 --no-pager
tail -f /var/log/bsc-scanner.log
```

## Funnel observability

Every reject path emits an info-level `reject: <reason>` log line, so:

```bash
grep "watching for liquidity"  /var/log/bsc-scanner.log | wc -l
grep "liquidity arrived"       /var/log/bsc-scanner.log | wc -l
grep "watch expired"           /var/log/bsc-scanner.log | wc -l
grep "PASS"                    /var/log/bsc-scanner.log | wc -l
grep "reject:"                 /var/log/bsc-scanner.log | sort | uniq -c | sort -rn
```
