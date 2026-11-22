import { useEffect, useRef, useState } from "react";
import { PageHead } from "../ui/parts.tsx";
import { LOOKS, type Hit, type Look } from "../scan/scan.ts";
import type { FromWorker, ToWorker } from "../scan/scan.worker.ts";

/** Frames are cropped to the centre square and scaled to at most this many pixels a side. */
const MAX_SIDE = 960;
const NAMES: Record<Look, string> = {
  porthole: "Porthole",
  tumbler: "Tumbler",
  corona: "Corona",
  seedhead: "Seedhead",
  encoder: "Encoder",
  stitch: "Stitch",
};
type Pick = Look | "any";
const PICK_KEY = "burrow.scan.variant";
const ALL_KEY = "burrow.scan.all";
/** All-codes mode lists every ID read within this long of the latest read. */
const KEEP_MS = 3000;

const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // Storage blocked: the defaults are fine.
  }
};
const store = (key: string, v: string) => {
  try {
    localStorage.setItem(key, v);
  } catch {
    // Not remembered, that's all.
  }
};
const readPick = (): Pick => {
  const v = stored(PICK_KEY);
  return v === "any" || LOOKS.includes(v as Look) ? (v as Pick) : "porthole";
};
const looksFor = (p: Pick): Look[] => (p === "any" ? [...LOOKS] : [p]);
const label = (id: number) => `B-${String(id).padStart(4, "0")}`;

type Read = Hit & { at: number; ms: number };

/** Fold a frame's hits into what is on screen: the latest one, or every ID seen lately. */
function merge(prev: Read[], hits: Hit[], ms: number, all: boolean): Read[] {
  if (!hits.length) return prev;
  const at = Date.now();
  const fresh = hits.map((h) => ({ ...h, at, ms }));
  if (!all) return fresh.slice(0, 1);
  const keep = prev.filter((r) => at - r.at < KEEP_MS && !hits.some((h) => h.id === r.id));
  return [...keep, ...fresh].toSorted((a, b) => a.id - b.id);
}

/**
 * Experimental label code scanner (D-041, D-042): the phone camera, one look at a time (or all of
 * them), and the IDs it reads. Nothing else happens with the IDs yet.
 */
export function Scan() {
  const video = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [pick, setPick] = useState<Pick>(readPick);
  const pickRef = useRef(pick);
  const [all, setAll] = useState(() => stored(ALL_KEY) === "1");
  const allRef = useRef(all);
  const [status, setStatus] = useState("Loading the decoder…");
  const [error, setError] = useState<string | null>(null);
  const [reads, setReads] = useState<Read[]>([]);
  const [stats, setStats] = useState<{ fps: number; ms: number } | null>(null);
  const [zoom, setZoom] = useState<{ min: number; max: number; step: number; value: number } | null>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    pickRef.current = pick;
    store(PICK_KEY, pick);
  }, [pick]);
  useEffect(() => {
    allRef.current = all;
    store(ALL_KEY, all ? "1" : "0");
  }, [all]);
  const chooseAll = (v: boolean) => {
    setAll(v);
    if (!v) setReads((r) => r.slice(-1));
  };

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let raf = 0;
    const worker = new Worker(new URL("../scan/scan.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.addEventListener("error", (e) => setError(`The decoder failed to load: ${e.message}`));
    const frames: number[] = [];

    const send = async () => {
      const v = video.current;
      if (stopped || !v || v.readyState < 2 || !v.videoWidth) {
        raf = requestAnimationFrame(() => void send());
        return;
      }
      const side = Math.min(v.videoWidth, v.videoHeight);
      const out = Math.min(side, MAX_SIDE);
      const bitmap = await createImageBitmap(
        v,
        (v.videoWidth - side) / 2,
        (v.videoHeight - side) / 2,
        side,
        side,
        { resizeWidth: out, resizeHeight: out, resizeQuality: "high" },
      );
      const msg: ToWorker = { bitmap, looks: looksFor(pickRef.current), all: allRef.current, tag: "camera" };
      worker.postMessage(msg, [bitmap]);
    };

    worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
      if (stopped) return;
      if (data.type === "error") {
        setError(data.message);
        if (data.tag === "camera") raf = requestAnimationFrame(() => void send());
        return;
      }
      if (data.type === "ready") {
        setStatus(`Decoder ready in ${(data.ms / 1000).toFixed(1)} s. Starting the camera…`);
        void start();
        return;
      }
      if (data.tag === "photo") {
        setPhoto(data.hits.length ? null : "No code found in that photo.");
        // A photo stands on its own: it replaces what the camera read.
        setReads(merge([], data.hits, data.ms, allRef.current));
        return;
      }
      const t = performance.now();
      frames.push(t);
      while (frames.length && frames[0]! < t - 2000) frames.shift();
      setStats({ fps: frames.length / 2, ms: data.ms });
      draw(data.hits, data.w);
      setReads((prev) => merge(prev, data.hits, data.ms, allRef.current));
      raf = requestAnimationFrame(() => void send());
    });

    const draw = (hits: Hit[], side: number) => {
      const c = overlay.current;
      if (!c) return;
      const box = c.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(box * dpr)) c.width = c.height = Math.round(box * dpr);
      const ctx = c.getContext("2d")!;
      ctx.clearRect(0, 0, c.width, c.height);
      const s = (box / side) * dpr;
      ctx.lineWidth = 3 * dpr;
      ctx.strokeStyle = ctx.fillStyle = "#2f9e44";
      ctx.font = `600 ${13 * dpr}px ui-monospace, monospace`;
      ctx.textAlign = "center";
      for (const h of hits) {
        const o = h.outline;
        ctx.beginPath();
        let top: [number, number];
        if (o.kind === "ellipse") {
          const { cx, cy, d1, d2, angle } = o;
          ctx.ellipse(cx * s, cy * s, (d1 / 2) * s, (d2 / 2) * s, (angle * Math.PI) / 180, 0, 2 * Math.PI);
          top = [cx * s, (cy - Math.max(d1, d2) / 2) * s];
        } else {
          o.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * s, y * s) : ctx.moveTo(x * s, y * s)));
          ctx.closePath();
          top = [
            (o.pts.reduce((a, p) => a + p[0], 0) / o.pts.length) * s,
            Math.min(...o.pts.map((p) => p[1])) * s,
          ];
        }
        ctx.stroke();
        // Names each code in all-codes mode, where several can be in view.
        if (hits.length > 1) {
          const ty = Math.max(14 * dpr, top[1] - 6 * dpr);
          ctx.lineWidth = 4 * dpr;
          ctx.strokeStyle = "#fff";
          ctx.strokeText(label(h.id), top[0], ty);
          ctx.fillText(label(h.id), top[0], ty);
          ctx.lineWidth = 3 * dpr;
          ctx.strokeStyle = "#2f9e44";
        }
      }
    };

    const start = async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setError("The camera needs a secure page: open Burrow over https (or localhost).");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
      } catch (e) {
        setError(`No camera: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const tr = stream.getVideoTracks()[0] ?? null;
      track.current = tr;
      const caps = (tr?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
        zoom?: { min: number; max: number; step: number };
      };
      if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        const settings = tr!.getSettings() as MediaTrackSettings & { zoom?: number };
        setZoom({ ...caps.zoom, value: settings.zoom ?? caps.zoom.min });
      }
      const v = video.current!;
      v.srcObject = stream;
      await v.play().catch(() => {});
      setStatus("Looking for a code…");
      void send();
    };

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      worker.terminate();
      workerRef.current = null;
      stream?.getTracks().forEach((t) => t.stop());
      track.current = null;
    };
  }, []);

  /** A photo from the gallery (or a test image): read whole, scaled to at most 1600 px. */
  const readPhoto = async (file: File) => {
    const worker = workerRef.current;
    if (!worker) return;
    setPhoto("Reading the photo…");
    const img = await createImageBitmap(file);
    const s = Math.min(1, 1600 / Math.max(img.width, img.height));
    const bitmap =
      s < 1
        ? await createImageBitmap(img, {
            resizeWidth: Math.round(img.width * s),
            resizeHeight: Math.round(img.height * s),
            resizeQuality: "high",
          })
        : img;
    if (bitmap !== img) img.close();
    const msg: ToWorker = { bitmap, looks: looksFor(pick), all, tag: "photo" };
    worker.postMessage(msg, [bitmap]);
  };

  const setZoomValue = (value: number) => {
    setZoom((z) => (z ? { ...z, value } : z));
    void track.current
      ?.applyConstraints({ advanced: [{ zoom: value } as MediaTrackConstraintSet] })
      .catch(() => {});
  };

  const isFresh = (r: Read) => now - r.at < 1500;
  const last = reads.at(-1);
  const fresh = reads.some(isFresh);
  const detail = (r: Read) =>
    [NAMES[r.look], r.size, r.direct ? "first read" : "after alignment search", `${r.ms} ms`]
      .filter(Boolean)
      .join(" · ");

  return (
    <main className="page narrow scan">
      <PageHead
        title="Code scanner"
        lede="Experimental. Point the camera at a round code or a Stitch label from the label lab and pick which look it is."
      />
      <div className="chips" role="group" aria-label="Which code">
        {LOOKS.map((v) => (
          <button key={v} type="button" className="chip" aria-pressed={pick === v} onClick={() => setPick(v)}>
            {NAMES[v]}
          </button>
        ))}
        <button type="button" className="chip" aria-pressed={pick === "any"} onClick={() => setPick("any")}>
          Any (slower)
        </button>
      </div>
      <div className="chips" role="group" aria-label="How many">
        <button type="button" className="chip" aria-pressed={!all} onClick={() => chooseAll(false)}>
          First code
        </button>
        <button type="button" className="chip" aria-pressed={all} onClick={() => chooseAll(true)}>
          All codes in view
        </button>
      </div>

      <section className="scan-result" aria-live="polite">
        {all && reads.length ? (
          <ul className="scan-list">
            {reads.map((r) => (
              <li key={r.id} className={isFresh(r) ? "" : "stale"}>
                <span className="mono">{label(r.id)}</span>
                <span className="small muted">{detail(r)}</span>
              </li>
            ))}
          </ul>
        ) : last ? (
          <>
            <div className={`scan-id mono${fresh ? "" : " stale"}`}>{label(last.id)}</div>
            <div className="small muted">
              {detail(last)}
              {!fresh && ` · ${Math.round((now - last.at) / 1000)} s ago`}
            </div>
          </>
        ) : (
          <div className="muted">{error ? null : status}</div>
        )}
        {error && <div className="scan-error">{error}</div>}
        {photo && <div className="muted">{photo}</div>}
        {stats && (
          <div className="small muted mono">
            {stats.fps.toFixed(1)} frames/s · last frame {stats.ms} ms
          </div>
        )}
      </section>

      <div className={`scan-view${fresh ? " hit" : ""}`}>
        <video ref={video} muted playsInline aria-label="Camera" />
        <canvas ref={overlay} aria-hidden="true" />
      </div>

      {zoom && (
        <label className="scan-zoom">
          <span className="small muted">Zoom</span>
          <input
            type="range"
            min={zoom.min}
            max={zoom.max}
            step={zoom.step || 0.1}
            value={zoom.value}
            onChange={(e) => setZoomValue(Number(e.target.value))}
          />
          <span className="mono small">{zoom.value.toFixed(1)}×</span>
        </label>
      )}

      <label className="btn ghost scan-photo">
        Read a photo instead
        <input
          type="file"
          accept="image/*"
          className="sr-only"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void readPhoto(f);
          }}
        />
      </label>
    </main>
  );
}
