'use strict';

/**
 * test-telegram-alert.js
 *
 * One-off smoke test for the shared Telegram notifier. Sends a fake but
 * schema-valid alert to BSC_CHAT_ID, BASE_CHAT_ID, and HIGH_CONVICTION_CHAT_ID
 * using the same shared/telegram.js path scanners use in production.
 *
 * Usage (on VM):
 *   cd ~/scanners && node scripts/test-telegram-alert.js
 *
 * Reads TELEGRAM_BOT_TOKEN, BSC_CHAT_ID, BASE_CHAT_ID, HIGH_CONVICTION_CHAT_ID
 * from environment (your .env or shell). Does NOT load any scanner config —
 * fully isolated probe of the alert delivery path.
 */

const { sendAlert, sendText } = require('../shared/telegram');

function makeFakeAlert(chain) {
  return {
    chain,
    tokenAddress  : '0x0000000000000000000000000000000000000001',
    pairAddress   : '0x0000000000000000000000000000000000000002',
    symbol        : 'SMOKE',
    name          : `Smoke Test (${chain})`,
    ageMinutes    : 7.5,
    liquidityUsd  : 18_500,
    volume5mUsd   : 4_200,
    txns5m        : 42,
    holderCount   : 215,
    riskScore     : 78,
    subScores     : { liquidity: 22, volumeRatio: 20, deployer: 18, holders: 18 },
    reasons       : ['liq above floor', 'fresh deploy', 'holders growing'],
    flags         : ['smoke-test'],
    links: {
      dexscreener: `https://dexscreener.com/${chain}/0x0000000000000000000000000000000000000002`,
      chart:       `https://dexscreener.com/${chain}/0x0000000000000000000000000000000000000002?chart=1`,
      explorer:    chain === 'base'
        ? 'https://basescan.org/token/0x0000000000000000000000000000000000000001'
        : 'https://bscscan.com/token/0x0000000000000000000000000000000000000001',
    },
    detectedAt    : new Date().toISOString(),
  };
}

(async () => {
  const token       = process.env.TELEGRAM_BOT_TOKEN;
  const baseChat    = process.env.BASE_CHAT_ID;
  const bscChat     = process.env.BSC_CHAT_ID;
  const hcChat      = process.env.HIGH_CONVICTION_CHAT_ID;

  if (!token) {
    console.error('FAIL: TELEGRAM_BOT_TOKEN not set in env.');
    process.exit(1);
  }

  console.log('== Telegram smoke test ==');
  console.log('Bot token (last 6):', token.slice(-6));
  console.log('Base chat:', baseChat || '(unset)');
  console.log('BSC  chat:', bscChat || '(unset)');
  console.log('HC   chat:', hcChat  || '(unset)');
  console.log('');

  const targets = [
    { name: 'BASE_CHAT_ID',           id: baseChat, chain: 'base' },
    { name: 'BSC_CHAT_ID',            id: bscChat,  chain: 'bsc'  },
    { name: 'HIGH_CONVICTION_CHAT_ID',id: hcChat,   chain: 'bsc'  },
  ];

  let allOk = true;
  for (const t of targets) {
    if (!t.id) {
      console.log(`SKIP ${t.name}: env var not set`);
      continue;
    }
    process.stdout.write(`→ ${t.name} (${t.id}) ... `);
    const r = await sendAlert(t.id, makeFakeAlert(t.chain));
    if (r.ok) {
      console.log(`OK (messageId=${r.messageId})`);
    } else {
      console.log(`FAIL — ${r.error}`);
      allOk = false;
    }
  }

  console.log('');
  console.log(allOk ? 'All targets OK ✓' : 'One or more targets FAILED ✗');
  process.exit(allOk ? 0 : 2);
})().catch((e) => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
