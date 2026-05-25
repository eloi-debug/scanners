# Scanner Digest

Records every alert your scanners fire, snapshots prices for ~48h afterwards,
and posts **daily / weekly / monthly Telegram digests** of how the trenches
went — including a "Survivors" section for tokens that held above their alert
price 6h+ later.

## What it tracks

| Field | Where it comes from |
|---|---|
| `chain`, `tokenAddress`, `pairAddress`, `symbol`, `name` | Scanner alert payload |
| `risk_score`                                 | Solscanner score (0-100) or scanners-repo `riskScore` |
| `va_band`, `va_score`                        | Solscanner Volume Authenticity (F3 PR-A) |
| `bri`                                        | Solscanner bundle / coordination risk |
| `honeypot_status`                            | Solscanner honeypot check |
| `entry_price`                                | Snapshot at alert time (or first tracker pass) |
| `pct_change_from_entry`                      | Per-snapshot, computed each hour |

The unified scanners-repo (BASE / BSC / future chains) doesn't yet emit VA /
BRI / honeypot — those columns stay `NULL` for those alerts. Solscanner does.

## Architecture

```
                 ┌────────────┐
                 │ solscanner │
                 │  alerts    │ ──┐
                 └────────────┘   │
                 ┌────────────┐   │   ┌────────────────┐    ┌──────────────────┐
                 │ base-      │   │   │  recordAlert() │───►│ digest.db        │
                 │ scanner    │ ──┼──►│  (sync, never  │    │ alerts +         │
                 └────────────┘   │   │   throws)      │    │ token_snapshots  │
                 ┌────────────┐   │   └────────────────┘    └────────┬─────────┘
                 │ bsc-       │ ──┘                                  │
                 │ scanner    │                                       │
                 └────────────┘                                       ▼
                                                            ┌──────────────────┐
                                          hourly cron ─────►│ tracker.runOnce  │
                                                            │ (DexScreener)    │
                                                            └──────────────────┘
                                                                      │
                          ┌──────────────────────┐                    │
                          │ daily/weekly/monthly │ ◄──────────────────┘
                          │ digest at 4PM EDT    │
                          └──────────┬───────────┘
                                     ▼
                        Telegram (DIGEST_CHAT_ID)
```

## Setup

```bash
cd digest
cp .env.example .env
# fill in DIGEST_BOT_TOKEN and DIGEST_CHAT_ID
npm install
```

Then add a one-line hook to each scanner just before its dispatch:

```js
const { recordAlert } = require('../../digest/src/recorder');  // base/bsc
recordAlert(alert);            // unified shape
// or
recordAlert({ pair, score, label, bundles, volumeAuthenticity });  // solscanner shape
```

(Solscanner is in a separate repo — see PR linked in this digest's PR for the
hook there.)

## Running

### Daemon (recommended — single long-lived process)

```bash
npm start
```

Or as systemd:

```bash
sudo cp digest.service /etc/systemd/system/scanner-digest.service
sudo systemctl daemon-reload
sudo systemctl enable --now scanner-digest
journalctl -u scanner-digest -f
```

The daemon:
- Runs the tracker every hour (snapshots prices for tokens < 48h old)
- Watches for the 4PM America/Toronto reporting moment
- Fires the `daily` digest every day, `weekly` every Sunday, `monthly` on the
  last day of the month — all at 4PM local

### Cron / one-shot mode (alternative)

If you'd rather not run a daemon, point system cron at `src/run.js`:

```cron
# Hourly tracker
0 * * * * cd /opt/scanner-digest && /usr/bin/node src/run.js tracker

# Daily / weekly / monthly digests — all at 4PM America/Toronto.
# 4PM EDT = 20:00 UTC, EST = 21:00 UTC. The simplest cross-DST approach is
# to run with TZ=America/Toronto in the cron environment:
TZ=America/Toronto
0 16 * * *   cd /opt/scanner-digest && /usr/bin/node src/run.js daily
0 16 * * 0   cd /opt/scanner-digest && /usr/bin/node src/run.js weekly
# monthly is "last day of month at 4PM" — easiest as a daily wrapper that
# checks `date -d 'tomorrow' +%d` == 01:
0 16 * * *   cd /opt/scanner-digest && [ "$(date -d 'tomorrow' +%d)" = "01" ] && /usr/bin/node src/run.js monthly
```

`shouldFireToday()` inside `run.js` also gates each command, so accidentally
running `daily` on the wrong day or `weekly` on a non-Sunday is harmless.

### Manual / preview

```bash
DRY_RUN=true npm run digest:daily      # prints to stdout, no Telegram call
npm run tracker:once                    # one snapshot pass, then exit
```

## Schema

```sql
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  detected_at TEXT NOT NULL,           -- ISO-8601 UTC
  chain TEXT NOT NULL,                 -- 'solana'|'base'|'bsc'|...
  token_address TEXT NOT NULL,
  pair_address TEXT,
  symbol TEXT, name TEXT,
  risk_score INTEGER,
  liquidity_usd REAL, volume_5m_usd REAL,
  va_band TEXT, va_score INTEGER,
  bri INTEGER, honeypot_status TEXT,
  entry_price REAL,
  raw_alert TEXT
);

CREATE TABLE token_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id INTEGER NOT NULL,
  taken_at TEXT NOT NULL,
  price_usd REAL, liquidity_usd REAL,
  volume_5m_usd REAL, volume_24h_usd REAL,
  pct_change_from_entry REAL
);
```

Dedup index `(chain, token_address, detected_at)` means re-recording the
same alert is a no-op.

## Sample digest

```
📊 Daily Trenches Report
2026-05-25

📈 Activity
 ├─ Total alerts: 47
 ├─ 🟢 Good (≥80):    18
 ├─ 🟡 Warning (50-79): 22
 └─ 🔴 Danger (<50):   7

🔗 By chain
 ├─ 🌞 solana: 31
 ├─ 🔵 base:    9
 └─ 🟡 bsc:     7

🤖 Volume Authenticity (31 scored)
 ├─ 🍀 Organic:     12 (39%)
 ├─ 🍋 Suspicious:  14 (45%)
 └─ 🚩 Likely wash: 5  (16%)

🏆 Best by score
 • 🌞 PEPE2 — 92/100
 • 🔵 ABC — 88/100
 …

📉 Performance retrospective
 ├─ Tokens snapshotted: 41
 ├─ Median move from entry: -22.3%
 ├─ Best:  🌞 PEPE2 +127.4%
 └─ Worst: 🔵 SCAM -98.1%

🛡️ Survivors — 6 of 47 (>entry, 6h+ post-alert)
 • 🌞 PEPE2 +127.4% (score 92/100)
 • 🔵 ABC   +44.1%  (score 88/100)
 …
```

## Rollback

The recorder hooks are one-line additions in each scanner. Reverting them
stops new data from flowing in but leaves the digest DB untouched. The digest
service itself can simply be stopped:

```bash
sudo systemctl stop scanner-digest
sudo systemctl disable scanner-digest
```

The DB is plain SQLite — copy / delete / archive as you like.
