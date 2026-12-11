import { openDb, tx, type Db, type Migration } from "./db.ts";
import { formatId, parseId } from "./ids.ts";
import { builtinKinds, builtinRelations } from "./kinds.ts";
import { ASSET_ROLES } from "./types.ts";
import type {
  Asset,
  AssetPatch,
  AssetRef,
  AssetRole,
  BurrowEvent,
  Edge,
  EventBody,
  ExternalRef,
  FieldChange,
  FieldMeta,
  FieldSource,
  Kind,
  KindField,
  PathSegment,
  PlaceNode,
  RelationType,
  RelationView,
  TagRef,
  SearchHit,
  DailyPick,
  Thing,
  ThingId,
  ThingStatus,
  ThingView,
} from "./types.ts";

export class BurrowError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Row = Record<string, unknown>;
const json = (v: unknown) => JSON.stringify(v ?? {});
const parse = <T>(v: unknown, fallback: T): T => (typeof v === "string" ? (JSON.parse(v) as T) : fallback);

export interface CreateThingInput {
  name: string;
  kind?: string;
  data?: Record<string, unknown>;
  parentId?: ThingId | null;
  /** Provenance for every provided field; per-field overrides in `sources`. */
  source?: FieldSource;
  sources?: Record<string, FieldSource>;
}

export interface ChangeInput {
  name?: string;
  kind?: string;
  /** null or undefined values remove the key. */
  data?: Record<string, unknown>;
  /** Per-field provenance ("name", "kind" or a data key), overriding the call's `source`. */
  sources?: Record<string, FieldSource>;
}

export interface StoreOptions {
  now?: () => string;
}

/** Kinds the code relies on (defaults, tags, people, papers, places from paths): never removed. */
const CORE_KINDS = new Set(["thing", "tag", "person", "document", "room", "container"]);

/** Actors that write imported data: a move by them is provenance "import", not a person's. */
const IMPORT_ACTORS = new Set([
  "import",
  "homebox",
  "homebox-import",
  "homebox-sync",
  "pcbphoto-import",
  "migration",
]);

/** Event types the UI may offer "Undo" for. */
export const UNDOABLE = new Set([
  "thing.created",
  "thing.changed",
  "thing.moved",
  "thing.status",
  "thing.confirmed",
  "thing.archived",
  "ref.linked",
  "ref.unlinked",
  "edge.added",
  "edge.removed",
  "asset.added",
  "asset.changed",
  "asset.removed",
  "asset.cover",
]);

export interface AddAssetInput {
  role: AssetRole;
  file: string;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  thumb?: string;
  original?: string;
  key?: string;
  label?: string;
  source?: FieldSource;
  data?: Record<string, unknown>;
}

const ASSET_PATCH_KEYS = [
  "role",
  "label",
  "thumb",
  "file",
  "mime",
  "bytes",
  "width",
  "height",
  "original",
  "key",
  "data",
] as const;
const FILE_RE = /^[\w.-]+$/;

/** Cover fallback order when nobody picked one. Models only count once they have a poster. */
const COVER_ORDER: AssetRole[] = ["photo", "product", "sprite", "cutout", "icon", "other", "model"];

/**
 * The Burrow core: an append-only event log plus projections (things, edges,
 * refs, search index). All writes go through `append`, which validates the
 * event against the current state and applies it in one transaction.
 */
export class Store {
  private now: () => string;
  readonly db: Db;
  /**
   * Who a write is attributed to when the caller doesn't say: the server points this at the
   * signed-in account of the current request (D-032). "you" is the pre-accounts actor.
   */
  currentActor: () => string = () => "you";
  /**
   * Called with every event once it's applied (inside the caller's transaction, if any): for
   * work that follows a write, like cutting out a new photo (D-048). Must not throw or write.
   */
  onAppend: ((e: BurrowEvent) => void) | null = null;

  constructor(db: Db, opts: StoreOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.seedKinds();
  }

  static open(path: string, extra: Migration[] = [], opts?: StoreOptions): Store {
    return new Store(openDb(path, extra), opts);
  }

  // ------------------------------------------------------------ write side

  append(body: EventBody, actor = this.currentActor(), undoOf: number | null = null): BurrowEvent {
    const applied = tx(this.db, () => {
      this.validate(body);
      const at = this.now();
      // Links are filed under their "from" thing so they show up in its history.
      const thingId =
        "id" in body ? body.id : "thingId" in body ? body.thingId : "fromId" in body ? body.fromId : null;
      const res = this.db
        .prepare("insert into events (at, actor, type, thing_id, body, undo_of) values (?, ?, ?, ?, ?, ?)")
        .run(at, actor, body.type, thingId, JSON.stringify(body), undoOf);
      const event: BurrowEvent = { seq: Number(res.lastInsertRowid), at, actor, body, undoOf };
      this.apply(event);
      return event;
    });
    try {
      this.onAppend?.(applied);
    } catch {
      // A listener's trouble isn't the write's.
    }
    return applied;
  }

  createThing(input: CreateThingInput, actor = this.currentActor()): ThingView {
    const name = input.name.trim();
    if (!name) throw new BurrowError("A thing needs a name");
    const kind = input.kind ?? "thing";
    const at = this.now();
    const data = clean(input.data ?? {});
    const meta: Record<string, FieldMeta> = {};
    const src = (k: string) => input.sources?.[k] ?? input.source ?? "you";
    for (const k of ["name", "kind", ...Object.keys(data)]) meta[k] = { source: src(k), at };
    if (input.parentId) meta.parent = { source: src("parent"), at };
    const seq = this.nextSeq();
    const id = formatId(seq);
    this.append(
      { type: "thing.created", id, seq, kind, name, data, meta, parentId: input.parentId ?? null },
      actor,
    );
    return this.mustGet(id);
  }

  change(
    id: ThingId,
    patch: ChangeInput,
    source: FieldSource = "you",
    actor = this.currentActor(),
  ): ThingView {
    const t = this.mustGetRaw(id);
    const changes: FieldChange[] = [];
    const add = (field: string, from: unknown, to: unknown) => {
      if (same(from, to)) return;
      const src = patch.sources?.[field.replace(/^data\./, "")] ?? source;
      changes.push({ field, from, to, source: src, fromMeta: t.meta[metaKey(field)] ?? null });
    };
    if (patch.name !== undefined) add("name", t.name, patch.name.trim());
    if (patch.kind !== undefined) add("kind", t.kind, patch.kind);
    for (const [k, v] of Object.entries(patch.data ?? {})) {
      add(`data.${k}`, t.data[k] ?? null, isEmpty(v) ? null : v);
    }
    if (changes.length) this.append({ type: "thing.changed", id, changes }, actor);
    return this.mustGet(id);
  }

  /**
   * Put a thing inside another (or nowhere). `position` is the spot inside it ("shelf 3"):
   * undefined keeps the current spot when staying put and clears it when moving elsewhere.
   * `roams` (only with `to: null`) means "no fixed place" instead of "not placed yet" (D-026).
   */
  move(
    id: ThingId,
    to: ThingId | null,
    actor = this.currentActor(),
    source?: FieldSource,
    position?: string | null,
    roams = false,
  ): ThingView {
    const t = this.mustGetRaw(id);
    const pos = position === undefined ? (t.parentId === to ? t.position : null) : position?.trim() || null;
    const spot = to ? pos : null;
    const roam = !to && roams;
    if (t.parentId !== to || t.position !== spot || t.roams !== roam)
      this.append(
        {
          type: "thing.moved",
          id,
          from: t.parentId,
          to,
          ...(to ? { source: source ?? (IMPORT_ACTORS.has(actor) ? "import" : "you") } : {}),
          ...(spot ? { position: spot } : {}),
          ...(t.position ? { fromPosition: t.position } : {}),
          ...(roam ? { roams: true } : {}),
          ...(t.roams ? { fromRoams: true } : {}),
        },
        actor,
      );
    return this.mustGet(id);
  }

  setStatus(id: ThingId, to: ThingStatus, note?: string, actor = this.currentActor()): ThingView {
    const t = this.mustGetRaw(id);
    if (t.status !== to)
      this.append({ type: "thing.status", id, from: t.status, to, ...(note ? { note } : {}) }, actor);
    return this.mustGet(id);
  }

  /** Mark guessed fields as checked by a person (they stop being violet). */
  confirm(id: ThingId, fields: string[], actor = this.currentActor()): ThingView {
    this.append({ type: "thing.confirmed", id, fields }, actor);
    return this.mustGet(id);
  }

  archive(id: ThingId, actor = this.currentActor()): ThingView {
    this.append({ type: "thing.archived", id }, actor);
    return this.mustGet(id);
  }

  link(
    thingId: ThingId,
    service: string,
    remoteId: string,
    data: Record<string, unknown> = {},
    actor = this.currentActor(),
  ): void {
    this.append({ type: "ref.linked", thingId, service, remoteId, data }, actor);
  }

  unlink(thingId: ThingId, service: string, remoteId: string, actor = this.currentActor()): void {
    this.append({ type: "ref.unlinked", thingId, service, remoteId }, actor);
  }

  /** Link two things with a relation type. A "one" relation replaces the previous link. */
  relate(
    type: string,
    fromId: ThingId,
    toId: ThingId,
    data: Record<string, unknown> = {},
    actor = this.currentActor(),
  ): void {
    tx(this.db, () => {
      const rt = this.relationType(type);
      if (rt?.cardinality === "one") {
        for (const e of this.edges({ type, fromId }))
          if (e.toId !== toId)
            this.append({ type: "edge.removed", edgeType: type, fromId, toId: e.toId }, actor);
      }
      if (rt?.symmetric && this.edges({ type, fromId: toId, toId: fromId }).length) return;
      this.append({ type: "edge.added", edgeType: type, fromId, toId, data }, actor);
    });
  }

  unrelate(type: string, fromId: ThingId, toId: ThingId, actor = this.currentActor()): void {
    const rt = this.relationType(type);
    // Symmetric links are stored once, in whichever direction they were made.
    if (
      rt?.symmetric &&
      !this.edges({ type, fromId, toId }).length &&
      this.edges({ type, fromId: toId, toId: fromId }).length
    )
      this.append({ type: "edge.removed", edgeType: type, fromId: toId, toId: fromId }, actor);
    else this.append({ type: "edge.removed", edgeType: type, fromId, toId }, actor);
  }

  defineKind(kind: Omit<Kind, "builtin">, actor = this.currentActor()): void {
    this.append({ type: "kind.defined", kind }, actor);
  }

  /** Remove a kind nothing uses any more (D-039). A removed seed kind isn't seeded again. */
  removeKind(id: string, actor = this.currentActor()): void {
    this.append({ type: "kind.removed", kindId: id }, actor);
  }

  defineRelation(relation: Omit<RelationType, "builtin">, actor = this.currentActor()): void {
    this.append({ type: "relation.defined", relation }, actor);
  }

  /** Find a tag (see `resolveTag`), or create one with that name. */
  ensureTag(
    name: string,
    actor = this.currentActor(),
    parentId: ThingId | null = null,
    source: FieldSource = actor === "ai" ? "ai" : IMPORT_ACTORS.has(actor) ? "import" : "you",
  ): ThingId {
    const clean = name.trim().replace(/\s+/g, " ");
    if (!clean) throw new BurrowError("A tag needs a name");
    const found = this.resolveTag(clean);
    if (found) return found;
    return this.createThing({ name: clean, kind: "tag", parentId, source }, actor).id;
  }

  findTag(name: string): ThingId | null {
    return this.resolveTag(name);
  }

  /**
   * A tag by ID ("B-0003"), name, path ("PCB › led" or "PCB/led", from the bottom up) or alias,
   * case-insensitive. Tags can share a name under different parents; then one in `prefer` (the
   * thing's current tags) wins, else the one with the fewest parents, else the oldest.
   */
  resolveTag(ref: string, prefer: ReadonlySet<ThingId> = new Set()): ThingId | null {
    const r = ref.trim();
    const rows = this.db
      .prepare(
        `select id, seq, name, data from things where archived_at is null and kind in (${this.kindAndDescendantsSql("tag")})`,
      )
      .all() as { id: string; seq: number; name: string; data: string }[];
    if (/^B-\d{4,}$/.test(r)) {
      const hit = rows.find((x) => x.id === r);
      if (hit) return hit.id;
    }
    const n = r.toLowerCase();
    const lc = (xs: string[]) => xs.map((x) => x.toLowerCase());
    const ancestors = (id: string) => lc(this.path(id).map((p) => p.name));
    const pick = (hits: typeof rows) => {
      if (hits.length <= 1) return hits[0]?.id ?? null;
      const mine = hits.filter((x) => prefer.has(x.id));
      const pool = mine.length ? mine : hits;
      return pool
        .map((x) => ({ x, depth: this.path(x.id).length }))
        .toSorted((a, b) => a.depth - b.depth || Number(a.x.seq) - Number(b.x.seq))[0]!.x.id;
    };
    const byName = rows.filter((x) => x.name.toLowerCase() === n);
    if (byName.length) return pick(byName);
    const parts = lc(r.split(/\s*(?:›|\/)\s*/).filter(Boolean));
    if (parts.length > 1) {
      const last = parts.at(-1)!;
      const up = parts.slice(0, -1);
      const byPath = rows.filter(
        (x) =>
          x.name.toLowerCase() === last && ancestors(x.id).slice(-up.length).join("\0") === up.join("\0"),
      );
      if (byPath.length) return pick(byPath);
    }
    return pick(
      rows.filter((x) => lc((parse(x.data, {}) as { aliases?: string[] }).aliases ?? []).includes(n)),
    );
  }

  /**
   * Make a thing's tags exactly these (tag IDs, names or paths; see `resolveTag`). Unknown names
   * become new tags. A name shared by several tags keeps the one the thing already has.
   */
  setTags(id: ThingId, tags: string[], source: FieldSource = "you", actor = this.currentActor()): ThingView {
    return tx(this.db, () => {
      const t = this.mustGetRaw(id);
      const have = this.edges({ type: "tagged", fromId: t.id });
      const current = new Set(have.map((e) => e.toId));
      const want = new Set(
        tags
          .filter((n) => n.trim())
          .map((n) => this.resolveTag(n, current) ?? this.ensureTag(n, actor, null, source)),
      );
      for (const e of have) if (!want.has(e.toId)) this.unrelate("tagged", t.id, e.toId, actor);
      for (const tagId of want)
        if (!have.some((e) => e.toId === tagId)) this.relate("tagged", t.id, tagId, { source }, actor);
      return this.mustGet(t.id);
    });
  }

  /**
   * Merge tags into one: things tagged with any of `fromIds` get `intoId` instead, the old names
   * (and their aliases) become its aliases so typing them still finds it, nested tags move under
   * it, and the old tags are archived. Returns the events appended (undo them newest first).
   */
  mergeTags(fromIds: ThingId[], intoId: ThingId, actor = this.currentActor()): BurrowEvent[] {
    return tx(this.db, () => {
      const before = this.lastSeq();
      const into = this.mustGetRaw(intoId);
      const isTag = (t: Thing) => this.kindIs(t.kind, "tag") && !t.archivedAt;
      if (!isTag(into)) throw new BurrowError(`${intoId} is not a tag`);
      const from = [...new Set(fromIds)].filter((id) => id !== into.id).map((id) => this.mustGetRaw(id));
      for (const t of from) if (!isTag(t)) throw new BurrowError(`${t.id} is not a tag`);
      const aliases = [...((into.data.aliases as string[] | undefined) ?? [])];
      for (const t of from) {
        // Merging a parent into its own child: lift the child out first, or nesting would loop.
        if (this.path(into.id).some((p) => p.id === t.id)) this.move(into.id, t.parentId, actor);
        for (const e of this.edges({ type: "tagged", toId: t.id })) {
          if (!this.edges({ type: "tagged", fromId: e.fromId, toId: into.id }).length)
            this.relate("tagged", e.fromId, into.id, e.data, actor);
          this.unrelate("tagged", e.fromId, t.id, actor);
        }
        const kids = this.db
          .prepare("select id from things where parent_id = ? and archived_at is null")
          .all(t.id) as { id: string }[];
        for (const k of kids) if (k.id !== into.id) this.move(k.id, into.id, actor);
        aliases.push(t.name, ...((t.data.aliases as string[] | undefined) ?? []));
        this.archive(t.id, actor);
      }
      const seen = new Set([into.name.toLowerCase()]);
      const clean = aliases.filter((a) => {
        const k = a.trim().toLowerCase();
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const had = (into.data.aliases as string[] | undefined) ?? [];
      if (JSON.stringify(clean) !== JSON.stringify(had))
        this.change(into.id, { data: { aliases: clean } }, "you", actor);
      return this.events({ after: before, limit: 100_000, includeUndos: true });
    });
  }

  // ------------------------------------------------------------ stock: split and combine (D-036)

  /**
   * Take `count` out of a thing that has several ("3 chairs" → 2 stay, 1 goes) as a new thing
   * with the same name, kind, fields, tags, links, papers and pictures, linked `split_from` the
   * original. `to` puts it somewhere else (omitted: right next to the original). Returns the new
   * thing and the events appended (undo them newest first).
   */
  split(
    id: ThingId,
    count: number,
    opts: { to?: ThingId | null; position?: string | null; roams?: boolean } = {},
    actor = this.currentActor(),
  ): { thing: ThingView; events: BurrowEvent[] } {
    return tx(this.db, () => {
      const before = this.lastSeq();
      const t = this.mustGetRaw(id);
      this.mustBeStock(t);
      const have = quantityOf(t);
      if (!Number.isInteger(count) || count < 1 || count >= have)
        throw new BurrowError(
          have > 1 ? `Split between 1 and ${have - 1} of ${have}` : `${t.name} is just one; nothing to split`,
        );
      const left = have - count;
      this.change(t.id, { data: { quantity: left > 1 ? left : null } }, "you", actor);

      const stays = opts.to === undefined;
      const data = { ...t.data, quantity: count > 1 ? count : null };
      const sources: Record<string, FieldSource> = {};
      for (const k of ["name", "kind", ...Object.keys(t.data)]) {
        const s = t.meta[k]?.source;
        if (s) sources[k] = s;
      }
      sources.quantity = "you";
      sources.parent = stays ? (t.meta.parent?.source ?? "you") : "you";
      const made = this.createThing(
        { name: t.name, kind: t.kind, data, parentId: stays ? t.parentId : (opts.to ?? null), sources },
        actor,
      );
      if (stays ? t.position || t.roams : opts.position || opts.roams)
        this.move(
          made.id,
          made.parentId,
          actor,
          undefined,
          stays ? t.position : (opts.position ?? null),
          stays ? t.roams : (opts.roams ?? false),
        );
      const confirmed = Object.keys(t.meta).filter((k) => t.meta[k]?.confirmed && k in data);
      if (confirmed.length) this.confirm(made.id, confirmed, actor);
      if (t.status !== "ok" && stays) this.setStatus(made.id, t.status, undefined, actor);

      // Links: everything it points at (tags, papers, owners, "part of"…), and symmetric links
      // stored the other way round. Links pointing at it (its accessories) stay with the original.
      for (const e of this.edges({ fromId: t.id })) {
        if (e.type === "split_from" || e.type === "merged_into") continue;
        this.relate(e.type, made.id, e.toId, e.data, actor);
      }
      for (const e of this.edges({ toId: t.id }))
        if (this.relationType(e.type)?.symmetric) this.relate(e.type, made.id, e.fromId, e.data, actor);

      // Pictures: the same files (content-addressed), new asset rows; the chosen cover too.
      const chosen = this.coverId(t.id);
      for (const a of this.assets(t.id)) {
        if (a.role === "label") continue; // It prints the other one's ID (D-049).
        const copy = this.addAsset(made.id, copyOfAsset(a), actor);
        if (a.id === chosen) this.setCover(made.id, copy.id, actor);
      }

      this.relate("split_from", made.id, t.id, {}, actor);
      return {
        thing: this.mustGet(made.id),
        events: this.events({ after: before, limit: 100_000, includeUndos: true }),
      };
    });
  }

  /**
   * Make another one of a thing (D-038): a second box printed from the same model. The copy gets
   * the kind, fields (except the count), tags, links and pictures, the next free number in the
   * name ("Box" → "Box 2", "Box 3" → "Box 4"), and is linked `copied_from` the original. It starts
   * empty: nothing inside is copied. It goes into the same place (no spot), or `to`.
   * Returns the new thing and the events appended (undo them newest first).
   */
  duplicate(
    id: ThingId,
    opts: { name?: string; to?: ThingId | null } = {},
    actor = this.currentActor(),
  ): { thing: ThingView; events: BurrowEvent[] } {
    return tx(this.db, () => {
      const before = this.lastSeq();
      const t = this.mustGetRaw(id);
      const kind = this.kind(t.kind);
      if (t.archivedAt) throw new BurrowError(`${t.name} is archived`);
      if (!kind?.physical || this.kindIs(t.kind, "tag"))
        throw new BurrowError(`${t.name} isn't something you can have another of`);

      const data = { ...t.data, quantity: null };
      const sources: Record<string, FieldSource> = {};
      for (const k of ["kind", ...Object.keys(t.data)]) {
        const s = t.meta[k]?.source;
        if (s) sources[k] = s;
      }
      sources.parent = "you";
      const stays = opts.to === undefined;
      const made = this.createThing(
        {
          name: opts.name?.trim() || this.nextName(t.name, t.kind),
          kind: t.kind,
          data,
          parentId: stays ? t.parentId : (opts.to ?? null),
          sources,
        },
        actor,
      );
      if (stays && t.roams) this.move(made.id, made.parentId, actor, undefined, null, true);
      const confirmed = Object.keys(t.meta).filter(
        (k) => t.meta[k]?.confirmed && k !== "quantity" && (k === "kind" || k in t.data),
      );
      if (confirmed.length) this.confirm(made.id, confirmed, actor);

      // Links it points at (tags, papers, owners, "part of"…) and symmetric ones; not where it
      // came from, what it replaces or what it's known not to be.
      const skip = new Set(["split_from", "merged_into", "copied_from", "not_same", "replaces"]);
      for (const e of this.edges({ fromId: t.id }))
        if (!skip.has(e.type)) this.relate(e.type, made.id, e.toId, e.data, actor);
      for (const e of this.edges({ toId: t.id }))
        if (!skip.has(e.type) && this.relationType(e.type)?.symmetric)
          this.relate(e.type, made.id, e.fromId, e.data, actor);

      const chosen = this.coverId(t.id);
      for (const a of this.assets(t.id)) {
        if (a.role === "label") continue; // It prints the other one's ID (D-049).
        const copy = this.addAsset(made.id, copyOfAsset(a), actor);
        if (a.id === chosen) this.setCover(made.id, copy.id, actor);
      }

      this.relate("copied_from", made.id, t.id, {}, actor);
      return {
        thing: this.mustGet(made.id),
        events: this.events({ after: before, limit: 100_000, includeUndos: true }),
      };
    });
  }

  /** "Box" → "Box 2", "Box 3" → "Box 4": one past the highest number live things of the kind use. */
  private nextName(name: string, kind: string): string {
    const m = /^(.*?)\s*(\d+)$/.exec(name.trim());
    const base = (m ? m[1]! : name).trim();
    const lower = base.toLowerCase();
    const rows = this.db
      .prepare("select name from things where kind = ? and archived_at is null")
      .all(kind) as { name: string }[];
    let top = m ? Number(m[2]) : 1;
    for (const r of rows) {
      const rm = /^(.*?)\s*(\d+)$/.exec(r.name.trim());
      if (rm && rm[1]!.trim().toLowerCase() === lower) top = Math.max(top, Number(rm[2]));
    }
    return base ? `${base} ${top + 1}` : String(top + 1);
  }

  /**
   * Put stock back together: `fromIds` are added to `intoId`'s quantity and archived, linked
   * `merged_into` it. Fields it lacks, links, papers, pictures and things inside them move over.
   * With `count` (one `from` only), just that many move over and both stay ("give 1 of 3 back").
   * Returns the events appended (undo them newest first).
   */
  combine(
    fromIds: ThingId[],
    intoId: ThingId,
    opts: { count?: number } = {},
    actor = this.currentActor(),
  ): BurrowEvent[] {
    return tx(this.db, () => {
      const before = this.lastSeq();
      const into = this.mustGetRaw(intoId);
      this.mustBeStock(into);
      const from = [...new Set(fromIds)].map((id) => this.mustGetRaw(id)).filter((t) => t.id !== into.id);
      if (!from.length) throw new BurrowError("Nothing to combine");
      for (const t of from) {
        this.mustBeStock(t);
        if (t.kind !== into.kind)
          throw new BurrowError(
            `${t.name} is a ${t.kind} and ${into.name} a ${into.kind}: not the same stock`,
          );
      }
      let total = quantityOf(into);
      if (opts.count !== undefined) {
        const [one] = from;
        if (from.length !== 1 || !one) throw new BurrowError("A count works with one thing at a time");
        const have = quantityOf(one);
        if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > have)
          throw new BurrowError(`Move between 1 and ${have}`);
        if (opts.count < have) {
          const left = have - opts.count;
          this.change(one.id, { data: { quantity: left > 1 ? left : null } }, "you", actor);
          this.change(into.id, { data: { quantity: total + opts.count } }, "you", actor);
          return this.events({ after: before, limit: 100_000, includeUndos: true });
        }
      }

      for (const t of from) {
        total += quantityOf(t);
        // Fields it has and the kept one doesn't (the kept one's name and values win).
        const cur = this.mustGetRaw(into.id);
        const fill: Record<string, unknown> = {};
        const sources: Record<string, FieldSource> = {};
        for (const [k, v] of Object.entries(t.data)) {
          if (k === "quantity" || isEmpty(v) || !isEmpty(cur.data[k])) continue;
          fill[k] = v;
          sources[k] = t.meta[k]?.source ?? "you";
        }
        if (Object.keys(fill).length) this.change(into.id, { data: fill, sources }, "you", actor);

        for (const e of this.edges({ fromId: t.id })) {
          if (e.type === "split_from" || e.type === "merged_into" || e.toId === into.id) continue;
          const rt = this.relationType(e.type);
          if (rt?.cardinality === "one" && this.edges({ type: e.type, fromId: into.id }).length) continue;
          this.relate(e.type, into.id, e.toId, e.data, actor);
        }
        for (const e of this.edges({ toId: t.id })) {
          if (e.type === "split_from" || e.type === "merged_into" || e.fromId === into.id) continue;
          if (this.relationType(e.type)?.symmetric) this.relate(e.type, into.id, e.fromId, e.data, actor);
          else {
            // Its accessories, parts… now belong to the kept one.
            this.relate(e.type, e.fromId, into.id, e.data, actor);
            this.unrelate(e.type, e.fromId, t.id, actor);
          }
        }
        const files = new Set(this.assets(into.id).map((a) => a.file));
        for (const a of this.assets(t.id))
          if (!files.has(a.file) && a.role !== "label") this.addAsset(into.id, copyOfAsset(a), actor);
        const kids = this.db
          .prepare("select id, position from things where parent_id = ? and archived_at is null")
          .all(t.id) as { id: string; position: string | null }[];
        for (const k of kids) this.move(k.id, into.id, actor, undefined, k.position);

        this.relate("merged_into", t.id, into.id, {}, actor);
        this.archive(t.id, actor);
      }
      this.change(into.id, { data: { quantity: total > 1 ? total : null } }, "you", actor);
      return this.events({ after: before, limit: 100_000, includeUndos: true });
    });
  }

  /**
   * The other live things of the same stock: everything connected by `split_from` /
   * `merged_into`, also through ones already put back together. Nearest first.
   */
  stockFamily(id: ThingId): ThingView[] {
    const start = this.mustGetRaw(id).id;
    const seen = new Set([start]);
    const queue = [start];
    const found: ThingId[] = [];
    while (queue.length) {
      const cur = queue.shift()!;
      const next = this.db
        .prepare(
          `select to_id id from edges where from_id = ? and type in ('split_from', 'merged_into')
           union select from_id id from edges where to_id = ? and type in ('split_from', 'merged_into')`,
        )
        .all(cur, cur) as { id: string }[];
      for (const { id: n } of next) {
        if (seen.has(n)) continue;
        seen.add(n);
        queue.push(n);
        const t = this.getRaw(n);
        if (t && !t.archivedAt) found.push(n);
      }
    }
    return found.map((n) => this.mustGet(n));
  }

  private mustBeStock(t: Thing) {
    const kind = this.kind(t.kind);
    if (t.archivedAt) throw new BurrowError(`${t.name} is archived`);
    if (!kind?.physical || kind.isPlace || this.kindIs(t.kind, "tag"))
      throw new BurrowError(`${t.name} isn't something you keep a count of`);
  }

  private lastSeq(): number {
    const r = this.db.prepare("select max(seq) seq from events").get() as { seq: number | null };
    return Number(r.seq ?? 0);
  }

  /**
   * Toggle an event: undo it, or, if it is already undone, undo the undo
   * (i.e. redo). Always appends; history is never rewritten.
   */
  toggleUndo(seq: number, actor = this.currentActor()): BurrowEvent {
    return tx(this.db, () => {
      const e = this.event(seq);
      if (!e) throw new BurrowError(`No event #${seq}`, 404);
      if (!UNDOABLE.has(e.body.type)) throw new BurrowError(`${e.body.type} can't be undone`);
      const active = this.activeUndoOf(seq);
      if (active) return this.toggleUndo(active.seq, actor);
      return this.append(this.inverse(e.body), actor, seq);
    });
  }

  // ------------------------------------------------------------ assets (D-015)

  addAsset(thingId: ThingId, input: AddAssetInput, actor = this.currentActor()): Asset {
    this.mustGetRaw(thingId);
    const r = this.db.prepare("select value from kv where key = 'next_asset'").get() as Row | undefined;
    const id = `A-${String(r ? Number(r.value) : 1).padStart(4, "0")}`;
    const asset = {
      id,
      thingId,
      role: input.role,
      file: input.file,
      mime: input.mime,
      bytes: input.bytes,
      ...(input.width ? { width: input.width } : {}),
      ...(input.height ? { height: input.height } : {}),
      ...(input.thumb ? { thumb: input.thumb } : {}),
      ...(input.original ? { original: input.original } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      source: input.source ?? "you",
      data: input.data ?? {},
    };
    this.append({ type: "asset.added", thingId, asset }, actor);
    return this.mustGetAsset(id);
  }

  changeAsset(assetId: string, patch: AssetPatch, actor = this.currentActor()): Asset {
    const a = this.mustGetAsset(assetId);
    const from: AssetPatch = {};
    const to: AssetPatch = {};
    for (const k of ASSET_PATCH_KEYS) {
      if (!(k in patch)) continue;
      const v = patch[k];
      const next = v === "" ? null : (v ?? null);
      const prev = a[k] ?? null;
      if (same(prev, next)) continue;
      (from as Record<string, unknown>)[k] = prev;
      (to as Record<string, unknown>)[k] = next;
    }
    if (Object.keys(to).length)
      this.append({ type: "asset.changed", thingId: a.thingId, assetId, from, to }, actor);
    return this.mustGetAsset(assetId);
  }

  /** Soft removal (undoable). The file stays on disk. */
  removeAsset(assetId: string, actor = this.currentActor()): void {
    const a = this.mustGetAsset(assetId);
    if (a.removedAt) return;
    this.append({ type: "asset.removed", thingId: a.thingId, assetId }, actor);
  }

  /** Pick the asset the UI shows for a thing; null goes back to automatic. */
  setCover(thingId: ThingId, assetId: string | null, actor = this.currentActor()): ThingView {
    const t = this.mustGetRaw(thingId);
    const from = this.coverId(t.id);
    if (from !== assetId) this.append({ type: "asset.cover", thingId: t.id, from, to: assetId }, actor);
    return this.mustGet(t.id);
  }

  asset(id: string): Asset | null {
    const r = this.db.prepare("select * from assets where id = ?").get(id) as Row | undefined;
    return r ? toAsset(r) : null;
  }

  mustGetAsset(id: string): Asset {
    const a = this.asset(id);
    if (!a) throw new BurrowError(`No asset ${id}`, 404);
    return a;
  }

  /** The asset a system filed under `key` for this thing (removed ones included). */
  assetByKey(thingId: ThingId, key: string): Asset | null {
    const r = this.db.prepare("select * from assets where thing_id = ? and key = ?").get(thingId, key) as
      | Row
      | undefined;
    return r ? toAsset(r) : null;
  }

  /** A thing's assets, oldest first. Removed ones only with `removed`. */
  assets(thingId: ThingId, opts: { removed?: boolean; role?: AssetRole } = {}): Asset[] {
    const where = ["thing_id = ?"];
    const args: string[] = [thingId];
    if (!opts.removed) where.push("removed_at is null");
    if (opts.role) {
      where.push("role = ?");
      args.push(opts.role);
    }
    return (
      this.db.prepare(`select * from assets where ${where.join(" and ")} order by seq`).all(...args) as Row[]
    ).map(toAsset);
  }

  /** The explicitly chosen cover, if any (and still there). */
  coverId(thingId: ThingId): string | null {
    const r = this.db
      .prepare(
        `select a.id from things t join assets a on a.id = t.cover_id and a.removed_at is null where t.id = ?`,
      )
      .get(thingId) as Row | undefined;
    return r ? String(r.id) : null;
  }

  /** What the UI shows: the chosen cover, else the first asset by COVER_ORDER that can be drawn. */
  cover(thingId: ThingId): AssetRef | null {
    const pick = this.coverAsset(thingId);
    return pick ? assetRef(pick) : null;
  }

  /** The asset behind `cover()`. */
  coverAsset(thingId: ThingId): Asset | null {
    // A label is a picture of the sticker, not of the thing (D-049).
    const all = this.assets(thingId).filter((a) => a.role !== "label" && assetRef(a).imageUrl);
    const chosen = this.coverId(thingId);
    return (
      all.find((a) => a.id === chosen) ??
      all.toSorted((a, b) => COVER_ORDER.indexOf(a.role) - COVER_ORDER.indexOf(b.role))[0] ??
      null
    );
  }

  // ------------------------------------------------------------ read side

  get(id: ThingId): ThingView | null {
    const t = this.getRaw(id);
    return t ? this.view(t) : null;
  }

  mustGet(id: ThingId): ThingView {
    const t = this.get(id);
    if (!t) throw new BurrowError(`No thing ${id}`, 404);
    return t;
  }

  getRaw(id: ThingId): Thing | null {
    const seq = parseId(id);
    const row = (
      seq !== null
        ? this.db.prepare("select * from things where seq = ?").get(seq)
        : this.db.prepare("select * from things where id = ?").get(id)
    ) as Row | undefined;
    return row ? toThing(row) : null;
  }

  list(
    opts: {
      kind?: string;
      parentId?: ThingId | null;
      places?: boolean;
      /** Only things with no fixed place (D-026). */
      roams?: boolean;
      /** Only physical, non-place things (no tags, documents, rooms). */
      physical?: boolean;
      archived?: boolean;
      limit?: number;
      offset?: number;
      order?: "recent" | "name";
    } = {},
  ): ThingView[] {
    const where: string[] = [];
    const args: (string | number | null)[] = [];
    if (!opts.archived) where.push("archived_at is null");
    if (opts.kind) {
      where.push("kind = ?");
      args.push(opts.kind);
    }
    if (opts.parentId !== undefined) {
      if (opts.parentId === null) where.push("parent_id is null");
      else {
        where.push("parent_id = ?");
        args.push(opts.parentId);
      }
    }
    if (opts.roams !== undefined) where.push(`roams = ${opts.roams ? 1 : 0}`);
    if (opts.physical) where.push("kind in (select id from kinds where physical = 1 and is_place = 0)");
    if (opts.places !== undefined)
      where.push(`kind ${opts.places ? "" : "not "}in (select id from kinds where is_place = 1)`);
    const order = opts.order === "name" ? "name collate nocase" : "seq desc";
    const sql = `select * from things ${where.length ? "where " + where.join(" and ") : ""}
      order by ${order} limit ? offset ?`;
    args.push(opts.limit ?? 100, opts.offset ?? 0);
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.view(toThing(r)));
  }

  /** Every place with its full path, for pickers. Sorted by path. */
  places(): { id: ThingId; name: string; kind: string; path: string; depth: number }[] {
    const rows = this.db
      .prepare(
        `select t.id, t.name, t.kind from things t join kinds k on k.id = t.kind
         where k.is_place = 1 and t.archived_at is null`,
      )
      .all() as { id: string; name: string; kind: string }[];
    return rows
      .map((r) => {
        const path = this.path(r.id);
        return {
          ...r,
          path: [...path.map((p) => p.name), r.name].join(" › "),
          depth: path.length,
        };
      })
      .toSorted((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Every place with item counts (direct and nested), for the Places tree.
   * Sorted by spot then name, numbers in order ("shelf 2" before "shelf 10").
   */
  placeTree(): { places: PlaceNode[]; unplaced: number; roaming: number } {
    const kinds = new Map(this.kinds().map((k) => [k.id, k]));
    const rows = this.db
      .prepare(
        "select id, name, kind, parent_id, position, roams, status from things where archived_at is null",
      )
      .all() as {
      id: string;
      name: string;
      kind: string;
      parent_id: string | null;
      position: string | null;
      roams: number;
      status: ThingStatus;
    }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const nodes = new Map<string, PlaceNode>();
    for (const r of rows)
      if (kinds.get(r.kind)?.isPlace)
        nodes.set(r.id, {
          id: r.id,
          name: r.name,
          kind: r.kind,
          parentId: r.parent_id,
          position: r.position,
          cover: this.cover(r.id),
          items: 0,
          total: 0,
          status: r.status,
        });
    let unplaced = 0;
    let roaming = 0;
    for (const r of rows) {
      const k = kinds.get(r.kind);
      // A box or a shelf with no parent is a gap like any loose thing; rooms are the top.
      if (k?.isPlace && !r.parent_id && !this.kindIs(r.kind, "room")) unplaced++;
      if (!k || k.isPlace || !k.physical) continue;
      if (!r.parent_id) {
        if (r.roams) roaming++;
        else unplaced++;
        continue;
      }
      const direct = nodes.get(r.parent_id);
      if (direct) direct.items++;
      for (let p: string | null = r.parent_id, n = 0; p && n < 64; p = byId.get(p)?.parent_id ?? null, n++) {
        const node = nodes.get(p);
        if (node) node.total++;
      }
    }
    const cmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const places = [...nodes.values()].toSorted(
      (a, b) => cmp.compare(a.position ?? "", b.position ?? "") || cmp.compare(a.name, b.name),
    );
    return { places, unplaced, roaming };
  }

  /** Spots already used inside a place, for suggestions ("shelf 1", "shelf 2"…). */
  positionsIn(parentId: ThingId): string[] {
    return (
      this.db
        .prepare(
          "select distinct position from things where parent_id = ? and position is not null and archived_at is null",
        )
        .all(parentId) as { position: string }[]
    )
      .map((r) => r.position)
      .toSorted(new Intl.Collator(undefined, { numeric: true }).compare);
  }

  path(id: ThingId): PathSegment[] {
    const rows = this.db
      .prepare(
        `with recursive up(id, parent_id, name, kind, position, depth) as (
           select id, parent_id, name, kind, position, 0 from things where id = ?
           union all
           select t.id, t.parent_id, t.name, t.kind, t.position, up.depth + 1
           from things t join up on t.id = up.parent_id where up.depth < 64
         ) select id, name, kind, position from up where depth > 0 order by depth desc`,
      )
      .all(id) as unknown as PathSegment[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      ...(r.position ? { position: r.position } : {}),
    }));
  }

  /** Prefix search; `any` = match any word (for fuzzy "related" guesses). */
  search(q: string, limit = 20, opts: { any?: boolean } = {}): SearchHit[] {
    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    const direct = parseId(q);
    if (direct !== null) {
      const t = this.get(formatId(direct));
      if (t && !t.archivedAt) {
        hits.push({ thing: t, score: 1000 });
        seen.add(t.id);
      }
    }
    const match = ftsQuery(q, opts.any);
    if (!match) return hits;
    const rows = this.db
      .prepare(
        `select f.id, bm25(things_fts, 0, 10, 2, 1) as rank from things_fts f
         join things t on t.id = f.id
         where things_fts match ? and t.archived_at is null
         order by rank limit ?`,
      )
      .all(match, limit) as { id: string; rank: number }[];
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      const t = this.get(r.id);
      if (t) hits.push({ thing: t, score: -r.rank });
    }
    return hits;
  }

  kinds(): Kind[] {
    return (this.db.prepare("select * from kinds order by builtin desc, name").all() as Row[]).map(toKind);
  }

  kind(id: string): Kind | null {
    const r = this.db.prepare("select * from kinds where id = ?").get(id) as Row | undefined;
    return r ? toKind(r) : null;
  }

  /** The kind and its ancestors, nearest first. */
  kindChain(id: string): Kind[] {
    const out: Kind[] = [];
    for (let k = this.kind(id); k && out.length < 16; k = k.parent ? this.kind(k.parent) : null) {
      if (out.some((x) => x.id === k!.id)) break;
      out.push(k);
    }
    return out;
  }

  /** True if `kind` is `ancestor` or extends it. */
  kindIs(kind: string, ancestor: string): boolean {
    return this.kindChain(kind).some((k) => k.id === ancestor);
  }

  /** Effective fields: inherited first, a child's field overrides a parent's with the same key. */
  fieldsOf(kindId: string): KindField[] {
    const byKey = new Map<string, KindField>();
    for (const k of this.kindChain(kindId).toReversed()) for (const f of k.fields) byKey.set(f.key, f);
    return [...byKey.values()];
  }

  private kindAndDescendantsSql(id: string): string {
    const ids = this.kinds()
      .filter((k) => this.kindIs(k.id, id))
      .map((k) => `'${k.id.replace(/'/g, "''")}'`);
    return ids.length ? ids.join(",") : "''";
  }

  relationTypes(): RelationType[] {
    return (this.db.prepare("select * from relation_types order by builtin desc, name").all() as Row[]).map(
      toRelation,
    );
  }

  relationType(id: string): RelationType | null {
    const r = this.db.prepare("select * from relation_types where id = ?").get(id) as Row | undefined;
    return r ? toRelation(r) : null;
  }

  /** All typed links of a thing, both directions, labelled from its side. */
  relations(id: ThingId): RelationView[] {
    const rows = this.db
      .prepare(
        `select e.*, 'out' dir, t.id oid, t.name oname, t.kind okind from edges e join things t on t.id = e.to_id where e.from_id = ?
         union all
         select e.*, 'in' dir, t.id oid, t.name oname, t.kind okind from edges e join things t on t.id = e.from_id where e.to_id = ?
         order by 1`,
      )
      .all(id, id) as Row[];
    return rows.map((r) => {
      const rt = this.relationType(String(r.type));
      const dir = r.dir as "out" | "in";
      return {
        edgeId: Number(r.id),
        type: String(r.type),
        direction: dir,
        label: rt ? (dir === "out" || rt.symmetric ? rt.name : rt.inverse) : String(r.type),
        other: { id: String(r.oid), name: String(r.oname), kind: String(r.okind) },
        data: parse(r.data, {}),
      };
    });
  }

  tagsOf(id: ThingId): TagRef[] {
    const rows = this.db
      .prepare(
        `select t.id, t.name, e.data from edges e join things t on t.id = e.to_id
         where e.type = 'tagged' and e.from_id = ? and t.archived_at is null order by t.name collate nocase`,
      )
      .all(id) as { id: string; name: string; data: string }[];
    return rows.map((r) => {
      const src = (parse(r.data, {}) as { source?: FieldSource }).source;
      return {
        id: r.id,
        name: r.name,
        path: this.path(r.id).map((p) => p.name),
        ...(src ? { source: src } : {}),
      };
    });
  }

  /** Things tagged with `tagId` or any tag nested under it. */
  taggedWith(tagId: ThingId, limit = 500): ThingView[] {
    const rows = this.db
      .prepare(
        `with recursive sub(id) as (select ? union all select t.id from things t join sub on t.parent_id = sub.id)
         select distinct th.* from edges e join things th on th.id = e.from_id
         where e.type = 'tagged' and e.to_id in (select id from sub) and th.archived_at is null
         order by th.name collate nocase limit ?`,
      )
      .all(tagId, limit) as Row[];
    return rows.map((r) => this.view(toThing(r)));
  }

  refsOf(thingId: ThingId): ExternalRef[] {
    return (this.db.prepare("select * from external_refs where thing_id = ?").all(thingId) as Row[]).map(
      toRef,
    );
  }

  findRef(service: string, remoteId: string): ExternalRef | null {
    const r = this.db
      .prepare("select * from external_refs where service = ? and remote_id = ?")
      .get(service, remoteId) as Row | undefined;
    return r ? toRef(r) : null;
  }

  refsByService(service: string): ExternalRef[] {
    return (this.db.prepare("select * from external_refs where service = ?").all(service) as Row[]).map(
      toRef,
    );
  }

  edges(opts: { type?: string; fromId?: string; toId?: string }): Edge[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.type) {
      where.push("type = ?");
      args.push(opts.type);
    }
    if (opts.fromId) {
      where.push("from_id = ?");
      args.push(opts.fromId);
    }
    if (opts.toId) {
      where.push("to_id = ?");
      args.push(opts.toId);
    }
    return (
      this.db
        .prepare(`select * from edges ${where.length ? "where " + where.join(" and ") : ""} order by id`)
        .all(...args) as Row[]
    ).map((r) => ({
      id: Number(r.id),
      type: String(r.type),
      fromId: String(r.from_id),
      toId: String(r.to_id),
      data: parse(r.data, {}),
      createdAt: String(r.created_at),
    }));
  }

  event(seq: number): BurrowEvent | null {
    const r = this.db.prepare("select * from events where seq = ?").get(seq) as Row | undefined;
    return r ? toEvent(r) : null;
  }

  events(
    opts: {
      thingId?: ThingId;
      types?: string[];
      limit?: number;
      includeUndos?: boolean;
      /** Only events after this seq, oldest first (a sync cursor). */
      after?: number;
      actor?: string;
    } = {},
  ): BurrowEvent[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.after !== undefined) {
      where.push("seq > ?");
      args.push(opts.after);
    }
    if (opts.actor) {
      where.push("actor = ?");
      args.push(opts.actor);
    }
    if (opts.thingId) {
      where.push("thing_id = ?");
      args.push(opts.thingId);
    }
    if (opts.types?.length) {
      where.push(`type in (${opts.types.map(() => "?").join(",")})`);
      args.push(...opts.types);
    }
    if (!opts.includeUndos) where.push("undo_of is null");
    args.push(opts.limit ?? 50);
    const rows = this.db
      .prepare(
        `select * from events ${where.length ? "where " + where.join(" and ") : ""}
         order by seq ${opts.after !== undefined ? "asc" : "desc"} limit ?`,
      )
      .all(...args) as Row[];
    const undone = this.undoneSet();
    return rows.map((r) => ({ ...toEvent(r), undone: undone.has(Number(r.seq)) }));
  }

  /** Things missing details worth having. Common-tier things are skipped; places only lack a place. */
  needsDetails(limit = 200): ThingView[] {
    const out: ThingView[] = [];
    const rows = this.db
      .prepare(
        `select t.* from things t join kinds k on k.id = t.kind
         where t.archived_at is null and (k.physical = 1 or k.is_place = 1) order by t.seq desc`,
      )
      .all() as Row[];
    for (const r of rows) {
      const v = this.view(toThing(r));
      if (v.gaps.length) out.push(v);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Thing of the day (D-028): up to three picks for `day` (YYYY-MM-DD), one per reason, the same
   * all day and different tomorrow. Physical things only, never places, tags or papers.
   */
  thingsOfTheDay(day: string, checkAfterDays = 30): DailyPick[] {
    const rows = this.db
      .prepare(
        `select t.* from things t join kinds k on k.id = t.kind
         where t.archived_at is null and k.is_place = 0 and k.physical = 1`,
      )
      .all() as Row[];
    const things = rows.map(toThing).filter((t) => t.status !== "missing");
    if (!things.length) return [];
    const rank = (id: string) => hash(`${day}:${id}`);
    const pickOne = <T extends { id: string }>(xs: T[]) =>
      xs.length ? xs.reduce((a, b) => (rank(a.id) <= rank(b.id) ? a : b)) : null;

    // Last time a person saw it: a move, a status change or a confirmed place.
    const seen = new Map(
      (
        this.db
          .prepare(
            `select thing_id, max(at) at from events where undo_of is null and (
               type in ('thing.created', 'thing.moved', 'thing.status')
               or (type = 'thing.confirmed' and body like '%"parent"%'))
             group by thing_id`,
          )
          .all() as { thing_id: string; at: string }[]
      ).map((r) => [r.thing_id, r.at]),
    );
    const cutoff = Date.parse(`${day}T00:00:00Z`) - checkAfterDays * 86_400_000;
    const stale = things.filter((t) => t.parentId && Date.parse(seen.get(t.id) ?? t.createdAt) < cutoff);
    const withPhoto = new Set(
      (
        this.db
          .prepare("select distinct thing_id from assets where role = 'photo' and removed_at is null")
          .all() as { thing_id: string }[]
      ).map((r) => r.thing_id),
    );
    const noPhoto = things.filter((t) => !withPhoto.has(t.id) && t.data.tier !== 0);
    const gaps = things.flatMap((t) => {
      if (t.data.tier === 0) return [];
      const f = this.fieldsOf(t.kind).find((x) => x.wanted && isEmpty(t.data[x.key]));
      return f ? [{ id: t.id, t, f }] : [];
    });

    const out: DailyPick[] = [];
    const check = pickOne(stale);
    if (check)
      out.push({ thing: this.view(check), why: "check", lastSeen: seen.get(check.id) ?? check.createdAt });
    const photo = pickOne(noPhoto.filter((t) => t.id !== check?.id));
    if (photo) out.push({ thing: this.view(photo), why: "photo" });
    const gap = pickOne(gaps.filter((g) => !out.some((o) => o.thing.id === g.id)));
    if (gap)
      out.push({
        thing: this.view(gap.t),
        why: "field",
        field: { key: gap.f.key, label: gap.f.label, type: gap.f.type },
      });
    // Rotate which reason comes first, so the card isn't always "still there?".
    const shift = out.length ? hash(day) % out.length : 0;
    return [...out.slice(shift), ...out.slice(0, shift)];
  }

  /**
   * Things with AI guesses nobody has checked yet (violet in the UI), newest first. The keys are
   * fields that still hold the guessed value: "name", "kind" or a data key.
   */
  aiUnchecked(limit = 200): { thing: ThingView; fields: string[] }[] {
    const out: { thing: ThingView; fields: string[] }[] = [];
    const rows = this.db
      .prepare(
        `select * from things where archived_at is null and meta like '%"source":"ai"%' order by seq desc`,
      )
      .all() as Row[];
    for (const r of rows) {
      const t = toThing(r);
      // Tags and papers have their own pages; an AI-made tag isn't a guess about a thing.
      if (this.kindIs(t.kind, "tag") || this.kindIs(t.kind, "document")) continue;
      const fields = Object.entries(t.meta)
        .filter(([k, m]) => m.source === "ai" && !m.confirmed && k !== "parent")
        .filter(([k]) => k === "name" || k === "kind" || !isEmpty(t.data[k]))
        .map(([k]) => k);
      if (fields.length) out.push({ thing: this.view(t), fields });
      if (out.length >= limit) break;
    }
    return out;
  }

  stats() {
    const one = (sql: string) => Number((this.db.prepare(sql).get() as Row).n);
    return {
      things: one(
        "select count(*) n from things where archived_at is null and kind in (select id from kinds where is_place = 0 and physical = 1)",
      ),
      places: one(
        "select count(*) n from things where archived_at is null and kind in (select id from kinds where is_place = 1)",
      ),
      missing: one("select count(*) n from things where archived_at is null and status = 'missing'"),
      tags: one(
        `select count(*) n from things where archived_at is null and kind in (${this.kindAndDescendantsSql("tag")})`,
      ),
      documents: one(
        `select count(*) n from things where archived_at is null and kind in (${this.kindAndDescendantsSql("document")})`,
      ),
      events: one("select count(*) n from events"),
    };
  }

  /** Drop all projections and replay the log. Used by tests and `pnpm rebuild`. */
  rebuild(): void {
    tx(this.db, () => {
      this.db.exec(
        "delete from things_fts; delete from assets; delete from external_refs; delete from edges; delete from things; delete from kinds where builtin = 0; delete from relation_types where builtin = 0; delete from kv where key in ('next_seq', 'next_asset');",
      );
      this.db.exec("pragma defer_foreign_keys = on");
      const rows = this.db.prepare("select * from events order by seq").all() as Row[];
      for (const r of rows) this.apply(toEvent(r));
    });
  }

  // ------------------------------------------------------------ internals

  private seedKinds() {
    const ins = this.db.prepare(
      `insert into kinds (id, name, parent, is_place, physical, fields, builtin) values (?, ?, ?, ?, ?, ?, 1)
       on conflict(id) do update set name = excluded.name, parent = excluded.parent, is_place = excluded.is_place,
         physical = excluded.physical, fields = excluded.fields where kinds.builtin = 1`,
    );
    // A seed kind someone removed (kind.removed) stays gone, unless it was defined again since.
    const removed = new Set(
      (
        this.db
          .prepare("select body from events where type in ('kind.removed', 'kind.defined') order by seq")
          .all() as Row[]
      ).reduce<string[]>((acc, r) => {
        const b = JSON.parse(String(r.body)) as EventBody;
        if (b.type === "kind.removed") acc.push(b.kindId);
        else if (b.type === "kind.defined") return acc.filter((id) => id !== b.kind.id);
        return acc;
      }, []),
    );
    for (const k of builtinKinds)
      if (!removed.has(k.id))
        ins.run(k.id, k.name, k.parent, k.isPlace ? 1 : 0, k.physical ? 1 : 0, JSON.stringify(k.fields));
    const rel = this.db.prepare(
      `insert into relation_types (id, name, inverse, from_kinds, to_kinds, cardinality, symmetric, builtin)
       values (?, ?, ?, ?, ?, ?, ?, 1)
       on conflict(id) do update set name = excluded.name, inverse = excluded.inverse, from_kinds = excluded.from_kinds,
         to_kinds = excluded.to_kinds, cardinality = excluded.cardinality, symmetric = excluded.symmetric
       where relation_types.builtin = 1`,
    );
    for (const r of builtinRelations)
      rel.run(
        r.id,
        r.name,
        r.inverse,
        JSON.stringify(r.fromKinds),
        JSON.stringify(r.toKinds),
        r.cardinality,
        r.symmetric ? 1 : 0,
      );
  }

  private nextSeq(): number {
    const r = this.db.prepare("select value from kv where key = 'next_seq'").get() as Row | undefined;
    return r ? Number(r.value) : 1;
  }

  private mustGetRaw(id: ThingId): Thing {
    const t = this.getRaw(id);
    if (!t) throw new BurrowError(`No thing ${id}`, 404);
    return t;
  }

  private view(t: Thing): ThingView {
    const childCount = Number(
      (
        this.db
          .prepare("select count(*) n from things where parent_id = ? and archived_at is null")
          .get(t.id) as Row
      ).n,
    );
    return {
      ...t,
      path: this.path(t.id),
      refs: this.refsOf(t.id),
      gaps: this.gaps(t),
      childCount,
      tags: this.tagsOf(t.id),
      cover: this.cover(t.id),
    };
  }

  private gaps(t: Thing): string[] {
    const kind = this.kind(t.kind);
    if (!kind || t.archivedAt) return [];
    // Places only lack a place: a box or a shelf that isn't in a room yet.
    if (kind.isPlace) return !t.parentId && !this.kindIs(t.kind, "room") ? ["where"] : [];
    if (t.data.tier === 0) return [];
    const gaps: string[] = [];
    if (kind.physical && !t.parentId && !t.roams) gaps.push("where");
    for (const f of this.fieldsOf(kind.id)) if (f.wanted && isEmpty(t.data[f.key])) gaps.push(f.key);
    return gaps;
  }

  /** A value for a field the kind declares must match its type. Undeclared fields are free-form. */
  private checkField(kind: string, key: string, v: unknown) {
    const f = this.fieldsOf(kind).find((x) => x.key === key);
    if (!f || v === null || v === undefined) return;
    const bad = (why: string): never => {
      throw new BurrowError(`${f.label}: ${why}`);
    };
    switch (f.type) {
      case "number":
      case "money":
        if (typeof v !== "number" || !Number.isFinite(v)) bad("must be a number");
        break;
      case "boolean":
        if (typeof v !== "boolean") bad("must be yes or no");
        break;
      case "date":
        if (typeof v !== "string" || !/^\d{4}-\d{2}(-\d{2})?/.test(v)) bad("must be a date like 2026-11-14");
        break;
      case "select":
        if (typeof v !== "string" || (f.options?.length && !f.options.includes(v)))
          bad(`must be one of ${f.options?.join(", ")}`);
        break;
      case "list":
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) bad("must be a list of text");
        break;
      case "ref": {
        const t = typeof v === "string" ? this.getRaw(v) : null;
        if (!t) bad("must point to an existing thing");
        else if (f.refKind && !this.kindIs(t.kind, f.refKind)) bad(`must point to a ${f.refKind}`);
        break;
      }
      default:
        if (typeof v !== "string") bad("must be text");
    }
  }

  private validate(b: EventBody) {
    const needThing = (id: string) => {
      if (!this.getRaw(id)) throw new BurrowError(`No thing ${id}`, 404);
    };
    switch (b.type) {
      case "thing.created":
        if (this.getRaw(b.id)) throw new BurrowError(`${b.id} already exists`, 409);
        if (!this.kind(b.kind)) throw new BurrowError(`Unknown kind "${b.kind}"`);
        if (b.parentId) needThing(b.parentId);
        for (const [k, v] of Object.entries(b.data)) this.checkField(b.kind, k, v);
        break;
      case "thing.changed":
        needThing(b.id);
        for (const c of b.changes) {
          if (c.field.startsWith("data.") && c.to !== null && c.to !== undefined) {
            const kindChange = b.changes.find((x) => x.field === "kind");
            this.checkField(String(kindChange?.to ?? this.getRaw(b.id)!.kind), c.field.slice(5), c.to);
          }
          if (c.field === "kind" && !this.kind(String(c.to)))
            throw new BurrowError(`Unknown kind "${String(c.to)}"`);
          if (c.field === "name" && !String(c.to ?? "").trim()) throw new BurrowError("A thing needs a name");
        }
        break;
      case "thing.moved":
        needThing(b.id);
        if (b.position && b.position.length > 80)
          throw new BurrowError("Keep the spot short (80 characters)");
        if (b.roams && b.to) throw new BurrowError("A thing with a place can't also have no fixed place");
        if (b.to) {
          needThing(b.to);
          // "inside" rules: exactly one parent (a column), and no loops.
          if (b.to === b.id || this.path(b.to).some((p) => p.id === b.id))
            throw new BurrowError("Can't put a thing inside itself");
        }
        break;
      case "thing.status":
      case "thing.confirmed":
      case "thing.archived":
        needThing(b.id);
        break;
      case "ref.linked":
        needThing(b.thingId);
        break;
      case "edge.added": {
        const rt = this.relationType(b.edgeType);
        if (!rt) throw new BurrowError(`Unknown relation "${b.edgeType}"`);
        const from = this.getRaw(b.fromId);
        const to = this.getRaw(b.toId);
        if (!from) throw new BurrowError(`No thing ${b.fromId}`, 404);
        if (!to) throw new BurrowError(`No thing ${b.toId}`, 404);
        if (from.id === to.id) throw new BurrowError("A thing can't be linked to itself");
        const fits = (kind: string, allowed: string[]) =>
          !allowed.length || allowed.some((a) => this.kindIs(kind, a));
        if (!fits(from.kind, rt.fromKinds) || !fits(to.kind, rt.toKinds))
          throw new BurrowError(`“${rt.name}” can't link a ${from.kind} to a ${to.kind}`);
        if (
          rt.cardinality === "one" &&
          this.edges({ type: rt.id, fromId: from.id }).some((e) => e.toId !== to.id)
        )
          throw new BurrowError(`${from.name} already ${rt.name} something`);
        break;
      }
      case "asset.added":
        needThing(b.thingId);
        if (!ASSET_ROLES.includes(b.asset.role))
          throw new BurrowError(`Unknown asset role "${b.asset.role}"`);
        if (this.asset(b.asset.id)) throw new BurrowError(`${b.asset.id} already exists`, 409);
        for (const f of [b.asset.file, b.asset.thumb, b.asset.original])
          if (f !== undefined && !FILE_RE.test(f)) throw new BurrowError("Bad asset file name");
        if (b.asset.key && this.assetByKey(b.thingId, b.asset.key))
          throw new BurrowError(`${b.thingId} already has an asset with key ${b.asset.key}`, 409);
        break;
      case "asset.changed":
      case "asset.removed": {
        const a = this.mustGetAsset(b.assetId);
        if (a.thingId !== b.thingId) throw new BurrowError(`${b.assetId} belongs to ${a.thingId}`);
        if (b.type === "asset.changed") {
          if (b.to.role && !ASSET_ROLES.includes(b.to.role))
            throw new BurrowError(`Unknown asset role "${b.to.role}"`);
          for (const f of [b.to.thumb, b.to.file, b.to.original])
            if (f && !FILE_RE.test(f)) throw new BurrowError("Bad asset file name");
          if (b.to.file === null) throw new BurrowError("An asset needs a file");
          if (b.to.key) {
            const other = this.assetByKey(b.thingId, b.to.key);
            if (other && other.id !== b.assetId)
              throw new BurrowError(`${b.thingId} already has an asset with key ${b.to.key}`, 409);
          }
        }
        break;
      }
      case "asset.cover":
        needThing(b.thingId);
        if (b.to) {
          const a = this.mustGetAsset(b.to);
          if (a.thingId !== b.thingId) throw new BurrowError(`${b.to} belongs to ${a.thingId}`);
          if (a.removedAt) throw new BurrowError(`${b.to} was removed`);
          if (a.role === "label") throw new BurrowError("A label can't be the cover");
        }
        break;
      case "kind.defined": {
        const k = b.kind;
        if (!/^[a-z][a-z0-9_-]{0,40}$/.test(k.id)) throw new BurrowError(`Bad kind id "${k.id}"`);
        if (k.parent) {
          if (!this.kind(k.parent)) throw new BurrowError(`Unknown parent kind "${k.parent}"`);
          if (k.parent === k.id || this.kindIs(k.parent, k.id))
            throw new BurrowError("Kinds can't extend themselves");
        }
        const keys = k.fields.map((f) => f.key);
        if (new Set(keys).size !== keys.length) throw new BurrowError("Field keys must be unique");
        break;
      }
      case "kind.removed": {
        const id = b.kindId;
        if (!this.kind(id)) throw new BurrowError(`Unknown kind "${id}"`, 404);
        if (CORE_KINDS.has(id)) throw new BurrowError(`"${id}" is used by Burrow itself`);
        const used = this.db.prepare("select count(*) n from things where kind = ?").get(id) as Row;
        if (Number(used.n)) throw new BurrowError(`${used.n} things are still of kind "${id}"`, 409);
        const child = this.kinds().find((k) => k.parent === id);
        if (child) throw new BurrowError(`"${child.id}" extends "${id}"`, 409);
        const rel = this.relationTypes().find((r) => [...r.fromKinds, ...r.toKinds].includes(id));
        if (rel) throw new BurrowError(`Link type "${rel.id}" uses "${id}"`, 409);
        break;
      }
      case "relation.defined": {
        const r = b.relation;
        if (!/^[a-z][a-z0-9_]{0,40}$/.test(r.id)) throw new BurrowError(`Bad relation id "${r.id}"`);
        for (const k of [...r.fromKinds, ...r.toKinds])
          if (!this.kind(k)) throw new BurrowError(`Unknown kind "${k}"`);
        break;
      }
    }
  }

  private apply(e: BurrowEvent) {
    const b = e.body;
    const at = e.at;
    const touch = (id: string) =>
      this.db.prepare("update things set updated_at = ? where id = ?").run(at, id);
    switch (b.type) {
      case "thing.created": {
        this.db
          .prepare(
            `insert into things (id, seq, kind, name, data, meta, parent_id, status, created_at, updated_at)
             values (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
          )
          .run(b.id, b.seq, b.kind, b.name, json(b.data), json(b.meta), b.parentId, at, at);
        this.db
          .prepare(
            `insert into kv (key, value) values ('next_seq', ?)
             on conflict(key) do update set value = max(cast(value as integer), excluded.value)`,
          )
          .run(String(b.seq + 1));
        this.reindex(b.id);
        break;
      }
      case "thing.changed": {
        const t = this.mustGetRaw(b.id);
        let reindexTree = false;
        for (const c of b.changes) {
          const mk = metaKey(c.field);
          const removing = c.to === null || c.to === undefined;
          if (c.field === "name") {
            t.name = String(c.to);
            reindexTree = true;
          } else if (c.field === "kind") t.kind = String(c.to);
          else if (c.field.startsWith("data.")) {
            const k = c.field.slice(5);
            if (removing) delete t.data[k];
            else t.data[k] = c.to;
          }
          const m = c.toMeta !== undefined ? c.toMeta : removing ? null : { source: c.source ?? "you", at };
          if (m) t.meta[mk] = m;
          else delete t.meta[mk];
        }
        this.db
          .prepare("update things set name = ?, kind = ?, data = ?, meta = ?, updated_at = ? where id = ?")
          .run(t.name, t.kind, json(t.data), json(t.meta), at, b.id);
        if (reindexTree) this.reindexTree(b.id);
        else this.reindex(b.id);
        break;
      }
      case "thing.moved": {
        const t = this.mustGetRaw(b.id);
        // Old events carry no source: then only the pre-accounts actor "you" meant a person.
        if (b.to) t.meta.parent = { source: b.source ?? (e.actor === "you" ? "you" : "import"), at };
        else delete t.meta.parent;
        this.db
          .prepare(
            "update things set parent_id = ?, position = ?, roams = ?, meta = ?, updated_at = ? where id = ?",
          )
          .run(b.to, b.to ? (b.position ?? null) : null, !b.to && b.roams ? 1 : 0, json(t.meta), at, b.id);
        this.reindexTree(b.id);
        break;
      }
      case "thing.status":
        this.db.prepare("update things set status = ?, updated_at = ? where id = ?").run(b.to, at, b.id);
        break;
      case "thing.confirmed": {
        const t = this.mustGetRaw(b.id);
        for (const f of b.fields) {
          const m = t.meta[f];
          if (!m) continue;
          if (b.undo) delete m.confirmed;
          else m.confirmed = true;
        }
        this.db.prepare("update things set meta = ? where id = ?").run(json(t.meta), b.id);
        touch(b.id);
        break;
      }
      case "thing.archived":
        this.db
          .prepare("update things set archived_at = ?, updated_at = ? where id = ?")
          .run(b.undo ? null : at, at, b.id);
        break;
      case "ref.linked":
        this.db
          .prepare(
            `insert into external_refs (thing_id, service, remote_id, data, synced_at) values (?, ?, ?, ?, ?)
             on conflict(service, remote_id) do update set thing_id = excluded.thing_id,
               data = excluded.data, synced_at = excluded.synced_at`,
          )
          .run(b.thingId, b.service, b.remoteId, json(b.data), at);
        this.reindex(b.thingId);
        break;
      case "ref.unlinked":
        this.db
          .prepare("delete from external_refs where service = ? and remote_id = ?")
          .run(b.service, b.remoteId);
        this.reindex(b.thingId);
        break;
      case "edge.added":
        this.db
          .prepare(
            `insert into edges (type, from_id, to_id, data, created_at) values (?, ?, ?, ?, ?)
             on conflict(type, from_id, to_id) do update set data = excluded.data`,
          )
          .run(b.edgeType, b.fromId, b.toId, json(b.data), at);
        this.reindex(b.fromId);
        break;
      case "edge.removed":
        this.db
          .prepare("delete from edges where type = ? and from_id = ? and to_id = ?")
          .run(b.edgeType, b.fromId, b.toId);
        this.reindex(b.fromId);
        break;
      case "asset.added": {
        const a = b.asset;
        const seq = Number(a.id.replace(/^A-0*/, ""));
        this.db
          .prepare(
            `insert into assets (id, seq, thing_id, role, file, mime, bytes, width, height, thumb, original, key,
               label, source, data, added_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            a.id,
            seq,
            b.thingId,
            a.role,
            a.file,
            a.mime,
            a.bytes,
            a.width ?? null,
            a.height ?? null,
            a.thumb ?? null,
            a.original ?? null,
            a.key ?? null,
            a.label ?? null,
            a.source,
            json(a.data),
            at,
          );
        this.db
          .prepare(
            `insert into kv (key, value) values ('next_asset', ?)
             on conflict(key) do update set value = max(cast(value as integer), excluded.value)`,
          )
          .run(String(seq + 1));
        touch(b.thingId);
        break;
      }
      case "asset.changed":
        for (const [k, v] of Object.entries(b.to)) {
          if (!(ASSET_PATCH_KEYS as readonly string[]).includes(k)) continue;
          const val = k === "data" ? json(v) : ((v as string | number | null) ?? null);
          this.db.prepare(`update assets set ${k} = ? where id = ?`).run(val, b.assetId);
        }
        touch(b.thingId);
        break;
      case "asset.removed":
        this.db.prepare("update assets set removed_at = ? where id = ?").run(b.undo ? null : at, b.assetId);
        touch(b.thingId);
        break;
      case "asset.cover":
        this.db
          .prepare("update things set cover_id = ?, updated_at = ? where id = ?")
          .run(b.to, at, b.thingId);
        break;
      case "kind.defined":
        // A definition with a builtin id overrides the seed (and stays user-owned).
        this.db
          .prepare(
            `insert into kinds (id, name, parent, is_place, physical, fields, builtin) values (?, ?, ?, ?, ?, ?, 0)
             on conflict(id) do update set name = excluded.name, parent = excluded.parent, is_place = excluded.is_place,
               physical = excluded.physical, fields = excluded.fields, builtin = 0`,
          )
          .run(
            b.kind.id,
            b.kind.name,
            b.kind.parent ?? null,
            b.kind.isPlace ? 1 : 0,
            b.kind.physical === false ? 0 : 1,
            JSON.stringify(b.kind.fields),
          );
        break;
      case "kind.removed":
        this.db.prepare("delete from kinds where id = ?").run(b.kindId);
        break;
      case "relation.defined": {
        const r = b.relation;
        this.db
          .prepare(
            `insert into relation_types (id, name, inverse, from_kinds, to_kinds, cardinality, symmetric, builtin)
             values (?, ?, ?, ?, ?, ?, ?, 0)
             on conflict(id) do update set name = excluded.name, inverse = excluded.inverse, from_kinds = excluded.from_kinds,
               to_kinds = excluded.to_kinds, cardinality = excluded.cardinality, symmetric = excluded.symmetric, builtin = 0`,
          )
          .run(
            r.id,
            r.name,
            r.inverse,
            JSON.stringify(r.fromKinds),
            JSON.stringify(r.toKinds),
            r.cardinality,
            r.symmetric ? 1 : 0,
          );
        break;
      }
    }
  }

  /** The event that reverses `b`, computed against the current state. */
  private inverse(b: EventBody): EventBody {
    switch (b.type) {
      case "thing.created":
        return { type: "thing.archived", id: b.id };
      case "thing.changed": {
        const t = this.mustGetRaw(b.id);
        return {
          type: "thing.changed",
          id: b.id,
          changes: b.changes.map((c) => {
            const mk = metaKey(c.field);
            return {
              field: c.field,
              from: currentValue(t, c.field),
              to: c.from,
              fromMeta: t.meta[mk] ?? null,
              toMeta: c.fromMeta ?? null,
            };
          }),
        };
      }
      case "thing.moved": {
        const t = this.mustGetRaw(b.id);
        return {
          type: "thing.moved",
          id: b.id,
          from: t.parentId,
          to: b.from,
          // Undo is a person's act; without this the actor decided it (only "you" meant a person).
          ...(b.from ? { source: "you" as const } : {}),
          ...(b.fromPosition ? { position: b.fromPosition } : {}),
          ...(t.position ? { fromPosition: t.position } : {}),
          ...(b.fromRoams ? { roams: true } : {}),
          ...(t.roams ? { fromRoams: true } : {}),
        };
      }
      case "thing.status":
        return { type: "thing.status", id: b.id, from: this.mustGetRaw(b.id).status, to: b.from };
      case "thing.confirmed":
        return { type: "thing.confirmed", id: b.id, fields: b.fields, undo: !b.undo };
      case "thing.archived":
        return { type: "thing.archived", id: b.id, undo: !b.undo };
      case "ref.linked":
        return { type: "ref.unlinked", thingId: b.thingId, service: b.service, remoteId: b.remoteId };
      case "ref.unlinked": {
        const prev = this.db
          .prepare(
            `select body from events where type = 'ref.linked' and json_extract(body, '$.service') = ?
             and json_extract(body, '$.remoteId') = ? order by seq desc limit 1`,
          )
          .get(b.service, b.remoteId) as Row | undefined;
        const data = prev ? ((parse(prev.body, {}) as { data?: Record<string, unknown> }).data ?? {}) : {};
        return { type: "ref.linked", thingId: b.thingId, service: b.service, remoteId: b.remoteId, data };
      }
      case "edge.added":
        return { type: "edge.removed", edgeType: b.edgeType, fromId: b.fromId, toId: b.toId };
      case "edge.removed": {
        const prev = this.db
          .prepare(
            `select body from events where type = 'edge.added' and json_extract(body, '$.edgeType') = ?
             and json_extract(body, '$.fromId') = ? and json_extract(body, '$.toId') = ? order by seq desc limit 1`,
          )
          .get(b.edgeType, b.fromId, b.toId) as Row | undefined;
        const data = prev ? ((parse(prev.body, {}) as { data?: Record<string, unknown> }).data ?? {}) : {};
        return { type: "edge.added", edgeType: b.edgeType, fromId: b.fromId, toId: b.toId, data };
      }
      case "asset.added":
        return { type: "asset.removed", thingId: b.thingId, assetId: b.asset.id };
      case "asset.removed":
        return { type: "asset.removed", thingId: b.thingId, assetId: b.assetId, undo: !b.undo };
      case "asset.changed": {
        const a = this.mustGetAsset(b.assetId);
        const from = Object.fromEntries(
          Object.keys(b.to).map((k) => [k, (a as unknown as Record<string, unknown>)[k] ?? null]),
        ) as AssetPatch;
        return { type: "asset.changed", thingId: b.thingId, assetId: b.assetId, from, to: b.from };
      }
      case "asset.cover":
        return {
          type: "asset.cover",
          thingId: b.thingId,
          from: (this.db.prepare("select cover_id from things where id = ?").get(b.thingId) as Row)
            .cover_id as string | null,
          to: b.from,
        };
      default:
        throw new BurrowError(`${b.type} can't be undone`);
    }
  }

  private activeUndoOf(seq: number): BurrowEvent | null {
    const rows = this.db
      .prepare("select * from events where undo_of = ? order by seq desc")
      .all(seq) as Row[];
    const undone = this.undoneSet();
    const r = rows.find((x) => !undone.has(Number(x.seq)));
    return r ? toEvent(r) : null;
  }

  /** seqs of events whose effect is currently reversed. */
  private undoneSet(): Set<number> {
    const rows = this.db
      .prepare("select seq, undo_of from events where undo_of is not null order by seq desc")
      .all() as { seq: number; undo_of: number }[];
    // Walk newest first: an undo is active unless a later undo reversed it.
    const undone = new Set<number>();
    for (const r of rows) {
      if (!undone.has(Number(r.seq))) undone.add(Number(r.undo_of));
    }
    return undone;
  }

  private reindex(id: ThingId) {
    const t = this.getRaw(id);
    this.db.prepare("delete from things_fts where id = ?").run(id);
    if (!t) return;
    // Every text-ish field is searchable, custom ones included; tags with their parents.
    const values = Object.entries(t.data)
      .filter(([k]) => !NOT_SEARCHED.has(k))
      .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
      .filter((v) => typeof v === "string" || typeof v === "number");
    const refs = this.refsOf(id).map((r) => `${r.service} ${String(r.data.assetId ?? "")}`);
    const tags = this.tagsOf(id).flatMap((tg) => [tg.name, ...tg.path]);
    const body = [id, ...values, ...tags, ...refs]
      .filter((x) => x !== undefined && x !== null && x !== "")
      .join(" \n ");
    const path = [...this.path(id).flatMap((p) => [p.name, p.position ?? ""]), t.position ?? ""]
      .filter(Boolean)
      .join(" ");
    this.db
      .prepare("insert into things_fts (id, name, body, path) values (?, ?, ?, ?)")
      .run(id, t.name, body, path);
  }

  /** Reindex a thing, everything inside it, and everything tagged with it (or a tag under it). */
  private reindexTree(id: ThingId) {
    const rows = this.db
      .prepare(
        `with recursive down(id) as (select ? union all select t.id from things t join down on t.parent_id = down.id)
         select id from down
         union
         select e.from_id from edges e where e.type = 'tagged' and e.to_id in (
           with recursive d2(id) as (select ? union all select t.id from things t join d2 on t.parent_id = d2.id) select id from d2)`,
      )
      .all(id, id) as { id: string }[];
    for (const r of rows) this.reindex(r.id);
  }
}

// ---------------------------------------------------------------- helpers

function metaKey(field: string) {
  return field.startsWith("data.") ? field.slice(5) : field;
}

function currentValue(t: Thing, field: string): unknown {
  if (field === "name") return t.name;
  if (field === "kind") return t.kind;
  return t.data[field.slice(5)] ?? null;
}

/** A small stable string hash (FNV-1a), for picks that stay the same all day. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function isEmpty(v: unknown) {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

/** How many a thing stands for (D-036): its `quantity`, or 1 when it has none. */
export function quantityOf(t: Pick<Thing, "data">): number {
  const q = t.data.quantity;
  return typeof q === "number" && Number.isFinite(q) && q >= 1 ? Math.floor(q) : 1;
}

/** An asset's content for another thing: same files, no key (keys belong to one thing). */
function copyOfAsset(a: Asset): AddAssetInput {
  return {
    role: a.role,
    file: a.file,
    mime: a.mime,
    bytes: a.bytes,
    ...(a.width ? { width: a.width } : {}),
    ...(a.height ? { height: a.height } : {}),
    ...(a.thumb ? { thumb: a.thumb } : {}),
    ...(a.original ? { original: a.original } : {}),
    ...(a.label ? { label: a.label } : {}),
    source: a.source,
    data: a.data,
  };
}

function clean(data: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => !isEmpty(v)));
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Turn free text into an FTS5 query: every word must match as a prefix. */
export function ftsQuery(q: string, any = false): string | null {
  const words = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 12);
  if (!words.length) return null;
  return words.map((w) => `"${w}"*`).join(any ? " OR " : " ");
}

function toAsset(r: Row): Asset {
  return {
    id: String(r.id),
    thingId: String(r.thing_id),
    role: r.role as AssetRole,
    file: String(r.file),
    mime: String(r.mime),
    bytes: Number(r.bytes),
    ...(r.width != null ? { width: Number(r.width) } : {}),
    ...(r.height != null ? { height: Number(r.height) } : {}),
    ...(r.thumb != null ? { thumb: String(r.thumb) } : {}),
    ...(r.original != null ? { original: String(r.original) } : {}),
    ...(r.key != null ? { key: String(r.key) } : {}),
    ...(r.label != null ? { label: String(r.label) } : {}),
    source: r.source as FieldSource,
    data: parse(r.data, {}),
    addedAt: String(r.added_at),
    removedAt: (r.removed_at as string | null) ?? null,
  };
}

/** How to draw an asset. Images draw themselves; models and other files need a thumb (poster). */
export function assetRef(a: Asset): AssetRef {
  const fileUrl = `/media/${a.file}`;
  const thumbUrl = a.thumb ? `/media/${a.thumb}` : null;
  const imageUrl = a.mime.startsWith("image/") ? fileUrl : thumbUrl;
  return {
    id: a.id,
    role: a.role,
    mime: a.mime,
    fileUrl,
    imageUrl,
    thumbUrl: thumbUrl ?? imageUrl,
    originalUrl: a.original ? `/media/${a.original}` : null,
  };
}

function toThing(r: Row): Thing {
  return {
    id: String(r.id),
    seq: Number(r.seq),
    kind: String(r.kind),
    name: String(r.name),
    data: parse(r.data, {}),
    meta: parse(r.meta, {}),
    parentId: (r.parent_id as string | null) ?? null,
    position: (r.position as string | null) ?? null,
    roams: Number(r.roams ?? 0) === 1,
    status: r.status as ThingStatus,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    archivedAt: (r.archived_at as string | null) ?? null,
  };
}

const NOT_SEARCHED = new Set(["imageUrl", "thumbUrl", "url"]);

function toRelation(r: Row): RelationType {
  return {
    id: String(r.id),
    name: String(r.name),
    inverse: String(r.inverse),
    fromKinds: parse(r.from_kinds, []),
    toKinds: parse(r.to_kinds, []),
    cardinality: r.cardinality === "one" ? "one" : "many",
    symmetric: Number(r.symmetric) === 1,
    builtin: Number(r.builtin) === 1,
  };
}

function toKind(r: Row): Kind {
  return {
    id: String(r.id),
    name: String(r.name),
    parent: (r.parent as string | null) ?? null,
    physical: Number(r.physical ?? 1) === 1,
    isPlace: Number(r.is_place) === 1,
    fields: parse(r.fields, []),
    builtin: Number(r.builtin) === 1,
  };
}

function toRef(r: Row): ExternalRef {
  return {
    thingId: String(r.thing_id),
    service: String(r.service),
    remoteId: String(r.remote_id),
    data: parse(r.data, {}),
    syncedAt: String(r.synced_at),
  };
}

function toEvent(r: Row): BurrowEvent {
  return {
    seq: Number(r.seq),
    at: String(r.at),
    actor: String(r.actor),
    body: parse(r.body, {} as EventBody),
    undoOf: r.undo_of === null ? null : Number(r.undo_of),
  };
}
