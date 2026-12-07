/**
 * Ways to get a label out (D-045). A printer takes finished 1-bit rasters; how it talks to the
 * hardware is its own business. Today: a Niimbot over Web Bluetooth (niimbluelib, loaded only when
 * used) and "as a picture" (download, or the phone's share sheet into any printer app).
 * A print bridge on the network (brother_ql, CUPS) would be one more `Printer`.
 */
import type { Raster } from "./canvas.ts";

export type PrintJob = { rasters: Raster[]; copies: number; density: number };
export type Progress = (done: number, total: number) => void;

export interface Printer {
  /** Stable per device (serial when it has one): the key its nudge is saved under. */
  id: string;
  /** Dots per inch the rasters must be drawn at. */
  dpi: number;
  /** What the print head can reach, in mm across (a wider label loses its edges). */
  headMm: number | null;
  name: string;
  /** Battery and the like, for the status line. */
  status?: string;
  /** Head width in dots, as the printer reports it (a diagnostic for off-centre prints). */
  headDots?: number;
  print(job: PrintJob, progress?: Progress): Promise<void>;
  disconnect(): Promise<void>;
  onDisconnect(cb: () => void): void;
}

/** Drawing resolution when no printer is connected yet: the Niimbot B1's. */
export const DEFAULT_DPI = 203;

export const hasWebBluetooth = () =>
  typeof navigator !== "undefined" && "bluetooth" in navigator && window.isSecureContext;

/** Ask the browser for a Niimbot (shows the Bluetooth picker) and connect to it. */
export async function connectNiimbot(): Promise<Printer> {
  const { connectNiimbot } = await import("./niimbot.ts");
  return connectNiimbot();
}

const NUDGE_KEY = "burrow.labels.nudge";

/** Sideways nudge for a printer, mm (+ = right as in the preview): a steady offset it prints with. */
export function savedNudge(id: string): number {
  try {
    const all = JSON.parse(localStorage.getItem(NUDGE_KEY) ?? "{}") as Record<string, number>;
    return typeof all[id] === "number" ? all[id] : 0;
  } catch {
    return 0;
  }
}

export function saveNudge(id: string, mm: number) {
  try {
    const all = JSON.parse(localStorage.getItem(NUDGE_KEY) ?? "{}") as Record<string, number>;
    localStorage.setItem(NUDGE_KEY, JSON.stringify({ ...all, [id]: mm }));
  } catch {
    // Not remembered, that's all.
  }
}
