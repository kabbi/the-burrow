import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, beforeAll } from "vitest";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import type * as CV from "@techstark/opencv-js";
import { decodeShort, encodeShort, rsEncode, lfsrMask } from "../src/scan/payload.ts";
import { decodeRound, VARIANTS, type Variant } from "../src/scan/roundcodes.ts";

const FIX = new URL("./fixtures/roundcodes/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FIX));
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
