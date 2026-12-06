/**
 * Minimal Keccak-256 (the Ethereum variant, original 0x01 padding).
 *
 * Node's crypto exposes SHA3-256, which uses different padding and therefore
 * produces different hashes. Function selectors and mapping keys on Ethereum
 * need Keccak-256, so we implement it here to stay dependency-free.
 */

const MASK64 = (1n << 64n) - 1n;

const RC: bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// rho rotation offsets, indexed [x][y]
const ROT: number[][] = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];

function rotl(v: bigint, n: number): bigint {
  if (n === 0) return v & MASK64;
  const s = BigInt(n);
  return ((v << s) | (v >> (64n - s))) & MASK64;
}

function keccakF(lanes: bigint[]): void {
  const C = new Array<bigint>(5);
  const B = new Array<bigint>(25);

  for (let round = 0; round < 24; round++) {
    // theta
    for (let x = 0; x < 5; x++) {
      C[x] = lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const d = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
      for (let y = 0; y < 5; y++) lanes[x + 5 * y] ^= d;
    }

    // rho + pi
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(lanes[x + 5 * y], ROT[x][y]);
      }
    }

    // chi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        lanes[x + 5 * y] =
          B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & B[((x + 2) % 5) + 5 * y]);
      }
    }

    // iota
    lanes[0] ^= RC[round];
  }
}

function readLE64(buf: Buffer, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(buf[off + i]);
  return v;
}

function writeLE64(buf: Buffer, off: number, v: bigint): void {
  let x = v & MASK64;
  for (let i = 0; i < 8; i++) {
    buf[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

const RATE = 136; // bytes for a 256-bit output

/** Keccak-256 of arbitrary bytes, returned as a 32-byte Buffer. */
export function keccak256(data: Buffer | Uint8Array | string): Buffer {
  const input = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);

  const padded = Buffer.alloc(Math.ceil((input.length + 1) / RATE) * RATE);
  input.copy(padded);
  padded[input.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  const lanes = new Array<bigint>(25).fill(0n);
  for (let off = 0; off < padded.length; off += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      lanes[i] ^= readLE64(padded, off + i * 8);
    }
    keccakF(lanes);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) writeLE64(out, i * 8, lanes[i]);
  return out;
}

export function keccak256Hex(data: Buffer | Uint8Array | string): string {
  return "0x" + keccak256(data).toString("hex");
}
