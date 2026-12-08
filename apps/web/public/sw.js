// Burrow's service worker (D-046, D-047): makes the web app installable, keeps the app shell and
// its hashed bundles, receives things shared from other apps (manifest share_target → POST
// /share), and keeps a read-only copy of Burrow's data for when the server can't be reached.
//
// Data (D-047): API reads go to the network first; each answer is kept in API_CACHE under its
// path, and lib/offline.ts fills the same cache from GET /api/offline/pack. When the network
// fails (or hangs), the kept answer is served with an `x-burrow-offline` header (when it was
// saved), and search runs here over the packed things. Never kept: paperless, the AI log, tokens,
// the DB browser, sign-in. Signing out (or an /auth/state saying "nobody") wipes the data.
// Plain JS on purpose: it's served as-is from public/, no build step.

const SHELL = "burrow-shell-v1";
const ASSETS = "burrow-assets-v1";
const SHARE = "burrow-share";
const API_CACHE = "burrow-api";
const MEDIA_CACHE = "burrow-media";
const MAX_ASSETS = 150;
/** How long a read waits for the network before showing the saved copy. */
const NETWORK_WAIT_MS = 4000;
/** API paths never kept (prefixes after /api). */
const NEVER = [
  "/papers",
  "/ai",
  "/tokens",
  "/db",
  "/v1",
  "/tui",
  "/preview",
  "/offline",
  "/auth/",
  "/account/",
  "/icons",
];
const SAVED_AT = "x-burrow-saved-at";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(["/", "/manifest.webmanifest", "/burrow.svg", "/icons/icon-192.png"]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL, ASSETS, SHARE, API_CACHE, MEDIA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.method === "POST" && url.pathname === "/share") {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    event.respondWith(fetch(req).finally(forgetData));
    return;
  }
  if (req.method !== "GET") return;

  if (url.pathname === "/api/auth/state") {
    event.respondWith(authState(req));
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    const path = url.pathname.slice(4);
    if (!NEVER.some((p) => path.startsWith(p))) event.respondWith(apiRead(req, url));
    return;
  }
  // Content-addressed files: the saved thumbnail if there is one, else the network (not kept:
  // full-size photos would fill the phone; lib/offline.ts saves the thumbnails it wants).
  if (url.pathname.startsWith("/media/")) {
    event.respondWith(caches.match(req, { cacheName: MEDIA_CACHE }).then((hit) => hit ?? fetch(req)));
    return;
  }

  // Pages: always the network (a deploy shows up at once), the cached shell when offline.
  if (req.mode === "navigate") {
    event.respondWith(
      withTimeout(fetch(req), NETWORK_WAIT_MS)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/", { cacheName: SHELL }).then((r) => r ?? Response.error())),
    );
    return;
  }

  // Vite's hashed bundles and fonts never change under the same name: cache first.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(req));
    return;
  }

  // Icons, manifest: the network, falling back to whatever was cached.
  if (url.pathname.startsWith("/icons/") || url.pathname === "/burrow.svg") {
    event.respondWith(fetch(req).catch(() => caches.match(req).then((r) => r ?? Response.error())));
  }
});

/** Rejects if the network takes longer than `ms` (a dead Wi-Fi can hang for a minute). */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** An API read: the network, kept for later; when it fails, the kept copy (or offline search). */
async function apiRead(req, url) {
  const network = fetch(req);
  try {
    const res = await withTimeout(network, NETWORK_WAIT_MS);
    // Search answers aren't kept: offline search runs over the packed things instead.
    if (res.ok && url.pathname !== "/api/search") {
      const copy = res.clone();
      const headers = new Headers(copy.headers);
      headers.set(SAVED_AT, new Date().toISOString());
      const body = await copy.blob();
      caches.open(API_CACHE).then((c) => c.put(req, new Response(body, { headers })));
    }
    return res;
  } catch {
    // The network failed, or is too slow: serve what was saved.
    const saved = await savedAnswer(url);
    if (saved) return saved;
    // Nothing saved for this one: maybe the slow network still answers.
    return network.catch(() =>
      offline(json({ error: "You're offline, and this wasn't saved for offline use.", offline: true }, 503)),
    );
  }
}

async function savedAnswer(url) {
  const cache = await caches.open(API_CACHE);
  if (url.pathname === "/api/search") {
    const pack = await cache.match("/api/offline/things");
    if (!pack) return null;
    const { things } = await pack.json();
    const q = url.searchParams.get("q") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? 20);
    return offline(json({ hits: searchLocal(things, q, limit) }), pack.headers.get(SAVED_AT));
  }
  let hit = await cache.match(url.pathname + url.search);
  // Thing of the day is asked for by the viewer's date: any saved day beats none.
  if (!hit && url.pathname === "/api/today") hit = await cache.match(url.pathname, { ignoreSearch: true });
  return hit ? offline(hit, hit.headers.get(SAVED_AT)) : null;
}

/** Marks an answer as the saved copy, so the page can say it's offline and since when. */
function offline(res, savedAt = null) {
  const headers = new Headers(res.headers);
  headers.set("x-burrow-offline", savedAt ?? "unknown");
  return new Response(res.body, { status: res.status, headers });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Who's signed in. Online: the server's answer, and "nobody" wipes the saved data (signed out
 * elsewhere, session expired). Offline: the last answer, so the app opens.
 */
async function authState(req) {
  try {
    const res = await withTimeout(fetch(req), NETWORK_WAIT_MS);
    if (res.ok) {
      const state = await res.clone().json();
      const cache = await caches.open(API_CACHE);
      if (state.auth && !state.me) await forgetData();
      else await cache.put(req, res.clone());
    }
    return res;
  } catch {
    const saved = await caches.match(req, { cacheName: API_CACHE });
    return saved ? offline(saved, null) : Response.error();
  }
}

async function forgetData() {
  await Promise.all([caches.delete(API_CACHE), caches.delete(MEDIA_CACHE)]);
}

/**
 * Offline search over the packed things: every word must appear in the name, ID, kind, place
 * path, tags or field values; name matches rank first. Rougher than the server's full-text
 * search, enough to find where something is.
 */
function searchLocal(things, q, limit) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const idm = /^\s*(?:b\s*-?\s*)?0*(\d{1,9})\s*$/i.exec(q);
  const id = idm ? `B-${idm[1].padStart(4, "0")}` : null;
  const hits = [];
  for (const t of things) {
    if (t.id === id) {
      hits.push({ thing: t, score: 1000 });
      continue;
    }
    const name = t.name.toLowerCase();
    const rest = [
      t.id,
      t.kind,
      t.position ?? "",
      ...t.path.map((p) => `${p.name} ${p.position ?? ""}`),
      ...t.tags.map((g) => [g.name, ...g.path].join(" ")),
      ...Object.values(t.data ?? {}).filter((v) => typeof v === "string" || typeof v === "number"),
    ]
      .join(" ")
      .toLowerCase();
    let score = 0;
    for (const w of words) {
      if (name.includes(w)) score += name.startsWith(w) || name.includes(` ${w}`) ? 10 : 6;
      else if (rest.includes(w)) score += 1;
      else {
        score = 0;
        break;
      }
    }
    if (score) hits.push({ thing: t, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.thing.name.localeCompare(b.thing.name)).slice(0, limit);
}

async function cacheFirst(req) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    trim(cache);
  }
  return res;
}

/** Old deploys' bundles pile up: keep the newest MAX_ASSETS (keys come back oldest first). */
async function trim(cache) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(k);
}

/**
 * Something shared into Burrow: a link, some text, a photo. The photo waits in a cache for the
 * Add page (it can't travel in a URL); the text goes along as ?name=, which Add turns into a
 * link preview when it's a URL.
 */
async function receiveShare(req) {
  let name = "";
  try {
    const form = await req.formData();
    const pick = (k) => String(form.get(k) ?? "").trim();
    const title = pick("title");
    const text = pick("text");
    // Android apps often put the link in text, after a description.
    const link = pick("url") || text.match(/https?:\/\/\S+/)?.[0] || "";
    name = link || text || title;
    const photo = form.get("photo");
    const cache = await caches.open(SHARE);
    await cache.delete("/share/photo");
    if (photo && typeof photo !== "string" && photo.size > 0)
      await cache.put(
        "/share/photo",
        new Response(photo, {
          headers: {
            "content-type": photo.type || "application/octet-stream",
            "x-filename": encodeURIComponent(photo.name || "shared.jpg"),
          },
        }),
      );
  } catch {
    // a broken share still opens Add
  }
  const q = new URLSearchParams({ shared: "1" });
  if (name) q.set("name", name);
  return Response.redirect(`/add?${q}`, 303);
}
