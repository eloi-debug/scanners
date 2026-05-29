# hyperliquid-scanner

Dual-surface scanner for the Hyperliquid ecosystem:

| Surface       | Source                          | Mechanism                                       |
| ------------- | ------------------------------- | ----------------------------------------------- |
| **HyperCore** | HIP-1 spot pairs                | `POST /info {type:spotMeta}` poll + WS feeds    |
| **HyperEVM**  | chainId 999 (Hyperliquid EVM)   | Alchemy WS log subscriptions to 5 factories     |

Both feeds run in the same Node process and share one alert pipeline, one
local JSON store (`data/seen.json`), and one Telegram dispatcher.

## Memory & cost budget

- **Node**: 22.x, CommonJS, no TypeScript, no bundlers.
- **Memory**: ~60 MB target (fits comfortably on a `e2-small` VM alongside
  base-scanner, bsc-scanner, solscanner, and digest).
- **Alchemy CU**: 480 CU/s ceiling — enforced via the shared `CuGovernor`
  in `shared/rpc.js` (chain key `'hyperliquid'`).
- **Paid APIs**: none.

## Channel routing

| Channel                   | What goes there                                                  |
| ------------------------- | ---------------------------------------------------------------- |
| `HYPERLIQUID_ALPHA_CHAT_ID` | ALL HyperCore alerts + HyperEVM alerts with `riskScore ≥ 75`     |
| `HYPERLIQUID_EVM_CHAT_ID`  | ALL HyperEVM alerts that pass filters                            |
| `HIGH_CONVICTION_CHAT_ID`  | Any alert (any surface) with `riskScore ≥ 80` — cross-chain feed |

The three sends go through the throttled `sendAlert` queue in
`shared/telegram.js`, so a single alert that triggers all three never trips
Telegram's global rate limit.

## Configuration

Copy `.env.example` to `.env` and fill in:

```env
TELEGRAM_BOT_TOKEN=...
HYPERLIQUID_ALCHEMY_API_KEY=...
HYPERLIQUID_ALPHA_CHAT_ID=-5282122659
HYPERLIQUID_EVM_CHAT_ID=-5133903336
HIGH_CONVICTION_CHAT_ID=...
```

Optional threshold overrides are documented in `.env.example`.

## Install + boot

```sh
cd hyperliquid-scanner
npm install
node scripts/smoke.js     # 9-check pre-flight (exits non-zero on failure)
node src/index.js         # production boot
```

## Smoke test

`scripts/smoke.js` verifies the 9 invariants the runtime depends on:

1. HyperEVM `eth_chainId` returns `0x3e7` (999).
2. HyperEVM WS receives a `newHeads` block within 30 s.
3. HyperCore `spotMeta` returns ≥ 100 tokens.
4. HyperCore WS `allMids` streams a HYPE price within 10 s.
5. Topic-0 hashes computed by `keccak.js` match the hardcoded listener constants.
6. `WHYPE.symbol()` returns `"WHYPE"`.
7. `priceBridge.getHypePriceUsd()` has a price after the WS warm-up.
8. The `Pipeline` constructs cleanly with a stub dispatcher.
9. `makeDispatcher()` returns a function (verifies env wiring).

Run it any time you change the configuration or upgrade dependencies.

## Layout

```
hyperliquid-scanner/
  src/
    config.js              # frozen, env-validated
    storage.js             # seen.json with `core:` / `evm:` prefixes
    heartbeat.js           # liveness file for monitor.js
    priceBridge.js         # HYPE/USD cache fed by HyperCore allMids
    pipeline.js            # dual-router (HyperCore + HyperEVM)
    index.js               # boot + 3-way dispatcher
    hypercore/
      ws.js                # WS client (allMids/trades/l2Book)
      spotMetaPoller.js    # /info {type:spotMeta} every 60s
      tokenWatcher.js      # per-pair 5-min aggregator + L2 depth
      enricher.js          # final shaping (+ 24h notional fetch)
    hyperevm/
      keccak.js            # pure-BigInt Keccak-256 (self-tests at boot)
      listener.js          # 5 factories × 3 event variants
      liquidityWatcher.js  # poll-until-liquidity (mirrors base-scanner)
      enricher.js          # on-chain enrichment (~246 CU/pool)
      honeypotSim.js       # eth_call sell sim against HyperSwap V2 router
  scripts/
    smoke.js               # 9-check pre-flight
  data/
    seen.json              # local state (created on first run)
  .env.example
  package.json
  README.md
```

## Notes / deviations

- Holder concentration on HyperEVM is not fetched (too expensive in free-tier
  CU). The relevant gate is skipped and the alert carries a `holders-unknown`
  flag — same null-flagged pattern used by base-scanner and bsc-scanner.
- The honeypot simulation only works against V2 pools (HyperSwap V2 router has
  the `swapExactTokensForETH` selector). V3/Algebra candidates pass the
  honeypot gate with a `honeypot-unchecked` flag.
- `shared/deployer.js` returns a neutral `{score:12, source:'no_explorer_for_999'}`
  for chainId 999 because no public explorer API is wired up. The alert
  carries a `deployer-unchecked` flag in that case.

These compromises are all consequences of the free-tier-only / 480 CU/s
budget — none of them affect correctness of pools/tokens that *do* clear the
filters.
