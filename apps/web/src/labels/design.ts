/**
 * A label design (D-049): everything needed to draw one thing's sticker again. Saved with the
 * printed PNG on a "label" asset (`data.design`), so a reprint is the same dots and Edit reopens
 * the designer where it was left.
 */
import { MIN_ZOOM } from "./canvas.ts";
import type { MediaId } from "./media.ts";
import type { Options } from "./templates.ts";

/** Which picture, and how it sits in its box. */
export type Framing = {
  /** "auto" (the template's pick: a cut-out of the cover…), "none", or an asset id. */
  asset: string;
  /** Quarter turns clockwise, or "auto" (turned when that makes it bigger). */
  turn: number | "auto";
  /** 1 = fitting the box; less shrinks it inside, more crops in. */
  zoom: number;
  /** -1…1 each way: how far its centre moves, to its limit (0 = centred; see frameGeometry). */
  x: number;
  y: number;
};

export type LabelDesign = {
  v: 1;
  template: string;
  media: MediaId;
  /** The printer resolution the PNG was drawn at: a printer at another dpi redraws it. */
  dpi: number;
  options: Options;
  picture: Framing;
};

export const AUTO_FRAMING: Framing = { asset: "auto", turn: "auto", zoom: 1, x: 0, y: 0 };
export const MAX_ZOOM = 4;
export { MIN_ZOOM } from "./canvas.ts";

const num = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;

/** Framing from anything (an old save, a hand-edited asset): bad parts go back to the defaults. */
export function framingOf(v: unknown, fallbackAsset = "auto"): Framing {
  const f = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const turn = f.turn === "auto" ? "auto" : Math.round(num(f.turn, 0, 3, Number.NaN));
  return {
    asset: typeof f.asset === "string" && f.asset ? f.asset : fallbackAsset,
    turn: Number.isNaN(turn) ? "auto" : turn,
    zoom: num(f.zoom, MIN_ZOOM, MAX_ZOOM, 1),
    x: num(f.x, -1, 1, 0),
    y: num(f.y, -1, 1, 0),
  };
}

/** A design saved on an asset, or null if it isn't one. */
export function designOf(v: unknown): LabelDesign | null {
  if (!v || typeof v !== "object") return null;
  const d = v as Record<string, unknown>;
  if (typeof d.template !== "string" || typeof d.dpi !== "number") return null;
  const options =
    d.options && typeof d.options === "object"
      ? Object.fromEntries(
          Object.entries(d.options as Record<string, unknown>).filter(([, x]) => typeof x === "string"),
        )
      : {};
  return {
    v: 1,
    template: d.template,
    media: (typeof d.media === "string" ? d.media : "50x30") as MediaId,
    dpi: d.dpi,
    options: options as Options,
    picture: framingOf(d.picture),
  };
}

/** One quarter more, from what "auto" resolved to. */
export const turnedOnce = (resolved: number, by: 1 | -1) => (((resolved + by) % 4) + 4) % 4;
