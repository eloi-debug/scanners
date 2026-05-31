# eth-scanner

Ethereum mainnet (chainId 1) low-cap token scanner — Uniswap **V2** + **V3**.

Federated and **process-independent**: no Redis, no shared queue, no
orchestrator, no cross-scanner imports. State lives in a single local JSON file
(`data/seen.json`). Memory budget ~60MB. Stack: Node.js 22.x, CommonJS, only
`dotenv` + `ws` as dependencies.

## How it works

1. **Listener (polling)** — every `POLL_INTERVAL_MS` (30s) it reads
   `PairCreated` (V2) and `PoolCreated` (V3) logs from the two Uniswap
   factories. Alchemy's free tier caps `eth_getLogs` at **10 blocks per
   request** on Ethereum mainnet, so logs are fetched in `MAX_BLOCK_RANGE`
   (10) block chunks, with a per-factory `lastScannedBlock` cursor persisted
   after each chunk. If the scanner falls behind (restart/hiccup) it iterates
   up to `MAX_CATCHUP_CHUNKS` (30) chunks per cycle (~300 blocks ≈ 1h catchup)
   then resumes next cycle, sleeping `CHUNK_DELAY_MS` (200ms) between chunks to
   stay under the **480 CU/s** budget.
2. **Pipeline / Firehose** — a pair is "of interest" only if exactly one side
   is a known quote token (WETH/USDC/USDT). Every fresh, deduped detection
   immediately fires a **firehose** alert (debug stream).
3. **Enricher (on-chain only)** — reads token metadata, block-timestamp age,
   liquidity USD (V2 `getReserves()`, V3 pool quote balance; WETH valued via
   `ETH_PRICE_USD`, USDC/USDT 1:1), top-5 holder concentration via
   `alchemy_getTokenBalances`, dev share, and a V2 honeypot simulation
   (`getAmountsOut` on the Uniswap V2 router).
4. **Thresholds → Alpha** — a pair that passes **all** thresholds fires an
   **alpha** alert (high conviction).
5. **Liquidity watcher** — pairs detected with liquidity below the floor are
   watched for later liquidity additions and re-evaluated when liquidity
   arrives.

## Thresholds (exact — from the project brief)

| Threshold | Value |
|---|---|
| `MIN_LIQUIDITY_USD` | 8000 |
| `MAX_TOKEN_AGE_MINUTES` | 60 |
| `MAX_TOP5_HOLDER_PCT` | 40 |
| `MAX_DEV_SHARE_PCT` | 10 |

## Channels

- **Alpha** (`ETH_ALPHA_CHAT_ID`) — passes all thresholds (high conviction).
- **Firehose** (`ETH_FIREHOSE_CHAT_ID`) — every detected pair (debug stream).

## Install & run

```bash
cd eth-scanner
npm install
cp .env.example .env        # then fill TELEGRAM_BOT_TOKEN + ETH_ALCHEMY_API_KEY
npm run test:config          # validate env + config
npm start                    # production
DRY_RUN=1 npm start          # log alerts instead of sending to Telegram
```

`data/` is created automatically on first run.

## Tests

```bash
npm run test:config     # config validation
npm run test:listener   # ~60s live poll against ETH mainnet
npm run test:enricher   # enrich a single known pair
```

## systemd

See `eth-scanner.service`. Restart=always, MemoryMax=256M, logs to
`/var/log/eth-scanner.log`.

## Notes

- Etherscan token link: `https://etherscan.io/token/<addr>`
- Dexscreener pair link: `https://dexscreener.com/ethereum/<pair_addr>`
- All RPC routes through `src/lib/rpc.js`, which enforces a per-chain
  compute-unit governor (budget 480 CU/s) over the free-tier Alchemy endpoint.
