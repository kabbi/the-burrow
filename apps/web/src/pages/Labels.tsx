import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useQueries } from "@tanstack/react-query";
import { PageHead } from "../ui/parts.tsx";
import { Icon } from "../ui/Icon.tsx";
import { ThingSearch } from "../components/ThingSearch.tsx";
import { PrinterPanel } from "../components/PrinterPanel.tsx";
import { rasterCanvas, rasterPng, type Raster } from "../labels/canvas.ts";
import { loadLabelThing, type LabelThing } from "../labels/data.ts";
import { DEFAULT_DPI } from "../labels/printers.ts";
import { isCancel, prefs, print, savePrefs, usePrinter } from "../labels/printing.ts";
import { draw, drawDesign, newDesign, savedRaster, templateById } from "../labels/render.ts";
import { defaults, NO_PICTURES, TEMPLATES, type Options } from "../labels/templates.ts";

type Sticker = { raster: Raster; url: string; ids: string[]; note?: string };
type Mode = "labels" | "tiny";

const SINGLE = TEMPLATES.filter((t) => t.perSticker === 1);
const TINY = templateById("tiny-ids");

/** Preview zoom: on-screen pixels per mm. */
const ZOOM = 6;

/**
 * The print queue (D-049): add things, and each prints its saved label (the same dots as when it
 * was designed). Things without one get a Design link, or a template with its remembered
 * settings. The tiny-ID sheet puts four things on one sticker, so it's drawn here, not saved.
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
  const here = `/labels?${params}`;

  const [mode, setMode] = useState<Mode>("labels");
  const [off, setOff] = useState<Set<string>>(new Set());
  const [chosen, setChosen] = useState<Record<string, string>>({});
  /** Things without a saved label: skipped, or drawn with this template's remembered settings. */
  const [fallback, setFallback] = useState<string>("skip");
  const [tinyOptions, setTinyOptions] = useState<Options>(() => ({
    ...defaults(TINY),
    ...prefs().options?.[TINY.id],
  }));

  const results = useQueries({
    queries: ids.map((id) => ({ queryKey: ["label-thing", id], queryFn: () => loadLabelThing(id) })),
  });
  const things = results.map((r) => r.data).filter((t): t is LabelThing => Boolean(t));
  const loading = results.some((r) => r.isLoading);
  const failed = results.find((r) => r.error)?.error;
  const ticked = things.filter((t) => !off.has(t.id));

  const p = usePrinter();
  const dpi = p?.dpi ?? DEFAULT_DPI;

  /** The stickers for `ticked` at `at` dpi. */
  const make = async (at: number): Promise<Sticker[]> => {
    const out: Omit<Sticker, "url">[] = [];
    if (mode === "tiny") {
      for (const d of await draw(TINY, ticked, tinyOptions, NO_PICTURES.framing, at)) out.push(d);
    } else
      for (const t of ticked) {
        const s = t.labels.find((l) => l.asset.id === chosen[t.id]) ?? t.labels[0];
        if (s) {
          const r = await savedRaster(t, s, at);
          out.push({ raster: r.raster, ids: [t.id], ...(r.redrawn ? { note: `redrawn at ${at} dpi` } : {}) });
        } else if (fallback !== "skip") {
          const tpl = templateById(fallback);
          const d = await drawDesign(t, newDesign(tpl, prefs().options?.[tpl.id] ?? {}, at), at);
          out.push({ raster: d.raster, ids: [t.id], note: "not saved" });
        }
      }
    return out.map((s) => ({ ...s, url: "" }));
  };

  const [sheet, setSheet] = useState<Sticker[]>([]);
  const [drawError, setDrawError] = useState<string | null>(null);
  const key = JSON.stringify([
    ticked.map((t) => [t.id, t.labels.map((l) => l.asset.id)]),
    mode,
    chosen,
    fallback,
    tinyOptions,
    dpi,
  ]);
  useEffect(() => {
    let live = true;
    make(dpi)
      .then((list) => {
        if (!live) return;
        setSheet(list.map((s) => ({ ...s, url: rasterCanvas(s.raster).toDataURL("image/png") })));
        setDrawError(null);
      })
      .catch((e: unknown) => live && setDrawError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // `key` says when anything that goes on the sheet changed.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [copies, setCopies] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await f();
    } catch (e) {
      if (!isCancel(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const printAll = () =>
    run("Printing…", () =>
      print(
        async (at) => (await make(at)).map((s) => s.raster),
        copies,
        (done, total) => setBusy(`Printing ${done} of ${total}…`),
      ),
    );
  const files = () =>
    Promise.all(
      sheet.map(
        async (s, i) =>
          new File([await rasterPng(s.raster)], `label-${s.ids.join("_") || i + 1}.png`, {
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

  const without = ticked.filter((t) => !t.labels.length);
  const n = sheet.length * copies;

  return (
    <main className="page labels">
      <PageHead
        title="Print queue"
        lede="Each thing prints the label saved on it, the same dots as when it was designed. Design new ones from a thing's page or here."
      />

      <section className="stack">
        <div className="chips" role="group" aria-label="What to print">
          <button
            type="button"
            className="chip"
            aria-pressed={mode === "labels"}
            onClick={() => setMode("labels")}
          >
            Their labels
          </button>
          <button
            type="button"
            className="chip"
            aria-pressed={mode === "tiny"}
            onClick={() => setMode("tiny")}
          >
            Tiny ID sheet
          </button>
        </div>

        {ids.length > 0 && (
          <ul className="rows queue">
            {ids.map((id) => {
              const t = things.find((x) => x.id === id);
              const on = !off.has(id);
              const pick = t ? (chosen[id] ?? t.labels[0]?.asset.id) : undefined;
              return (
                <li key={id} className="queue-row">
                  <label className="queue-tick">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => {
                        const next = new Set(off);
                        if (on) next.add(id);
                        else next.delete(id);
                        setOff(next);
                      }}
                    />
                    <span className="sr-only">Print {t?.name ?? id}</span>
                  </label>
                  <div className="queue-name">
                    <Link to={`/t/${id}`}>{t ? t.name : id}</Link>{" "}
                    <span className="mono small muted">{id}</span>
                  </div>
                  <div className="queue-labels">
                    {mode === "tiny" ? null : t && t.labels.length ? (
                      <>
                        {t.labels.map((l) => (
                          <button
                            key={l.asset.id}
                            type="button"
                            className="queue-label"
                            aria-pressed={pick === l.asset.id}
                            title={`${l.asset.label ?? "Label"} ${l.asset.id}`}
                            onClick={() => setChosen({ ...chosen, [id]: l.asset.id })}
                          >
                            <img src={l.asset.imageUrl!} alt={l.asset.label ?? "Label"} />
                          </button>
                        ))}
                        <Link
                          className="btn ghost small"
                          to={`/t/${id}/label?edit=${pick}&back=${encodeURIComponent(here)}`}
                        >
                          Edit
                        </Link>
                      </>
                    ) : t ? (
                      <Link
                        className="btn quiet small"
                        to={`/t/${id}/label?back=${encodeURIComponent(here)}`}
                      >
                        <Icon name="plus" /> Design
                      </Link>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="btn ghost small icon"
                    aria-label={`Take ${id} off the queue`}
                    onClick={() => setIds(ids.filter((x) => x !== id))}
                  >
                    <Icon name="x" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <ThingSearch placeholder="Add a thing…" onPick={(t) => setIds([...ids, t.id])} />
        {failed && (
          <p className="labels-error">{failed instanceof Error ? failed.message : String(failed)}</p>
        )}

        {mode === "labels" && without.length > 0 && (
          <div className="labels-option">
            <span className="small muted">
              {without.length} without a saved label: skip, or print a template with its last settings (not
              saved)
            </span>
            <div className="chips" role="group" aria-label="Without a label">
              <button
                type="button"
                className="chip mini"
                aria-pressed={fallback === "skip"}
                onClick={() => setFallback("skip")}
              >
                Skip
              </button>
              {SINGLE.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="chip mini"
                  aria-pressed={fallback === t.id}
                  onClick={() => setFallback(t.id)}
                >
                  {t.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {mode === "tiny" &&
          TINY.options.map((o) =>
            o.kind === "choice" ? (
              <div key={o.key} className="labels-option">
                <span className="small muted">{o.label}</span>
                <div className="chips" role="group" aria-label={o.label}>
                  {o.choices.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      className="chip mini"
                      aria-pressed={tinyOptions[o.key] === c.value}
                      onClick={() => {
                        const next = { ...tinyOptions, [o.key]: c.value };
                        setTinyOptions(next);
                        savePrefs({ options: { ...prefs().options, [TINY.id]: next } });
                      }}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null,
          )}
      </section>

      <section className="stack">
        <h2 className="eyebrow">
          {sheet.length ? `${sheet.length} sticker${sheet.length === 1 ? "" : "s"}` : "Nothing to print yet"}
        </h2>
        {drawError && <p className="labels-error">{drawError}</p>}
        {!ids.length ? (
          <p className="muted">Add things to print their labels together.</p>
        ) : loading && !sheet.length ? (
          <p className="muted">Loading…</p>
        ) : (
          <div className="labels-sheet">
            {sheet.map((s, i) => (
              <figure key={i}>
                <img src={s.url} alt={`Label for ${s.ids.join(", ")}`} style={{ width: 50 * ZOOM }} />
                <figcaption className="mono small muted">
                  {s.ids.join(" · ")}
                  {s.note ? ` · ${s.note}` : ""}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
        <div className="row wrap">
          <button
            type="button"
            className="btn main"
            disabled={!sheet.length || Boolean(busy)}
            onClick={printAll}
          >
            <Icon name="print" /> {busy ?? `Print ${n} label${n === 1 ? "" : "s"}`}
          </button>
          <label className="small row">
            Copies
            <input
              type="number"
              min={1}
              max={20}
              value={copies}
              onChange={(e) => setCopies(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
            />
          </label>
          <button
            type="button"
            className="btn quiet small"
            disabled={!sheet.length || Boolean(busy)}
            onClick={download}
          >
            Save {sheet.length === 1 ? "picture" : "pictures"}
          </button>
          {canShare && (
            <button
              type="button"
              className="btn quiet small"
              disabled={!sheet.length || Boolean(busy)}
              onClick={share}
            >
              Share…
            </button>
          )}
        </div>
        {error && <p className="labels-error">{error}</p>}
      </section>

      <PrinterPanel />
    </main>
  );
}
