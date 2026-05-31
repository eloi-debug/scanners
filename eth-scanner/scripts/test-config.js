'use strict';

/**
 * test-config.js — load config and print a redacted summary.
 * Fails fast (non-zero exit) if any required env var is missing.
 */

const config = require('../src/config');

const redact = (s) => (s ? `${String(s).slice(0, 6)}…(${String(s).length})` : '(empty)');

console.log('[TEST] Config OK');
console.log(JSON.stringify({
  chain      : config.chain,
  chainId    : config.chainId,
  rpcUrl     : config.rpcUrl.replace(/\/v2\/.*$/, '/v2/***'),
  wssUrl     : config.wssUrl.replace(/\/v2\/.*$/, '/v2/***'),
  alphaChatId    : config.alphaChatId,
  firehoseChatId : config.firehoseChatId,
  botToken   : redact(config.telegramBotToken),
  alchemyKey : redact(config.alchemyApiKey),
  thresholds : config.thresholds,
  poll       : config.poll,
  factories  : config.factories,
  topics     : config.topics,
}, null, 2));
