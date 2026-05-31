'use strict';

/**
 * test-enricher.js — enrich a single known Ethereum pair end-to-end.
 *
 * Usage:
 *   node scripts/test-enricher.js <pairAddress> <tokenAddress> <quoteAddress> <variant> <blockNumber>
 *
 * Defaults to the USDC/WETH 0.3% Uniswap V3 pool if no args are given, which
 * always has deep liquidity so the on-chain reads are exercised against real
 * data. (Note: for the default the "new token" side is a major token, so the
 * threshold gates won't pass — this script only validates the enrichment RPC
 * path, not the alpha decision.)
 */

const config = require('../src/config');
const { enrichPair } = require('../src/enricher');

async function main() {
  const [pool, tokenAddress, quoteAddress, variant, blockNumber] = [
    process.argv[2] || '0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8', // USDC/WETH 0.3% V3
    process.argv[3] || '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC (treated as "new" here)
    process.argv[4] || '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', // WETH (quote)
    process.argv[5] || 'uniswap-v3',
    parseInt(process.argv[6] || '12376729', 10),                      // pool creation block
  ];

  console.log('Enriching:', { pool, tokenAddress, quoteAddress, variant, blockNumber });

  const token0 = tokenAddress.toLowerCase() < quoteAddress.toLowerCase() ? tokenAddress : quoteAddress;
  const token1 = token0 === tokenAddress ? quoteAddress : tokenAddress;

  const res = await enrichPair({
    cfg: config, url: config.rpcUrl, chain: config.chain,
    pool, tokenAddress, quoteAddress, token0, token1, variant, blockNumber,
  });

  console.log('\nResult:');
  console.log(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => { console.error('FATAL', err); process.exit(1); });
