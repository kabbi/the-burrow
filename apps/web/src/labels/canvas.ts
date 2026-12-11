/**
 * Drawing a label (D-045). Templates draw in millimetres on `LabelCanvas`; `finish()` gives the
 * 1-bit raster at the printer's resolution. Lines and text are drawn 3× oversampled and cut at
 * 50 %; pictures and QR codes are made straight at printer dots (oversampling would smear them)
 * and laid over the result.
 */
import { encode } from "uqr";
import { stitchStrokes, type StitchSize } from "../scan/stitch.ts";
import { grayOfRgba, toInk, type PictureStyle } from "./dither.ts";

/** A finished label: one byte per printer dot, 1 = ink. */
export type Raster = { width: number; height: number; dpi: number; ink: Uint8Array };

export type Box = { x: number; y: number; w: number; h: number };

export const FONTS = {
  display: "'Space Grotesk', sans-serif",
  mono: "'JetBrains Mono', monospace",
} as const;

/** Canvas fonts load lazily: wait for the label faces once before the first draw. */
export async function loadLabelFonts() {
  if (typeof document === "undefined" || !document.fonts) return;
  await Promise.all([
    document.fonts.load(`700 20px ${FONTS.display}`),
    document.fonts.load(`600 20px ${FONTS.display}`),
    document.fonts.load(`500 20px ${FONTS.mono}`),
  ]);
}

const SS = 3;

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function makeCanvas(w: number, h: number): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: Canvas2D } {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(w, h);
    return { canvas, ctx: canvas.getContext("2d", { willReadFrequently: true })! };
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return { canvas, ctx: canvas.getContext("2d", { willReadFrequently: true })! };
}

export type TextOptions = {
  font?: keyof typeof FONTS;
  weight?: number;
  /** Largest and smallest letter height to try, in mm (cap size is about 0.7 of it). */
  max: number;
  min: number;
  maxLines?: number;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
  lineHeight?: number;
};

/** A rounded rectangle, mm. */
export type RoundBox = Box & { r: number };

export type PictureOptions = {
  /** contain: all of it, centred (default). cover: fills the box, the overflow cropped. */
  fit?: "contain" | "cover";
  /**
   * Quarter turns clockwise (0–3), or "auto": a quarter when the picture's orientation differs
   * from the box's (bigger on paper).
   */
  turn?: number | "auto";
  /** Corner radius of the box, mm (cover only: a contained picture has its own edges). */
  radius?: number;
  /** Rounded boxes (same frame) left blank, for something drawn on top, e.g. an ID tag. */
  holes?: RoundBox[];
  /** 1 = the fit above; more crops in (D-049). */
  zoom?: number;
  /** Where the picture sits in its overflow, -1…1 each way (0 = centred; +x shows more of its left). */
  pan?: { x: number; y: number };
};

/** How a picture lands in its box, mm in the box's frame (D-049). */
export type FrameGeometry = {
  /** Quarter turns actually applied. */
  quarters: number;
  /** The picture's drawn size, turned and zoomed. */
  dw: number;
  dh: number;
  /** The part of the box it covers (all of it, unless zoomed out or moved past an edge). */
  fx: number;
  fy: number;
  fw: number;
  fh: number;
  /** How far its centre can move each way from the box's centre (pan ±1). */
  slackX: number;
  slackY: number;
  /** Its centre, from the frame's top-left corner. */
  cx: number;
  cy: number;
};

export const MIN_ZOOM = 0.25;
/** A picture can be pushed this much of the box past its edge, leaving paper there. */
const OVERSHOOT = 0.25;

const clamp1 = (v: number) => Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0));

/**
 * Turn, fit, zoom and pan a `iw × ih` picture into `box`. Zoom 1 fits it (cover: fills the box;
 * contain: all of it shows), below 1 it shrinks inside, above it crops in. Pan ±1 moves its centre
 * as far as it goes: an edge to the box's edge, plus OVERSHOOT of the box beyond.
 */
export function frameGeometry(iw: number, ih: number, box: Box, opts: PictureOptions = {}): FrameGeometry {
  const quarters =
    opts.turn === "auto"
      ? Number(iw !== ih && iw > ih !== box.w > box.h)
      : ((Math.round(opts.turn ?? 0) % 4) + 4) % 4;
  const [w, h] = quarters % 2 ? [ih, iw] : [iw, ih];
  const cover = opts.fit === "cover";
  const zoom = Math.max(MIN_ZOOM, Math.min(8, opts.zoom ?? 1));
  const scale = (cover ? Math.max : Math.min)(box.w / w, box.h / h) * zoom;
  const dw = w * scale;
  const dh = h * scale;
  // Never so far that less than a fifth of it (or of the box) stays on the label.
  const reach = (d: number, b: number) =>
    Math.min(Math.abs(d - b) / 2 + OVERSHOOT * b, (d + b) / 2 - 0.2 * Math.min(d, b));
  const slackX = Math.max(0, reach(dw, box.w));
  const slackY = Math.max(0, reach(dh, box.h));
  // The picture's centre, then the part of the box it covers.
  const pcx = box.x + box.w / 2 + clamp1(opts.pan?.x ?? 0) * slackX;
  const pcy = box.y + box.h / 2 + clamp1(opts.pan?.y ?? 0) * slackY;
  const fx = Math.max(box.x, pcx - dw / 2);
  const fy = Math.max(box.y, pcy - dh / 2);
  const fw = Math.max(0.1, Math.min(box.x + box.w, pcx + dw / 2) - fx);
  const fh = Math.max(0.1, Math.min(box.y + box.h, pcy + dh / 2) - fy);
  return { quarters, dw, dh, fx, fy, fw, fh, slackX, slackY, cx: pcx - fx, cy: pcy - fy };
}

/**
 * Where a picture was put: its box in the frame `m` (mm → printer dots) and how far it can move,
 * so the designer can tell which picture a pointer is on and turn a drag into a pan (D-049).
 */
export type Placement = { box: Box; m: DOMMatrix; slackX: number; slackY: number; quarters: number };

type Picture = {
  img: CanvasImageSource & { width: number; height: number };
  box: Box;
  style: PictureStyle;
  m: DOMMatrix;
  opts: PictureOptions;
};

/** Is (px, py) inside the rounded rectangle? */
function inRound(px: number, py: number, { x, y, w, h, r }: RoundBox): boolean {
  if (px < x || py < y || px > x + w || py > y + h) return false;
  const dx = Math.max(x + r - px, 0, px - (x + w - r));
  const dy = Math.max(y + r - py, 0, py - (y + h - r));
  return dx * dx + dy * dy <= r * r;
}

/** Ink at printer resolution: `pw × ph` dots whose top-left is at (x, y) mm in the frame `m`. */
type Dots = { dots: Uint8Array; pw: number; ph: number; x: number; y: number; m: DOMMatrix };

export class LabelCanvas {
  readonly w: number;
  readonly h: number;
  readonly dpi: number;
  /** Device pixels per mm. */
  readonly k: number;
  readonly ctx: Canvas2D;
  private readonly pictures: Picture[] = [];
  /** Every picture drawn, for hit-testing in the designer. */
  readonly placed: Placement[] = [];
  private readonly bitmaps: Dots[] = [];
  private readonly px: { width: number; height: number };

  constructor(wMm: number, hMm: number, dpi: number) {
    this.w = wMm;
    this.h = hMm;
    this.dpi = dpi;
    this.k = dpi / 25.4;
    this.px = { width: Math.round(wMm * this.k), height: Math.round(hMm * this.k) };
    const { ctx } = makeCanvas(this.px.width * SS, this.px.height * SS);
    this.ctx = ctx;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, this.px.width * SS, this.px.height * SS);
    ctx.scale(this.k * SS, this.k * SS);
    ctx.fillStyle = "#000";
    ctx.strokeStyle = "#000";
  }

  /** Run `draw` with the origin moved to (x, y) and turned by `quarterTurns` × 90° clockwise. */
  at(x: number, y: number, quarterTurns: number, draw: () => void) {
    this.ctx.save();
    this.ctx.translate(x, y);
    this.ctx.rotate((quarterTurns * Math.PI) / 2);
    draw();
    this.ctx.restore();
  }

  /** A Stitch border for `id` with its preset's top-left corner at the current origin. */
  stitch(size: StitchSize, id: number) {
    const c = this.ctx;
    c.save();
    c.lineCap = "butt";
    c.lineJoin = "round";
    for (const s of stitchStrokes(size, id)) {
      c.lineWidth = s.width;
      c.beginPath();
      s.pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
      c.stroke();
    }
    c.restore();
  }

  line(x0: number, y0: number, x1: number, y1: number, width: number) {
    const c = this.ctx;
    c.lineWidth = width;
    c.lineCap = "butt";
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();
  }

  /** Width of one line of `text` at `size` mm, in mm. */
  measure(text: string, size: number, font: keyof typeof FONTS = "display", weight = 600): number {
    const s = this.k * SS;
    this.ctx.save();
    this.ctx.font = `${weight} ${size * s}px ${FONTS[font]}`;
    const w = this.ctx.measureText(text).width / s;
    this.ctx.restore();
    return w;
  }

  /**
   * Fit `text` into `box`: the largest size from `max` down to `min` (0.1 mm steps) whose wrapped
   * lines fit; at `min`, the last line ends in "…". Returns the size used and the height of the
   * lines (both 0 for no text).
   */
  text(text: string, box: Box, o: TextOptions): { size: number; height: number } {
    const t = text.trim().replace(/\s+/g, " ");
    if (!t) return { size: 0, height: 0 };
    const c = this.ctx;
    // Draw in oversampled pixels: tiny nominal font sizes hint badly at mm scale.
    const s = this.k * SS;
    const font = (size: number) => `${o.weight ?? 600} ${size * s}px ${FONTS[o.font ?? "display"]}`;
    const lh = o.lineHeight ?? 1.12;
    const maxLines = o.maxLines ?? 3;
    let size = o.max;
    let lines: string[] = [];
    for (; size >= o.min - 1e-9; size = Math.round((size - 0.1) * 10) / 10) {
      c.font = font(size);
      lines = wrap(t, box.w * s, (x) => c.measureText(x).width);
      if (lines.length <= maxLines && lines.length * size * lh <= box.h + 1e-6) break;
    }
    if (size < o.min) {
      size = o.min;
      c.font = font(size);
      const fit = Math.max(1, Math.min(maxLines, Math.floor(box.h / (size * lh))));
      lines = wrap(t, box.w * s, (x) => c.measureText(x).width);
      if (lines.length > fit) {
        lines = lines.slice(0, fit);
        lines[fit - 1] = ellipsize(lines[fit - 1]!, box.w * s, (x) => c.measureText(x).width);
      }
    }
    const blockH = lines.length * size * lh;
    const top =
      o.valign === "top"
        ? box.y
        : o.valign === "bottom"
          ? box.y + box.h - blockH
          : box.y + (box.h - blockH) / 2;
    c.save();
    c.scale(1 / s, 1 / s);
    c.textBaseline = "alphabetic";
    c.textAlign = o.align ?? "center";
    const ax = o.align === "left" ? box.x : o.align === "right" ? box.x + box.w : box.x + box.w / 2;
    lines.forEach((line, i) => {
      // Baseline about 0.8 of the line box down, so caps sit centred in it.
      c.fillText(line, ax * s, (top + (i + 0.5) * size * lh + size * 0.34) * s);
    });
    c.restore();
    return { size, height: blockH };
  }

  /** The current frame, mm → printer dots (getTransform gives oversampled pixels). */
  private frame(): DOMMatrix {
    const t = this.ctx.getTransform();
    return new DOMMatrix([t.a / SS, t.b / SS, t.c / SS, t.d / SS, t.e / SS, t.f / SS]);
  }

  /**
   * Vector art (an SVG icon) as big as fits in `box`, centred, drawn with the lines and text:
   * crisp at any size, no dithering.
   */
  vector(img: CanvasImageSource & { width: number; height: number }, box: Box) {
    const iw = img.width || 24;
    const ih = img.height || 24;
    const s = Math.min(box.w / iw, box.h / ih);
    const w = iw * s;
    const h = ih * s;
    this.ctx.drawImage(img, box.x + (box.w - w) / 2, box.y + (box.h - h) / 2, w, h);
  }

  /** A picture in `box` (keeps its aspect, centred), dithered in `style`. */
  picture(img: Picture["img"], box: Box, style: PictureStyle, opts: PictureOptions = {}) {
    const m = this.frame();
    this.pictures.push({ img, box, style, m, opts });
    const g = frameGeometry(img.width, img.height, box, opts);
    this.placed.push({ box, m, slackX: g.slackX, slackY: g.slackY, quarters: g.quarters });
  }

  /**
   * A QR code for `text`, as big as fits in `box` using a whole number of printer dots per module
   * (crisp on a 1-bit printer, even turned), centred vertically and placed left, centre or right.
   * No quiet zone is drawn: leave a couple of modules of paper around it. Returns its side in mm
   * and dots per module.
   */
  qr(
    text: string,
    box: Box,
    align: "left" | "center" | "right" = "left",
  ): { size: number; dotsPerModule: number } {
    const { data, size: n } = encode(text, { ecc: "M", border: 0 });
    const d = Math.max(1, Math.floor((Math.min(box.w, box.h) * this.k) / n));
    const side = (n * d) / this.k;
    const x =
      align === "left" ? box.x : align === "right" ? box.x + box.w - side : box.x + (box.w - side) / 2;
    const y = box.y + (box.h - side) / 2;
    const pw = n * d;
    const dots = new Uint8Array(pw * pw);
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) {
        if (!data[r]![c]) continue;
        for (let dy = 0; dy < d; dy++) dots.fill(1, (r * d + dy) * pw + c * d, (r * d + dy) * pw + c * d + d);
      }
    this.bitmaps.push({ dots, pw, ph: pw, x, y, m: this.frame() });
    return { size: side, dotsPerModule: d };
  }

  finish(): Raster {
    const { width, height } = this.px;
    const big = this.ctx.getImageData(0, 0, width * SS, height * SS).data;
    const ink = new Uint8Array(width * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        let sum = 0;
        for (let dy = 0; dy < SS; dy++)
          for (let dx = 0; dx < SS; dx++) sum += big[4 * ((y * SS + dy) * width * SS + x * SS + dx)]!;
        ink[y * width + x] = sum / (SS * SS) < 128 ? 1 : 0;
      }
    for (const p of this.pictures) this.stamp(ink, this.dither(p));
    for (const b of this.bitmaps) this.stamp(ink, b);
    return { width, height, dpi: this.dpi, ink };
  }

  private dither({ img, box, style, m, opts }: Picture): Dots {
    const k = this.k;
    const g = frameGeometry(img.width, img.height, box, opts);
    const { fx, fy, fw, fh } = g;
    const pw = Math.max(1, Math.round(fw * k));
    const ph = Math.max(1, Math.round(fh * k));
    const { ctx } = makeCanvas(pw, ph);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, pw, ph);
    ctx.imageSmoothingQuality = "high";
    // Drawn about its (panned) centre at full scale, turned; the canvas crops what's outside the box.
    ctx.translate(g.cx * k, g.cy * k);
    ctx.rotate((g.quarters * Math.PI) / 2);
    const [sw, sh] = g.quarters % 2 ? [g.dh * k, g.dw * k] : [g.dw * k, g.dh * k];
    ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);
    const dots = toInk(grayOfRgba(ctx.getImageData(0, 0, pw, ph).data, pw, ph), style);
    const outline =
      opts.fit === "cover" && opts.radius ? { x: fx, y: fy, w: fw, h: fh, r: opts.radius } : null;
    const holes = opts.holes ?? [];
    if (outline || holes.length)
      for (let j = 0; j < ph; j++)
        for (let i = 0; i < pw; i++) {
          const x = fx + (i + 0.5) / k;
          const y = fy + (j + 0.5) / k;
          if ((outline && !inRound(x, y, outline)) || holes.some((b) => inRound(x, y, b)))
            dots[j * pw + i] = 0;
        }
    return { dots, pw, ph, x: fx, y: fy, m };
  }

  /** Lay dots over the label: each one lands on the printer dot under its centre. */
  private stamp(ink: Uint8Array, { dots, pw, ph, x: fx, y: fy, m }: Dots) {
    const k = this.k;
    const { width, height } = this.px;
    for (let j = 0; j < ph; j++)
      for (let i = 0; i < pw; i++) {
        if (!dots[j * pw + i]) continue;
        const p = m.transformPoint(new DOMPoint(fx + (i + 0.5) / k, fy + (j + 0.5) / k));
        const x = Math.floor(p.x);
        const y = Math.floor(p.y);
        if (x >= 0 && y >= 0 && x < width && y < height) ink[y * width + x] = 1;
      }
  }
}

/** Greedy word wrap; a word wider than the line is broken between letters. */
export function wrap(text: string, max: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(" ")) {
    const next = cur ? `${cur} ${word}` : word;
    if (measure(next) <= max) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    cur = word;
    while (measure(cur) > max && cur.length > 1) {
      let n = cur.length - 1;
      while (n > 1 && measure(cur.slice(0, n)) > max) n--;
      lines.push(cur.slice(0, n));
      cur = cur.slice(n);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function ellipsize(line: string, max: number, measure: (s: string) => number): string {
  let s = line;
  while (s.length > 1 && measure(`${s}…`) > max) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

/** A raster as a black-on-white canvas, one pixel per dot. */
export function rasterCanvas(r: Raster): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = r.width;
  canvas.height = r.height;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(r.width, r.height);
  for (let i = 0; i < r.ink.length; i++) {
    const v = r.ink[i] ? 0 : 255;
    img.data[4 * i] = v;
    img.data[4 * i + 1] = v;
    img.data[4 * i + 2] = v;
    img.data[4 * i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** A saved label back as a raster: dark pixels are ink. */
export function rasterOfRgba(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  dpi: number,
): Raster {
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) {
    const a = data[4 * i + 3]! / 255;
    const lum =
      (0.299 * data[4 * i]! + 0.587 * data[4 * i + 1]! + 0.114 * data[4 * i + 2]!) * a + 255 * (1 - a);
    ink[i] = lum < 128 ? 1 : 0;
  }
  return { width, height, dpi, ink };
}

export async function rasterOfImage(img: HTMLImageElement, dpi: number): Promise<Raster> {
  const { ctx } = makeCanvas(img.naturalWidth, img.naturalHeight);
  ctx.drawImage(img, 0, 0);
  return rasterOfRgba(
    ctx.getImageData(0, 0, img.naturalWidth, img.naturalHeight).data,
    img.naturalWidth,
    img.naturalHeight,
    dpi,
  );
}

export const rasterPng = (r: Raster) =>
  new Promise<Blob>((ok, fail) =>
    rasterCanvas(r).toBlob((b) => (b ? ok(b) : fail(new Error("PNG failed"))), "image/png"),
  );
