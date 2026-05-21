'use strict';

/**
 * test-enricher.js — verify the BSC enricher returns a complete payload
 * for a real on-chain token. We use FLOKI (mature, indexed everywhere) —
 * it won't pass our scanner's age gate, but every enrichment field should
 * populate.
 */

const { enrichPair } = require('../src/enricher');

const PAIR  = '0x231d9e7181e8479a8b40930961e93e7ed798542c'; // FLOKI/WBNB PCS v2
const TOKEN = '0xfb5b838b6cfeedc2873ab27866079ac55363d37e'; // FLOKI

(async () => {
  const r = await enrichPair({ pairAddress: PAIR, tokenAddress: TOKEN, chainId: 56, topN: 10 });

  console.log('ok            :', r.ok);
  console.log('symbol/name   :', r.symbol, '/', r.name);
  console.log('liquidityUsd  :', r.liquidityUsd);
  console.log('volume5mUsd   :', r.volume5mUsd);
  console.log('txns5m        :', r.txns5m);
  console.log('ageMinutes    :', r.ageMinutes);
  console.log('priceUsd      :', r.priceUsd);
  console.log('security:');
  console.log('  isHoneypot     :', r.security.isHoneypot);
  console.log('  buyTax (frac)  :', r.security.buyTax);
  console.log('  sellTax (frac) :', r.security.sellTax);
  console.log('  lpLockedPct    :', r.security.lpLockedPct?.toFixed(2));
  console.log('  topNHoldersPct :', r.security.topNHoldersPct?.toFixed(2));

  // Sanity checks
  const checks = [
    ['ok',            r.ok === true],
    ['symbol present',!!r.symbol],
    ['liq > 0',       r.liquidityUsd > 0],
    ['ageMinutes',    r.ageMinutes !== null && r.ageMinutes >= 0],
    ['isHoneypot',    r.security.isHoneypot !== null],
    ['sellTax',       r.security.sellTax !== null],
    ['lpLockedPct',   r.security.lpLockedPct !== null],
    ['topNHoldersPct',r.security.topNHoldersPct !== null],
  ];
  console.log('\n─── checks ───');
  let allPass = true;
  for (const [name, ok] of checks) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) allPass = false;
  }
  process.exit(allPass ? 0 : 1);
})().catch((e) => { console.error('threw:', e); process.exit(1); });
