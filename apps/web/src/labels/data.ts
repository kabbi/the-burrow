/** What a label can show about a thing (D-045), gathered from the thing's page data. */
import { parseId } from "@burrow/core/ids";
import { get, type AssetView, type ThingDetail } from "../lib/api.ts";
import { designOf, type LabelDesign } from "./design.ts";

export type LabelField = { key: string; label: string; value: string };

/** A picture the designer offers (D-049): one of the thing's assets, or its owner's. */
export type PictureChoice = {
  assetId: string;
  url: string;
  thumb: string;
  role: AssetView["role"];
  /** An SVG icon: drawn as vector art, not dithered. */
  vector: boolean;
  /** Whose it is. */
  thingId: string;
  thingName: string;
};

/** A label saved on the thing (D-049). */
export type SavedLabel = { asset: AssetView; design: LabelDesign };

export type LabelThing = {
  id: string;
  /** The number the codes carry (B-0042 → 42). */
  seq: number;
  name: string;
  kind: string;
  /** Declared fields with a value, in the kind's order. */
  fields: LabelField[];
  /** The thing's own picture (full size): its cover's cut-out if there is one (D-048), else the cover. */
  picture: string | null;
  /** Its icon (an SVG from the icon set), if it has one. */
  icon: string | null;
  /** What it belongs to: the other end of "accessory of", else "part of" (a cable → its device). */
  owner: { id: string; name: string; picture: string | null; icon: string | null } | null;
  /** Pictures to pick from: the owner's first (when there is one), then its own. */
  choices: PictureChoice[];
  /** Its saved labels, newest first. */
  labels: SavedLabel[];
};

/** Roles worth offering for a label, in the order shown: cut-outs read best on paper. */
const CHOICE_ORDER: AssetView["role"][] = ["cutout", "photo", "product", "sprite", "icon", "other"];

function choicesOf(d: ThingDetail): PictureChoice[] {
  return d.assets
    .filter((a) => CHOICE_ORDER.includes(a.role) && a.imageUrl && a.mime.startsWith("image/"))
    .toSorted((a, b) => CHOICE_ORDER.indexOf(a.role) - CHOICE_ORDER.indexOf(b.role))
    .map((a) => ({
      assetId: a.id,
      url: a.imageUrl!,
      thumb: a.thumbUrl ?? a.imageUrl!,
      role: a.role,
      vector: a.mime === "image/svg+xml",
      thingId: d.thing.id,
      thingName: d.thing.name,
    }));
}

export function labelsOf(assets: AssetView[]): SavedLabel[] {
  return assets
    .filter((a) => a.role === "label" && a.imageUrl)
    .flatMap((asset) => {
      const design = designOf(asset.data.design);
      return design ? [{ asset, design }] : [];
    })
    .toSorted((a, b) => b.asset.addedAt.localeCompare(a.asset.addedAt));
}

/**
 * The pictures a label can use: the cover cut out of its background if Burrow made one (small
 * pictures read far better without the table behind the thing), else the cover; and the icon.
 */
function pictures(d: ThingDetail): { picture: string | null; icon: string | null } {
  const cover = d.thing.cover;
  const cut =
    cover && d.assets.find((a) => a.role === "cutout" && a.data.fromAssetId === cover.id && a.imageUrl);
  const icon = d.assets.find((a) => a.role === "icon" && a.imageUrl);
  return {
    picture: (cut ? cut.imageUrl : null) ?? cover?.imageUrl ?? null,
    icon: icon?.imageUrl ?? null,
  };
}

/** Field types that make sense as a short line on a label. */
const SHORT = new Set(["text", "number", "money", "date", "select", "boolean"]);
/** Fields that are long, or already the label's name. */
const SKIP = new Set(["productName", "description", "notes", "url"]);

function show(v: unknown, unit?: string): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number" || typeof v === "string") return unit ? `${v} ${unit}` : String(v);
  return null;
}

export async function loadLabelThing(id: string): Promise<LabelThing> {
  const d = await get<ThingDetail>(`/things/${encodeURIComponent(id)}`);
  const t = d.thing;
  const fields: LabelField[] = [];
  for (const f of d.fields) {
    if (!SHORT.has(f.type) || SKIP.has(f.key) || fields.some((x) => x.key === f.key)) continue;
    const value = show(t.data[f.key], f.unit);
    if (value) fields.push({ key: f.key, label: f.label, value });
  }
  const rel =
    d.relations.find((r) => r.type === "accessory_of" && r.direction === "out") ??
    d.relations.find((r) => r.type === "part_of" && r.direction === "out");
  let owner: LabelThing["owner"] = null;
  let ownerChoices: PictureChoice[] = [];
  if (rel) {
    const o = await get<ThingDetail>(`/things/${encodeURIComponent(rel.other.id)}`);
    owner = { id: o.thing.id, name: o.thing.name, ...pictures(o) };
    ownerChoices = choicesOf(o);
  }
  return {
    id: t.id,
    seq: parseId(t.id) ?? 0,
    name: t.name,
    kind: t.kind,
    fields,
    ...pictures(d),
    owner,
    choices: [...ownerChoices, ...choicesOf(d)],
    labels: labelsOf(d.assets),
  };
}

const images = new Map<string, Promise<HTMLImageElement>>();

/** Load (once) a same-origin picture for drawing on a canvas. */
export function loadImage(url: string): Promise<HTMLImageElement> {
  let p = images.get(url);
  if (!p) {
    p = new Promise((ok, fail) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => ok(img);
      img.onerror = () => fail(new Error(`Couldn't load ${url}`));
      img.src = url;
    });
    images.set(url, p);
    p.catch(() => images.delete(url));
  }
  return p;
}
