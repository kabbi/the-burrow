import { Router } from "express";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Deps } from "../app.ts";
import { eventsView, thingDetail } from "./things.ts";
import { listTags, schemaView } from "./schema.ts";

/**
 * The offline pack (D-047): everything the read-only screens need, in one response, keyed by
 * the exact API path the web app asks for. The page stores each body in the service worker's
 * cache under that path, so offline the app reads the same responses it would get online.
 *
 * Keep the keys in step with the web app's `get(…)` calls (Home, Places, Thing, Tags, history).
 * Never anything from paperless (/papers/*), the AI log, tokens or the DB browser.
 */
export function offlineRoutes(deps: Deps, overview: (deps: Deps) => Promise<unknown>): Router {
  const r = Router();
  const { store } = deps;

  r.get("/offline/pack", async (req, res) => {
    const version = String(store.events({ limit: 1 })[0]?.seq ?? 0);
    if (req.query.have === version) return res.json({ version, unchanged: true });

    const things = store.list({ order: "name", limit: 1_000_000 });
    const list = (q: string) => `/things?${q}&order=name&limit=500`;
    const responses: Record<string, unknown> = {
      "/places": { places: store.places() },
      "/places/tree": store.placeTree(),
      "/schema": schemaView(store),
      "/kinds": { kinds: store.kinds() },
      "/tags": { tags: listTags(store) },
      "/events?limit=60": eventsView(store, 60),
      [`/today?day=${today()}`]: { day: today(), picks: store.thingsOfTheDay(today()) },
      [list("roams=1")]: { things: store.list({ roams: true, order: "name", limit: 500 }) },
      [list("kind=person")]: { things: store.list({ kind: "person", order: "name", limit: 500 }) },
      // What offline search runs over (sw.js); not an API path of its own.
      "/offline/things": { things },
    };
    // Home's numbers: nice to have, never worth failing the pack over (paperless, vision).
    const home = await overview(deps).catch(() => null);
    if (home) responses["/overview"] = home;
    for (const p of store.places())
      responses[list(`parent=${p.id}`)] = {
        things: store.list({ parentId: p.id, order: "name", limit: 500 }),
      };
    for (const t of things) responses[`/things/${t.id}`] = thingDetail(store, t.id);

    // Small pictures for lists and thing pages; full-size photos stay online-only.
    const media = [
      ...new Set(things.map((t) => t.cover?.thumbUrl ?? t.cover?.imageUrl).filter((u) => u != null)),
    ];
    const body = JSON.stringify({
      version,
      builtAt: new Date().toISOString(),
      things: things.length,
      responses,
      media,
    });
    res.setHeader("cache-control", "no-store");
    res.type("json");
    // A few MB of JSON, mostly repeats: gzip takes it to a tenth (the server has no compression).
    if (!req.acceptsEncodings("gzip")) return res.send(body);
    res.setHeader("content-encoding", "gzip");
    res.setHeader("vary", "accept-encoding");
    res.send(await gzipAsync(body));
  });

  return r;
}

const gzipAsync = promisify(gzip);
const today = () => new Date().toISOString().slice(0, 10);
