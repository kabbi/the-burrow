/**
 * Stitch (D-042): the rounded border around a rectangular label is the code. Each of 36 links
 * between evenly spaced marks is solid (bit 1) or broken in the middle (bit 0); the corners are
 * always solid. Same 36-bit payload as the round codes, placed through PERM. A port of
 * `bordercodes.py` from the v2 reference kit (docs/roundcodes-kit); that file wins if the two
 * disagree.
 */
import type * as CV from "@techstark/opencv-js";
import { decodeShort, encodeShort } from "./payload.ts";

type OpenCV = typeof CV;
type Pt = [number, number];

/** Link p carries whitened payload bit PERM[p]: a 180°-turned read must not look like a codeword. */
const PERM = [
  21, 17, 14, 6, 10, 34, 22, 11, 24, 33, 25, 23, 7, 3, 32, 16, 9, 4, 26, 19, 13, 30, 8, 35, 1, 2, 31, 29, 20,
  0, 27, 15, 12, 28, 18, 5,
];

/**
 * Label presets, in mm: border inset, corner radius, stroke width. The first five are the kit's.
 * The last three came with label printing (D-045) and are frames drawn *inside* a sticker, kept
 * 2.5 mm off its sides: 27×15 (one half of a cable flag, drawn turned), 45×27 (a whole 50×30
 * sticker) and 21×11 (a quarter of one). Their inset is small: the margin is where they are drawn.
 * Every preset is landscape: a frame drawn turned is the same code.
 */
export const STITCH_SIZES = [
  { w: 24, h: 12, inset: 0.9, radius: 2.0, sw: 0.5 },
  { w: 36, h: 12, inset: 1.0, radius: 2.2, sw: 0.55 },
  { w: 50, h: 24, inset: 1.4, radius: 3.0, sw: 0.7 },
  { w: 62, h: 29, inset: 1.6, radius: 3.4, sw: 0.75 },
  { w: 85, h: 54, inset: 2.0, radius: 4.0, sw: 0.9 },
  { w: 27, h: 15, inset: 0.5, radius: 2.4, sw: 0.65 },
  { w: 45, h: 27, inset: 0.5, radius: 3.0, sw: 0.7 },
  { w: 21, h: 11, inset: 0.5, radius: 1.8, sw: 0.5 },
] as const;
export type StitchSize = (typeof STITCH_SIZES)[number];
export const sizeName = (s: { w: number; h: number }) => `${s.w}×${s.h}`;

/** Python's round(): half to even. Every preset lands clear of .5, but match it anyway. */
const pyRound = (v: number) => (Math.abs(v % 1) === 0.5 ? 2 * Math.round(v / 2) : Math.round(v));

/** Mark centres along the four runs (clockwise from top-left) and the 36 links between them. */
function layout(s: StitchSize) {
  const [x0, y0, x1, y1] = [s.inset, s.inset, s.w - s.inset, s.h - s.inset];
  const r = s.radius;
  const runs: [Pt, Pt][] = [
    [
      [x0 + r, y0],
      [x1 - r, y0],
    ],
    [
      [x1, y0 + r],
      [x1, y1 - r],
    ],
    [
      [x1 - r, y1],
      [x0 + r, y1],
    ],
    [
      [x0, y1 - r],
      [x0, y0 + r],
    ],
  ];
  const lens = runs.map(([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]));
  const total = lens.reduce((x, y) => x + y, 0);
  const counts = lens.map((l) => pyRound((36 * l) / total));
  const argBy = (better: (a: number, b: number) => boolean) => {
    let best = 0;
    lens.forEach((l, i) => {
      if (better(l / counts[i]!, lens[best]! / counts[best]!)) best = i;
    });
    return best;
  };
  while (counts.reduce((x, y) => x + y, 0) !== 36) {
    if (counts.reduce((x, y) => x + y, 0) < 36) counts[argBy((a, b) => a > b)]! += 1;
    else counts[argBy((a, b) => a < b)]! -= 1;
  }
  const marks: Pt[] = [];
  const links: [Pt, Pt][] = [];
  runs.forEach(([a, b], i) => {
    const k = counts[i]!;
    const pts = Array.from({ length: k + 1 }, (_, j): Pt => [
      a[0] + ((b[0] - a[0]) * j) / k,
      a[1] + ((b[1] - a[1]) * j) / k,
    ]);
    marks.push(...pts);
    for (let j = 0; j < k; j++) links.push([pts[j]!, pts[j + 1]!]);
  });
  return { x0, y0, x1, y1, marks, links, counts };
}

/** Links per run (top, right, bottom, left), for the tests against the spec's table. */
export const linkCounts = (s: StitchSize) => layout(s).counts;

// ---- drawing ----

/** One stroke of the border: a polyline of the given width (mm), drawn with butt ends. */
export type StitchStroke = { pts: Pt[]; width: number };

/**
 * The border for `id` in the preset's own millimetres (origin top-left, landscape): four solid
 * corner arcs, then per link either one solid stroke (bit 1) or a short dash at each end (bit 0).
 * Same shapes as `stitch_prims` in bordercodes.py.
 */
export function stitchStrokes(s: StitchSize, id: number): StitchStroke[] {
  const { x0, y0, x1, y1, links } = layout(s);
  const { radius: r, sw } = s;
  const out: StitchStroke[] = [];
  const corners: [number, number, number][] = [
    [x1 - r, y0 + r, -90],
    [x1 - r, y1 - r, 0],
    [x0 + r, y1 - r, 90],
    [x0 + r, y0 + r, 180],
  ];
  for (const [cx, cy, a0] of corners) {
    const pts = Array.from({ length: 13 }, (_, t): Pt => {
      const a = ((a0 + (90 * t) / 12) * Math.PI) / 180;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    });
    out.push({ pts, width: sw });
  }
  const bits = encodeShort(id);
  const lerp = (a: Pt, b: Pt, f: number): Pt => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  links.forEach(([a, b], p) => {
    if (bits[PERM[p]!]) out.push({ pts: [a, b], width: sw });
    else out.push({ pts: [a, lerp(a, b, 0.3)], width: sw }, { pts: [lerp(a, b, 0.7), b], width: sw });
  });
  return out;
}

const unplace = (placed: number[]) => {
  const out = Array.from({ length: 36 }, () => 0);
  placed.forEach((b, p) => (out[PERM[p]!] = b));
  return out;
};

/** A found label: its four border corners (inner stroke edge) in input pixels, clockwise. */
export type StitchFound = { id: number; size: StitchSize; quad: Pt[]; direct: boolean };

// ---- finding ----

/** Robust lines through each side's middle 60 %, intersected: the hole's corners without the rounding. */
function refine4(cv: OpenCV, q: Pt[], pts: Float32Array): Pt[] | null {
  const lines: { p: Pt; d: Pt }[] = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i]!;
    const b = q[(i + 1) % 4]!;
    const ab: Pt = [b[0] - a[0], b[1] - a[1]];
    const L = ab[0] * ab[0] + ab[1] * ab[1];
    const sL = Math.sqrt(L);
    const sel: number[] = [];
    for (let j = 0; j < pts.length; j += 2) {
      const px = pts[j]! - a[0];
      const py = pts[j + 1]! - a[1];
      const t = (px * ab[0] + py * ab[1]) / L;
      const d = Math.abs(px * -ab[1] + py * ab[0]) / sL;
      if (t > 0.2 && t < 0.8 && d < 0.06 * sL + 2) sel.push(pts[j]!, pts[j + 1]!);
    }
    if (sel.length < 10) return null;
    const m = cv.matFromArray(sel.length / 2, 1, cv.CV_32FC2, sel);
    const line = new cv.Mat();
    cv.fitLine(m, line, cv.DIST_HUBER, 0, 0.01, 0.01);
    const [vx, vy, x0, y0] = line.data32F;
    m.delete();
    line.delete();
    lines.push({ p: [x0!, y0!], d: [vx!, vy!] });
  }
  const out: Pt[] = [];
  for (let i = 0; i < 4; i++) {
    const { p: p1, d: d1 } = lines[(i + 3) % 4]!;
    const { p: p2, d: d2 } = lines[i]!;
    // p1 + s·d1 = p2 + u·d2
    const det = d1[0] * -d2[1] - -d2[0] * d1[1];
    if (Math.abs(det) < 1e-6) return null;
    const rx = p2[0] - p1[0];
    const ry = p2[1] - p1[1];
    const s = (rx * -d2[1] - -d2[0] * ry) / det;
    out.push([p1[0] + s * d1[0], p1[1] + s * d1[1]]);
  }
  return out;
}

const quadArea = (q: Pt[]) =>
  Math.abs(q.reduce((acc, p, i) => acc + p[0] * q[(i + 1) % 4]![1] - q[(i + 1) % 4]![0] * p[1], 0)) / 2;

/**
 * Close the border's gaps, then take the hole inside it: a rounded rectangle. Gaps run from a few
 * to ~90 px, so close at several kernel sizes on a small pyramid. Largest first, at most `limit`.
 */
function candidates(cv: OpenCV, gray: CV.Mat, limit: number): Pt[][] {
  const seen: Pt[][] = [];
  for (const f of [1, 0.5, 0.25]) {
    let g = gray;
    if (f !== 1) {
      g = new cv.Mat();
      cv.resize(gray, g, new cv.Size(0, 0), f, f, cv.INTER_AREA);
    }
    if (Math.min(g.rows, g.cols) < 60) {
      if (g !== gray) g.delete();
      continue;
    }
    // Black-hat keeps thin dark marks (border, text) and drops large dark surroundings, so the
    // label's own edge against a dark surface cannot merge with the border when the gaps close.
    const bh = new cv.Mat();
    const k13 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(13, 13));
    cv.morphologyEx(g, bh, cv.MORPH_BLACKHAT, k13);
    k13.delete();
    const tmp = new cv.Mat();
    const otsu = cv.threshold(bh, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const hat = new cv.Mat();
    cv.threshold(bh, hat, Math.max(otsu, 18), 255, cv.THRESH_BINARY);
    tmp.delete();
    bh.delete();
    const maps = [binarize(cv, g), hat];
    for (const th of maps) {
      const closer = discCloser(cv, th);
      for (const k of [5, 9, 13, 17, 21, 25]) {
        const cl = closer(k / 2);
        const cnts = new cv.MatVector();
        const hier = new cv.Mat();
        cv.findContours(cl, cnts, hier, cv.RETR_CCOMP, cv.CHAIN_APPROX_NONE);
        cl.delete();
        for (let i = 0; i < cnts.size(); i++) {
          if (hier.data32S[4 * i + 3] === -1) continue; // outer boundary, not a hole
          const c = cnts.get(i);
          try {
            if (cv.contourArea(c) < 400 * f * f) continue;
            const rect = cv.minAreaRect(c);
            if (Math.min(rect.size.width, rect.size.height) < 12 * f) continue;
            const box = (cv.RotatedRect.points(rect) as { x: number; y: number }[]).map((p): Pt => [
              p.x,
              p.y,
            ]);
            const cx = box.reduce((s, p) => s + p[0], 0) / 4;
            const cy = box.reduce((s, p) => s + p[1], 0) / 4;
            const q = box.toSorted(
              (a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx),
            );
            const pts = new Float32Array(c.data32S);
            const q2 = refine4(cv, q, pts)?.map(([x, y]): Pt => [x / f, y / f]);
            if (!q2) continue;
            const dup = seen.some((s) =>
              s.every((p, j) => Math.max(Math.abs(p[0] - q2[j]![0]), Math.abs(p[1] - q2[j]![1])) < 4 / f),
            );
            if (!dup) seen.push(q2);
          } finally {
            c.delete();
          }
        }
        cnts.delete();
        hier.delete();
      }
      closer.done();
      th.delete();
    }
    if (g !== gray) g.delete();
  }
  return seen.toSorted((a, b) => quadArea(b) - quadArea(a)).slice(0, limit);
}

/**
 * Morphological closing of a 0/255 ink map with a disc of radius r, through two distance
 * transforms: the cost does not grow with r. The reference closes with OpenCV's elliptical
 * kernels, which are close to discs but cost O(k²) a pixel; at k = 25 one close took ~0.8 s in
 * OpenCV.js on a 2.4 MP photo, and the reference does 36 of them.
 */
function discCloser(cv: OpenCV, ink: CV.Mat) {
  const n = ink.rows * ink.cols;
  // Distance from every pixel to the nearest ink (distanceTransform measures to the nearest zero).
  const inv = new cv.Mat();
  cv.bitwise_not(ink, inv);
  const toInk = new cv.Mat();
  cv.distanceTransform(inv, toInk, cv.DIST_L2, cv.DIST_MASK_PRECISE, cv.CV_32F);
  inv.delete();
  const d1 = toInk.data32F;
  const grown = new cv.Mat(ink.rows, ink.cols, cv.CV_8UC1);
  const toEdge = new cv.Mat();
  const close = (r: number) => {
    const g = grown.data;
    for (let i = 0; i < n; i++) g[i] = d1[i]! <= r ? 255 : 0;
    // Erode: keep what lies more than r from anything the dilation did not reach.
    cv.distanceTransform(grown, toEdge, cv.DIST_L2, cv.DIST_MASK_PRECISE, cv.CV_32F);
    const d2 = toEdge.data32F;
    const out = new cv.Mat(ink.rows, ink.cols, cv.CV_8UC1);
    const o = out.data;
    for (let i = 0; i < n; i++) o[i] = d2[i]! > r ? 255 : 0;
    return out;
  };
  return Object.assign(close, {
    done: () => {
      toInk.delete();
      grown.delete();
      toEdge.delete();
    },
  });
}

/** The round pipeline's ink map (adaptive Gaussian threshold, opened 2 × 2). */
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

// ---- reading ----

/** The reference rectifies the label at K px per mm. */
const K = 14;
const ASPECT_SLACK = 1.35;
const NUDGES = [
  [1.5, 0],
  [-1.5, 0],
  [0, 1.5],
  [0, -1.5],
] as const;

/**
 * Sizes to try for a hole of this shape, nearest aspect ratio first (the hole is the stroke's inner
 * edge). Perspective stretches the aspect a little (about 10 % at a 25° tilt), so sizes within
 * ASPECT_SLACK stay in; that drops 36×12 for the ~2:1 labels and the other way round.
 */
function sizesFor(q: Pt[], sizes: readonly StitchSize[]): StitchSize[] {
  const side = (i: number) => Math.hypot(q[(i + 1) % 4]![0] - q[i]![0], q[(i + 1) % 4]![1] - q[i]![1]);
  const a = side(0) + side(2);
  const b = side(1) + side(3);
  const aspect = Math.max(a, b) / Math.min(a, b);
  const inner = (s: StitchSize) => (s.w - 2 * s.inset - s.sw) / (s.h - 2 * s.inset - s.sw);
  const off = (x: StitchSize) => Math.abs(Math.log(inner(x) / aspect));
  return sizes.filter((x) => off(x) < Math.log(ASPECT_SLACK)).toSorted((x, y) => off(x) - off(y));
}

function readQuad(cv: OpenCV, gray: CV.Mat, q: Pt[], s: StitchSize): { id: number; direct: boolean } | null {
  const { x0, y0, x1, y1, marks, links } = layout(s);
  const { w: W, h: H, sw, radius: r } = s;
  const model: Pt[] = [
    [x0 + sw / 2, y0 + sw / 2],
    [x1 - sw / 2, y0 + sw / 2],
    [x1 - sw / 2, y1 - sw / 2],
    [x0 + sw / 2, y1 - sw / 2],
  ];
  const side = (i: number) => Math.hypot(q[(i + 1) % 4]![0] - q[i]![0], q[(i + 1) % 4]![1] - q[i]![1]);
  const rolls = side(0) >= side(1) ? [0, 2] : [1, 3];
  const Wp = Math.floor(W * K);
  const Hp = Math.floor(H * K);
  // Inside the label, where there is only paper.
  const inside: Pt[] = [
    [(x0 + x1) / 2, y0 + 1.2 * r],
    [(x0 + x1) / 2, y1 - 1.2 * r],
    [x0 + 0.9 * r, (y0 + y1) / 2],
    [x1 - 0.9 * r, (y0 + y1) / 2],
  ];
  const mids = links.map(([a, b]): Pt => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  const src = cv.matFromArray(
    4,
    1,
    cv.CV_32FC2,
    model.flatMap(([x, y]) => [x * K, y * K]),
  );
  const homographies = rolls.map((roll) => {
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [...q.slice(roll), ...q.slice(0, roll)].flat());
    const Hm = cv.getPerspectiveTransform(src, dst);
    const h = [...Hm.data64F];
    Hm.delete();
    dst.delete();
    return h;
  });
  src.delete();
  // Taken after the last OpenCV allocation: a heap view goes stale if WASM memory grows.
  const img = gray.data;
  const iw = gray.cols;
  const ih = gray.rows;

  for (const h of homographies) {
    /**
     * The reference warps the label to K px/mm (bilinear, replicated border), rounds to 8 bits and
     * box-blurs 3 × 3. That is, at one warped pixel, the mean of nine rounded bilinear lookups in
     * the photo, so look up only the ~80 points a read needs instead of warping a whole label.
     */
    const at = (X: number, Y: number) => {
      const w = h[6]! * X + h[7]! * Y + h[8]!;
      const u = Math.min(iw - 1, Math.max(0, (h[0]! * X + h[1]! * Y + h[2]!) / w));
      const v = Math.min(ih - 1, Math.max(0, (h[3]! * X + h[4]! * Y + h[5]!) / w));
      const u0 = Math.floor(u);
      const v0 = Math.floor(v);
      const u1 = Math.min(iw - 1, u0 + 1);
      const v1 = Math.min(ih - 1, v0 + 1);
      const fx = u - u0;
      const fy = v - v0;
      const top = img[v0 * iw + u0]! * (1 - fx) + img[v0 * iw + u1]! * fx;
      const bot = img[v1 * iw + u0]! * (1 - fx) + img[v1 * iw + u1]! * fx;
      return Math.round(top * (1 - fy) + bot * fy);
    };
    const S = ([x, y]: Pt, dx: number, dy: number, sc: number) => {
      const X = Math.min(Wp - 1, Math.max(0, Math.round((W / 2 + (x - W / 2) * sc) * K + dx)));
      const Y = Math.min(Hp - 1, Math.max(0, Math.round((H / 2 + (y - H / 2) * sc) * K + dy)));
      let sum = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += at(X + i, Y + j);
      return sum / 9;
    };
    const mean = (ps: Pt[], dx: number, dy: number, sc: number) =>
      ps.reduce((acc, p) => acc + S(p, dx, dy, sc), 0) / ps.length;
    const attempt = (dx: number, dy: number, sc: number, maxErr: number) => {
      const ink = mean(marks, dx, dy, sc);
      const paper = mean(inside, dx, dy, sc);
      if (paper - ink < 25) return null;
      const t = (ink + paper) / 2;
      return decodeShort(unplace(mids.map((m) => (S(m, dx, dy, sc) < t ? 1 : 0))), maxErr);
    };
    // A real code still decodes when the grid is nudged; a lucky misread does not.
    const confirmed = (got: number, dx: number, dy: number, sc: number) =>
      NUDGES.filter(([a, b]) => attempt(dx + a, dy + b, sc, 1) === got).length >= 2;

    const first = attempt(0, 0, 1, 1);
    if (first !== null && confirmed(first, 0, 0, 1)) return { id: first, direct: true };
    for (const sc of [1, 0.985, 1.015])
      for (const dx of [0, -2, 2, -4, 4])
        for (const dy of [0, -2, 2]) {
          const got = attempt(dx, dy, sc, 0);
          if (got !== null && confirmed(got, dx, dy, sc)) return { id: got, direct: false };
        }
  }
  return null;
}

const inQuad = (q: Pt[], [x, y]: Pt) => {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i]!;
    const b = q[(i + 1) % 4]!;
    const c = Math.sign((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]));
    if (c && sign && c !== sign) return false;
    sign ||= c;
  }
  return true;
};
const centre = (q: Pt[]): Pt => [q.reduce((s, p) => s + p[0], 0) / 4, q.reduce((s, p) => s + p[1], 0) / 4];

/**
 * Find Stitch labels in a greyscale (CV_8UC1) image. `sizes` are the presets to try (nearest
 * aspect first). With `all`, keeps going through every candidate; otherwise stops at the first.
 */
export function decodeStitch(
  cv: OpenCV,
  gray: CV.Mat,
  sizes: readonly StitchSize[] = STITCH_SIZES,
  all = false,
): StitchFound[] {
  const found: StitchFound[] = [];
  for (const q of candidates(cv, gray, all ? 32 : 8)) {
    // A hole inside a label already read (its text, a closed-up part of the border) is not another label.
    if (found.some((f) => inQuad(f.quad, centre(q)))) continue;
    for (const s of sizesFor(q, sizes)) {
      const got = readQuad(cv, gray, q, s);
      if (!got) continue;
      if (!found.some((f) => f.id === got.id)) found.push({ ...got, size: s, quad: q });
      break;
    }
    if (found.length && !all) break;
  }
  return found;
}
