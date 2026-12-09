import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import * as ort from "onnxruntime-web";
import type { Asset, BurrowEvent, Store } from "@burrow/core";
import type { Media } from "./media.ts";

// Cut-outs (D-048): a photo with its background removed and cropped to the thing, kept as a
// `cutout` asset next to it. Small pictures (labels above all) read far better without the
// kitchen table behind the thing. U²-Net on this machine's CPU, about 1.5 s and 1 GB per photo;
// one at a time, the model let go again when idle.

const MODEL = {
  id: "u2net",
  // rembg's copy of U²-Net (Apache-2.0), checked by size and hash.
  url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net.onnx",
  bytes: 175_997_641,
  sha256: "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491",
  size: 320,
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
};

/** Mask values at or above this (0…255) count as the thing when cropping. */
const SOLID = 128;
/** Room left around the thing, as a share of its longer side. */
const PAD = 0.03;
/** Longest side of a stored cut-out, px: plenty for labels and cards. */
const MAX_SIDE = 1200;
/** Drop the model this long after the last cut-out (it holds ~1 GB). */
const IDLE_MS = 2 * 60_000;

const CUTTABLE = (a: Pick<Asset, "role" | "mime">) =>
  (a.role === "photo" || a.role === "product") && a.mime.startsWith("image/") && a.mime !== "image/svg+xml";

/**
 * Put `mask` (one byte per pixel, the photo's size) in as alpha and crop to where it is solid,
 * with a little room. Returns null when the mask holds nothing (no thing found).
 */
export async function applyMask(
  rgb: Buffer,
  width: number,
  height: number,
  mask: Buffer,
): Promise<{ png: Buffer; box: { left: number; top: number; width: number; height: number } } | null> {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[4 * i] = rgb[3 * i]!;
    rgba[4 * i + 1] = rgb[3 * i + 1]!;
    rgba[4 * i + 2] = rgb[3 * i + 2]!;
    rgba[4 * i + 3] = mask[i]!;
    if (mask[i]! >= SOLID) {
      const x = i % width;
      const y = (i - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  const pad = Math.round(PAD * Math.max(x1 - x0 + 1, y1 - y0 + 1));
  const left = Math.max(0, x0 - pad);
  const top = Math.max(0, y0 - pad);
  const box = {
    left,
    top,
    width: Math.min(width, x1 + pad + 1) - left,
    height: Math.min(height, y1 + pad + 1) - top,
  };
  const png = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .extract(box)
    .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  return { png, box };
}

/** A square model mask (`n` × `n`, one byte per pixel) stretched to the photo's size. */
export function maskToSize(small: Buffer, n: number, width: number, height: number): Promise<Buffer> {
  return (
    sharp(small, { raw: { width: n, height: n, channels: 1 } })
      .resize(width, height, { fit: "fill", kernel: "cubic" })
      // sharp hands back RGB for a one-channel raw input: keep one byte per pixel.
      .extractChannel(0)
      .raw()
      .toBuffer()
  );
}

export class Cutouts {
  private store: Store;
  private media: Media;
  private modelDir: string;
  private session: Promise<ort.InferenceSession> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = new Set<string>();
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(store: Store, media: Media, modelDir: string) {
    this.store = store;
    this.media = media;
    this.modelDir = modelDir;
  }

  /**
   * Cut out new cover photos as they arrive, from anywhere (web, bot, API): when a photo is
   * added and becomes the cover, or a photo is chosen as the cover, and it has no cut-out yet.
   */
  watch() {
    this.store.onAppend = chain(this.store.onAppend, (e: BurrowEvent) => {
      const b = e.body;
      const thingId = b.type === "asset.added" || b.type === "asset.cover" ? b.thingId : null;
      if (!thingId) return;
      // After the write's transaction: the cover is only settled then.
      setImmediate(() => {
        const cover = this.store.coverAsset(thingId);
        if (cover && this.wants(cover)) void this.enqueue(cover.id).catch(() => {});
      });
    });
  }

  /** Does this picture still need a cut-out? */
  wants(a: Asset): boolean {
    return CUTTABLE(a) && !this.of(a) && !this.pending.has(a.id);
  }

  /** The live cut-out made from `a`, if any. */
  of(a: Pick<Asset, "id" | "thingId">): Asset | undefined {
    return this.store.assets(a.thingId).find((x) => x.role === "cutout" && x.data.fromAssetId === a.id);
  }

  /**
   * Make a cut-out of a photo (queued, one at a time). Answers the new asset, the one already
   * made, or null if nothing stood out. `again`: make a new one anyway, from any picture.
   */
  enqueue(assetId: string, actor = "burrow", opts: { again?: boolean } = {}): Promise<Asset | null> {
    this.pending.add(assetId);
    const job = async () => {
      try {
        const src = this.store.mustGetAsset(assetId);
        if (
          src.removedAt ||
          src.role === "cutout" ||
          !src.mime.startsWith("image/") ||
          src.mime === "image/svg+xml"
        )
          return null;
        if (!opts.again && !CUTTABLE(src)) return null;
        const done = this.of(src);
        if (done && !opts.again) return done;
        return await this.make(src, actor);
      } finally {
        this.pending.delete(assetId);
      }
    };
    const next = this.queue.then(job, job);
    this.queue = next.catch((e: Error) => console.warn(`cutout: ${assetId}: ${e.message}`));
    return next;
  }

  private async make(src: Asset, actor: string): Promise<Asset | null> {
    const t0 = Date.now();
    const upright = await sharp(this.media.path(src.file), { animated: false }).rotate().toBuffer();
    const { data: rgb, info } = await sharp(upright)
      .flatten({ background: "#ffffff" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const mask = await this.mask(upright, info.width, info.height);
    const out = await applyMask(rgb, info.width, info.height, mask);
    if (!out) return null;
    const f = await this.media.ingest(out.png, "cutout.png");
    return this.store.addAsset(
      src.thingId,
      {
        role: "cutout",
        file: f.file,
        mime: f.mime,
        bytes: f.bytes,
        ...(f.width ? { width: f.width } : {}),
        ...(f.height ? { height: f.height } : {}),
        ...(f.thumb ? { thumb: f.thumb } : {}),
        source: "ai",
        data: {
          generator: MODEL.id,
          fromAssetId: src.id,
          crop: out.box,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
        },
      },
      actor,
    );
  }

  /** The model's mask for a picture, at the picture's own size (0 = background, 255 = thing). */
  private async mask(upright: Buffer, width: number, height: number): Promise<Buffer> {
    const session = await this.load();
    const N = MODEL.size;
    const rgb = await sharp(upright)
      .flatten({ background: "#ffffff" })
      .removeAlpha()
      .resize(N, N, { fit: "fill", kernel: "lanczos3" })
      .raw()
      .toBuffer();
    // As rembg feeds it: scaled by the brightest value, then the ImageNet mean and spread.
    let max = 1;
    for (const v of rgb) if (v > max) max = v;
    const px = new Float32Array(3 * N * N);
    for (let i = 0; i < N * N; i++)
      for (let c = 0; c < 3; c++)
        px[c * N * N + i] = (rgb[3 * i + c]! / max - MODEL.mean[c]!) / MODEL.std[c]!;
    const res = await session.run({ [session.inputNames[0]!]: new ort.Tensor("float32", px, [1, 3, N, N]) });
    const pred = res[session.outputNames[0]!]!.data as Float32Array;
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of pred) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const small = Buffer.from(Array.from(pred, (v) => Math.round((255 * (v - lo)) / (hi - lo || 1))));
    this.letGoLater();
    return maskToSize(small, N, width, height);
  }

  private letGoLater() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      const s = this.session;
      this.session = null;
      void s?.then((x) => x.release()).catch(() => {});
    }, IDLE_MS);
    this.idle.unref();
  }

  private load(): Promise<ort.InferenceSession> {
    this.session ??= (async () => {
      const file = join(this.modelDir, `${MODEL.id}.onnx`);
      if (!existsSync(file) || statSync(file).size !== MODEL.bytes) {
        mkdirSync(this.modelDir, { recursive: true });
        console.log(`cutout: downloading ${MODEL.id} (${(MODEL.bytes / 1e6).toFixed(0)} MB, once)`);
        const r = await fetch(MODEL.url, { signal: AbortSignal.timeout(600_000) });
        if (!r.ok) throw new Error(`model download HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        const sha = createHash("sha256").update(buf).digest("hex");
        if (buf.length !== MODEL.bytes || sha !== MODEL.sha256)
          throw new Error(`model download: got ${buf.length} bytes, sha256 ${sha.slice(0, 12)}…`);
        writeFileSync(`${file}.part`, buf);
        renameSync(`${file}.part`, file);
      }
      ort.env.wasm.numThreads = 2;
      return ort.InferenceSession.create(readFileSync(file), { executionProviders: ["wasm"] });
    })();
    this.session.catch(() => (this.session = null));
    return this.session;
  }
}

/** Two listeners as one. */
function chain<E>(a: ((e: E) => void) | null, b: (e: E) => void): (e: E) => void {
  return a
    ? (e) => {
        a(e);
        b(e);
      }
    : b;
}
