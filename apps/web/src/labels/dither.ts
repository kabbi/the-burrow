/**
 * Pictures for 1-bit label printers (D-045). Pure functions on a greyscale buffer (0 = black,
 * 255 = white, row-major) at the printer's own resolution, so they run in Node tests too.
 * Every style returns ink as 1 and paper as 0.
 */

export const PICTURE_STYLES = ["dither", "bold", "outline"] as const;
export type PictureStyle = (typeof PICTURE_STYLES)[number];

export type Gray = { width: number; height: number; data: Float32Array };

/** Stretch so the 2nd and 98th percentiles become black and white: photos are usually flat. */
export function autoLevels(g: Gray, lo = 0.02, hi = 0.98): Gray {
  const sorted = Float32Array.from(g.data).sort();
  const n = sorted.length;
  if (!n) return g;
  const a = sorted[Math.floor(lo * (n - 1))]!;
  const b = sorted[Math.ceil(hi * (n - 1))]!;
  if (b - a < 1) return g;
  const data = g.data.map((v) => Math.min(255, Math.max(0, ((v - a) * 255) / (b - a))));
  return { ...g, data };
}

/** Box blur with radius r (separable), edges clamped. */
export function blur(g: Gray, r: number): Gray {
  if (r <= 0) return g;
  const { width: w, height: h } = g;
  const pass = (src: Float32Array, horizontal: boolean) => {
    const out = new Float32Array(src.length);
    const [len, lines] = horizontal ? [w, h] : [h, w];
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < len; i++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) {
          const j = Math.min(len - 1, Math.max(0, i + k));
          sum += src[horizontal ? line * w + j : j * w + line]!;
        }
        out[horizontal ? line * w + i : i * w + line] = sum / (2 * r + 1);
      }
    }
    return out;
  };
  return { ...g, data: pass(pass(g.data, true), false) };
}

/** Gaussian blur (separable), sigma in pixels, edges clamped. */
export function gaussian(g: Gray, sigma: number): Gray {
  if (sigma <= 0) return g;
  const r = Math.ceil(sigma * 3);
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  const norm = k.reduce((a, b) => a + b, 0);
  const { width: w, height: h } = g;
  const pass = (src: Float32Array, horizontal: boolean) => {
    const out = new Float32Array(src.length);
    const [len, lines] = horizontal ? [w, h] : [h, w];
    for (let line = 0; line < lines; line++)
      for (let i = 0; i < len; i++) {
        let sum = 0;
        for (let j = -r; j <= r; j++) {
          const at = Math.min(len - 1, Math.max(0, i + j));
          sum += k[j + r]! * src[horizontal ? line * w + at : at * w + line]!;
        }
        out[horizontal ? line * w + i : i * w + line] = sum / norm;
      }
    return out;
  };
  return { ...g, data: pass(pass(g.data, true), false) };
}

/** Unsharp mask: add back `amount` × the detail a Gaussian of `sigma` px takes away. */
export function unsharp(g: Gray, sigma = 1.5, amount = 1): Gray {
  const soft = gaussian(g, sigma);
  const data = g.data.map((v, i) => Math.min(255, Math.max(0, v + amount * (v - soft.data[i]!))));
  return { ...g, data };
}

/**
 * Contrast-limited adaptive histogram equalisation over a `tiles` × `tiles` grid: brings out
 * detail in each part of the picture (a dark screen, a label on a box) without blowing the rest.
 * `clip` caps each histogram bin at that many times the average, which limits noise.
 */
export function clahe(g: Gray, tiles = 4, clip = 2.5): Gray {
  const { width: w, height: h } = g;
  const tw = w / tiles;
  const th = h / tiles;
  const maps: Float32Array[] = [];
  for (let ty = 0; ty < tiles; ty++)
    for (let tx = 0; tx < tiles; tx++) {
      const hist = new Float64Array(256);
      const [x0, x1] = [Math.floor(tx * tw), Math.max(Math.floor(tx * tw) + 1, Math.floor((tx + 1) * tw))];
      const [y0, y1] = [Math.floor(ty * th), Math.max(Math.floor(ty * th) + 1, Math.floor((ty + 1) * th))];
      for (let y = y0; y < Math.min(h, y1); y++)
        for (let x = x0; x < Math.min(w, x1); x++)
          hist[Math.min(255, Math.max(0, Math.round(g.data[y * w + x]!)))]! += 1;
      const n = hist.reduce((a, b) => a + b, 0) || 1;
      const limit = Math.max(1, (clip * n) / 256);
      let excess = 0;
      for (let i = 0; i < 256; i++)
        if (hist[i]! > limit) {
          excess += hist[i]! - limit;
          hist[i] = limit;
        }
      const map = new Float32Array(256);
      let cdf = 0;
      for (let i = 0; i < 256; i++) {
        cdf += hist[i]! + excess / 256;
        map[i] = (cdf / n) * 255;
      }
      maps.push(map);
    }
  // Each pixel blends the maps of the four tiles whose centres surround it.
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(tiles - 1, Math.max(0, (y + 0.5) / th - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(tiles - 1, y0 + 1);
    const ay = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(tiles - 1, Math.max(0, (x + 0.5) / tw - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(tiles - 1, x0 + 1);
      const ax = fx - x0;
      const v = Math.min(255, Math.max(0, Math.round(g.data[y * w + x]!)));
      const top = maps[y0 * tiles + x0]![v]! * (1 - ax) + maps[y0 * tiles + x1]![v]! * ax;
      const bot = maps[y1 * tiles + x0]![v]! * (1 - ax) + maps[y1 * tiles + x1]![v]! * ax;
      data[y * w + x] = top * (1 - ay) + bot * ay;
    }
  }
  return { ...g, data };
}

/**
 * Tone for thermal paper: dots spread, so midtones print darker than they are. `gamma` < 1
 * lightens them; `floor` (0…1) lifts the darkest tone off solid black, so only real blacks print
 * solid and dark areas keep some texture.
 */
export function thermalTone(g: Gray, gamma = 0.75, floor = 0.06): Gray {
  const data = g.data.map((v) => {
    const x = Math.min(1, Math.max(0, v / 255)) ** gamma;
    return 255 * (floor + (1 - floor) * x);
  });
  return { ...g, data };
}

/**
 * Atkinson error diffusion: spreads only 3/4 of the error, so highlights and shadows stay clean
 * and small pictures keep more contrast than Floyd–Steinberg gives them on thermal paper.
 */
export function atkinson(g: Gray): Uint8Array {
  const { width: w, height: h } = g;
  const buf = Float32Array.from(g.data);
  const ink = new Uint8Array(w * h);
  const spread: [number, number][] = [
    [1, 0],
    [2, 0],
    [-1, 1],
    [0, 1],
    [1, 1],
    [0, 2],
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const old = buf[i]!;
      const black = old < 128;
      ink[i] = black ? 1 : 0;
      const err = (old - (black ? 0 : 255)) / 8;
      for (const [dx, dy] of spread) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < w && yy < h) buf[yy * w + xx]! += err;
      }
    }
  }
  return ink;
}

/** Otsu's threshold over 0…255. */
export function otsu(g: Gray): number {
  const hist = new Float64Array(256);
  for (const v of g.data) hist[Math.min(255, Math.max(0, Math.round(v)))]! += 1;
  const total = g.data.length;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t]!;
  let best = 128;
  let bestVar = -1;
  let wB = 0;
  let sumB = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!;
    if (!wB || wB === total) continue;
    sumB += t * hist[t]!;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / (total - wB);
    const between = wB * (total - wB) * (mB - mF) ** 2;
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

/** Sobel edge strength. */
function edges(g: Gray): Gray {
  const { width: w, height: h, data: d } = g;
  const at = (x: number, y: number) =>
    d[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))]!;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const gx =
        at(x + 1, y - 1) +
        2 * at(x + 1, y) +
        at(x + 1, y + 1) -
        at(x - 1, y - 1) -
        2 * at(x - 1, y) -
        at(x - 1, y + 1);
      const gy =
        at(x - 1, y + 1) +
        2 * at(x, y + 1) +
        at(x + 1, y + 1) -
        at(x - 1, y - 1) -
        2 * at(x, y - 1) -
        at(x + 1, y - 1);
      out[y * w + x] = Math.hypot(gx, gy);
    }
  return { ...g, data: out };
}

/**
 * Greyscale → ink. `dither`: levels, then Atkinson (the photo as it is). `bold`: blurred and cut
 * at Otsu's threshold, a solid silhouette that survives a small label. `outline`: the picture's
 * edges as lines, like a sketch; best on product shots against a plain background.
 */
export function toInk(g: Gray, style: PictureStyle): Uint8Array {
  // Photo: levels, local contrast, crisp edges, midtones lifted for dot gain, then Atkinson (D-048).
  if (style === "dither") return atkinson(thermalTone(unsharp(clahe(autoLevels(g), 4, 2.5), 1.5, 1)));
  const r = Math.max(1, Math.round(Math.min(g.width, g.height) / 80));
  const soft = autoLevels(blur(g, r));
  if (style === "bold") {
    const t = otsu(soft);
    return Uint8Array.from(soft.data, (v) => (v < t ? 1 : 0));
  }
  const e = edges(soft);
  const sorted = Float32Array.from(e.data).sort();
  // Keep the strongest ~12 % of edge pixels: enough for a shape, not a noisy wash.
  const t = Math.max(40, sorted[Math.floor(sorted.length * 0.88)] ?? 0);
  return Uint8Array.from(e.data, (v) => (v >= t ? 1 : 0));
}

/** RGBA pixels → luminance; transparent pixels count as paper. */
export function grayOfRgba(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Gray {
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) {
    const a = rgba[4 * i + 3]! / 255;
    const l = 0.299 * rgba[4 * i]! + 0.587 * rgba[4 * i + 1]! + 0.114 * rgba[4 * i + 2]!;
    data[i] = l * a + 255 * (1 - a);
  }
  return { width, height, data };
}
