'use strict';

require('dotenv').config();
const { enrichPair, fetchDexScreenerPair, deriveHolderConcentration } = require('../src/enricher');

(async () => {
  // Use a real, well-known Base pair: a USDC/WETH pool from Uniswap v3
  // 0xd0b53D9277642d899DF5C87A3966A349A798F224 is a known v3 Base pool (USDC/WETH)
  const pairAddress = '0xd0b53d9277642d899df5c87a3966a349a798f224';
  // Pair this with WETH as the token (just for the call path; not realistic since WETH is a quote)
  const tokenAddress = '0x4200000000000000000000000000000000000006'; // WETH

  console.log('--- TEST 1: fetchDexScreenerPair on known Base pair ---');
  const dex = await fetchDexScreenerPair(pairAddress);
  if (dex.error) {
    console.log('  Note: dexscreener miss for this pair —', dex.error);
  } else {
    console.log('  symbol:', dex.symbol);
    console.log('  liquidityUsd:', dex.liquidityUsd);
    console.log('  volume5mUsd:', dex.volume5mUsd);
    console.log('  txns5m:', dex.txns5m);
    console.log('  ageMinutes (approx):',
      dex.pairCreatedAtMs ? Math.floor((Date.now() - dex.pairCreatedAtMs) / 60_000) : 'unknown');
  }

  console.log('\n--- TEST 2: deriveHolderConcentration on USDC.Base ---');
  // USDC has way too many holders for our 1000-transfer sample to be meaningful,
  // but the call should at least succeed.
  const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const holders = await deriveHolderConcentration(process.env.ALCHEMY_API_KEY, usdc);
  if (holders.error) {
    console.log('  Error:', holders.error);
  } else {
    console.log('  observed wallets:', holders.count);
    console.log('  top5 share:', holders.topNShare !== null
      ? (holders.topNShare * 100).toFixed(2) + '%'
      : 'unknown');
    console.log('  top 5 addresses:', holders.topAddresses);
  }

  console.log('\n--- TEST 3: enrichPair (full pipeline) ---');
  const full = await enrichPair({
    pairAddress,
    tokenAddress,
    alchemyApiKey: process.env.ALCHEMY_API_KEY,
  });
  console.log('  ok:', full.ok);
  if (full.ok) {
    console.log('  symbol:', full.symbol);
    console.log('  ageMinutes:', full.ageMinutes);
    console.log('  liquidityUsd:', full.liquidityUsd);
    console.log('  holders.count:', full.holders.count);
  } else {
    console.log('  reason:', full.reason);
  }

  process.exit(0);
})().catch((err) => { console.error('Threw:', err); process.exit(1); });
