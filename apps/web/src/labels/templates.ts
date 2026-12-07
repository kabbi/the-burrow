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
const FLAG_HALF = preset(30, 18);
const FULL_50x30 = preset(50, 30);
const TINY = preset(24, 12);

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
function cableFlag(l: LabelCanvas, t: LabelThing, half: (l: LabelCanvas, t: LabelThing) => void) {
  const side = FLAG_HALF.h; // 18
  l.at(side, 0, 1, () => half(l, t));
  l.at(l.w - side, l.h, -1, () => half(l, t));
  // Fold marks at the middle, top and bottom edge.
  l.line(l.w / 2, 0, l.w / 2, 1.3, 0.3);
  l.line(l.w / 2, l.h - 1.3, l.w / 2, l.h, 0.3);
}

/**
 * Inside a flag half (30 × 18, top towards the cable): the content box and the ID line. Content
 * keeps ~1.3 mm (about two open-link gaps) clear of the border: the scanner closes the gaps to find
 * the frame, and ink closer than that merges into it (D-045).
 */
const HALF_BOX: Box = { x: 3.4, y: 3.2, w: 23.2, h: 9.6 };
const HALF_ID: Box = { x: 3.4, y: 12.9, w: 23.2, h: 1.9 };

/**
 * A flag half with a QR code instead of the border: the code on the left, at most 12 mm (the outer 1.6 mm stays
 * clear: the B1's head misses the label's outer millimetre), the rest beside it. Returns the box
 * left for content and the ID line under it.
 */
function qrHalf(l: LabelCanvas, t: LabelThing, o: Options): { box: Box; id: Box } {
  const m = 1.6;
  // At most 12 mm, so the name keeps ~14 mm beside it (a link at 3 dots a module is ~11 mm).
  const q = l.qr(qrText(t, o), { x: m, y: m, w: 12, h: 18 - 2 * m });
  const x = m + q.size + 1.6;
  const w = FLAG_HALF.w - m - x;
  return { box: { x, y: m, w, h: 18 - 2 * m - 2.3 }, id: { x, y: 18 - m - 1.9, w, h: 1.9 } };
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
      l.stitch(FLAG_HALF, t.seq);
      l.text(t.name, HALF_BOX, { max: 4.4, min: 1.8, maxLines: 3 });
      idTag(l, t.id, HALF_ID);
    });
  },
};

const cablePicture: Template = {
  id: "cable-picture",
  name: "Cable · picture",
  hint: "Folds around a cable; a picture of what it belongs to (its own picture if it has no link).",
  media: ["50x30"],
  perSticker: 1,
  options: [
    { key: "style", label: "Picture", kind: "choice", choices: STYLE_CHOICES, default: "dither" },
    CODE,
  ],
  pictures: (t) => [t.owner?.picture ?? t.picture],
  draw: (l, [t], o, img) => {
    if (!t) return;
    const url = t.owner?.picture ?? t.picture;
    const pic = url ? img.get(url) : undefined;
    cableFlag(l, t, (l, t) => {
      let box = HALF_BOX;
      let id = HALF_ID;
      if (isQr(o)) ({ box, id } = qrHalf(l, t, o));
      else l.stitch(FLAG_HALF, t.seq);
      if (pic) l.picture(pic, box, o.style as PictureStyle);
      else l.text(t.owner?.name ?? t.name, box, { max: 4.4, min: 1.6, maxLines: 4 });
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
    CODE,
  ],
  pictures: (t, o) => (o.picture === "none" ? [] : [t.picture]),
  draw: (l, [t], o, img) => {
    if (!t) return;
    let box: Box;
    if (isQr(o)) {
      // QR on the right; 2.2 mm margins keep it inside the head's 48 mm.
      box = { x: 2.2, y: 2.2, w: l.w - 4.4, h: l.h - 4.4 };
      const q = l.qr(qrText(t, o), { x: box.x + box.w - 18, y: box.y, w: 18, h: box.h }, "right");
      box = { ...box, w: box.w - q.size - 1.8 };
    } else {
      l.stitch(FULL_50x30, t.seq);
      // 2.4 mm clear of the border's inner edge: its open links are ~1.4 mm gaps (see HALF_BOX).
      box = { x: 4.4, y: 4.3, w: l.w - 8.8, h: l.h - 8.6 };
    }
    const pic = o.picture !== "none" && t.picture ? img.get(t.picture) : undefined;
    if (pic) {
      l.picture(pic, { x: box.x, y: box.y, w: 15, h: box.h }, o.picture as PictureStyle);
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
      if (isQr(o)) {
        // QR left, ID right; 1.6 mm clear of the cell edges (and of the head's blind margin).
        const cx = (i % 2) * cw;
        const cy = Math.floor(i / 2) * ch;
        const q = l.qr(qrText(t, o), { x: cx + 1.6, y: cy + 1.6, w: ch - 3.2, h: ch - 3.2 });
        const x = cx + 1.6 + q.size + 1;
        l.text(
          t.id,
          { x, y: cy + 1.6, w: cx + cw - 1.2 - x, h: ch - 3.2 },
          { max: 3.6, min: 1.6, maxLines: 1, weight: 700 },
        );
        return;
      }
      const x = (i % 2) * cw + (cw - TINY.w) / 2;
      const y = Math.floor(i / 2) * ch + (ch - TINY.h) / 2;
      l.at(x, y, 0, () => {
        l.stitch(TINY, t.seq);
        l.text(
          t.id,
          { x: 2, y: 2.2, w: TINY.w - 4, h: TINY.h - 4.4 },
          { max: 3.6, min: 3, maxLines: 1, weight: 700 },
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
