import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, beforeAll } from "vitest";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import type * as CV from "@techstark/opencv-js";
import { decodeShort, encodeShort, rsEncode, lfsrMask } from "../src/scan/payload.ts";
import { decodeRound, VARIANTS, type Variant } from "../src/scan/roundcodes.ts";
import { decodeStitch, linkCounts, STITCH_SIZES, sizeName } from "../src/scan/stitch.ts";
import { scanImage, LOOKS } from "../src/scan/scan.ts";

const FIX = new URL("./fixtures/", import.meta.url);
const read = (name: string) =>
  readFileSync(new URL(name.includes("/") && name.startsWith("stitch/") ? name : `roundcodes/${name}`, FIX));
const vectors = JSON.parse(read("test_vectors.json").toString()) as {
  mask: string;
  vectors: { id: number; codeword_hex: string; drawn_bits: string }[];
};
const bitsOf = (s: string) => [...s].map(Number);

describe("payload", () => {
  it("matches the mask", () => {
    expect(lfsrMask(36).join("")).toBe(vectors.mask);
  });
  it.each(vectors.vectors)("encodes and decodes $id", ({ id, codeword_hex, drawn_bits }) => {
    const nibs = [12, 8, 4, 0].map((s) => (id >> s) & 15);
    expect(
      rsEncode(nibs)
        .map((n) => n.toString(16).toUpperCase())
        .join(""),
    ).toBe(codeword_hex);
    expect(encodeShort(id).join("")).toBe(drawn_bits);
    expect(decodeShort(bitsOf(drawn_bits), 0)).toBe(id);
  });
  it("fixes one nibble, two only when allowed, and refuses IDs above 9999", () => {
    const bits = encodeShort(4711);
    const one = bits.map((b, i) => (i === 5 || i === 6 ? b ^ 1 : b)); // nibble 1
    expect(decodeShort(one, 0)).toBeNull();
    expect(decodeShort(one, 1)).toBe(4711);
    const two = one.map((b, i) => (i === 30 ? b ^ 1 : b)); // nibble 7 too
    expect(decodeShort(two, 1)).toBeNull();
    expect(decodeShort(two, 2)).toBe(4711);
    expect(decodeShort(encodeShort(10000), 0)).toBeNull();
  });
});

let cv: typeof CV;
beforeAll(async () => {
  const mod = createRequire(import.meta.url)("@techstark/opencv-js") as typeof CV & {
    onRuntimeInitialized?: () => void;
  };
  if (!mod.Mat) await new Promise<void>((r) => (mod.onRuntimeInitialized = r));
  cv = mod;
});

function grayOf(name: string): CV.Mat {
  const buf = read(name);
  const img = name.endsWith(".png") ? PNG.sync.read(buf) : jpeg.decode(buf, { useTArray: true });
  const rgba = cv.matFromArray(img.height, img.width, cv.CV_8UC4, [...img.data]);
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  return gray;
}

const renders = ["d24mm", "d12mm"].flatMap((size) =>
  VARIANTS.map((variant) => ({
    variant,
    id: size === "d24mm" ? 334 : 332,
    file: `renders/${variant}_B-0${size === "d24mm" ? 334 : 332}_${size}_300dpi.png`,
  })),
);

describe("decoder", () => {
  // Porthole's Ø12 render needs the alignment search in the Python reference too.
  it.each(renders)("reads $file", ({ file, variant, id }) => {
    const gray = grayOf(file);
    const got = decodeRound(cv, gray, [variant]);
    gray.delete();
    const searched = variant === "porthole" && file.includes("d12mm");
    expect(got).toMatchObject({ id, variant, direct: !searched });
  });

  const photos = JSON.parse(read("photos/expected.json").toString()) as {
    file: string;
    variant: Variant;
    id: number;
  }[];
  it.each(photos)("reads photos/$file", ({ file, variant, id }) => {
    const gray = grayOf(`photos/${file}`);
    const got = decodeRound(cv, gray, [variant]);
    gray.delete();
    expect(got?.id).toBe(id);
  });

  // The code has no variant marker: reading as the wrong look must find nothing, not a wrong ID.
  it("never reads a photo as another ID when trying every variant", () => {
    const wrong: string[] = [];
    for (const { file, id } of photos) {
      const gray = grayOf(`photos/${file}`);
      for (const v of VARIANTS) {
        const got = decodeRound(cv, gray, [v]);
        if (got && got.id !== id) wrong.push(`${file} as ${v}: ${got.id}`);
      }
      gray.delete();
    }
    expect(wrong).toEqual([]);
  });
});

/** The kit's five presets; the label presets after them are tested in labels.test.ts. */
const KIT_SIZES = STITCH_SIZES.slice(0, 5);

describe("stitch", () => {
  it("lays out the links per run as the spec's table", () => {
    expect(KIT_SIZES.map((s) => linkCounts(s).join(","))).toEqual([
      "13,5,13,5",
      "15,3,15,3",
      "13,5,13,5",
      "13,5,13,5",
      "11,7,11,7",
    ]);
  });

  it.each(KIT_SIZES.map((s) => sizeName(s)))("reads the %s render on the first try", (name) => {
    const gray = grayOf(`stitch/renders/stitch_B-0334_${name.replace("×", "x")}mm_300dpi.png`);
    const got = decodeStitch(cv, gray);
    gray.delete();
    expect(got).toMatchObject([{ id: 334, direct: true }]);
  });

  const photos = JSON.parse(read("stitch/photos/expected.json").toString()) as {
    file: string;
    id: number;
    label_mm: [number, number];
  }[];
  it.each(photos)("reads stitch/photos/$file", ({ file, id }) => {
    const gray = grayOf(`stitch/photos/${file}`);
    const got = decodeStitch(cv, gray);
    gray.delete();
    expect(got.map((f) => f.id)).toEqual([id]);
  });

  // Several presets share a link layout; reading with the wrong preset may find the right ID or none, never another.
  it("never reads a wrong ID with another size's geometry", () => {
    const wrong: string[] = [];
    for (const { file, id } of photos.slice(0, 6)) {
      const gray = grayOf(`stitch/photos/${file}`);
      for (const s of STITCH_SIZES)
        for (const f of decodeStitch(cv, gray, [s]))
          if (f.id !== id) wrong.push(`${file} as ${sizeName(s)}: ${f.id}`);
      gray.delete();
    }
    expect(wrong).toEqual([]);
  });

  it("finds nothing in the round code photos", () => {
    const gray = grayOf("photos/corona_1.jpg");
    expect(decodeStitch(cv, gray)).toEqual([]);
    gray.delete();
  });
});

/** Photos side by side on grey, in rows of three. */
function composite(files: string[]): CV.Mat {
  const grays = files.map((f) => grayOf(f));
  const gap = 40;
  const rows = Array.from({ length: Math.ceil(grays.length / 3) }, (_, r) => grays.slice(3 * r, 3 * r + 3));
  const W = Math.max(...rows.map((r) => r.reduce((w, g) => w + g.cols + gap, gap)));
  const heights = rows.map((r) => Math.max(...r.map((g) => g.rows)));
  const big = new cv.Mat(
    heights.reduce((h, x) => h + x + gap, gap),
    W,
    cv.CV_8UC1,
    new cv.Scalar(150),
  );
  let y = gap;
  rows.forEach((row, r) => {
    let x = gap;
    for (const g of row) {
      const roi = big.roi(new cv.Rect(x, y, g.cols, g.rows));
      g.copyTo(roi);
      roi.delete();
      x += g.cols + gap;
      g.delete();
    }
    y += heights[r]! + gap;
  });
  return big;
}

describe("all codes in view", () => {
  const round = JSON.parse(read("photos/expected.json").toString()) as { file: string; id: number }[];
  const idOf = (file: string) => round.find((r) => `photos/${r.file}` === file)?.id;

  it("reads every code: four round looks and two Stitch labels", () => {
    const files = [
      "photos/encoder_0.jpg",
      "photos/seedhead_0.jpg",
      "photos/tumbler_0.jpg",
      "photos/porthole_2.jpg",
      "stitch/photos/stitch_05.jpg",
      "stitch/photos/stitch_11.jpg",
    ];
    const want = [...files.slice(0, 4).map((f) => idOf(f)!), 9430, 4061];
    const big = composite(files);
    const got = scanImage(cv, big, LOOKS, true);
    big.delete();
    expect(got.map((h) => h.id).toSorted((a, b) => a - b)).toEqual(want.toSorted((a, b) => a - b));
  });

  // First-code mode keeps the reference's candidate limits, made for one code filling the view.
  it("stops at one code without all", () => {
    const big = composite(["photos/tumbler_0.jpg", "stitch/photos/stitch_11.jpg"]);
    const got = scanImage(cv, big, LOOKS, false);
    big.delete();
    expect(got).toHaveLength(1);
    expect([idOf("photos/tumbler_0.jpg"), 4061]).toContain(got[0]!.id);
  });
});
