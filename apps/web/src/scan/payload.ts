/**
 * The round codes' shared 36-bit payload (D-041): a 16-bit item ID as 4 nibbles, RS(9,4) over
 * GF(16), serialised MSB first and whitened with an LFSR. A port of `burrowcodes.py` from the
 * reference kit (docs/roundcodes-kit); that file wins if the two disagree.
 */

const Q = 16;
const EXP = Array.from({ length: 2 * Q }, () => 0);
const LOG = Array.from({ length: Q }, () => 0);
{
  let x = 1;
  for (let i = 0; i < Q - 1; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & Q) x ^= 0x13;
  }
  for (let i = Q - 1; i < 2 * Q; i++) EXP[i] = EXP[i - (Q - 1)]!;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);
const div = (a: number, b: number) => (a === 0 ? 0 : EXP[mod(LOG[a]! - LOG[b]!, Q - 1)]!);
const pow = (a: number, n: number) => (a === 0 ? 0 : EXP[mod(LOG[a]! * n, Q - 1)]!);
const inv = (a: number) => EXP[mod(Q - 1 - LOG[a]!, Q - 1)]!;

export const NSYM = 5;
export const BITS = 4 * (4 + NSYM);

/** Generator polynomial, highest degree first (roots α⁰…α^(nsym−1)). */
export function rsGen(nsym = NSYM): number[] {
  let g = [1];
  for (let i = 0; i < nsym; i++) {
    const r = Array.from({ length: g.length + 1 }, () => 0);
    g.forEach((c, j) => {
      r[j]! ^= c;
      r[j + 1]! ^= mul(c, EXP[i]!);
    });
    g = r;
  }
  return g;
}

export function rsEncode(data: number[], nsym = NSYM): number[] {
  const g = rsGen(nsym);
  const buf = [...data, ...Array.from({ length: nsym }, () => 0)];
  for (let i = 0; i < data.length; i++) {
    const c = buf[i];
    if (c) for (let j = 1; j < g.length; j++) buf[i + j]! ^= mul(g[j]!, c);
  }
  return [...data, ...buf.slice(data.length)];
}

/** Evaluate a polynomial (highest degree first) at x. */
const ev = (poly: number[], x: number) => poly.reduce((y, c) => mul(y, x) ^ c, 0);

/** Berlekamp-Massey + Chien + Forney. The data nibbles and how many errors were fixed, or null. */
export function rsDecode(msgIn: number[], nsym = NSYM): { data: number[]; errors: number } | null {
  const msg = [...msgIn];
  const n = msg.length;
  const synd = Array.from({ length: nsym }, (_, i) => ev(msg, EXP[i]!));
  if (!synd.some(Boolean)) return { data: msg.slice(0, n - nsym), errors: 0 };
  // BM, polynomials lowest degree first.
  let C = [1];
  let B = [1];
  let L = 0;
  let m = 1;
  let b = 1;
  for (let i = 0; i < nsym; i++) {
    let d = synd[i]!;
    for (let j = 1; j <= L; j++) if (j < C.length) d ^= mul(C[j]!, synd[i - j]!);
    if (d === 0) {
      m++;
      continue;
    }
    const T = [...C];
    const coef = div(d, b);
    const shifted = [...Array.from({ length: m }, () => 0), ...B.map((c) => mul(coef, c))];
    const len = Math.max(C.length, shifted.length);
    C = Array.from({ length: len }, (_, k) => (C[k] ?? 0) ^ (shifted[k] ?? 0));
    if (2 * L <= i) {
      L = i + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else m++;
  }
  if (L * 2 > nsym) return null;
  // Chien: position p (from the end) is an error if C(α^−p) = 0.
  const errs: number[] = [];
  for (let p = 0; p < n; p++) {
    const xInv = EXP[mod(Q - 1 - p, Q - 1)]!;
    let y = 0;
    C.forEach((c, k) => (y ^= mul(c, pow(xInv, k))));
    if (y === 0) errs.push(p);
  }
  if (errs.length !== L) return null;
  // Forney.
  const omega = Array.from({ length: nsym }, () => 0);
  for (let i = 0; i < nsym; i++)
    C.forEach((c, j) => {
      if (i + j < nsym) omega[i + j]! ^= mul(synd[i]!, c);
    });
  for (const p of errs) {
    const X = EXP[p % (Q - 1)]!;
    const Xi = inv(X);
    let num = 0;
    omega.forEach((c, k) => (num ^= mul(c, pow(Xi, k))));
    let den = 0;
    for (let k = 1; k < C.length; k += 2) den ^= mul(C[k]!, pow(Xi, k - 1));
    if (den === 0) return null;
    msg[n - 1 - p]! ^= mul(X, div(num, den));
  }
  for (let i = 0; i < nsym; i++) if (ev(msg, EXP[i]!)) return null;
  return { data: msg.slice(0, n - nsym), errors: L };
}

/** 16-bit Fibonacci LFSR, seed 0xB0A7. */
export function lfsrMask(n: number, seed = 0xb0a7): number[] {
  let s = seed;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const bit = (s ^ (s >> 2) ^ (s >> 3) ^ (s >> 5)) & 1;
    s = (s >> 1) | (bit << 15);
    out.push(bit);
  }
  return out;
}
const MASK = lfsrMask(BITS);

export const nibblesToBits = (nibs: number[]) => nibs.flatMap((v) => [3, 2, 1, 0].map((i) => (v >> i) & 1));
export const bitsToNibbles = (bits: number[]) =>
  Array.from({ length: bits.length >> 2 }, (_, k) =>
    bits.slice(4 * k, 4 * k + 4).reduce((v, bit) => (v << 1) | bit, 0),
  );

/** ID → the 36 bits every variant draws. */
export function encodeShort(id: number): number[] {
  const nibs = [12, 8, 4, 0].map((s) => (id >> s) & 15);
  return nibblesToBits(rsEncode(nibs)).map((b, i) => b ^ MASK[i]!);
}

/** 36 drawn bits → ID (0…9999), or null when it needs more than `maxErr` nibble fixes. */
export function decodeShort(bits: number[], maxErr = 1): number | null {
  const r = rsDecode(bitsToNibbles(bits.map((b, i) => b ^ MASK[i]!)));
  if (!r || r.errors > maxErr) return null;
  const v = r.data.reduce((acc, nib) => (acc << 4) | nib, 0);
  return v <= 9999 ? v : null;
}
