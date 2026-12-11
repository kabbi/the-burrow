import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { PageHead } from "../ui/parts.tsx";
import { Icon } from "../ui/Icon.tsx";
import { PrinterPanel } from "../components/PrinterPanel.tsx";
import { upload } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { ROLE_LABEL } from "../lib/roles.ts";
import { rasterCanvas, rasterPng, type Placement, type Raster } from "../labels/canvas.ts";
import { loadLabelThing, type LabelThing, type PictureChoice } from "../labels/data.ts";
import { MAX_ZOOM, MIN_ZOOM, turnedOnce, type Framing, type LabelDesign } from "../labels/design.ts";
import { mediaById, MEDIA } from "../labels/media.ts";
import { DEFAULT_DPI } from "../labels/printers.ts";
import { isCancel, prefs, print, savePrefs, usePrinter } from "../labels/printing.ts";
import { draw, drawDesign, newDesign, pictureSource, templateById } from "../labels/render.ts";
import { linkBase, TEMPLATES, type Template } from "../labels/templates.ts";

const clamp = (v: number) => Math.max(-1, Math.min(1, v));

type Shown = { url: string; raster: Raster; placed: Placement[] };

/** The first template for a new label: the last one used, else a cable flag for a cable. */
function startTemplate(t: LabelThing): Template {
  const last = prefs().template;
  if (last && TEMPLATES.some((x) => x.id === last)) return templateById(last);
  return templateById(t.owner ? "cable-picture" : "name-fields");
}

const designFor = (template: Template, dpi: number) =>
  newDesign(template, prefs().options?.[template.id] ?? {}, dpi);

/**
 * The label designer (D-049): one thing's sticker, drawn live at printer dots. Pick a template
 * and a picture, drag and zoom the picture on the preview, then save it on the thing (the exact
 * PNG plus the design) to print now or again later. `?edit=A-…` reopens a saved one.
 */
export function LabelDesigner() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const editId = params.get("edit");
  const back = params.get("back");
  const navigate = useNavigate();
  const act = useAction();
  const p = usePrinter();
  const dpi = p?.dpi ?? DEFAULT_DPI;

  const { data: thing, error: loadError } = useQuery({
    queryKey: ["label-thing", id],
    queryFn: () => loadLabelThing(id),
  });
  const editing = (editId && thing?.labels.find((l) => l.asset.id === editId)) || null;

  const [design, setDesign] = useState<LabelDesign | null>(null);
  useEffect(() => {
    if (!thing || design) return;
    setDesign(editing ? editing.design : designFor(startTemplate(thing), dpi));
    // Once, when the thing first arrives.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [thing]);

  const template = design ? templateById(design.template) : null;
  const media = (template && mediaById(template.media[0]!)) ?? MEDIA[0];

  // The live preview: newest request wins.
  const [shown, setShown] = useState<Shown | null>(null);
  const [drawError, setDrawError] = useState<string | null>(null);
  const ticket = useRef(0);
  const designKey = JSON.stringify(design);
  useEffect(() => {
    if (!thing || !design) return;
    const n = ++ticket.current;
    drawDesign(thing, design, dpi)
      .then((d) => {
        if (n !== ticket.current) return;
        setShown({ url: rasterCanvas(d.raster).toDataURL("image/png"), raster: d.raster, placed: d.placed });
        setDrawError(null);
      })
      .catch(
        (e: unknown) => n === ticket.current && setDrawError(e instanceof Error ? e.message : String(e)),
      );
    // designKey says when the design changed.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [thing, designKey, dpi]);

  // Small previews of every template for this thing, with each one's remembered settings.
  const [cards, setCards] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!thing) return;
    let live = true;
    void Promise.all(
      TEMPLATES.map(async (t) => {
        const d = designFor(t, dpi);
        const [first] = await draw(t, [thing], d.options, d.picture, dpi);
        return [t.id, first ? rasterCanvas(first.raster).toDataURL("image/png") : ""] as const;
      }),
    ).then((list) => live && setCards(Object.fromEntries(list)));
    return () => {
      live = false;
    };
  }, [thing, dpi]);

  const change = (next: Partial<LabelDesign>) => {
    if (!design) return;
    const d = { ...design, ...next };
    setDesign(d);
    savePrefs({ template: d.template, options: { ...prefs().options, [d.template]: d.options } });
  };
  const frame = (next: Partial<Framing>) => design && change({ picture: { ...design.picture, ...next } });
  const pickTemplate = (t: Template) => {
    if (!design || t.id === design.template) return;
    const fresh = designFor(t, dpi);
    // Keep the picture picked and the code, when the new template has them.
    const keepPicture = t.picture && template?.picture && design.picture.asset !== "none";
    change({
      ...fresh,
      options: { ...fresh.options, ...(design.options.code ? { code: design.options.code } : {}) },
      picture: keepPicture ? { ...fresh.picture, asset: design.picture.asset } : fresh.picture,
    });
  };

  const source = thing && template && design ? pictureSource(template, thing, design.picture) : null;
  const framable = Boolean(source && !source.vector);

  // Dragging the picture pans it; the wheel zooms it.
  const stage = useRef<HTMLImageElement>(null);
  const drag = useRef<{ pl: Placement; inv: DOMMatrix; from: DOMPoint; start: Framing } | null>(null);
  const toDots = (clientX: number, clientY: number) => {
    const el = stage.current;
    if (!el || !shown) return null;
    const r = el.getBoundingClientRect();
    return new DOMPoint(
      ((clientX - r.left) / r.width) * shown.raster.width,
      ((clientY - r.top) / r.height) * shown.raster.height,
    );
  };
  const hit = (pt: DOMPoint) =>
    shown?.placed.find((pl) => {
      const q = pl.m.inverse().transformPoint(pt);
      const b = pl.box;
      return q.x >= b.x && q.x <= b.x + b.w && q.y >= b.y && q.y <= b.y + b.h;
    });
  const onDown = (e: ReactPointerEvent) => {
    if (!framable || !design) return;
    const pt = toDots(e.clientX, e.clientY);
    const pl = pt && hit(pt);
    if (!pt || !pl) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pl, inv: pl.m.inverse(), from: pt, start: design.picture };
  };
  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    const pt = toDots(e.clientX, e.clientY);
    if (!d || !pt) return;
    const a = d.inv.transformPoint(d.from);
    const b = d.inv.transformPoint(pt);
    frame({
      x: d.pl.slackX > 0.01 ? clamp(d.start.x + (b.x - a.x) / d.pl.slackX) : d.start.x,
      y: d.pl.slackY > 0.01 ? clamp(d.start.y + (b.y - a.y) / d.pl.slackY) : d.start.y,
    });
  };
  const onUp = () => (drag.current = null);
  const zoomRef = useRef<(by: number) => void>(() => {});
  zoomRef.current = (by) =>
    design &&
    frame({ zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(design.picture.zoom * by * 100) / 100)) });
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    // Not passive, so the page doesn't scroll while zooming the picture.
    const wheel = (e: WheelEvent) => {
      if (!framable) return;
      const pt = toDots(e.clientX, e.clientY);
      if (!pt || !hit(pt)) return;
      e.preventDefault();
      zoomRef.current(Math.exp(-e.deltaY * 0.0015));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });
  const quarters = shown?.placed[0]?.quarters ?? 0;
  const turn = (by: 1 | -1) =>
    frame({
      turn: turnedOnce(design?.picture.turn === "auto" ? quarters : Number(design?.picture.turn), by),
    });

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copies, setCopies] = useState(1);

  const save = async () => {
    if (!thing || !design || !template) return null;
    setBusy("Saving…");
    const d = { ...design, dpi };
    const { raster } = await drawDesign(thing, d, dpi);
    const r = await act(
      async () =>
        upload(`/things/${thing.id}/assets/label`, await rasterPng(raster), {
          design: JSON.stringify(d),
          label: template.name,
          ...(editing ? { replaces: editing.asset.id } : {}),
        }),
      editing ? `Label for ${thing.name} saved` : `Label saved on ${thing.name}`,
    );
    setBusy(null);
    return r;
  };
  const leave = () => void navigate(back ?? `/t/${id}#labels`);
  const saveAndLeave = async () => (await save()) && leave();
  const saveAndPrint = async () => {
    if (!(await save()) || !thing || !design) return;
    setError(null);
    setBusy("Printing…");
    try {
      await print(
        async (at) => [(await drawDesign(thing, { ...design, dpi: at }, at)).raster],
        copies,
        (done, total) => setBusy(`Printing ${done} of ${total}…`),
      );
      leave();
    } catch (e) {
      if (!isCancel(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const download = async () => {
    if (!shown || !thing) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await rasterPng(shown.raster));
    a.download = `${design?.template}-${thing.id}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };

  const fieldChoices = useMemo(() => thing?.fields ?? [], [thing]);

  if (loadError)
    return (
      <main className="page">
        <p className="labels-error">{loadError instanceof Error ? loadError.message : String(loadError)}</p>
      </main>
    );
  if (!thing || !design || !template)
    return (
      <main className="page">
        <p className="muted">Loading…</p>
      </main>
    );

  const owner = thing.owner;
  const ownerChoices = thing.choices.filter((c) => c.thingId !== thing.id);
  const ownChoices = thing.choices.filter((c) => c.thingId === thing.id);
  const zoom = design.picture.zoom;
  const width = media.w * 12;

  return (
    <main className="page wide designer">
      <PageHead
        title={editing ? "Edit label" : "New label"}
        lede={
          <>
            For <Link to={`/t/${thing.id}`}>{thing.name}</Link> <span className="mono small">{thing.id}</span>
            {" · "}
            {media.name}, drawn at {dpi} dpi, one square per printer dot.
          </>
        }
      >
        <Link className="btn ghost small" to={back ?? `/t/${thing.id}`}>
          Cancel
        </Link>
      </PageHead>

      <div className="designer-cols">
        <div className="designer-stage">
          <div className="designer-paper" style={{ maxWidth: width }}>
            {shown ? (
              <img
                ref={stage}
                src={shown.url}
                alt={`Label for ${thing.name}`}
                draggable={false}
                className={framable ? "framable" : ""}
                style={{ aspectRatio: `${media.w} / ${media.h}` }}
                onPointerDown={onDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              />
            ) : (
              <div className="designer-blank" style={{ aspectRatio: `${media.w} / ${media.h}` }} />
            )}
          </div>
          {drawError && <p className="labels-error small">{drawError}</p>}
          {source && (
            <div className="designer-frame row wrap">
              {framable ? (
                <>
                  <label className="small row grow">
                    Zoom
                    <input
                      type="range"
                      min={MIN_ZOOM}
                      max={MAX_ZOOM}
                      step={0.05}
                      value={zoom}
                      onChange={(e) => frame({ zoom: Number(e.target.value) })}
                    />
                    <span className="mono">{zoom.toFixed(1)}×</span>
                  </label>
                  <button
                    type="button"
                    className="btn small icon quiet"
                    aria-label="Turn left"
                    title="Turn left"
                    onClick={() => turn(-1)}
                  >
                    ↺
                  </button>
                  <button
                    type="button"
                    className="btn small icon quiet"
                    aria-label="Turn right"
                    title="Turn right"
                    onClick={() => turn(1)}
                  >
                    ↻
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={
                      design.picture.turn === "auto" && zoom === 1 && !design.picture.x && !design.picture.y
                    }
                    onClick={() => frame({ turn: "auto", zoom: 1, x: 0, y: 0 })}
                  >
                    Reset
                  </button>
                  <p className="small muted designer-hint">
                    Drag the picture to move it; zoom with the slider (or the mouse wheel on it).
                  </p>
                </>
              ) : (
                <p className="small muted">An icon is drawn whole, as line art: nothing to frame.</p>
              )}
            </div>
          )}

          <div className="designer-actions stack">
            <div className="row wrap">
              <button
                type="button"
                className="btn main"
                disabled={Boolean(busy)}
                onClick={() => void saveAndLeave()}
              >
                {busy ?? (editing ? "Save changes" : `Save on ${thing.id}`)}
              </button>
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy)}
                onClick={() => void saveAndPrint()}
              >
                <Icon name="print" /> Save and print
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
                className="btn ghost small"
                disabled={!shown}
                onClick={() => void download()}
              >
                Download PNG
              </button>
            </div>
            <p className="small muted">
              The saved label keeps these exact dots, so a reprint matches; Edit brings this designer back.
            </p>
            {error && <p className="labels-error small">{error}</p>}
          </div>
          <PrinterPanel />
        </div>

        <div className="designer-controls stack">
          <section className="stack">
            <h2 className="eyebrow">Template</h2>
            <div className="designer-templates">
              {TEMPLATES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="designer-template"
                  aria-pressed={t.id === design.template}
                  onClick={() => pickTemplate(t)}
                >
                  {cards[t.id] ? <img src={cards[t.id]} alt="" /> : <span className="designer-blank" />}
                  <span className="designer-template-name">{t.name}</span>
                </button>
              ))}
            </div>
            <p className="small muted">{template.hint}</p>
          </section>

          {template.picture && (
            <section className="stack">
              <h2 className="eyebrow">Picture</h2>
              <div className="designer-pictures" role="group" aria-label="Picture">
                <PictureButton
                  label="Automatic"
                  note={
                    owner && template.picture.from === "owner"
                      ? `${owner.name}'s cut-out or cover`
                      : "Cut-out or cover"
                  }
                  on={design.picture.asset === "auto"}
                  onPick={() => frame({ asset: "auto", turn: "auto", zoom: 1, x: 0, y: 0 })}
                >
                  <Icon name="sparkle" />
                </PictureButton>
                <PictureButton
                  label="No picture"
                  note={template.id === "cable-picture" ? "The name instead" : "Just the text"}
                  on={design.picture.asset === "none"}
                  onPick={() => frame({ asset: "none" })}
                >
                  <Icon name="x" />
                </PictureButton>
              </div>
              {[
                { title: owner ? `From ${owner.name}` : null, list: ownerChoices },
                { title: owner ? `Its own` : null, list: ownChoices },
              ].map(
                (g, i) =>
                  g.list.length > 0 && (
                    <div key={i} className="stack">
                      {g.title && <span className="small muted">{g.title}</span>}
                      <div className="designer-pictures" role="group" aria-label={g.title ?? "Pictures"}>
                        {g.list.map((c) => (
                          <ChoiceButton
                            key={c.assetId}
                            c={c}
                            on={design.picture.asset === c.assetId}
                            onPick={() => frame({ asset: c.assetId, turn: "auto", zoom: 1, x: 0, y: 0 })}
                          />
                        ))}
                      </div>
                    </div>
                  ),
              )}
              {!thing.choices.length && (
                <p className="small muted">
                  No pictures yet: add a photo or an icon on{" "}
                  <Link to={`/t/${thing.id}#pictures`}>its page</Link>
                  {owner ? (
                    <>
                      {" "}
                      or on <Link to={`/t/${owner.id}#pictures`}>{owner.name}</Link>
                    </>
                  ) : null}
                  .
                </p>
              )}
            </section>
          )}

          {template.options.map((o) => {
            if (o.key === "style" && !framable) return null;
            const value = design.options[o.key] ?? o.default;
            const setValue = (v: string) => change({ options: { ...design.options, [o.key]: v } });
            return (
              <section key={o.key} className="stack">
                <h2 className="eyebrow">{o.label}</h2>
                <div className="chips" role="group" aria-label={o.label}>
                  {o.kind === "choice"
                    ? o.choices.map((c) => (
                        <button
                          key={c.value}
                          type="button"
                          className="chip"
                          aria-pressed={value === c.value}
                          onClick={() => setValue(c.value)}
                        >
                          {c.label}
                        </button>
                      ))
                    : fieldChoices.map((f) => {
                        const set = new Set(value.split(",").filter(Boolean));
                        const on = set.has(f.key);
                        return (
                          <button
                            key={f.key}
                            type="button"
                            className="chip"
                            aria-pressed={on}
                            onClick={() => {
                              if (on) set.delete(f.key);
                              else set.add(f.key);
                              setValue([...set].join(","));
                            }}
                          >
                            {f.label}
                          </button>
                        );
                      })}
                  {o.kind === "fields" && !fieldChoices.length && (
                    <span className="small muted">No short fields filled in.</span>
                  )}
                </div>
                {o.key === "code" && value === "qr-link" && (
                  <p className="small muted">
                    Opens {linkBase()}/t/{thing.id}
                  </p>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </main>
  );
}

function PictureButton({
  label,
  note,
  on,
  onPick,
  children,
}: {
  label: string;
  note: string;
  on: boolean;
  onPick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="designer-picture" aria-pressed={on} title={note} onClick={onPick}>
      <span className="designer-picture-art">{children}</span>
      <span className="designer-picture-name">{label}</span>
    </button>
  );
}

function ChoiceButton({ c, on, onPick }: { c: PictureChoice; on: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      className="designer-picture"
      aria-pressed={on}
      title={`${ROLE_LABEL[c.role]} ${c.assetId}`}
      onClick={onPick}
    >
      <span className="designer-picture-art">
        <img src={c.thumb} alt="" className={c.vector || c.role === "cutout" ? "contain" : ""} />
      </span>
      <span className="designer-picture-name">{ROLE_LABEL[c.role]}</span>
    </button>
  );
}
