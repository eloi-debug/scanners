# robinhood-scanner

Real-time low-cap token scanner for **Robinhood Chain** (EVM, Chain ID `4663`, Arbitrum Orbit L2).

Monitors:
- **Uniswap v2** — factory `0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f`
- **Uniswap v3** — factory `0x1f7d7550b1b028f7571e69a784071f0205fd2efa`

Alert channels: per-chain Telegram + shared high-conviction master feed (score ≥ 80).

## Setup

```bash
cd robinhood-scanner
cp .env.example .env
# Fill in TELEGRAM_BOT_TOKEN, ROBINHOOD_CHAT_ID, HIGH_CONVICTION_CHAT_ID, ALCHEMY_API_KEY
npm install
node src/index.js
```

## Systemd (GCP VM)

```bash
sudo cp robinhood-scanner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now robinhood-scanner
journalctl -u robinhood-scanner -f
```

## Architecture

```
RobinhoodListener (WS)
  → LiquidityWatcher (RPC poll)
    → Pipeline
        → onchainEnricher  (Alchemy batch RPC)
        → GoPlus + deployer analysis
        → calculateScore
        → Telegram dispatcher
```

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | — | Bot token |
| `ROBINHOOD_CHAT_ID` | ✅ | — | Chain-specific Telegram chat |
| `HIGH_CONVICTION_CHAT_ID` | ✅ | — | Master high-conviction feed |
| `ALCHEMY_API_KEY` | ✅ | — | Shared Alchemy key |
| `DRY_RUN` | | `0` | Log only, no Telegram sends |
| `ROBINHOOD_MIN_LIQUIDITY_USD` | | `8000` | Min pool liquidity |
| `ROBINHOOD_MIN_VOLUME_5M_USD` | | `750` | Min 5-min volume (estimated) |
| `ROBINHOOD_MIN_TXNS_5M` | | `12` | Min 5-min txns |
| `ROBINHOOD_MIN_AGE_MINUTES` | | `30` | Min pool age before confirm alert |
| `ROBINHOOD_MAX_AGE_MINUTES` | | `120` | Max pool age to consider |
| `ROBINHOOD_COOLDOWN_HOURS` | | `24` | Cooldown before re-alerting same pool |
