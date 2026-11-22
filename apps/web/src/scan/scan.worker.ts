/// <reference lib="webworker" />
/**
 * Decodes round codes off the main thread. OpenCV.js (~11 MB with its WASM inlined) is loaded
 * here only, so the rest of the app never pays for it.
 */
import cvModule from "@techstark/opencv-js";
import type * as CV from "@techstark/opencv-js";
import { scanImage, type Hit, type Look } from "./scan.ts";

/** `tag` comes back with the result: camera frames and picked photos share the worker. */
export type ToWorker = { bitmap: ImageBitmap; looks: Look[]; all: boolean; tag: "camera" | "photo" };
export type FromWorker =
  | { type: "ready"; ms: number }
  | { type: "result"; tag: ToWorker["tag"]; hits: Hit[]; ms: number; w: number; h: number }
  | { type: "error"; tag?: ToWorker["tag"]; message: string };

const post = (m: FromWorker) => postMessage(m);
const started = performance.now();

// Resolve with a box: the Emscripten module has its own `then`, so resolving with it directly
// makes the promise chase it forever.
const ready: Promise<{ cv: typeof CV }> = new Promise((resolve) => {
  const cv = cvModule as typeof CV & { onRuntimeInitialized?: () => void };
  if (cv.Mat) resolve({ cv });
  else cv.onRuntimeInitialized = () => resolve({ cv });
});
ready.then(
  () => post({ type: "ready", ms: Math.round(performance.now() - started) }),
  (e: unknown) => post({ type: "error", message: String(e) }),
);

let canvas: OffscreenCanvas | null = null;

onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  const { cv } = await ready;
  const { bitmap, looks, all, tag } = data;
  const t = performance.now();
  const { width: w, height: h } = bitmap;
  if (!canvas || canvas.width !== w || canvas.height !== h) canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = cv.matFromImageData(ctx.getImageData(0, 0, w, h));
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  try {
    const hits = scanImage(cv, gray, looks, all);
    post({ type: "result", tag, hits, ms: Math.round(performance.now() - t), w, h });
  } catch (e) {
    post({ type: "error", tag, message: String(e) });
  } finally {
    gray.delete();
  }
};
