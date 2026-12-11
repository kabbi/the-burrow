/**
 * Label templates (D-045), level 0: layouts in code. Each draws one sticker in millimetres on a
 * LabelCanvas. Every label carries its thing's ID as small text and as a code: a Stitch border
 * (D-042), or a plain QR code (the thing's link, or just its ID) for any phone camera.
 *
 * To add one: give it the media it fits, how many things go on one sticker, its options, and a
 * `draw`. Media and printers are separate (media.ts, printers/), so a template works on any printer
 * that takes its media.
 */
import { STITCH_SIZES, type StitchSize } from "../scan/stitch.ts";
import type { Box, LabelCanvas } from "./canvas.ts";
import { PICTURE_STYLES, type PictureStyle } from "./dither.ts";
import type { LabelThing } from "./data.ts";
import type { MediaId } from "./media.ts";

const preset = (w: number, h: number): StitchSize => STITCH_SIZES.find((s) => s.w === w && s.h === h)!;
const FLAG_HALF = preset(27, 15);
const FULL = preset(45, 27);
const TINY = preset(21, 11);

/**
 * Ink stays this far from a sticker's left and right edges. The Niimbot B1's head is 48 mm, so
 * the outer 1 mm of a 50 mm label never prints, and the roll and the die-cut each sit ±0.5 mm
 * sideways; 2.5 mm leaves ~1.5 mm of slack. Top and bottom (the feed, set by the gap sensor) keep
 * 1.5 mm. A steady shift is the printer's nudge setting (printers.ts), not a template's job.
 */
export const SIDE = 2.5;
const ENDS = 1.5;

export type Choice = { value: string; label: string };
export type TemplateOption =
  | { key: string; label: string; kind: "choice"; choices: Choice[]; default: string }
  /** Pick any of the fields the things have; the value is the keys joined by commas. */
  | { key: string; label: string; kind: "fields"; default: string };

export type Options = Record<string, string>;
export type Images = Map<string, HTMLImageElement>;

export interface Template {
  id: string;
  name: string;
  hint: string;
  media: MediaId[];
  /** How many things share one sticker (the tiny ID grid takes four). */
  perSticker: number;
  options: TemplateOption[];
  /** Picture URLs to load before drawing. */
  pictures?: (t: LabelThing, o: Options) => (string | null)[];
  /** Copies of each thing on the sheet (the tiny grid can repeat an ID). */
  repeat?: (o: Options) => number;
  /** `things` has `perSticker` entries; missing ones are null. */
  draw: (l: LabelCanvas, things: (LabelThing | null)[], o: Options, img: Images) => void;
}

const STYLE_CHOICES: Choice[] = PICTURE_STYLES.map((s) => ({
  value: s,
  label: { dither: "Dithered photo", bold: "Bold shape", outline: "Outline" }[s],
}));

/** Cable picture: the photo in one of the styles, or the thing's icon drawn as it is. */
/** How the picture stands on the label; "auto" turns it a quarter when that makes it bigger. */
const turnOption = (fallback: string): TemplateOption => ({
  key: "turn",
  label: "Turn picture",
  kind: "choice",
  choices: [
    { value: "auto", label: "Auto" },
    { value: "0", label: "As taken" },
    { value: "1", label: "↻ 90°" },
    { value: "2", label: "180°" },
    { value: "3", label: "↺ 90°" },
  ],
  default: fallback,
});
const turnOf = (o: Options): number | "auto" => (o.turn === "auto" ? "auto" : Number(o.turn) || 0);

const CABLE_PICTURE_CHOICES: Choice[] = [...STYLE_CHOICES, { value: "icon", label: "Icon" }];

/** Where QR links point: this Burrow's own address (so a dev print points at dev). */
export const linkBase = () => globalThis.location?.origin ?? "";

const CODE: TemplateOption = {
  key: "code",
  label: "Code",
  kind: "choice",
  choices: [
    { value: "stitch", label: "Stitch border" },
    { value: "qr-link", label: "QR · link" },
    { value: "qr-id", label: "QR · ID" },
  ],
  default: "stitch",
};
const isQr = (o: Options) => o.code === "qr-link" || o.code === "qr-id";
const qrText = (t: LabelThing, o: Options) => (o.code === "qr-link" ? `${linkBase()}/t/${t.id}` : t.id);

/** The ID in small mono type, tucked into a corner of `box`. */
function idTag(
  l: LabelCanvas,
  id: string,
  box: Box,
  align: "left" | "center" | "right" = "right",
  size = 1.7,
) {
  l.text(
    id,
    { x: box.x, y: box.y + box.h - size * 1.15, w: box.w, h: size * 1.15 },
    {
      font: "mono",
      weight: 500,
      max: size,
      min: size,
      maxLines: 1,
      align,
    },
  );
}

/**
 * Cable flag on 50 × 30: the middle 14 mm wraps the cable (up to ~4.5 mm thick) and the two
 * 18 × 30 ends stick together back to back. Each end is a 30 × 18 label turned so its top faces
 * the cable: hanging from a cable, both sides read upright. Same content on both.
 */
const HALF_W = 18;

function cableFlag(l: LabelCanvas, t: LabelThing, half: (l: LabelCanvas, t: LabelThing) => void) {
  const side = HALF_W;
  l.at(side, 0, 1, () => half(l, t));
  l.at(l.w - side, l.h, -1, () => half(l, t));
  // Fold marks at the middle, top and bottom edge.
  l.line(l.w / 2, 0, l.w / 2, 1.3, 0.3);
  l.line(l.w / 2, l.h - 1.3, l.w / 2, l.h, 0.3);
}

/**
 * Inside a flag half (30 × 18, top towards the cable, bottom = the sticker's side edge): the
 * frame's corner, the content box and the ID line. The frame sits 0.5 mm off the fold side and
 * ends 2.7 mm short of the sticker's edge (SIDE). Content keeps ~1.3 mm (about two open-link gaps)
 * clear of the border: the scanner closes the gaps to find the frame, and ink closer than that
 * merges into it (D-045).
 */
const HALF_FRAME = { x: (30 - FLAG_HALF.w) / 2, y: 0.5 };
const HALF_BOX: Box = { x: 3.6, y: 2.6, w: 22.8, h: 8.6 };
const HALF_ID: Box = { x: 3.6, y: 11.4, w: 22.8, h: 1.9 };
/** All of a half's inside the clearance allows: where a picture goes. */
const HALF_INSIDE: Box = { x: 3.6, y: 2.6, w: 22.8, h: 10.8 };

/**
 * A picture filling `box` with the ID on a blank rounded tag in its bottom-right corner, the
 * picture kept off the tag and a little round it.
 */
function pictureWithId(
  l: LabelCanvas,
  pic: HTMLImageElement,
  box: Box,
  id: string,
  style: PictureStyle,
  turn: number | "auto",
) {
  const size = 1.7;
  const pad = 0.6;
  const w = l.measure(id, size, "mono", 500) + 2 * pad;
  const h = size * 1.15 + 2 * 0.25;
  const tag = { x: box.x + box.w - w, y: box.y + box.h - h, w, h };
  l.picture(pic, box, style, {
    fit: "cover",
    turn,
    radius: 1,
    holes: [{ x: tag.x - 0.5, y: tag.y - 0.5, w: w + 1, h: h + 1, r: h / 2 + 0.5 }],
  });
  idTag(l, id, { x: tag.x, y: tag.y + 0.25, w, h: h - 0.5 }, "center", size);
}

/**
 * An icon (vector) as big as fits in `box` beside the ID, which sits in the bottom-right corner
 * as usual.
 */
function iconWithId(l: LabelCanvas, icon: HTMLImageElement, box: Box, id: string) {
  const size = 1.7;
  const tagW = l.measure(id, size, "mono", 500) + 0.8;
  l.vector(icon, { ...box, w: box.w - tagW });
  idTag(l, id, box, "right", size);
}

function halfFrame(l: LabelCanvas, t: LabelThing) {
  l.at(HALF_FRAME.x, HALF_FRAME.y, 0, () => l.stitch(FLAG_HALF, t.seq));
}

/**
 * A flag half with a QR code instead of the border: the code on the left, at most 12 mm, the rest
 * beside it; SIDE clear of the sticker's edge (the half's bottom). Returns the box left for
 * content and the ID line under it.
 */
function qrHalf(l: LabelCanvas, t: LabelThing, o: Options): { box: Box; id: Box } {
  const top = 1;
  const bottom = HALF_W - SIDE;
  // At most 12 mm, so the name keeps ~14 mm beside it (a link at 3 dots a module is ~11 mm).
  const q = l.qr(qrText(t, o), { x: ENDS, y: top, w: 12, h: bottom - top });
  const x = ENDS + q.size + 1.6;
  const w = 30 - ENDS - x;
  return { box: { x, y: top, w, h: bottom - top - 2.3 }, id: { x, y: bottom - 1.9, w, h: 1.9 } };
}

const cableName: Template = {
  id: "cable-name",
  name: "Cable · name",
  hint: "Folds around a cable; the name on both sides.",
  media: ["50x30"],
  perSticker: 1,
  options: [CODE],
  draw: (l, [t], o) => {
    if (!t) return;
    cableFlag(l, t, (l, t) => {
      if (isQr(o)) {
        const { box, id } = qrHalf(l, t, o);
        l.text(t.name, box, { max: 3.6, min: 1.6, maxLines: 4 });
        idTag(l, t.id, id);
        return;
      }
      halfFrame(l, t);
      l.text(t.name, HALF_BOX, { max: 4.4, min: 1.8, maxLines: 3 });
      idTag(l, t.id, HALF_ID);
    });
  },
};

/** The cable's pictures come from what it belongs to, else from itself. */
const cablePhoto = (t: LabelThing) => t.owner?.picture ?? t.picture;
const cableIcon = (t: LabelThing) => (t.owner ? t.owner.icon : t.icon) ?? t.icon;

const cablePicture: Template = {
  id: "cable-picture",
  name: "Cable · picture",
  hint: "Folds around a cable; a picture of what it belongs to (its own picture if it has no link).",
  media: ["50x30"],
  perSticker: 1,
  options: [
    { key: "style", label: "Picture", kind: "choice", choices: CABLE_PICTURE_CHOICES, default: "dither" },
    turnOption("auto"),
    CODE,
  ],
  pictures: (t, o) => [o.style === "icon" ? cableIcon(t) : null, cablePhoto(t)],
  draw: (l, [t], o, img) => {
    if (!t) return;
    const iconUrl = o.style === "icon" ? cableIcon(t) : null;
    const icon = iconUrl ? img.get(iconUrl) : undefined;
    const url = cablePhoto(t);
    const pic = url ? img.get(url) : undefined;
    // An icon asked for but missing: the photo, dithered.
    const style = (o.style === "icon" ? "dither" : o.style) as PictureStyle;
    cableFlag(l, t, (l, t) => {
      let box = HALF_BOX;
      let id = HALF_ID;
      let inside = HALF_INSIDE;
      if (isQr(o)) {
        ({ box, id } = qrHalf(l, t, o));
        inside = { ...box, h: id.y + id.h - box.y };
      } else halfFrame(l, t);
      if (icon) return iconWithId(l, icon, inside, t.id);
      if (pic) return pictureWithId(l, pic, inside, t.id, style, turnOf(o));
      l.text(t.owner?.name ?? t.name, box, { max: 4.4, min: 1.6, maxLines: 4 });
      idTag(l, t.id, id);
    });
  },
};

const nameFields: Template = {
  id: "name-fields",
  name: "Name & fields",
  hint: "The everyday label: name, a few fields, optionally its picture.",
  media: ["50x30"],
  perSticker: 1,
  options: [
    { key: "fields", label: "Fields", kind: "fields", default: "model,serial,purchaseDate" },
    {
      key: "picture",
      label: "Picture",
      kind: "choice",
      choices: [{ value: "none", label: "None" }, ...STYLE_CHOICES],
      default: "none",
    },
    turnOption("0"),
    CODE,
  ],
  pictures: (t, o) => (o.picture === "none" ? [] : [t.picture]),
  draw: (l, [t], o, img) => {
    if (!t) return;
    let box: Box;
    if (isQr(o)) {
      // QR on the right, everything SIDE clear of the sticker's edges.
      box = { x: SIDE, y: ENDS, w: l.w - 2 * SIDE, h: l.h - 2 * ENDS };
      const q = l.qr(qrText(t, o), { x: box.x + box.w - 18, y: box.y, w: 18, h: box.h }, "right");
      box = { ...box, w: box.w - q.size - 1.8 };
    } else {
      // The frame's outer edge lands ~2.65 mm in from the sides (SIDE), ~1.65 mm from top and bottom.
      const fx = (l.w - FULL.w) / 2;
      const fy = (l.h - FULL.h) / 2;
      l.at(fx, fy, 0, () => l.stitch(FULL, t.seq));
      // Content 2.4 mm clear of the border's inner edge: its open links are ~1.3 mm gaps (see HALF_BOX).
      const inner = FULL.inset + FULL.sw / 2 + 2.4;
      box = { x: fx + inner, y: fy + inner, w: FULL.w - 2 * inner, h: FULL.h - 2 * inner };
    }
    const pic = o.picture !== "none" && t.picture ? img.get(t.picture) : undefined;
    if (pic) {
      l.picture(pic, { x: box.x, y: box.y, w: 15, h: box.h }, o.picture as PictureStyle, {
        turn: turnOf(o),
      });
      box = { ...box, x: box.x + 16.2, w: box.w - 16.2 };
    }
    const keys = (o.fields ?? "").split(",").filter(Boolean);
    const fields = t.fields.filter((f) => keys.includes(f.key)).slice(0, 4);
    const fieldH = 2.6;
    const nameH = box.h - fields.length * fieldH - 2.2;
    const name = l.text(
      t.name,
      { ...box, h: nameH },
      {
        max: 5,
        min: 2.2,
        maxLines: fields.length > 2 ? 2 : 3,
        align: "left",
        valign: "top",
      },
    );
    let y = box.y + name.height + 0.8;
    for (const f of fields) {
      l.text(
        `${f.label} ${f.value}`,
        { x: box.x, y, w: box.w, h: fieldH },
        {
          font: "mono",
          weight: 500,
          max: 2.1,
          min: 1.6,
          maxLines: 1,
          align: "left",
        },
      );
      y += fieldH;
    }
    idTag(l, t.id, box);
  },
};

const tinyIds: Template = {
  id: "tiny-ids",
  name: "Tiny IDs",
  hint: "Four 25 × 15 labels to cut apart, ID only, for small things.",
  media: ["50x30"],
  perSticker: 4,
  options: [
    {
      key: "each",
      label: "Each ID",
      kind: "choice",
      choices: [
        { value: "1", label: "Once" },
        { value: "2", label: "×2" },
        { value: "4", label: "×4" },
      ],
      default: "1",
    },
    CODE,
  ],
  repeat: (o) => Number(o.each) || 1,
  draw: (l, things, o) => {
    const cw = l.w / 2;
    const ch = l.h / 2;
    things.forEach((t, i) => {
      if (!t) return;
      const col = i % 2;
      const cx = col * cw;
      const cy = Math.floor(i / 2) * ch;
      // Cells span SIDE from the sticker's outer edge to 1 mm short of the cut line.
      const x0 = col ? cx + 1 : cx + SIDE;
      const x1 = col ? cx + cw - SIDE : cx + cw - 1;
      if (isQr(o)) {
        // QR left, ID right.
        const q = l.qr(qrText(t, o), { x: x0, y: cy + 1.6, w: ch - 3.2, h: ch - 3.2 });
        const x = x0 + q.size + 1;
        l.text(
          t.id,
          { x, y: cy + 1.6, w: x1 - x, h: ch - 3.2 },
          { max: 3.6, min: 1.6, maxLines: 1, weight: 700 },
        );
        return;
      }
      // The frame's stroke starts exactly at x0 (its inset minus half the stroke).
      const x = col ? x1 - TINY.w + (TINY.inset - TINY.sw / 2) : x0 - (TINY.inset - TINY.sw / 2);
      const y = cy + (ch - TINY.h) / 2;
      l.at(x, y, 0, () => {
        l.stitch(TINY, t.seq);
        l.text(
          t.id,
          { x: 1.9, y: 1.9, w: TINY.w - 3.8, h: TINY.h - 3.8 },
          { max: 3.6, min: 2.6, maxLines: 1, weight: 700 },
        );
      });
    });
    // Cut marks between the columns, on the top and bottom edge.
    l.line(cw, 0, cw, 1, 0.25);
    l.line(cw, l.h - 1, cw, l.h, 0.25);
  },
};

export const TEMPLATES: Template[] = [cableName, cablePicture, nameFields, tinyIds];

export const defaults = (t: Template): Options =>
  Object.fromEntries(t.options.map((o) => [o.key, o.default]));

/** The things on each sticker, in order: repeats first, then `perSticker` to a sticker. */
export function stickers<T>(t: Template, things: T[], o: Options): (T | null)[][] {
  const n = t.repeat?.(o) ?? 1;
  const list = things.flatMap((x) => Array.from({ length: n }, () => x));
  const out: (T | null)[][] = [];
  for (let i = 0; i < list.length; i += t.perSticker)
    out.push(Array.from({ length: t.perSticker }, (_, j) => list[i + j] ?? null));
  return out;
}
