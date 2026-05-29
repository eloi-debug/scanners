# ton-scanner

New-Jetton scanner for the TON blockchain, powered by two diff-polled DEX
catalogs:

| Surface     | Source                          | Mechanism                                             |
| ----------- | ------------------------------- | ----------------------------------------------------- |
| **STON.fi** | `GET https://api.ston.fi/v1/pools` | Snapshot + address-set diff every 90s.             |
| **DeDust**  | `GET https://api.dedust.io/v2/pools` | Snapshot sorted by `lt` (logical time), cursor diff. |

Enrichment is layered on top via the free, no-auth public APIs:

- **TonAPI** (`https://tonapi.io/v2/`) for Jetton metadata, top-5 holders,
  creator-wallet age, and per-pool swap events (used to compute live 5-min
  volume and tx counts).
- **TonCenter v2** (`https://toncenter.com/api/v2/`) for the masterchain
  heartbeat in the smoke test.
- **Telegram Bot API** for both alert delivery and a soft social check
  (we try `getChat @<symbol>` and tag `tg-found` / `no-tg-group` — never
  reject on it).

Both pollers run in the same Node process and share one alert pipeline, one
local JSON store (`data/seen.json`), and one Telegram dispatcher.

## Memory & cost budget

- **Node**: 22.x, CommonJS, no TypeScript, no bundlers.
- **Memory target**: ~60 MB (e2-small VM, shared with other scanners).
- **APIs**: all free-tier, no API keys, no paid services.
- **Rate limit**: in-process token bucket capped at `TON_HTTP_RPS=1` req/s
  (conservative free-tier ceiling for TonAPI / TonCenter).

## Channel routing

| Channel                   | What goes there                                          |
| ------------------------- | -------------------------------------------------------- |
| `TON_FIREHOSE_CHAT_ID`   *(optional)* | Every TON pool that passes all hard filters |
| `TON_ALPHA_CHAT_ID`       | Alerts with `riskScore ≥ 75` (`TON_MIN_SCORE_FOR_ALPHA`) |
| `HIGH_CONVICTION_CHAT_ID` | Cross-chain master feed — any alert with `riskScore ≥ 80` |

All three sends go through the throttled `sendAlert` queue in
`shared/telegram.js`, so a single alert that triggers all three never trips
Telegram's global rate limit.

## Thresholds (defaults match the PDF spec)

| Parameter                     | Default | Env override                |
| ----------------------------- | ------- | --------------------------- |
| Max pair age                  | 15 min  | `TON_MAX_AGE_MINUTES`       |
| Min liquidity (USD)           | $5,000  | `TON_MIN_LIQUIDITY_USD`     |
| Min 5-min volume (USD)        | $500    | `TON_MIN_VOLUME_5M_USD`     |
| Min 5-min tx count            | 8       | `TON_MIN_TXNS_5M`           |
| Min creator wallet age (days) | 7       | `TON_MIN_CREATOR_AGE_DAYS`  |
| Max top-5 holder share        | 40%     | `TON_MAX_TOP5_HOLDERS_PCT`  |
| Dev-wallet flag threshold     | 25%     | `TON_DEV_WALLET_FLAG_PCT`   |
| Min alpha score               | 75      | `TON_MIN_SCORE_FOR_ALPHA`   |
| High-conviction cross-chain   | 80      | `HIGH_CONVICTION_THRESHOLD` |

The Telegram-group check is a **soft flag** (`tg-found` / `no-tg-group`) per
the PDF — it is informational only and never causes a rejection.

The dev-wallet check is also informational: pools whose deployer holds more
than 25% post-liquidity get the `dev-wallet-heavy` flag and are still alerted.

## Configuration

Copy `.env.example` to `.env` and fill in the four required values:

```env
TELEGRAM_BOT_TOKEN=...
TON_ALPHA_CHAT_ID=-100123...
HIGH_CONVICTION_CHAT_ID=-100456...
# Optional:
TON_FIREHOSE_CHAT_ID=-100789...
```

Threshold overrides and polling cadences are documented in `.env.example`.

## Install + boot

```sh
cd ton-scanner
npm install
node scripts/smoke.js     # 9-check pre-flight (exits non-zero on failure)
node src/index.js         # production boot
```

### Systemd unit (deploy on the VM)

Create `/etc/systemd/system/ton-scanner.service`:

```ini
[Unit]
Description=TON Jetton scanner (STON.fi + DeDust)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=agencyboldsights
WorkingDirectory=/home/agencyboldsights/scanners/ton-scanner
EnvironmentFile=/home/agencyboldsights/scanners/ton-scanner/.env
ExecStart=/usr/bin/node /home/agencyboldsights/scanners/ton-scanner/src/index.js
Restart=on-failure
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

Then:

```sh
sudo systemctl daemon-reload
sudo systemctl enable ton-scanner.service
sudo systemctl start  ton-scanner.service
sudo journalctl -u ton-scanner.service -f
```

Logs land in `journalctl` — same convention as base/bsc/hyperliquid.

## Smoke test

`scripts/smoke.js` verifies the invariants the runtime depends on:

1. TonCenter `getMasterchainInfo` returns a valid seqno.
2. TonAPI `/jettons/{USDT}` returns metadata with the expected fields.
3. TonAPI `/jettons/{USDT}/holders?limit=5` returns five holder addresses.
4. STON.fi `/v1/pools` returns ≥100 pools and a TON/USD price can be derived.
5. DeDust `/v2/pools` returns ≥100 pools.
6. TonAPI `/accounts/{stonfi-router}/events?limit=10` returns recent events.
7. The enricher + scoring + alertSchema pipeline runs end-to-end on one real
   USDT/TON pool from the snapshot (mocked Jetton metadata to avoid extra
   network calls).
8. `Pipeline` constructs cleanly with a stub dispatcher (catches wiring bugs).

Run it any time you change the configuration or upgrade dependencies. The
smoke runs with `DRY_RUN=1` and never sends a Telegram message.

## Layout

```
ton-scanner/
  src/
    config.js                  # frozen, env-validated
    storage.js                 # seen.json + STON.fi snapshot + DeDust lt cursor
    heartbeat.js               # liveness file for monitor.js
    pipeline.js                # defer → enrich → gate → score → dispatch
    index.js                   # boot + 3-way dispatcher
    ton/
      tonClient.js             # rate-limited fetch helper (token bucket)
      priceCache.js            # TON/USD derived from STON.fi USDT pools
      stonfiPoller.js          # /v1/pools diff + 'newPool' / 'snapshot' events
      dedustPoller.js          # /v2/pools lt-cursor diff + 'newPool' events
      jettonMetadata.js        # /jettons/{addr} with in-memory TTL cache
      holderConcentration.js   # top-5 share + deployer share
      creatorWalletAge.js      # /accounts/{addr}/events first-activity
      socialCheck.js           # Telegram getChat soft flag
      enricher.js              # liquidity USD + 5-min vol/tx from events
  scripts/
    smoke.js                   # 9-check pre-flight
  data/
    seen.json                  # local state (created on first run)
  .env.example
  package.json
  README.md
```

## Notes / deviations from the brief

- **Scoring axis mapping.** The PDF describes five 0..100 components combined
  via weighted average. `shared/scoring.calculateScore` (which the schema
  validator demands) uses four 0..25 sub-scores: `liquidity`, `volumeRatio`,
  `deployer`, `holders`. We map:
    - PDF *liquidity tier* → `subScores.liquidity`
    - PDF *5-min vol & tx tiers* → `subScores.volumeRatio` (catches wash trades
      too, which is healthier than two separate axes)
    - PDF *creator wallet age tier* → `subScores.deployer`
    - PDF *holder distribution tier* → `subScores.holders`
    - PDF bonuses (`+5 verified`, `+5 tg-found`) are added post-score and the
      total is clamped to 100.

- **TON/USD price source.** The PDF suggests "any TON/USDT pool's lastPrice".
  We instead derive the price directly from the largest USDT/TON pool in the
  STON.fi snapshot we already fetch — no extra HTTP call. If no such pool is
  found, alerts on TON-quoted pools carry a `missing-ton-price` flag.

- **Holder concentration: BigInt math.** Total supplies can exceed 2^53 (e.g.
  USDT supply ≈ 1.4e15). We sum balances as BigInt and divide via a 1e6
  scale before downcasting to Number, so the topNShare is precise to 1e-6.

- **5-min vol / tx via pool events.** The PDF explicitly recommends using
  TonAPI events over the (less accurate) `volume_24h_usd / 288` average. We
  do exactly that — `/accounts/{poolAddr}/events?limit=50` filtered to the
  last 5 minutes and counted by `JettonSwap` / `Swap` action type.

- **Free-tier rate limit.** TonAPI / TonCenter both have ~1 RPS soft caps on
  the free tier. The shared `shared/rpc.js` CU governor doesn't fit because
  it's per-Alchemy-chain — we use a small token bucket inside `tonClient.js`
  instead (default 1 RPS, raise via `TON_HTTP_RPS`).

- **Defer pattern.** New pools are evaluated 60 s after first sight so the
  5-min swap counter has something to count without missing the 15-min pair
  age window.
