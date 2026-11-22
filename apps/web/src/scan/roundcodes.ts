/**
 * Round codes (D-041): five looks, one locator (a solid ring plus a keystone tooth at 12 o'clock)
 * and one 36-bit payload. A port of `roundcodes.py` from the reference kit (docs/roundcodes-kit):
 * the same OpenCV calls and constants, so the numbers its bench measured still hold. That file
 * wins if the two disagree.
 *
 * Works on any OpenCV.js instance (the web worker's, or Node's in the tests).
 */
import type * as CV from "@techstark/opencv-js";
import { decodeShort } from "./payload.ts";

type OpenCV = typeof CV;

export const VARIANTS = ["porthole", "tumbler", "corona", "seedhead", "encoder"] as const;
export type Variant = (typeof VARIANTS)[number];

const TAU = 2 * Math.PI;
const KEY_DEG = 10;
/** Canonical image: the ring's outer edge at Rc px around (C, C) in a SIZE × SIZE image. */
const Rc = 120;
const C = 132;
const SIZE = 264;
const NUDGES = [
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
] as const;
const OFFSETS = [0, -2, 2, -4, 4, -6, 6];

/** Box-mean grey level at radius r (in R) and angle t (radians clockwise from the keystone). */
type Sampler = (r: number, t: number, k?: 2 | 3 | 5) => number;
type Levels = { ink: number; paper: number };

// ---- the five read-outs ----

const PH_EDGES = [0.24, 0.42, 0.6, 0.78];
const PH_N = 12;

function portholeRead(S: Sampler): number[] {
  const bits: number[] = [];
  const lo = 0.354;
  const hi = 0.646;
  for (let j = 0; j < 3; j++) {
    const e0 = PH_EDGES[j]!;
    const h = PH_EDGES[j + 1]! - e0;
    for (let k = 0; k < PH_N; k++) {
      const g = (u: number, v: number) => S(e0 + v * h, ((k + u) * TAU) / PH_N, 2);
      const a = g(lo, lo) + g(hi, hi);
      const b = g(hi, lo) + g(lo, hi);
      bits.push(a < b ? 0 : 1);
    }
  }
  return bits;
}

const TU_EDGES = [0.24, 0.42, 0.6, 0.78];
const TU_N = [8, 12, 16];

function tumblerRead(S: Sampler): number[] {
  const bits: number[] = [];
  TU_N.forEach((n, j) => {
    const r0 = TU_EDGES[j]!;
    const h = TU_EDGES[j + 1]! - r0;
    for (let k = 0; k < n; k++) {
      const t = ((k + 0.5) * TAU) / n;
      bits.push(S(r0 + 0.75 * h, t, 2) < S(r0 + 0.25 * h, t, 2) ? 1 : 0);
    }
  });
  return bits;
}

const CO_N = 18;

function coronaRead(S: Sampler, { ink, paper }: Levels): number[] {
  const th = (ink + paper) / 2;
  const bits: number[] = [];
  for (let k = 0; k < CO_N; k++) {
    const t = ((k + 0.5) * TAU) / CO_N;
    bits.push(S(0.335, t, 2) < th ? 1 : 0, S(0.68, t, 3) < th ? 1 : 0);
  }
  return bits;
}

const SE_N = 36;
const GOLD = (137.508 * Math.PI) / 180;

function seed(i: number): [number, number] {
  const n = i + 3.5;
  return [0.735 * Math.sqrt(n / (SE_N + 3.5)), (n * GOLD) % TAU];
}

/** Threshold at the widest gap between neighbouring values, ignoring the outer fifths. */
function gapSplit(v: number[]): number {
  const s = v.toSorted((a, b) => a - b);
  const lo = Math.floor(s.length / 5);
  const hi = s.length - lo;
  let best = lo;
  for (let i = lo; i < hi; i++) if (s[i + 1]! - s[i]! > s[best + 1]! - s[best]!) best = i;
  return (s[best]! + s[best + 1]!) / 2;
}

function seedheadRead(S: Sampler): number[] {
  const v = Array.from({ length: SE_N }, (_, i) => S(...seed(i), 5));
  const th = gapSplit(v);
  return v.map((x) => (x < th ? 1 : 0));
}

const EN_EDGES = [0.24, 0.375, 0.51, 0.645, 0.78];
const EN_N = 9;

function encoderRead(S: Sampler, { ink, paper }: Levels): number[] {
  const th = (ink + paper) / 2;
  const bits: number[] = [];
  for (let j = 0; j < 4; j++)
    for (let k = 0; k < EN_N; k++)
      bits.push(S((EN_EDGES[j]! + EN_EDGES[j + 1]!) / 2, ((k + 0.5) * TAU) / EN_N, 3) < th ? 1 : 0);
  return bits;
}

const READ: Record<Variant, (S: Sampler, L: Levels) => number[]> = {
  porthole: (S) => portholeRead(S),
  tumbler: (S) => tumblerRead(S),
  corona: coronaRead,
  seedhead: (S) => seedheadRead(S),
  encoder: encoderRead,
};

// ---- decoding ----

export type Found = {
  id: number;
  variant: Variant;
  /** The fitted ring in the input image's pixels: centre, full axes, angle in degrees. */
  ellipse: { cx: number; cy: number; d1: number; d2: number; angle: number };
  /** False when it took the alignment search (perspective, a small misfit). */
  direct: boolean;
};

function binarize(cv: OpenCV, gray: CV.Mat): CV.Mat {
  const b = Math.max(15, Math.floor(Math.min(gray.rows, gray.cols) / 12) | 1);
  const g = new cv.Mat();
  cv.GaussianBlur(gray, g, new cv.Size(0, 0), 1.0, 1.0);
  const th = new cv.Mat();
  cv.adaptiveThreshold(g, th, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, b, 12);
  g.delete();
  const kernel = cv.Mat.ones(2, 2, cv.CV_8U);
  cv.morphologyEx(th, th, cv.MORPH_OPEN, kernel);
  kernel.delete();
  return th;
}

function percentile(v: number[], q: number): number {
  const s = v.toSorted((a, b) => a - b);
  const pos = (q / 100) * (s.length - 1);
  const i = Math.floor(pos);
  return s[i]! + (s[Math.min(i + 1, s.length - 1)]! - s[i]!) * (pos - i);
}

/**
 * Find a round code in a greyscale (CV_8UC1) image and read it as one of `variants`.
 * Candidates go largest first; the first that decodes wins. Null when nothing reads.
 */
export function decodeRound(cv: OpenCV, gray: CV.Mat, variants: readonly Variant[]): Found | null {
  return decodeRounds(cv, gray, variants, false)[0] ?? null;
}

/**
 * Like decodeRound, but with `all` it keeps going through every candidate and returns each code it
 * reads once (by ID), largest first. A candidate inside a code already read (its inner rings, the
 * keystone) is skipped.
 */
export function decodeRounds(cv: OpenCV, gray: CV.Mat, variants: readonly Variant[], all: boolean): Found[] {
  const th = binarize(cv, gray);
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  cv.findContours(th, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);
  th.delete();
  hierarchy.delete();
  const cands: { c: CV.Mat; A: number }[] = [];
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    cands.push({ c, A: cv.contourArea(c) });
  }
  cands.sort((a, b) => b.A - a.A);
  const found: Found[] = [];
  try {
    // Each code brings a few contours of its own (ring edges, data marks), so look deeper for many.
    for (const { c, A } of cands.slice(0, all ? 80 : 14)) {
      if (A < 250 || c.rows < 24) continue;
      const P = cv.arcLength(c, true);
      if ((4 * Math.PI * A) / (P * P) < 0.72) continue;
      const e = cv.fitEllipse(c);
      const [cx, cy, d1, d2] = [e.center.x, e.center.y, e.size.width, e.size.height];
      if (Math.min(d1, d2) / Math.max(d1, d2) < 0.72) continue;
      const inside = found.some(
        ({ ellipse: f }) => Math.hypot(cx - f.cx, cy - f.cy) < Math.max(f.d1, f.d2) / 2,
      );
      if (inside) continue;
      const ellipse = { cx, cy, d1, d2, angle: e.angle };
      const got = readCandidate(cv, gray, ellipse, variants);
      if (!got) continue;
      if (!found.some((f) => f.id === got.id)) found.push({ ...got, ellipse });
      if (!all) break;
    }
    return found;
  } finally {
    for (const { c } of cands) c.delete();
    contours.delete();
  }
}

function readCandidate(
  cv: OpenCV,
  gray: CV.Mat,
  { cx, cy, d1, d2, angle }: Found["ellipse"],
  variants: readonly Variant[],
): { id: number; variant: Variant; direct: boolean } | null {
  // Affine map: the ellipse becomes a circle of radius Rc at (C, C). Rotation is still unknown.
  const a = (angle * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const sx = (2 * Rc) / d1;
  const sy = (2 * Rc) / d2;
  const M = cv.matFromArray(2, 3, cv.CV_64F, [
    sx * ca,
    sx * sa,
    C - sx * (ca * cx + sa * cy),
    -sy * sa,
    sy * ca,
    C - sy * (-sa * cx + ca * cy),
  ]);
  const w8 = new cv.Mat();
  cv.warpAffine(gray, w8, M, new cv.Size(SIZE, SIZE), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
  M.delete();
  const w = new cv.Mat();
  w8.convertTo(w, cv.CV_32F);
  w8.delete();
  // S(r, θ, k) is one lookup into a box-blurred copy.
  const blur = {} as Record<2 | 3 | 5, Float32Array>;
  for (const k of [2, 3, 5] as const) {
    const m = new cv.Mat();
    cv.blur(w, m, new cv.Size(2 * k + 1, 2 * k + 1));
    blur[k] = m.data32F.slice();
    m.delete();
  }
  w.delete();

  const raw = (r: number, t: number, k: 2 | 3 | 5 = 2, dx = 0, dy = 0, sc = 1) => {
    const rr = r * Rc * sc;
    const xi = Math.min(SIZE - 1, Math.max(0, Math.round(C + dx + rr * Math.sin(t))));
    const yi = Math.min(SIZE - 1, Math.max(0, Math.round(C + dy - rr * Math.cos(t))));
    return blur[k][yi * SIZE + xi]!;
  };

  // The keystone: the darkest 20° on the gutter circle.
  const prof = Array.from({ length: 360 }, (_, d) => raw(0.865, (d * Math.PI) / 180));
  const max = Math.max(...prof);
  const dark = prof.map((p) => max - p);
  const win = 2 * KEY_DEG;
  let best = -1;
  let bestAt = 0;
  for (let i = 0; i < 360; i++) {
    let s = 0;
    for (let j = 0; j < win; j++) s += dark[(i + j) % 360]!;
    if (s > best) [best, bestAt] = [s, i];
  }
  const t0 = (((bestAt + win / 2) % 360) * Math.PI) / 180;
  let ink = 0;
  for (let i = 0; i < 48; i++) ink += raw(0.965, (TAU * i) / 48) / 48;
  const paper = percentile(prof, 70);
  if (paper - ink < 25) return null;
  const levels = { ink, paper };

  type Attempt = (dx: number, dy: number, dt: number, sc: number, maxErr: number) => number | null;
  const attemptFor =
    (variant: Variant): Attempt =>
    (dx, dy, dt, sc, maxErr) =>
      decodeShort(
        READ[variant]((r, t, k = 2) => raw(r, t0 + dt + t, k, dx, dy, sc), levels),
        maxErr,
      );
  // A real code still decodes when the sampling grid is nudged; a lucky misread does not.
  const confirmed = (attempt: Attempt, got: number, dx: number, dy: number, dt: number, sc: number) =>
    NUDGES.filter(([ox, oy]) => attempt(dx + ox, dy + oy, dt, sc, 1) === got).length >= 2;

  for (const variant of variants) {
    const attempt = attemptFor(variant);
    const got = attempt(0, 0, 0, 1, 1);
    if (got !== null && confirmed(attempt, got, 0, 0, 0, 1)) return { id: got, variant, direct: true };
  }
  // Perspective moves the true centre away from the ellipse centre: search nearby, exact reads only.
  for (const variant of variants) {
    const attempt = attemptFor(variant);
    for (const sc of [1, 0.98, 1.02])
      for (const dt of [0, -0.03, 0.03, -0.06, 0.06])
        for (const dx of OFFSETS)
          for (const dy of OFFSETS) {
            const got = attempt(dx, dy, dt, sc, 0);
            if (got !== null && confirmed(attempt, got, dx, dy, dt, sc))
              return { id: got, variant, direct: false };
          }
  }
  return null;
}
