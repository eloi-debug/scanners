# eth-scanner — build notes & deviations (for parent agent)

Built to mirror base-scanner / bsc-scanner architecture, with the ETH-specific
polling + chunking constraints from the brief. All code is production-ready
(no TODOs/stubs in the execution path). 2060 LOC across src/ + scripts/.

## Verified
- `npm install` → 2 packages (dotenv, ws), 0 vulnerabilities.
- Config smoke test → `Config OK` (exact command from brief).
- 60s + 95s live DRY_RUN runs against ETH mainnet: detected real V2 (🌑SRG)
  and V3 (NIGHT, TAO, SRG) pairs, firehose fired on every detection, enricher
  read on-chain liquidity, borderline pairs handed to the liquidity watcher,
  cursors persisted, clean SIGTERM shutdown. RSS ~65 MB.
- `node --check` passes on all 14 JS files.

## Intentional deviations from base/bsc (all driven by the brief)

1. **Polling instead of WebSocket subscriptions.** base/bsc use a live `ws`
   `eth_subscribe`. The brief mandates 30s polling with chunked `eth_getLogs`
   (≤10 blocks) because Alchemy's free tier caps `eth_getLogs` at 10 blocks on
   ETH mainnet. `ws` is still a declared dependency (per the "only dotenv + ws"
   constraint and the systemd template), but the listener does not open a WS.
   The decoder helpers (`parseUniswapV2/V3`) are copied verbatim in style from
   bsc-scanner's `parsePancakeV2/V3`.

2. **No `../../shared/` imports.** base/bsc import shared logger/rpc/telegram/
   scoring/deployer/goplus and write to the digest recorder. The brief requires
   a *fully independent, process-level* scanner with no shared state. So the
   small helpers (logger, rpc+CU-governor, telegram) are inlined under
   `src/lib/`, byte-for-byte faithful to the shared versions' behaviour. No
   scoring/deployer/goplus/digest dependency.

3. **On-chain-only enrichment.** Matches base-scanner's `onchainEnricher.js`
   rationale (DEX Screener/GoPlus coverage of brand-new ETH pools is too
   sparse). Liquidity USD = 2× quote-side balance; WETH valued via
   `ETH_PRICE_USD` (default 3000), USDC/USDT 1:1.

4. **Dual channel = firehose + alpha** (not base's chain+high-conviction
   scoring split). Firehose fires on every deduped detection; alpha fires only
   after all thresholds pass. High-conviction master feed is NOT wired (no
   shared scoring module in this federated build); `HIGH_CONVICTION_CHAT_ID` is
   loaded into config but unused — left as a hook.

## Open questions / caveats for the parent

- **`top5HolderPct` is a coarse proxy.** Alchemy free tier has no per-holder
  ranking endpoint; `alchemy_getTokenBalances(address, [contract])` returns a
  single address's balance, not a holder list. The enricher therefore computes
  circulating-supply-outside-the-pool as a conservative upper-bound proxy for
  top-5 concentration. The pipeline treats a `null` as a flag (not a reject) and
  only rejects on a concrete value over the floor. A real top-5 figure needs an
  indexer (e.g. Alchemy's enhanced token-holders API on a paid tier, or a
  subgraph) — out of scope for the $0/free-tier budget.
- **`devSharePct` returns null (flag, not reject).** Cheaply identifying the
  deployer's token balance without an indexer/asset-transfers lookup (120 CU,
  and unreliable for brand-new tokens) isn't free-tier-safe. Left as a populated
  hook returning null so the gate flags rather than mis-rejects. If a paid
  indexer becomes available, `fetchDevShare()` is the single place to wire it.
- **V3 honeypot** is intentionally skipped (`sellable=null`), per brief note 4.
- **.env duplicate keys**: the brief's `cp .env.example .env && echo KEY=… >>`
  flow leaves `ETH_ALCHEMY_API_KEY` / `TELEGRAM_BOT_TOKEN` defined twice (empty
  first, real value appended). dotenv uses the later assignment, so config
  resolves correctly (verified). For production cleanliness the real values
  could replace the empty lines, but the brief's exact flow works as-is.

## Not done (per instructions)
- No git commit/push/deploy (parent will handle).
- `.env` is gitignored (only `.env.example` is tracked).
