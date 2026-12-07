/** What a label can show about a thing (D-045), gathered from the thing's page data. */
import { parseId } from "@burrow/core/ids";
import { get, type ThingDetail } from "../lib/api.ts";

export type LabelField = { key: string; label: string; value: string };

export type LabelThing = {
  id: string;
  /** The number the codes carry (B-0042 → 42). */
  seq: number;
  name: string;
  kind: string;
  /** Declared fields with a value, in the kind's order. */
  fields: LabelField[];
  /** The thing's own cover picture (full size). */
  picture: string | null;
  /** What it belongs to: the other end of "accessory of", else "part of" (a cable → its device). */
  owner: { id: string; name: string; picture: string | null } | null;
};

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
  if (rel) {
    const o = await get<ThingDetail>(`/things/${encodeURIComponent(rel.other.id)}`);
    owner = { id: o.thing.id, name: o.thing.name, picture: o.thing.cover?.imageUrl ?? null };
  }
  return {
    id: t.id,
    seq: parseId(t.id) ?? 0,
    name: t.name,
    kind: t.kind,
    fields,
    picture: t.cover?.imageUrl ?? null,
    owner,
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
