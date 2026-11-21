import { useEffect, useRef, useState } from "react";
import { PageHead } from "../ui/parts.tsx";
import { VARIANTS, type Found, type Variant } from "../scan/roundcodes.ts";
import type { FromWorker, ToWorker } from "../scan/scan.worker.ts";

/** Frames are cropped to the centre square and scaled to at most this many pixels a side. */
const MAX_SIDE = 960;
const NAMES: Record<Variant, string> = {
  porthole: "Porthole",
  tumbler: "Tumbler",
  corona: "Corona",
  seedhead: "Seedhead",
  encoder: "Encoder",
};
type Pick = Variant | "any";
const PICK_KEY = "burrow.scan.variant";

const readPick = (): Pick => {
  try {
    const v = localStorage.getItem(PICK_KEY);
    if (v === "any" || VARIANTS.includes(v as Variant)) return v as Pick;
  } catch {
    // Storage blocked: the default is fine.
  }
  return "porthole";
};

type Read = Found & { at: number; ms: number };

/**
 * Experimental round code scanner (D-041): the phone camera, one look at a time, and the ID it
 * reads. Nothing else happens with the ID yet.
 */
export function Scan() {
  const video = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [pick, setPick] = useState<Pick>(readPick);
  const pickRef = useRef(pick);
  const [status, setStatus] = useState("Loading the decoder…");
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<Read | null>(null);
  const [stats, setStats] = useState<{ fps: number; ms: number } | null>(null);
  const [zoom, setZoom] = useState<{ min: number; max: number; step: number; value: number } | null>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    pickRef.current = pick;
    try {
      localStorage.setItem(PICK_KEY, pick);
    } catch {
      // Not remembered, that's all.
    }
  }, [pick]);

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
      const variants = pickRef.current === "any" ? [...VARIANTS] : [pickRef.current];
      worker.postMessage({ bitmap, variants, tag: "camera" } satisfies ToWorker, [bitmap]);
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
        setPhoto(data.found ? null : "No code found in that photo.");
        if (data.found) setLast({ ...data.found, at: Date.now(), ms: data.ms });
        return;
      }
      const t = performance.now();
      frames.push(t);
      while (frames.length && frames[0]! < t - 2000) frames.shift();
      setStats({ fps: frames.length / 2, ms: data.ms });
      draw(data.found, data.w);
      if (data.found) setLast({ ...data.found, at: Date.now(), ms: data.ms });
      raf = requestAnimationFrame(() => void send());
    });

    const draw = (found: Found | null, side: number) => {
      const c = overlay.current;
      if (!c) return;
      const box = c.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(box * dpr)) c.width = c.height = Math.round(box * dpr);
      const ctx = c.getContext("2d")!;
      ctx.clearRect(0, 0, c.width, c.height);
      if (!found) return;
      const s = (box / side) * dpr;
      const { cx, cy, d1, d2, angle } = found.ellipse;
      ctx.lineWidth = 3 * dpr;
      ctx.strokeStyle = "#2f9e44";
      ctx.beginPath();
      ctx.ellipse(cx * s, cy * s, (d1 / 2) * s, (d2 / 2) * s, (angle * Math.PI) / 180, 0, 2 * Math.PI);
      ctx.stroke();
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
    const variants = pick === "any" ? [...VARIANTS] : [pick];
    worker.postMessage({ bitmap, variants, tag: "photo" } satisfies ToWorker, [bitmap]);
  };

  const setZoomValue = (value: number) => {
    setZoom((z) => (z ? { ...z, value } : z));
    void track.current
      ?.applyConstraints({ advanced: [{ zoom: value } as MediaTrackConstraintSet] })
      .catch(() => {});
  };

  const fresh = last && now - last.at < 1500;

  return (
    <main className="page narrow scan">
      <PageHead
        title="Round code scanner"
        lede="Experimental. Point the camera at a round code from the label lab and pick which look it is."
      />
      <div className="chips" role="group" aria-label="Which code">
        {VARIANTS.map((v) => (
          <button key={v} type="button" className="chip" aria-pressed={pick === v} onClick={() => setPick(v)}>
            {NAMES[v]}
          </button>
        ))}
        <button type="button" className="chip" aria-pressed={pick === "any"} onClick={() => setPick("any")}>
          Any (slower)
        </button>
      </div>

      <section className="scan-result" aria-live="polite">
        {last ? (
          <>
            <div className={`scan-id mono${fresh ? "" : " stale"}`}>B-{String(last.id).padStart(4, "0")}</div>
            <div className="small muted">
              {NAMES[last.variant]} · {last.direct ? "first read" : "after alignment search"} · {last.ms} ms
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
