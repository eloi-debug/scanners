# eth-scanner — build notes & deviations (for parent agent)

## Etherscan → Moralis swap (rev: holders Pro-gating resolved)

Etherscan `tokenholdercount` was Pro-gated on V2, returning only N/A on the
free tier. Replaced with Moralis `/erc20/<token>/holders` (50 CU/call, 800
calls/day free tier). New fields available: `totalHolders`, `holderChange`
(h1/h24), `acquisitionMix` (swap/transfer/airdrop), `holderSupply` top10/top25
supplyPercent. Cached 5 min per token.

### Files changed
- **NEW** `src/lib/moralis.js` — Moralis holder stats: self-throttled 5 req/s,
  5-min per-token cache, retry-once on 429, AbortController 8s timeout,
  graceful null on error/disabled, heartbeat counters.
- **DELETED** `src/lib/etherscan.js` — holders was its only use.
- **MODIFIED** `src/config.js` — added `moralisApiKey`, `moralisHoldersCacheMs`,
  `moralisMinIntervalMs`, `thresholds.maxTop10HolderPct`=50; removed
  `etherscanApiKey`, `etherscan.holderCacheMs`, `etherscan.minIntervalMs`.
- **MODIFIED** `src/pipeline.js` — replaced Etherscan call with
  `moralis.fetchHolderStats()`; enriched payload gains `holders`,
  `holderChangeH1`, `holderChangeH24`, `acquisitionMix`, `top10HolderPct`,
  `top25HolderPct`; threshold uses `effectiveTopPct = top10HolderPct ?? top5HolderPct`
  vs `maxTop10HolderPct`; reject log includes `top5Proxy`, `top10Real`, `effective`.
- **MODIFIED** `src/lib/telegram.js` — `formatAlert()` renders two richer lines
  when Moralis data present; falls back to old single line when null.
  `computeFlags()` gains `airdrop_heavy` (>30% airdrop) and `holders_shrinking`
  (lost >5 holders/h) flags; `high_top5` now uses `effectiveTopPct`.
- **MODIFIED** `src/heartbeat.js` — `moralis_cache_hits`, `moralis_calls_total`,
  `moralis_errors_total` replace `etherscan_*`; `moralis_last_error` logged at
  warn level then cleared.
- **MODIFIED** `src/index.js` — wires `moralis` module instead of
  `EtherscanClient`; startup message references `top10<N%`.
- **MODIFIED** `.env.example` / `.env` — `MORALIS_API_KEY`, `MORALIS_HOLDERS_CACHE_MS`,
  `MORALIS_MIN_INTERVAL_MS`, `MAX_TOP10_HOLDER_PCT`=50 replace `ETHERSCAN_*`.


Built to mirror base-scanner / bsc-scanner architecture, with the ETH-specific
polling + chunking constraints from the brief. All code is production-ready
(no TODOs/stubs in the execution path).

## Pipeline rework (rev: fix firehose firing before enrichment)

The enrichment + alert pipeline was rebuilt so the **firehose fires AFTER
enrichment** (matching base-scanner), eliminating the old `Liq: N/A` /
`unenriched` flag spam. New flow:

```
listener detects pair
   ↓ quote allow-list + dedupe
on-chain enricher (reserves/slot0, age, top5, dev share, totalSupply,
                   decimals, symbol/name)
   ↓
DexScreener fetch ── miss/empty? ──→ retry queue (30s × 10 = 5 min)
   ↓ hit                                 └── still empty after 5 min? drop silently
   ↓
Etherscan holders count (cached 5 min/token, self-throttled 2 req/s)
   ↓
build full alert payload
   ↓
FIREHOSE alert (ALWAYS, with full data)
   ↓
threshold check (liq ≥ MIN_LIQUIDITY_USD AND age ≤ MAX_TOKEN_AGE_MINUTES
                 AND top5 < MAX_TOP5_HOLDER_PCT)
   ↓ pass
ALPHA alert
```

Every alert now carries liquidity USD, volume (1h + 24h), market cap, FDV,
price USD, holders count, top5 %, dev share %, age, and txn counts.

### Files changed / added
- **NEW** `src/dexscreenerQueue.js` (190 LOC) — in-memory FIFO retry queue,
  O(1) dedupe by pair address, 30s × 10-attempt backoff, bounded at 500 (drop
  oldest on overflow), `tick()` every 5s, counters `queueDepth` /
  `totalSuccess` / `totalDropped`.
- **NEW** `src/lib/dexscreener.js` (107 LOC) — fetch + parse one ETH pair;
  `marketCap` falls back to `fdv` when 0/null; returns `{ok:false,reason:'empty'}`
  for not-yet-indexed pairs.
- **NEW** `src/lib/etherscan.js` (152 LOC) — holders count, 5-min per-token
  cache, self-throttled to 2 req/s, retry-once-after-1s on rate-limit, null
  fallback. Counters `cacheHits` / `callsTotal`.
- **REWORKED** `src/pipeline.js` — new enrich→fetch→queue→holders→firehose→
  threshold→alpha flow; merges on-chain + DexScreener into one payload.
- **REWORKED** `src/enricher.js` — on-chain only; now also derives **real**
  top-5 holder concentration and **dev share** (deployer balance / supply) from
  `alchemy_getAssetTransfers` + exact `balanceOf` confirmation, plus
  `totalSupply` / `decimals` / `symbol` / `name` / `ageSeconds`.
- **REWORKED** `src/lib/telegram.js` — single `formatAlert()` (HTML parse mode),
  `formatUsd()` ($X.XX / $12.5K / $1.2M / $1.2B), `formatAge()` (Xs / Xm /
  Xh Ym / Xd Yh), 0-decimal percentages, `computeFlags()` (high_top5, high_dev,
  low_volume_per_holder, age_mismatch). ALPHA prepends `🟢 PASSED THRESHOLDS`.
- **MODIFIED** `src/config.js` + `.env.example` — added `ETHERSCAN_API_KEY`
  (validated non-empty, fail-fast), `DEXSCREENER_RETRY_INTERVAL_MS`,
  `DEXSCREENER_MAX_ATTEMPTS`, `DEXSCREENER_QUEUE_MAX_SIZE`,
  `ETHERSCAN_HOLDER_CACHE_MS`, `ETHERSCAN_MIN_INTERVAL_MS`.
- **MODIFIED** `src/index.js` — wires `EtherscanClient`; pipeline no longer
  routes through the liquidity watcher (the DexScreener retry queue replaces the
  borderline path).
- **MODIFIED** `src/heartbeat.js` — periodic log now includes
  `dex_queue_depth`, `dex_success_total`, `dex_dropped_total`,
  `etherscan_cache_hits`, `etherscan_calls_total`.

Net LOC: +186 across the 7 tracked files, plus +449 in the 3 new files.

## Constraints honoured
- Node 22 CommonJS, no TS/ESM/bundlers. Only `dotenv` + `ws` deps; built-in
  `fetch` for all HTTP (DexScreener + Etherscan + Telegram).
- Memory budget: live DRY_RUN RSS ≈ 60–65 MB.
- Local JSON storage only (`data/seen.json`); retry queue is in-memory only.
- Process-independent: no shared queue/orchestrator, no cross-scanner imports.
- CU governor (lib/rpc.js) keeps Alchemy under 480 CU/s. DexScreener (300
  req/min) and Etherscan (self-limited 2 req/s) are well within their caps.
- Other scanners untouched.

## Deviations / limitations
1. **Etherscan `tokenholdercount` is now API-Pro-gated.** The brief stated the
   public free endpoint returns the count, but Etherscan has since (a)
   deprecated the V1 host and (b) moved `tokenholdercount` behind API Pro on V2.
   With the supplied free key, the V2 endpoint returns `status:"0"` +
   "trying to access an API Pro endpoint". The client uses the correct V2 URL
   (`https://api.etherscan.io/v2/api?chainid=1&...`) and follows the brief's
   graceful path exactly: log a warning, return `null`, show `Holders: N/A`,
   and **still fire the alert** with every other field populated. The same code
   path returns the real count unchanged if a Pro key is supplied later. (The
   key itself is valid — `stats/tokensupply` returns data.)
2. **Liquidity watcher no longer in the alert path.** `src/liquidityWatcher.js`
   is left in place (untouched) but is no longer wired into the pipeline; the
   DexScreener retry queue is the new "wait for data to arrive" mechanism per
   the brief's flow diagram.
3. **V3 liquidity** is a quote-side-balance ×2 proxy (no slot0 price math),
   matching the prior approach; DexScreener's `liquidity.usd` is preferred when
   the pair is indexed.

## Smoke tests (all run, see parent report)
1. Config smoke → `Config OK`.
2. Synthetic `formatAlert()` preview → layout matches spec.
3. Live DexScreener fetch (SHIB + PEPE) → all fields populate.
4. Live Etherscan holders (SHIB) → Pro-gated → null (graceful, see deviation 1).
5. Temp scripts deleted.
6. 60s + 70s DRY_RUN → listener detects real V2/V3 pairs, on-chain enrich runs,
   firehose fires with full data (no `Liq: N/A`, no `unenriched`), DexScreener
   miss queued + retried on the 30s cadence, clean SIGTERM shutdown.

## Not done (per instructions)
- No git commit/push/deploy (parent will handle).
- `.env` is gitignored (only `.env.example` is tracked). A local `.env` with the
  brief's test values is left in place for the parent to use.
