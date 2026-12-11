/**
 * Drawing stickers (D-049): a design for one thing, or a template over many (the tiny-ID sheet),
 * into rasters at the printer's dpi; and saved labels back into rasters for a reprint.
 */
import { LabelCanvas, loadLabelFonts, rasterOfImage, type Placement, type Raster } from "./canvas.ts";
import { loadImage, type LabelThing, type PictureChoice, type SavedLabel } from "./data.ts";
import { AUTO_FRAMING, type Framing, type LabelDesign } from "./design.ts";
import { mediaById, MEDIA } from "./media.ts";
import { defaults, stickers, TEMPLATES, type Art, type Options, type Template } from "./templates.ts";

export const templateById = (id: string): Template => TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0]!;

/** The picture a design shows for `t`: the one picked, else the template's own choice. */
export function pictureSource(
  template: Template,
  t: LabelThing,
  f: Framing,
): { url: string; vector: boolean; choice: PictureChoice | null } | null {
  if (!template.picture || f.asset === "none") return null;
  const picked = f.asset !== "auto" ? t.choices.find((c) => c.assetId === f.asset) : undefined;
  if (picked) return { url: picked.url, vector: picked.vector, choice: picked };
  // Automatic (or the picked one was removed): the cut-out or cover, else the icon.
  const owner = template.picture.from === "owner" ? t.owner : null;
  const photo = owner?.picture ?? t.picture;
  if (photo) return { url: photo, vector: false, choice: null };
  const icon = owner?.icon ?? t.icon;
  return icon ? { url: icon, vector: true, choice: null } : null;
}

export type Drawn = { raster: Raster; placed: Placement[]; ids: string[] };

/** Draw `things` with `template`: one raster per sticker. */
export async function draw(
  template: Template,
  things: LabelThing[],
  options: Options,
  framing: Framing,
  dpi: number,
): Promise<Drawn[]> {
  await loadLabelFonts();
  const o = { ...defaults(template), ...options };
  const art = new Map<string, Art | null>();
  await Promise.all(
    things.map(async (t) => {
      const src = pictureSource(template, t, framing);
      const img = src ? await loadImage(src.url).catch(() => null) : null;
      art.set(t.id, img && src ? { img, vector: src.vector } : null);
    }),
  );
  const media = mediaById(template.media[0]!) ?? MEDIA[0];
  return stickers(template, things, o).map((group) => {
    const l = new LabelCanvas(media.w, media.h, dpi);
    template.draw(l, group, o, { of: (t) => art.get(t.id) ?? null, framing });
    return { raster: l.finish(), placed: l.placed, ids: group.filter(Boolean).map((t) => t!.id) };
  });
}

/** One thing's sticker from its design. */
export async function drawDesign(t: LabelThing, d: LabelDesign, dpi = d.dpi): Promise<Drawn> {
  const [first] = await draw(templateById(d.template), [t], d.options, d.picture, dpi);
  return first!;
}

/**
 * A saved label as the printer wants it: its own PNG when the printer's dpi matches (the same
 * dots as before), else drawn again from its design at the printer's dpi.
 */
export async function savedRaster(
  t: LabelThing,
  s: SavedLabel,
  dpi: number,
): Promise<{ raster: Raster; redrawn: boolean }> {
  if (s.design.dpi === dpi && s.asset.imageUrl)
    return { raster: await rasterOfImage(await loadImage(s.asset.imageUrl), dpi), redrawn: false };
  return { raster: (await drawDesign(t, s.design, dpi)).raster, redrawn: true };
}

/** A new design for `t`: the template's remembered settings, its own starting picture. */
export function newDesign(template: Template, options: Options, dpi: number): LabelDesign {
  return {
    v: 1,
    template: template.id,
    media: template.media[0]!,
    dpi,
    options: { ...defaults(template), ...options },
    picture: { ...AUTO_FRAMING, asset: template.picture?.start ?? "none" },
  };
}
