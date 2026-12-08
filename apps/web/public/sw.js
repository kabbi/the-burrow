// Burrow's service worker (D-046): makes the web app installable, keeps the app shell and its
// hashed bundles so it opens fast (and opens at all on a flaky connection), and receives things
// shared from other apps (manifest share_target → POST /share).
//
// It never caches /api or /media: data stays online-only for now (an offline read-only cache is
// in docs/ideas.md). Plain JS on purpose: it's served as-is from public/, no build step.

const SHELL = "burrow-shell-v1";
const ASSETS = "burrow-assets-v1";
const SHARE = "burrow-share";
const MAX_ASSETS = 150;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(["/", "/manifest.webmanifest", "/burrow.svg", "/icons/icon-192.png"]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL, ASSETS, SHARE]);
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
  if (req.method !== "GET") return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) return;

  // Pages: always the network (a deploy shows up at once), the cached shell when offline.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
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
