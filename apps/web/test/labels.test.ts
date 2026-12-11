import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import type * as CV from "@techstark/opencv-js";
import {
  decodeStitch,
  linkCounts,
  STITCH_SIZES,
  stitchStrokes,
  type StitchSize,
} from "../src/scan/stitch.ts";
import {
  atkinson,
  autoLevels,
  clahe,
  otsu,
  thermalTone,
  toInk,
  unsharp,
  type Gray,
} from "../src/labels/dither.ts";
import { frameGeometry, rasterOfRgba, wrap } from "../src/labels/canvas.ts";
import { designOf, framingOf, turnedOnce } from "../src/labels/design.ts";
import { stickers, TEMPLATES } from "../src/labels/templates.ts";
import { nudgeFromTest, shiftRaster } from "../src/labels/alignment.ts";

let cv: typeof CV;
beforeAll(async () => {
  const mod = createRequire(import.meta.url)("@techstark/opencv-js") as typeof CV & {
    onRuntimeInitialized?: () => void;
  };
  if (!mod.Mat) await new Promise<void>((r) => (mod.onRuntimeInitialized = r));
  cv = mod;
});

type Pt = [number, number];

/**
 * Rasterise a Stitch border the way a thermal printer would: 1 bit per dot at `dpi`, on white
 * paper with `pad` mm around it, optionally turned a quarter. Strokes are filled as quads (with
 * round joins at polyline corners), sampled at dot centres.
 */
function render(size: StitchSize, id: number, dpi: number, quarter = false, pad = 6): CV.Mat {
  const k = dpi / 25.4;
  const [W, H] = quarter ? [size.h, size.w] : [size.w, size.h];
  const w = Math.round((W + 2 * pad) * k);
  const h = Math.round((H + 2 * pad) * k);
  const img = new Uint8Array(w * h).fill(255);
  const toPx = ([x, y]: Pt): Pt => {
    const [u, v] = quarter ? [size.h - y, x] : [x, y]; // turned 90° clockwise
    return [(u + pad) * k, (v + pad) * k];
  };
  const fill = (poly: Pt[]) => {
    const xs = poly.map((p) => p[0]);
    const ys = poly.map((p) => p[1]);
    for (
      let y = Math.max(0, Math.floor(Math.min(...ys)));
      y <= Math.min(h - 1, Math.ceil(Math.max(...ys)));
      y++
    )
      for (
        let x = Math.max(0, Math.floor(Math.min(...xs)));
        x <= Math.min(w - 1, Math.ceil(Math.max(...xs)));
        x++
      ) {
        const px = x + 0.5;
        const py = y + 0.5;
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          const [xi, yi] = poly[i]!;
          const [xj, yj] = poly[j]!;
          if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) img[y * w + x] = 0;
      }
  };
  for (const s of stitchStrokes(size, id)) {
    const pts = s.pts.map(toPx);
    const r = (s.width * k) / 2;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1]!, pts[i]!];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const n: Pt = [(-(b[1] - a[1]) / L) * r, ((b[0] - a[0]) / L) * r];
      fill([
        [a[0] + n[0], a[1] + n[1]],
        [b[0] + n[0], b[1] + n[1]],
        [b[0] - n[0], b[1] - n[1]],
        [a[0] - n[0], a[1] - n[1]],
      ]);
      if (i < pts.length - 1)
        fill(
          Array.from({ length: 12 }, (_, t): Pt => [
            b[0] + r * Math.cos((t * Math.PI) / 6),
            b[1] + r * Math.sin((t * Math.PI) / 6),
          ]),
        );
    }
  }
  return cv.matFromArray(h, w, cv.CV_8UC1, [...img]);
}

const LABEL_SIZES = STITCH_SIZES.slice(5);

describe("stitch frames for printed labels", () => {
  it("has the label presets, with 36 links each", () => {
    expect(LABEL_SIZES.map((s) => `${s.w}×${s.h}`)).toEqual(["27×15", "45×27", "21×11"]);
    for (const s of LABEL_SIZES) expect(linkCounts(s).reduce((a, b) => a + b)).toBe(36);
  });

  // 203 dpi is the Niimbot B1; 21×11 is the tiny-ID cell, the smallest thing we print.
  const sizes = [
    [27, 15],
    [45, 27],
    [21, 11],
  ] as const;
  const cases = sizes.flatMap(([w, h]) =>
    [1, 42, 334, 9999].flatMap((id) => [false, true].map((quarter) => ({ w, h, id, quarter }))),
  );

  it.each(cases)("reads $w×$h B-$id at 203 dpi (turned: $quarter)", ({ w, h, id, quarter }) => {
    const size = STITCH_SIZES.find((s) => s.w === w && s.h === h)!;
    const gray = render(size, id, 203, quarter);
    const got = decodeStitch(cv, gray);
    gray.delete();
    expect(got.map((f) => f.id)).toEqual([id]);
  });
});

describe("dithering", () => {
  const ramp: Gray = {
    width: 64,
    height: 16,
    data: Float32Array.from({ length: 64 * 16 }, (_, i) => (i % 64) * 4),
  };

  it("keeps a ramp's tone: more ink on the dark side", () => {
    const ink = atkinson(ramp);
    const share = (x0: number, x1: number) => {
      let n = 0;
      for (let y = 0; y < 16; y++) for (let x = x0; x < x1; x++) n += ink[y * 64 + x]!;
      return n / (16 * (x1 - x0));
    };
    expect(share(0, 8)).toBeGreaterThan(0.8);
    expect(share(56, 64)).toBeLessThan(0.2);
  });

  it("stretches a flat photo to full range", () => {
    const flat: Gray = { ...ramp, data: ramp.data.map((v) => 100 + v / 5) };
    const out = autoLevels(flat);
    expect(Math.min(...out.data)).toBe(0);
    expect(Math.max(...out.data)).toBe(255);
  });

  it("cuts a two-tone picture between its tones", () => {
    const two: Gray = {
      width: 10,
      height: 1,
      data: Float32Array.from([20, 20, 20, 20, 20, 220, 220, 220, 220, 220]),
    };
    const t = otsu(two);
    expect(t).toBeGreaterThanOrEqual(20);
    expect(t).toBeLessThan(220);
    // "bold" blurs first, so only the dots away from the edge are sure.
    const ink = [...toInk(two, "bold")];
    expect(ink.slice(0, 3)).toEqual([1, 1, 1]);
    expect(ink.slice(6)).toEqual([0, 0, 0, 0]);
  });

  it("draws only edges in outline style", () => {
    const sq: Gray = {
      width: 40,
      height: 40,
      data: Float32Array.from({ length: 1600 }, (_, i) => {
        const x = i % 40;
        const y = Math.floor(i / 40);
        return x > 10 && x < 30 && y > 10 && y < 30 ? 0 : 255;
      }),
    };
    const ink = toInk(sq, "outline");
    expect(ink[20 * 40 + 20]).toBe(0); // inside stays paper
    expect(ink[0]).toBe(0);
    expect(ink.reduce((a, b) => a + b, 0)).toBeGreaterThan(40);
  });
});

describe("photo tone for thermal paper (D-048)", () => {
  const ramp = (w: number, h: number, f: (x: number, y: number) => number): Gray => ({
    width: w,
    height: h,
    data: Float32Array.from({ length: w * h }, (_, i) => f(i % w, Math.floor(i / w))),
  });

  it("CLAHE spreads the tones of a dull dark patch, within its clip limit, and stays in range", () => {
    // Left half: dark, low contrast (tones 20…59 scattered); right half bright.
    const g = ramp(128, 64, (x, y) => (x < 64 ? 20 + ((x * 7 + y * 13) % 40) : 230));
    const out = clahe(g, 4, 2.5);
    const spread = (d: Float32Array) => {
      const left = [...d].filter((_, i) => i % 128 < 64);
      const mean = left.reduce((a, b) => a + b, 0) / left.length;
      return Math.sqrt(left.reduce((a, b) => a + (b - mean) ** 2, 0) / left.length);
    };
    const gain = spread(out.data) / spread(g.data);
    expect(gain).toBeGreaterThan(1.5);
    expect(gain).toBeLessThan(4);
    for (const v of out.data) expect(v >= 0 && v <= 255).toBe(true);
  });

  it("unsharp makes an edge steeper and leaves flat areas alone", () => {
    const g = ramp(20, 1, (x) => (x < 10 ? 100 : 150));
    const out = unsharp(g, 1.5, 1);
    expect(out.data[9]!).toBeLessThan(100);
    expect(out.data[10]!).toBeGreaterThan(150);
    expect(out.data[0]!).toBeCloseTo(100, 0);
  });

  it("thermal tone lifts midtones and keeps black off solid", () => {
    const out = thermalTone(
      ramp(3, 1, (x) => [0, 128, 255][x]!),
      0.75,
      0.06,
    );
    expect(out.data[0]!).toBeCloseTo(255 * 0.06, 1);
    expect(out.data[1]!).toBeGreaterThan(150);
    expect(out.data[2]!).toBeCloseTo(255, 1);
  });
});

describe("layout helpers", () => {
  const mono = (s: string) => s.length;
  it("wraps words and breaks words longer than a line", () => {
    expect(wrap("charging cable for massage pillow", 12, mono)).toEqual([
      "charging",
      "cable for",
      "massage",
      "pillow",
    ]);
    expect(wrap("supercalifragilistic", 8, mono)).toEqual(["supercal", "ifragili", "stic"]);
  });

  it("puts four things on a tiny-ID sticker, repeating when asked", () => {
    const tiny = TEMPLATES.find((t) => t.id === "tiny-ids")!;
    expect(stickers(tiny, ["a", "b", "c", "d", "e"], { each: "1" })).toEqual([
      ["a", "b", "c", "d"],
      ["e", null, null, null],
    ]);
    expect(stickers(tiny, ["a"], { each: "4" })).toEqual([["a", "a", "a", "a"]]);
    const cable = TEMPLATES.find((t) => t.id === "cable-name")!;
    expect(stickers(cable, ["a", "b"], {})).toEqual([["a"], ["b"]]);
  });
});

describe("alignment", () => {
  it("turns what the test showed into a nudge", () => {
    // Ticks lost up to 2 mm on the right: the print sits ~2 mm right, so move it left.
    expect(nudgeFromTest(0, 1, 2)).toBe(-2);
    expect(nudgeFromTest(0, 1.5, 1)).toBe(1.5);
    // The test was printed with the current nudge: corrections add up.
    expect(nudgeFromTest(-1, 1, 1.5)).toBe(-2.5);
    // Everything there on both sides: within 1 mm, keep it.
    expect(nudgeFromTest(0.25, 1, 1)).toBe(0.25);
  });

  it("shifts a raster by whole dots and drops what leaves the edge", () => {
    const r = { width: 4, height: 1, dpi: 25.4, ink: Uint8Array.from([1, 0, 0, 1]) }; // 1 dot = 1 mm
    expect([...shiftRaster(r, 1).ink]).toEqual([0, 1, 0, 0]);
    expect([...shiftRaster(r, -1).ink]).toEqual([0, 0, 1, 0]);
    expect(shiftRaster(r, 0)).toBe(r);
  });
});

describe("label designs (D-049)", () => {
  const box = { x: 10, y: 5, w: 20, h: 10 };

  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  const of = (g: ReturnType<typeof frameGeometry>, ...k: (keyof typeof g)[]) => k.map((x) => r(g[x]));

  it("covers the box, turns a tall picture to lie along a wide box", () => {
    const tall = frameGeometry(100, 200, box, { fit: "cover", turn: "auto" });
    expect(tall.quarters).toBe(1);
    // Turned it is 200 × 100: fills 20 × 10 exactly; it can still be pushed a quarter of the box.
    expect(of(tall, "dw", "dh", "fx", "fy", "fw", "fh", "slackX", "slackY")).toEqual([
      20, 10, 10, 5, 20, 10, 5, 2.5,
    ]);
  });

  it("pans a zoomed picture to its edge and a quarter of the box past it, leaving paper", () => {
    const square = frameGeometry(100, 100, box, { fit: "cover", zoom: 2, pan: { x: 1, y: 0 } });
    expect(of(square, "dw", "dh", "slackX", "slackY")).toEqual([40, 40, 15, 17.5]);
    // Its centre 15 mm right of the box's: its left edge 5 mm inside the box, paper before it.
    expect(of(square, "fx", "fw", "cx", "fy", "fh")).toEqual([15, 15, 20, 5, 10]);
    // A pan past the end stops there.
    expect(frameGeometry(100, 100, box, { fit: "cover", zoom: 2, pan: { x: 5, y: 0 } }).fx).toBe(15);
  });

  it("zooms out below the fit, the picture smaller than its box and free to move in it", () => {
    const g = frameGeometry(100, 100, box, { fit: "cover", zoom: 0.5 });
    expect(of(g, "dw", "dh", "fx", "fy", "fw", "fh")).toEqual([10, 10, 15, 5, 10, 10]);
    const moved = frameGeometry(100, 100, box, { fit: "cover", zoom: 0.5, pan: { x: -1, y: 1 } });
    // Left: 5 mm of room, then 5 mm (a quarter of the box) past the edge: half of it off the label.
    expect(of(moved, "slackX", "fx", "fw", "slackY")).toEqual([10, 10, 5, 2.5]);
    expect(frameGeometry(100, 100, box, { zoom: 0.01 }).dw).toBe(2.5);
  });

  it("contains a picture until zoomed past the box", () => {
    const g = frameGeometry(100, 100, box, {});
    expect(of(g, "fw", "fh", "fx")).toEqual([10, 10, 15]);
    const z = frameGeometry(100, 100, box, { zoom: 3 });
    expect(of(z, "fw", "fh")).toEqual([20, 10]);
  });

  it("takes a fixed turn, any number of quarters", () => {
    expect(frameGeometry(200, 100, box, { turn: 2 }).quarters).toBe(2);
    expect(frameGeometry(200, 100, box, { turn: -1 }).quarters).toBe(3);
    expect(turnedOnce(3, 1)).toBe(0);
    expect(turnedOnce(0, -1)).toBe(3);
  });

  it("reads a saved design back, putting bad parts to their defaults", () => {
    expect(designOf({ template: "x" })).toBeNull();
    const d = designOf({
      template: "cable-picture",
      dpi: 203,
      options: { code: "qr-id", junk: 4 },
      picture: { asset: "A-0007", turn: 9, zoom: 99, x: -3, y: "no" },
    });
    expect(d).toEqual({
      v: 1,
      template: "cable-picture",
      media: "50x30",
      dpi: 203,
      options: { code: "qr-id" },
      picture: { asset: "A-0007", turn: 3, zoom: 4, x: -1, y: 0 },
    });
    expect(framingOf(null)).toEqual({ asset: "auto", turn: "auto", zoom: 1, x: 0, y: 0 });
  });

  it("turns a saved PNG back into ink, transparent as paper", () => {
    // black, white, transparent black, mid grey
    const px = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 0, 100, 100, 100, 255]);
    expect([...rasterOfRgba(px, 4, 1, 203).ink]).toEqual([1, 0, 0, 1]);
  });
});
