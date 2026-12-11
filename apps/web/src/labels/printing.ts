/**
 * The connected printer and the person's printing settings (D-045, D-049), shared by the
 * designer, the thing page and the print queue. The Bluetooth link lives in this module, so it
 * survives moving between pages.
 */
import { useSyncExternalStore } from "react";
import { shiftRaster } from "./alignment.ts";
import type { Raster } from "./canvas.ts";
import { connectNiimbot, savedNudge, type Printer, type Progress } from "./printers.ts";
import type { Options } from "./templates.ts";

const KEY = "burrow.labels";
/** Remembered between visits: the last template, each template's options, darkness. */
export type Prefs = { template?: string; options?: Record<string, Options>; density?: number };

export const prefs = (): Prefs => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Prefs;
  } catch {
    return {};
  }
};
export const savePrefs = (p: Prefs) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...prefs(), ...p }));
  } catch {
    // Not remembered, that's all.
  }
  notify();
};

let printer: Printer | null = null;
let version = 0;
const listeners = new Set<() => void>();
const notify = () => {
  version++;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const usePrinter = () => useSyncExternalStore(subscribe, () => printer);
/** Re-render when printing settings change (darkness, nudge). */
export const usePrefsVersion = () => useSyncExternalStore(subscribe, () => version);
export const prefsChanged = notify;

export const currentPrinter = () => printer;

/** Show the Bluetooth picker and connect. Throws NotFoundError if the picker was cancelled. */
export async function connect(): Promise<Printer> {
  const next = await connectNiimbot();
  next.onDisconnect(() => {
    if (printer === next) {
      printer = null;
      notify();
    }
  });
  printer = next;
  notify();
  return next;
}

export async function disconnect() {
  const p = printer;
  printer = null;
  notify();
  await p?.disconnect();
}

/**
 * Print on the connected printer (connecting first if needed), with its saved nudge and the
 * remembered darkness. `make` draws the rasters at the printer's dpi, known once connected.
 */
export async function print(make: (dpi: number) => Promise<Raster[]>, copies: number, progress?: Progress) {
  const p = printer ?? (await connect());
  const rasters = await make(p.dpi);
  const nudge = savedNudge(p.id);
  await p.print(
    { rasters: rasters.map((r) => shiftRaster(r, nudge)), copies, density: prefs().density ?? 3 },
    progress,
  );
}

/** A picker cancelled on purpose isn't an error worth showing. */
export const isCancel = (e: unknown) => e instanceof DOMException && e.name === "NotFoundError";
