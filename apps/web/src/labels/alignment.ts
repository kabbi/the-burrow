/**
 * Sideways alignment (D-045). The print moves with the head, so ticks can't show where the head
 * is; what goes wrong is ink landing off the sticker. The test sticker has ticks every 0.5 mm, from
 * 1 mm (the first the B1's 48 mm head reaches on a 50 mm label) to 4 mm in from each side edge.
 * Peeled, the smallest tick still on the sticker tells how far the print sits off on that side.
 */
import { LabelCanvas, type Raster } from "./canvas.ts";

/** Tick distances from the edge, mm. */
export const TICKS = [1, 1.5, 2, 2.5, 3, 3.5, 4] as const;

export function alignmentTest(w: number, h: number, dpi: number, nudge: number): Raster {
  const l = new LabelCanvas(w, h, dpi);
  // A staircase: every tick hangs from the same top line, the ones nearer the edge reach lower,
  // and each carries its number at its foot, on the inner side, clear of the other ticks.
  const top = 5;
  const num = { max: 1.7, min: 1.7, maxLines: 1, font: "mono" as const, weight: 500 };
  TICKS.forEach((d, i) => {
    const foot = 26 - i * 2.6;
    const label = String(d);
    for (const x of [d, w - d]) l.line(x, top, x, foot, 0.2);
    l.text(label, { x: d + 0.35, y: foot - 2, w: 3.2, h: 2 }, { ...num, align: "left" });
    l.text(label, { x: w - d - 3.55, y: foot - 2, w: 3.2, h: 2 }, { ...num, align: "right" });
  });
  const box = { x: 10, w: w - 20 };
  l.text("Alignment test", { ...box, y: 1.2, h: 3.4 }, { max: 3, min: 2, maxLines: 1 });
  l.text(
    "Peel it. On each side, the smallest number whose tick is still on the sticker.",
    { ...box, y: 9, h: 9 },
    {
      max: 2,
      min: 1.5,
      maxLines: 4,
    },
  );
  l.text(
    `nudge ${formatNudge(nudge)}`,
    { ...box, y: h - 5, h: 3 },
    { font: "mono", weight: 500, max: 1.8, min: 1.6, maxLines: 1 },
  );
  return l.finish();
}

/**
 * The new nudge from what the test showed. `left` / `right` are the smallest tick still on the
 * sticker (1 = all of them, the print is within 1 mm there). Ink lost on the left means the print
 * sits that far left of where it should, so move it right, and the other way round.
 */
export function nudgeFromTest(current: number, left: number, right: number): number {
  const off = (left > 1 ? -left : 0) + (right > 1 ? right : 0); // + = print sits right
  return Math.round((current - off) * 8) / 8;
}

export const formatNudge = (mm: number) => (mm === 0 ? "0 mm" : `${mm > 0 ? "+" : "−"}${Math.abs(mm)} mm`);

/** Move a raster sideways by whole printer dots (+ = right); what leaves the edge is lost. */
export function shiftRaster(r: Raster, mm: number): Raster {
  const dots = Math.round((mm * r.dpi) / 25.4);
  if (!dots) return r;
  const ink = new Uint8Array(r.ink.length);
  for (let y = 0; y < r.height; y++)
    for (let x = 0; x < r.width; x++) {
      const from = x - dots;
      if (from >= 0 && from < r.width) ink[y * r.width + x] = r.ink[y * r.width + from]!;
    }
  return { ...r, ink };
}
