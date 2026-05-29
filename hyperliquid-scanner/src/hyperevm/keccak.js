'use strict';

/**
 * keccak.js — minimal Keccak-256 (FIPS-202 keccak variant) for computing
 * Solidity event topic-0 hashes at boot.
 *
 * Why a custom implementation?
 *   The project brief constrains npm dependencies to `ws` and `dotenv` only.
 *   Node's built-in `crypto.createHash('sha3-256')` is SHA3 (different
 *   padding byte 0x06) and produces different digests, so we can't reuse it.
 *
 * Self-test
 *   On module load, this file verifies the three canonical topics used by
 *   the scanner against their published values. Any mismatch throws so the
 *   process refuses to start with a broken hash function — fail loud.
 *
 *   - PairCreated(address,address,address,uint256)
 *       = 0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9
 *   - PoolCreated(address,address,uint24,int24,address)
 *       = 0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118
 *
 * Algebra Integral's event is `Pool(address,address,address)` (per Algebra
 * v1.9+); the topic is computed dynamically and logged at startup so the
 * smoke test can verify against the on-chain event stream.
 *
 * Reference: FIPS PUB 202, Section 5; Keccak-f[1600] permutation, rate 1088.
 */

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808An, 0x8000000080008000n,
  0x000000000000808Bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008An, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000An,
  0x000000008000808Bn, 0x800000000000008Bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800An, 0x800000008000000An,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// Rotation offsets indexed by [x][y].
const ROT_OFFSET = [
  [ 0, 36,  3, 41, 18],
  [ 1, 44, 10, 45,  2],
  [62,  6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39,  8, 14],
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x, n) {
  const nn = BigInt(n) % 64n;
  if (nn === 0n) return x & MASK64;
  return ((x << nn) | (x >> (64n - nn))) & MASK64;
}

function keccakF(A) {
  for (let round = 0; round < 24; round++) {
    // θ
    const C = new Array(5);
    for (let x = 0; x < 5; x++) {
      C[x] = A[x][0] ^ A[x][1] ^ A[x][2] ^ A[x][3] ^ A[x][4];
    }
    const D = new Array(5);
    for (let x = 0; x < 5; x++) {
      D[x] = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        A[x][y] = (A[x][y] ^ D[x]) & MASK64;
      }
    }
    // ρ and π combined
    const B = [[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n]];
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        B[y][(2 * x + 3 * y) % 5] = rotl64(A[x][y], ROT_OFFSET[x][y]);
      }
    }
    // χ
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        A[x][y] = (B[x][y] ^ ((~B[(x + 1) % 5][y] & MASK64) & B[(x + 2) % 5][y])) & MASK64;
      }
    }
    // ι
    A[0][0] ^= RC[round];
  }
}

function keccak256(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const rateBytes = 136; // (1600 - 512)/8
  const padLen = rateBytes - (buf.length % rateBytes);
  const padded = Buffer.alloc(buf.length + padLen);
  buf.copy(padded, 0);
  padded[buf.length] = 0x01;            // keccak padding (NOT 0x06 — that's SHA3)
  padded[padded.length - 1] |= 0x80;

  const A = [[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n],[0n,0n,0n,0n,0n]];

  for (let off = 0; off < padded.length; off += rateBytes) {
    for (let lane = 0; lane < rateBytes / 8; lane++) {
      const x = lane % 5;
      const y = Math.floor(lane / 5);
      const lo = BigInt(padded.readUInt32LE(off + lane * 8));
      const hi = BigInt(padded.readUInt32LE(off + lane * 8 + 4));
      A[x][y] ^= ((hi << 32n) | lo);
    }
    keccakF(A);
  }

  // Squeeze the first 32 bytes (lanes 0..3 in row-major (x,y) order).
  const out = Buffer.alloc(32);
  for (let lane = 0; lane < 4; lane++) {
    const x = lane % 5;
    const y = Math.floor(lane / 5);
    const v = A[x][y] & MASK64;
    out.writeUInt32LE(Number(v & 0xffffffffn), lane * 8);
    out.writeUInt32LE(Number((v >> 32n) & 0xffffffffn), lane * 8 + 4);
  }
  return '0x' + out.toString('hex');
}

// ─── Boot-time self-test ─────────────────────────────────────────────────
const SELF_TEST_VECTORS = [
  { input: 'abc', expected: '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45' },
  { input: 'PairCreated(address,address,address,uint256)',
    expected: '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9' },
  { input: 'PoolCreated(address,address,uint24,int24,address)',
    expected: '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118' },
];

for (const tc of SELF_TEST_VECTORS) {
  const got = keccak256(tc.input);
  if (got !== tc.expected) {
    throw new Error(
      `keccak256 self-test failed for "${tc.input}": expected ${tc.expected}, got ${got}`,
    );
  }
}

module.exports = { keccak256 };
