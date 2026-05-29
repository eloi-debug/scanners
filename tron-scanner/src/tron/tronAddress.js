'use strict';

/**
 * tronAddress.js — Pure helpers for converting between Tron's three address
 * representations:
 *
 *   - base58       :  TXXX… (34 chars, used by TronLink / explorers / users)
 *   - hex21        :  21 bytes hex starting with 0x41 (used by TronGrid POST
 *                     endpoints — owner_address, contract_address)
 *   - hex20        :  20 bytes hex (used inside Solidity ABI encodings — same
 *                     20 bytes that show up as the lower half of a 32-byte
 *                     topic, padded with 12 zero bytes on the left)
 *
 * Everything in this module is dependency-free; we implement base58check
 * ourselves so the scanner ships with only `dotenv` as a runtime dep.
 */

const crypto = require('crypto');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

/**
 * Base58 encode (raw — no checksum). Internal helper.
 * @param {Buffer} buf
 * @returns {string}
 */
function base58encode(buf) {
  let n = 0n;
  for (const b of buf) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) {
    const rem = Number(n % 58n);
    n /= 58n;
    s = ALPHABET[rem] + s;
  }
  // Preserve leading zero bytes as '1' characters.
  let pad = 0;
  for (const b of buf) { if (b === 0) pad += 1; else break; }
  return '1'.repeat(pad) + s;
}

function base58decode(str) {
  let n = 0n;
  for (const ch of str) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`base58: invalid char "${ch}"`);
    n = n * 58n + BigInt(idx);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xFFn));
    n >>= 8n;
  }
  // Restore leading zero bytes.
  let pad = 0;
  for (const ch of str) { if (ch === '1') pad += 1; else break; }
  return Buffer.from([...Array(pad).fill(0), ...bytes]);
}

/**
 * base58 → 21-byte hex (lowercase, no 0x). Validates checksum.
 * @param {string} addr
 * @returns {string}
 */
function base58ToHex21(addr) {
  const raw = base58decode(addr);
  if (raw.length !== 25) {
    throw new Error(`base58ToHex21: wrong length ${raw.length} for "${addr}"`);
  }
  const payload = raw.subarray(0, 21);
  const checksum = raw.subarray(21, 25);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!checksum.equals(expected)) {
    throw new Error(`base58ToHex21: checksum mismatch for "${addr}"`);
  }
  if (payload[0] !== 0x41) {
    throw new Error(`base58ToHex21: missing 0x41 prefix on "${addr}"`);
  }
  return payload.toString('hex');
}

/**
 * 21-byte hex (with or without 0x, with 0x41 prefix) → base58check.
 * @param {string} hex
 * @returns {string}
 */
function hex21ToBase58(hex) {
  let h = hex.toLowerCase().replace(/^0x/, '');
  if (h.length !== 42) {
    throw new Error(`hex21ToBase58: wrong hex length ${h.length} (expected 42)`);
  }
  const payload  = Buffer.from(h, 'hex');
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return base58encode(Buffer.concat([payload, checksum]));
}

/**
 * 20-byte hex (EVM-style, as it appears in topics / ABI-encoded data) → base58.
 * Tron prepends 0x41 before hashing.
 *
 * Accepts inputs of length 40 (raw 20 bytes) or 64 (right-aligned 32-byte topic).
 *
 * @param {string} hex
 * @returns {string}
 */
function hex20ToBase58(hex) {
  let h = hex.toLowerCase().replace(/^0x/, '');
  if (h.length === 64) h = h.slice(24);              // strip 12-byte left-pad of topic
  if (h.length !== 40) {
    throw new Error(`hex20ToBase58: bad input length ${h.length}`);
  }
  return hex21ToBase58('41' + h);
}

/**
 * Extract a 20-byte hex address from a 32-byte topic. Returns the bare 40-char
 * lowercase hex string (no prefix). Useful for log-data decoding.
 *
 * @param {string} topic
 * @returns {string}
 */
function topicToHex20(topic) {
  const h = topic.toLowerCase().replace(/^0x/, '');
  if (h.length !== 64) throw new Error(`topicToHex20: expected 32-byte topic, got ${h.length / 2}`);
  return h.slice(24);
}

/**
 * Strip 0x and validate a base58 address. Returns null if invalid.
 */
function safeBase58(addr) {
  if (typeof addr !== 'string') return null;
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return null;
  try { base58ToHex21(addr); return addr; } catch { return null; }
}

module.exports = {
  base58ToHex21,
  hex21ToBase58,
  hex20ToBase58,
  topicToHex20,
  safeBase58,
};
