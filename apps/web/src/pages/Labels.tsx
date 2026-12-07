import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link, useSearchParams } from "react-router";
import { useQueries } from "@tanstack/react-query";
import { PageHead, SecHead } from "../ui/parts.tsx";
import { ThingSearch } from "../components/ThingSearch.tsx";
import { LabelCanvas, loadLabelFonts, rasterCanvas, rasterPng, type Raster } from "../labels/canvas.ts";
import { loadImage, loadLabelThing, type LabelThing } from "../labels/data.ts";
import { MEDIA, mediaById } from "../labels/media.ts";
import {
  connectNiimbot,
  DEFAULT_DPI,
  hasWebBluetooth,
  saveNudge,
  savedNudge,
  type Printer,
} from "../labels/printers.ts";
import { alignmentTest, formatNudge, nudgeFromTest, shiftRaster, TICKS } from "../labels/alignment.ts";
import {
  defaults,
  stickers,
  TEMPLATES,
  type Images,
  type Options,
  type Template,
  linkBase,
} from "../labels/templates.ts";

const KEY = "burrow.labels";
type Saved = { template?: string; options?: Record<string, Options>; density?: number };
const saved = (): Saved => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Saved;
  } catch {
    return {};
  }
};
const save = (s: Saved) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...saved(), ...s }));
  } catch {
    // Not remembered, that's all.
  }
};

// The connected printer outlives the page: leaving and coming back keeps the Bluetooth link.
let printer: Printer | null = null;
const listeners = new Set<() => void>();
const setPrinter = (p: Printer | null) => {
  printer = p;
  listeners.forEach((l) => l());
};
const usePrinter = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => printer,
  );

type Sticker = { raster: Raster; url: string; ids: string[] };

/** Preview zoom: on-screen pixels per mm. */
const ZOOM = 8;

/**
 * Label printing (D-045), level 0: templates live in code (labels/templates.ts). Pick things, a
 * template, and print straight to a Niimbot over Bluetooth or save the pictures.
 */
export function Labels() {
  const [params, setParams] = useSearchParams();
  const ids = useMemo(() => (params.get("ids") ?? "").split(",").filter(Boolean), [params]);
  const setIds = (next: string[]) =>
    setParams((p) => {
      if (next.length) p.set("ids", [...new Set(next)].join(","));
      else p.delete("ids");
      return p;
    });

  const [templateId, setTemplateId] = useState(() => saved().template ?? TEMPLATES[0]!.id);
  const template = TEMPLATES.find((t) => t.id === templateId) ?? TEMPLATES[0]!;
  const [allOptions, setAllOptions] = useState<Record<string, Options>>(() => saved().options ?? {});
  const options = { ...defaults(template), ...allOptions[template.id] };
  const setOption = (key: string, value: string) => {
    const next = { ...allOptions, [template.id]: { ...options, [key]: value } };
    setAllOptions(next);
    save({ options: next });
  };
  const pickTemplate = (t: Template) => {
    setTemplateId(t.id);
    save({ template: t.id });
  };

  const [density, setDensity] = useState(() => saved().density ?? 3);
  const [copies, setCopies] = useState(1);
  const media = mediaById(template.media[0]!) ?? MEDIA[0];

  const results = useQueries({
    queries: ids.map((id) => ({ queryKey: ["label-thing", id], queryFn: () => loadLabelThing(id) })),
  });
  const things = results.map((r) => r.data).filter((t): t is LabelThing => Boolean(t));
  const loading = results.some((r) => r.isLoading);
  const failed = results.find((r) => r.error)?.error;

  const p = usePrinter();
  const dpi = p?.dpi ?? DEFAULT_DPI;
  const [sheet, setSheet] = useState<Sticker[]>([]);
  const [drawError, setDrawError] = useState<string | null>(null);
  const thingKey = things.map((t) => t.id).join(",");
  const optKey = JSON.stringify(options);

  useEffect(() => {
    let live = true;
    (async () => {
      await loadLabelFonts();
      const imgs: Images = new Map();
      const urls = new Set(
        things.flatMap((t) => template.pictures?.(t, options) ?? []).filter(Boolean) as string[],
      );
      await Promise.all(
        [...urls].map((u) =>
          loadImage(u)
            .then((img) => imgs.set(u, img))
            .catch(() => {}),
        ),
      );
      const out: Sticker[] = [];
      for (const group of stickers(template, things, options)) {
        const l = new LabelCanvas(media.w, media.h, dpi);
        template.draw(l, group, options, imgs);
        const raster = l.finish();
        out.push({
          raster,
          url: rasterCanvas(raster).toDataURL("image/png"),
          ids: group.filter(Boolean).map((t) => t!.id),
        });
      }
      if (live) {
        setSheet(out);
        setDrawError(null);
      }
    })().catch((e: unknown) => live && setDrawError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // things/options are rebuilt each render; their keys say when they changed.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [thingKey, template.id, optKey, dpi, media.id]);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await f();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "NotFoundError"))
        setError(e instanceof Error ? e.message : String(e)); // NotFoundError: picker cancelled
    } finally {
      setBusy(null);
    }
  };
  const connect = () =>
    run("Connecting…", async () => {
      const next = await connectNiimbot();
      next.onDisconnect(() => printer === next && setPrinter(null));
      setPrinter(next);
    });
  const [nudge, setNudgeState] = useState(0);
  useEffect(() => setNudgeState(p ? savedNudge(p.id) : 0), [p]);
  const setNudge = (mm: number) => {
    const v = Math.round(Math.max(-5, Math.min(5, mm)) * 8) / 8;
    setNudgeState(v);
    if (p) saveNudge(p.id, v);
  };
  const [tested, setTested] = useState(false);
  const [edges, setEdges] = useState({ left: 1, right: 1 });

  const print = () =>
    run("Printing…", async () => {
      if (!p) return;
      const rasters = sheet.map((s) => shiftRaster(s.raster, nudge));
      await p.print({ rasters, copies, density }, (done, total) => setBusy(`Printing ${done} of ${total}…`));
    });
  const printTest = () =>
    run("Printing the test…", async () => {
      if (!p) return;
      const r = shiftRaster(alignmentTest(media.w, media.h, p.dpi, nudge), nudge);
      await p.print({ rasters: [r], copies: 1, density });
      setEdges({ left: 1, right: 1 });
      setTested(true);
    });
  const applyTest = () => {
    setNudge(nudgeFromTest(nudge, edges.left, edges.right));
    setTested(false);
  };
  const files = async () =>
    Promise.all(
      sheet.map(
        async (s, i) =>
          new File([await rasterPng(s.raster)], `${template.id}-${s.ids.join("_") || i + 1}.png`, {
            type: "image/png",
          }),
      ),
    );
  const download = () =>
    run("Saving…", async () => {
      for (const f of await files()) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(f);
        a.download = f.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      }
    });
  const canShare = typeof navigator.canShare === "function";
  const share = () =>
    run("Sharing…", async () => {
      const list = await files();
      if (!navigator.canShare({ files: list })) throw new Error("This browser can't share pictures.");
      await navigator.share({ files: list, title: "Labels" });
    });

  const fieldChoices = [...new Map(things.flatMap((t) => t.fields).map((f) => [f.key, f.label])).entries()];
  const headLoss = p?.headMm && p.headMm < media.w ? (media.w - p.headMm) / 2 : null;

  return (
    <main className="page labels">
      <PageHead
        title="Labels"
        lede="Pick things and a template; every label carries the ID as text and as a Stitch code in its border."
      />

      <section className="labels-things">
        <SecHead title="Things" />
        <div className="chips">
          {ids.map((id) => {
            const t = things.find((x) => x.id === id);
            return (
              <span key={id} className="chip labels-thing">
                <Link to={`/t/${id}`}>{t ? t.name : id}</Link> <span className="mono small muted">{id}</span>
                <button
                  type="button"
                  className="linkbtn"
                  aria-label={`Remove ${id}`}
                  onClick={() => setIds(ids.filter((x) => x !== id))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
        <ThingSearch placeholder="Add a thing…" onPick={(t) => setIds([...ids, t.id])} />
        {failed && (
          <p className="labels-error">{failed instanceof Error ? failed.message : String(failed)}</p>
        )}
      </section>

      <section>
        <SecHead title="Template" />
        <div className="chips" role="group" aria-label="Template">
          {TEMPLATES.map((t) => (
            <button
              key={t.id}
              type="button"
              className="chip"
              aria-pressed={t.id === template.id}
              onClick={() => pickTemplate(t)}
            >
              {t.name}
            </button>
          ))}
        </div>
        <p className="small muted">
          {template.hint} {media.name}.{options.code === "qr-link" && ` QR codes open ${linkBase()}/t/<id>.`}
        </p>
        {template.options.map((o) => (
          <div key={o.key} className="labels-option">
            <span className="small muted">{o.label}</span>
            <div className="chips" role="group" aria-label={o.label}>
              {o.kind === "choice"
                ? o.choices.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      className="chip mini"
                      aria-pressed={options[o.key] === c.value}
                      onClick={() => setOption(o.key, c.value)}
                    >
                      {c.label}
                    </button>
                  ))
                : fieldChoices.map(([key, label]) => {
                    const on = (options[o.key] ?? "").split(",").includes(key);
                    const toggle = () => {
                      const set = new Set((options[o.key] ?? "").split(",").filter(Boolean));
                      if (on) set.delete(key);
                      else set.add(key);
                      setOption(o.key, [...set].join(","));
                    };
                    return (
                      <button
                        key={key}
                        type="button"
                        className="chip mini"
                        aria-pressed={on}
                        onClick={toggle}
                      >
                        {label}
                      </button>
                    );
                  })}
              {o.kind === "fields" && !fieldChoices.length && (
                <span className="small muted">These things have no short fields filled in.</span>
              )}
            </div>
          </div>
        ))}
      </section>

      <section>
        <SecHead title={sheet.length ? `${sheet.length} sticker${sheet.length === 1 ? "" : "s"}` : "Preview"}>
          <span className="small muted">
            {dpi} dpi, one square per printer dot
            {headLoss ? ` · the head misses ${headLoss.toFixed(1)} mm at each side` : ""}
          </span>
        </SecHead>
        {drawError && <p className="labels-error">{drawError}</p>}
        {!ids.length ? (
          <p className="muted">Add a thing to see its label.</p>
        ) : loading && !sheet.length ? (
          <p className="muted">Loading…</p>
        ) : (
          <div className="labels-sheet">
            {sheet.map((s, i) => (
              <figure key={i}>
                <img
                  src={s.url}
                  alt={`Label for ${s.ids.join(", ")}`}
                  style={{ width: media.w * ZOOM, aspectRatio: `${media.w} / ${media.h}` }}
                />
                <figcaption className="mono small muted">{s.ids.join(" · ")}</figcaption>
              </figure>
            ))}
          </div>
        )}
      </section>

      <section className="labels-print panel">
        <SecHead title="Print">
          {p && (
            <span className="small muted">
              {p.name}
              {p.status ? ` · ${p.status}` : ""}
              {p.headDots ? ` · head ${p.headDots} dots` : ""}
            </span>
          )}
        </SecHead>
        <div className="row wrap">
          {p ? (
            <>
              <button
                type="button"
                className="btn main"
                disabled={!sheet.length || Boolean(busy)}
                onClick={print}
              >
                {busy ?? `Print ${sheet.length * copies} label${sheet.length * copies === 1 ? "" : "s"}`}
              </button>
              <button
                type="button"
                className="btn ghost small"
                onClick={() => void p.disconnect().then(() => setPrinter(null))}
              >
                Disconnect
              </button>
            </>
          ) : hasWebBluetooth() ? (
            <button type="button" className="btn main" disabled={Boolean(busy)} onClick={connect}>
              {busy ?? "Connect Niimbot printer"}
            </button>
          ) : (
            <span className="small muted">
              Printing over Bluetooth needs Chrome or Edge on https or localhost. Save the pictures instead.
            </span>
          )}
          <button type="button" className="btn" disabled={!sheet.length || Boolean(busy)} onClick={download}>
            Save {sheet.length === 1 ? "picture" : "pictures"}
          </button>
          {canShare && (
            <button type="button" className="btn" disabled={!sheet.length || Boolean(busy)} onClick={share}>
              Share…
            </button>
          )}
        </div>
        <div className="row wrap labels-settings">
          <label className="small">
            Copies{" "}
            <input
              type="number"
              min={1}
              max={20}
              value={copies}
              onChange={(e) => setCopies(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
            />
          </label>
          <label className="small">
            Darkness{" "}
            <input
              type="range"
              min={1}
              max={5}
              value={density}
              onChange={(e) => {
                setDensity(Number(e.target.value));
                save({ density: Number(e.target.value) });
              }}
            />{" "}
            {density}
          </label>
        </div>
        {p && (
          <div className="labels-align">
            <div className="row wrap">
              <span className="small">Sideways nudge</span>
              <button
                type="button"
                className="btn small icon"
                aria-label="Nudge left"
                onClick={() => setNudge(nudge - 0.25)}
              >
                −
              </button>
              <span className="mono small labels-nudge">{formatNudge(nudge)}</span>
              <button
                type="button"
                className="btn small icon"
                aria-label="Nudge right"
                onClick={() => setNudge(nudge + 0.25)}
              >
                +
              </button>
              <button type="button" className="btn small" disabled={Boolean(busy)} onClick={printTest}>
                Print alignment test
              </button>
            </div>
            <p className="small muted">
              + moves the print right (as in the preview). Saved for this printer; applies to printing only,
              not to saved pictures.
            </p>
            {tested && (
              <div className="row wrap">
                <span className="small">Smallest number still on the sticker:</span>
                {(["left", "right"] as const).map((side) => (
                  <label key={side} className="small">
                    {side}{" "}
                    <select
                      value={edges[side]}
                      onChange={(e) => setEdges({ ...edges, [side]: Number(e.target.value) })}
                    >
                      {TICKS.map((d) => (
                        <option key={d} value={d}>
                          {d === 1 ? "1 (all there)" : d}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <button type="button" className="btn small main" onClick={applyTest}>
                  Set nudge to {formatNudge(nudgeFromTest(nudge, edges.left, edges.right))}
                </button>
              </div>
            )}
          </div>
        )}
        {error && <p className="labels-error">{error}</p>}
      </section>
    </main>
  );
}
