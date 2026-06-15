'use strict';

/**
 * hyperevm/honeypotSim.js — eth_call-based honeypot detection.
 *
 * The HyperSwap V2 router (verified at config.hyperswapV2Router) exposes
 * `swapExactTokensForETH(uint256,uint256,address[],address,uint256)`. We send
 * an eth_call (no signing, no real tx) simulating a sell of a tiny notional
 * from the zero address. If the call reverts with a string containing
 * "TRANSFER_FAILED" (or other anti-honeypot trip phrases), we flag the token
 * as a honeypot. Only a RECOGNISED benign revert (the zero-balance sender
 * tripping the transfer/maths check) is treated as "applicable + clean". Any
 * unrecognised revert — or an unexpected successful return — is INCONCLUSIVE
 * (applicable:false), so the pipeline flags it `honeypot-unchecked` rather
 * than silently treating an unknown failure as safe.
 *
 * Coverage caveat
 * ───────────────
 * The V2 router can only sell into a V2 pool. V3 / Algebra pools have no
 * equivalent single-call selector — we return `applicable:false` for those
 * variants and the pipeline records a `honeypot-unchecked` flag rather than
 * rejecting the candidate. This matches the project's "best-effort honeypot
 * sim" intent (free tier; no external simulator).
 *
 * Cost: 1 eth_call per check (~26 CU).
 */

const { alchemyRpc }   = require('../../../shared/rpc');
const { createLogger } = require('../../../shared/logger');

const log = createLogger('hevm-honeypot');

// swapExactTokensForETH(uint256,uint256,address[],address,uint256)
// keccak("swapExactTokensForETH(uint256,uint256,address[],address,uint256)") = 0x18cbafe5
const SEL_SWAP_EXACT_TOKENS_FOR_ETH = '0x18cbafe5';

// ABI-encode the address[] argument inline. We always send a 2-element path:
// [tokenIn, WHYPE]. The router unwraps WHYPE to native HYPE.
function encodeSell({ tokenIn, weth, recipient, amountIn, deadline }) {
  // function selector + 5 head words
  //   amountIn       (uint256)        head[0]
  //   amountOutMin   (uint256) = 0    head[1]
  //   path offset    (uint256) = 0xa0 head[2]  (5 head words * 32 = 160 bytes)
  //   recipient      (address)        head[3]
  //   deadline       (uint256)        head[4]
  // tail = [ length=2 | tokenIn | weth ]
  const w = (h) => h.replace(/^0x/, '').padStart(64, '0');
  const head = [
    w(amountIn.toString(16)),
    w('0'),
    w('a0'),
    w(recipient.toLowerCase().slice(2)),
    w(deadline.toString(16)),
  ].join('');
  const tail = [
    w('2'),
    w(tokenIn.toLowerCase().slice(2)),
    w(weth.toLowerCase().slice(2)),
  ].join('');
  return SEL_SWAP_EXACT_TOKENS_FOR_ETH + head + tail;
}

const HONEYPOT_REVERT_PATTERNS = [
  /TRANSFER_FAILED/i,
  /TRANSFER_FROM_FAILED/i,
  /Pancake: TRANSFER_FAILED/i,
  /UniswapV2: TRANSFER_FAILED/i,
  /transfer amount exceeds/i,
  /trading is not enabled/i,
  /blacklist/i,
];

function isHoneypotRevert(message) {
  if (!message || typeof message !== 'string') return false;
  return HONEYPOT_REVERT_PATTERNS.some((rx) => rx.test(message));
}

// Reverts that mean "the sell path itself worked, the sender just had no
// balance" — i.e. a clean, non-honeypot result. We sell from 0x0 (zero
// balance), so a legit token trips one of these at the transfer/maths step.
const BENIGN_REVERT_PATTERNS = [
  /ds-math-sub-underflow/i,
  /subtraction overflow/i,
  /arithmetic operation/i,            // 0x11 panic (under/overflow)
  /transfer amount exceeds balance/i,
  /exceeds balance/i,
  /\bSTF\b/,                          // SafeERC20: SafeTransferFrom
  /INSUFFICIENT_INPUT_AMOUNT/i,
  /INSUFFICIENT_LIQUIDITY/i,
  /INSUFFICIENT_OUTPUT_AMOUNT/i,
];

function isBenignRevert(message) {
  if (!message || typeof message !== 'string') return false;
  return BENIGN_REVERT_PATTERNS.some((rx) => rx.test(message));
}

/**
 * Simulate a small sell of `tokenAddress` through the HyperSwap V2 router.
 *
 * @param {object} opts
 * @param {string} opts.url            Alchemy HTTP URL
 * @param {string} opts.chain          'hyperliquid'
 * @param {string} opts.router         HyperSwap V2 router (lowercased)
 * @param {string} opts.tokenAddress   token to sell (lowercased)
 * @param {string} opts.weth           WHYPE address (lowercased)
 * @param {string} opts.variant        v2/v3/algebra
 * @returns {Promise<{isHoneypot:boolean, reason:string, applicable:boolean}>}
 */
async function simulateSell({ url, chain, router, tokenAddress, weth, variant }) {
  // Only V2 router supports this exact signature. For V3/Algebra we can't
  // simulate cheaply — caller will record a `honeypot-unchecked` flag.
  if (variant && variant !== 'hyperswap-v2' && variant !== 'hybra-v2') {
    return { isHoneypot: false, reason: 'v3_or_algebra_pool', applicable: false };
  }

  // Sell 1e9 wei of the token from address(0) with a far-future deadline.
  // The router's pre-call checks (deadline, path length) must pass so we get
  // to the actual transfer step — that's where honeypots revert.
  const amountIn  = 1_000_000_000n;
  const deadline  = 9_999_999_999n; // year 2286 — always valid
  const recipient = '0x0000000000000000000000000000000000000001';

  const data = encodeSell({
    tokenIn  : tokenAddress,
    weth,
    recipient,
    amountIn,
    deadline,
  });

  try {
    const result = await alchemyRpc({
      url, chain,
      method: 'eth_call',
      params: [
        { from: '0x0000000000000000000000000000000000000000', to: router, data },
        'latest',
      ],
    });
    // If we got here without a thrown error, the call returned data (rare —
    // most honeypot sims revert because the from-address has zero balance).
    // We can't conclude honeypot one way or the other; mark inconclusive
    // (not-applicable) so the pipeline flags `honeypot-unchecked` rather than
    // treating it as a clean sell.
    return { isHoneypot: false, reason: 'call_returned (inconclusive)', applicable: false, raw: result };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (isHoneypotRevert(msg)) {
      log.info('honeypot revert', { tokenAddress, message: msg.slice(0, 120) });
      return { isHoneypot: true, reason: msg.slice(0, 200), applicable: true };
    }
    // A legit token reverts at the balance/maths check because the sender (0x0)
    // has no balance — the sell-path machinery itself worked. Only THESE
    // recognised benign reverts count as a clean, applicable result.
    if (isBenignRevert(msg)) {
      return { isHoneypot: false, reason: msg.slice(0, 200), applicable: true };
    }
    // Any other revert is INCONCLUSIVE — we can't distinguish a benign failure
    // from a honeypot we don't have a pattern for. Mark not-applicable so the
    // pipeline records `honeypot-unchecked` instead of treating it as safe.
    log.info('inconclusive sell revert', { tokenAddress, message: msg.slice(0, 120) });
    return { isHoneypot: false, reason: `inconclusive: ${msg.slice(0, 180)}`, applicable: false };
  }
}

module.exports = {
  simulateSell,
  isHoneypotRevert,
  SEL_SWAP_EXACT_TOKENS_FOR_ETH,
};
