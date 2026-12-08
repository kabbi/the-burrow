// Read-only offline copy (D-047). The server packs everything the read-only screens need
// (GET /api/offline/pack); this file stores each answer in the service worker's cache under the
// path the app asks for, plus the cover thumbnails. public/sw.js serves them when the network
// fails and marks them with `x-burrow-offline`, which `noteAnswer` turns into the banner.
// Nothing here touches the browser at import time: apps/tui imports lib/api.ts's neighbours.

import { useSyncExternalStore } from "react";

const API_CACHE = "burrow-api";
const MEDIA_CACHE = "burrow-media";
const STATUS_KEY = "burrow.offline";
const CHECK_EVERY_MS = 10 * 60_000;

export interface PackStatus {
  version: string;
  builtAt: string;
  things: number;
  pictures: number;
  checkedAt: string;
}

interface Pack {
  version: string;
  unchanged?: boolean;
  builtAt: string;
  things: number;
  responses: Record<string, unknown>;
  media: string[];
}

// ---------------------------------------------------------------- what the screen shows

/** null: answers come live. Otherwise when the copy being shown was saved ("unknown" if not known). */
let showingSaved: string | null = null;
const listeners = new Set<() => void>();
function setShowing(v: string | null) {
  if (v === showingSaved) return;
  showingSaved = v;
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Every API answer passes here: the service worker marks saved copies. */
export function noteAnswer(res: Response) {
  const mark = res.headers.get("x-burrow-offline");
  if (mark === null) setShowing(null);
  else if (mark === "unknown") noteNoNetwork();
  else setShowing(mark);
}

/** Offline without a date for this answer (nothing saved for it): keep the best date we know. */
export function noteNoNetwork() {
  if (showingSaved === null || showingSaved === "unknown") setShowing(packStatus()?.builtAt ?? "unknown");
}

/** When the saved copy on screen was made, or null while Burrow answers live. */
export const useShowingSaved = () => useSyncExternalStore(subscribe, () => showingSaved);

// ---------------------------------------------------------------- keeping the copy fresh

export function packStatus(): PackStatus | null {
  try {
    return JSON.parse(localStorage.getItem(STATUS_KEY) ?? "null") as PackStatus | null;
  } catch {
    return null;
  }
}

/** Only with a service worker in charge: without one nobody would read the copy. */
export const offlineAvailable = () =>
  typeof navigator !== "undefined" && Boolean(navigator.serviceWorker?.controller) && "caches" in window;

let running: Promise<PackStatus | null> | null = null;

/** Fetch the pack if Burrow changed since the last one, and store it. One at a time. */
export function syncOffline(): Promise<PackStatus | null> {
  running ??= doSync().finally(() => (running = null));
  return running;
}

async function doSync(): Promise<PackStatus | null> {
  if (!offlineAvailable()) return null;
  // The worker wipes the copy on sign-out: then the old version means nothing.
  const intact = await caches.match("/api/offline/things", { cacheName: API_CACHE });
  const before = intact ? packStatus() : null;
  const res = await fetch(`/api/offline/pack?have=${encodeURIComponent(before?.version ?? "")}`);
  if (!res.ok) return before;
  const pack = (await res.json()) as Pack;
  const checkedAt = new Date().toISOString();
  if (pack.unchanged && before) return save({ ...before, checkedAt });

  const api = await caches.open(API_CACHE);
  const keep = new Set<string>();
  for (const [path, body] of Object.entries(pack.responses)) {
    const url = new URL(`/api${path}`, location.origin).href;
    keep.add(url);
    await api.put(
      url,
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json", "x-burrow-saved-at": pack.builtAt },
      }),
    );
  }
  // Things that are gone (archived, merged) shouldn't open offline.
  for (const req of await api.keys()) {
    const p = new URL(req.url).pathname;
    if (p.startsWith("/api/things") && !keep.has(req.url)) await api.delete(req);
  }

  await savePictures(pack.media);
  return save({
    version: pack.version,
    builtAt: pack.builtAt,
    things: pack.things,
    pictures: pack.media.length,
    checkedAt,
  });
}

/** Cover thumbnails: fetch the missing ones (a few at a time), drop the ones no longer used. */
async function savePictures(urls: string[]) {
  const cache = await caches.open(MEDIA_CACHE);
  const want = new Set(urls.map((u) => new URL(u, location.origin).href));
  const have = new Set((await cache.keys()).map((r) => r.url));
  for (const u of have) if (!want.has(u)) await cache.delete(u);
  const missing = [...want].filter((u) => !have.has(u));
  const worker = async () => {
    for (let u = missing.pop(); u; u = missing.pop()) {
      const res = await fetch(u).catch(() => null);
      if (res?.ok) await cache.put(u, res);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

function save(s: PackStatus): PackStatus {
  try {
    localStorage.setItem(STATUS_KEY, JSON.stringify(s));
  } catch {
    // private mode: it just checks again next time
  }
  return s;
}

/** While signed in: refresh now, when the network comes back, and every 10 minutes in view. */
export function keepOfflineCopy(): () => void {
  const run = () => void syncOffline().catch(() => {});
  const onVisible = () => {
    const last = packStatus()?.checkedAt;
    if (document.visibilityState === "visible" && (!last || Date.now() - Date.parse(last) > CHECK_EVERY_MS))
      run();
  };
  run();
  const timer = setInterval(onVisible, CHECK_EVERY_MS);
  window.addEventListener("online", run);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(timer);
    window.removeEventListener("online", run);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/** Signing out: the copy goes too (the worker also wipes it when the server says nobody's in). */
export async function forgetOfflineCopy() {
  try {
    localStorage.removeItem(STATUS_KEY);
  } catch {
    // nothing to forget
  }
  if ("caches" in window) await Promise.all([caches.delete(API_CACHE), caches.delete(MEDIA_CACHE)]);
}
