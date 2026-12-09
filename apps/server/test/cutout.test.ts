import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { Store } from "@burrow/core";
import { applyMask, Cutouts, maskToSize } from "../src/cutout.ts";
import { Media } from "../src/media.ts";

describe("cut-outs (D-048)", () => {
  it("puts the mask in as alpha and crops to the thing, with a little room", async () => {
    const w = 100;
    const h = 60;
    const rgb = Buffer.alloc(w * h * 3, 200);
    const mask = Buffer.alloc(w * h);
    for (let y = 20; y < 40; y++) for (let x = 30; x < 70; x++) mask[y * w + x] = 255;
    const out = await applyMask(rgb, w, h, mask);
    // 40 × 20 thing, 3 % of 40 = 1 px of room each side.
    expect(out!.box).toEqual({ left: 29, top: 19, width: 42, height: 22 });
    const { data, info } = await sharp(out!.png).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(data[3]).toBe(0); // the corner is room, transparent
    expect(data[(11 * info.width + 21) * 4 + 3]).toBe(255);
  });

  it("stretches the model's square mask to the photo, one byte per pixel", async () => {
    const small = Buffer.alloc(4 * 4);
    small.fill(255, 0, 8); // top half
    const m = await maskToSize(small, 4, 30, 20);
    expect(m.length).toBe(30 * 20);
    expect(m[0]).toBe(255);
    expect(m[30 * 19 + 29]).toBe(0);
  });

  it("finds nothing in an empty mask", async () => {
    expect(await applyMask(Buffer.alloc(30), 10, 1, Buffer.alloc(10))).toBeNull();
  });

  it("cuts out a new cover photo by itself, once, and not other pictures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "burrow-cutout-"));
    const store = Store.open(":memory:");
    const media = new Media(join(dir, "media"));
    const cutouts = new Cutouts(store, media, join(dir, "models"));
    // No model in tests: a mask that keeps the middle.
    (cutouts as unknown as { mask: (b: Buffer, w: number, h: number) => Promise<Buffer> }).mask = async (
      _b,
      w,
      h,
    ) => {
      const m = Buffer.alloc(w * h);
      for (let y = h / 4; y < (3 * h) / 4; y++) for (let x = w / 4; x < (3 * w) / 4; x++) m[y * w + x] = 255;
      return m;
    };
    cutouts.watch();
    const t = store.createThing({ name: "Massage pillow", kind: "room" });
    const add = async (role: "photo" | "icon", mime: string, buf: Buffer) => {
      const f = await media.ingest(buf, role === "icon" ? "i.svg" : "p.png");
      return store.addAsset(t.id, { role, file: f.file, mime, bytes: f.bytes, source: "you", data: {} });
    };
    const png = await sharp({ create: { width: 80, height: 40, channels: 3, background: "#888" } })
      .png()
      .toBuffer();
    const photo = await add("photo", "image/png", png);
    await new Promise((r) => setImmediate(r));
    const made = await cutouts.enqueue(photo.id); // waits for the queued job, makes nothing new
    expect(made?.role).toBe("cutout");
    expect(made?.data.fromAssetId).toBe(photo.id);
    expect(made?.width).toBe(42);
    expect(store.assets(t.id, { role: "cutout" })).toHaveLength(1);
    // A second photo isn't the cover: left alone.
    await add("photo", "image/png", png);
    await new Promise((r) => setImmediate(r));
    await cutouts.enqueue(photo.id);
    expect(store.assets(t.id, { role: "cutout" })).toHaveLength(1);
    // The cover stays the photo, not its cut-out.
    expect(store.cover(t.id)?.id).toBe(photo.id);
  });
});
