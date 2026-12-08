// The installable app (D-046): service worker registration and the share-target hand-off.
// The worker itself is public/sw.js.

/** Registers the service worker, in production builds only (it would fight Vite's dev server). */
export function registerServiceWorker() {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((e: unknown) => {
      console.warn("service worker:", e);
    });
  });
}

/** The photo shared into Burrow from another app (sw.js keeps it in a cache), taken once. */
export async function takeSharedPhoto(): Promise<File | null> {
  if (!("caches" in window)) return null;
  const cache = await caches.open("burrow-share");
  const res = await cache.match("/share/photo");
  if (!res) return null;
  await cache.delete("/share/photo");
  const blob = await res.blob();
  const name = decodeURIComponent(res.headers.get("x-filename") ?? "shared.jpg");
  return new File([blob], name, { type: blob.type });
}
