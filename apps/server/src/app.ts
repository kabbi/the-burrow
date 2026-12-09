import express, { type ErrorRequestHandler } from "express";
import { mkdirSync } from "node:fs";
import { existsSync } from "node:fs";
import { ZodError } from "zod";
import { BurrowError, Store } from "@burrow/core";
import type { Config } from "./config.ts";
import { Paperless, PaperlessOff, type PaperlessApi } from "./adapters/paperless.ts";
import { PaperlessMock } from "./adapters/paperless-mock.ts";
import { UpstreamError } from "./adapters/http.ts";
import { AiError, AiGateway, aiMigrations } from "./ai/gateway.ts";
import { AnthropicProvider, LmStudioProvider, OllamaProvider } from "./ai/providers.ts";
import { photoThingTask, suggestThingTask } from "./ai/tasks.ts";
import { thingRoutes } from "./routes/things.ts";
import { paperRoutes } from "./routes/papers.ts";
import { aiRoutes } from "./routes/ai.ts";
import { dbRoutes } from "./routes/db.ts";
import { schemaRoutes } from "./routes/schema.ts";
import { assetRoutes } from "./routes/assets.ts";
import { Media } from "./media.ts";
import { Sf3d } from "./adapters/sf3d.ts";
import { Cutouts } from "./cutout.ts";
import { telegramMigrations } from "./telegram/bot.ts";
import { findDuplicates } from "./duplicates.ts";
import { ImageIndex, visionMigrations, type VisualMatcher } from "./vision.ts";
import { Tokens, tokenMigrations } from "./api/tokens.ts";
import { bindOps, openApi } from "./api/define.ts";
import { v1Ops } from "./api/v1.ts";
import { docsRoutes } from "./api/docs.ts";
import { tokenRoutes } from "./routes/tokens.ts";
import { offlineRoutes } from "./routes/offline.ts";
import { Accounts } from "./auth/accounts.ts";
import { currentActor } from "./auth/context.ts";
import { authRoutes, COOKIE, readCookie, requireAccount } from "./routes/auth.ts";

export interface Deps {
  config: Config;
  store: Store;
  paperless: PaperlessApi;
  inboxTagNames: string[];
  ai: AiGateway;
  ollama: OllamaProvider;
  lmstudio: LmStudioProvider;
  anthropic: AnthropicProvider;
  media: Media;
  sf3d: Sf3d;
  cutouts: Cutouts;
  vision: VisualMatcher;
  tokens: Tokens;
  accounts: Accounts;
  /** The Telegram bot, once it's running (its @username, for t.me links). */
  telegram: { username: string | null };
}

export function createDeps(config: Config, overrides: Partial<Deps> = {}): Deps {
  const store =
    overrides.store ??
    Store.open(config.db, [...aiMigrations, ...telegramMigrations, ...visionMigrations, ...tokenMigrations]);
  // Writes that don't name an actor are the signed-in person's (D-032).
  store.currentActor = currentActor;
  const ollama = new OllamaProvider(config.ai.ollamaUrl);
  const lmstudio = new LmStudioProvider(config.ai.lmstudioUrl);
  const anthropic = new AnthropicProvider(config.ai.anthropicKey);
  const media = overrides.media ?? new Media(config.mediaDir);
  const ai = new AiGateway(store.db, [lmstudio, ollama, anthropic], {
    autoApproveUsd: config.ai.autoApproveUsd,
    loadImage: (file) => media.forModel(file),
  });
  ai.register(suggestThingTask(store));
  ai.register(photoThingTask(store));
  const p = config.paperless;
  const paperless: PaperlessApi = p.mock
    ? new PaperlessMock()
    : p.url && p.token
      ? new Paperless(p.url, p.token)
      : new PaperlessOff();
  return {
    config,
    store,
    paperless,
    inboxTagNames: p.inboxTags.map((s) => s.toLowerCase()),
    ai,
    ollama,
    lmstudio,
    anthropic,
    media,
    sf3d: new Sf3d(config.sf3dUrl),
    cutouts: new Cutouts(store, media, config.modelsDir),
    vision: new ImageIndex(store, config.mediaDir, config.modelsDir),
    tokens: new Tokens(store.db),
    accounts: overrides.accounts ?? new Accounts(store),
    telegram: { username: null },
    ...overrides,
  };
}

export function createApp(deps: Deps) {
  const app = express();
  app.disable("x-powered-by");
  // Behind traefik (production): trust its X-Forwarded-Proto, so session cookies get `Secure`.
  app.set("trust proxy", "loopback, linklocal, uniquelocal");
  app.use(express.json({ limit: "2mb" }));

  // The public, token-authenticated API for outside systems (D-020), described by its own OpenAPI document.
  const ops = v1Ops(deps);
  const spec = openApi(ops, { version: process.env.BURROW_VERSION ?? "dev", server: "/api/v1" });
  app.get("/api/v1/openapi.json", (_req, res) => res.json(spec));
  app.use(docsRoutes());
  app.use("/api/v1", bindOps(ops, deps));
  app.use("/api/v1", (_req, res) => res.status(404).json({ error: "Not found (see /api/v1/openapi.json)" }));

  const api = express.Router();
  api.use(requireAccount(deps));
  api.get("/health", (_req, res) => res.json({ ok: true, version: process.env.BURROW_VERSION ?? "dev" }));

  api.get("/overview", async (_req, res) => res.json(await overview(deps)));

  api.use(authRoutes(deps));
  api.use(thingRoutes(deps));
  api.use(schemaRoutes(deps));
  api.use(assetRoutes(deps));
  api.use(paperRoutes(deps));
  api.use(aiRoutes(deps));
  api.use(tokenRoutes(deps));
  api.use(offlineRoutes(deps, overview));
  if (deps.config.dbAdmin) api.use(dbRoutes(deps));
  api.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use("/api", api);

  // Files Burrow owns (photos, models…), content-addressed so they can be cached forever.
  // Uploaded SVGs could carry scripts: a strict CSP keeps them inert if opened directly.
  mkdirSync(deps.config.mediaDir, { recursive: true });
  // A session (the web app) or an API token (apps fetching their pictures) opens /media.
  app.use("/media", (req, res, next) => {
    if (!deps.config.auth) return next();
    const secret = readCookie(req, COOKIE);
    if (secret && deps.accounts.session(secret)) return next();
    const h = req.get("authorization") ?? "";
    if (h.startsWith("Bearer ") && deps.tokens.verify(h.slice(7).trim())) return next();
    res.status(401).type("text/plain").send("Sign in to Burrow first");
  });
  app.use(
    "/media",
    express.static(deps.config.mediaDir, {
      immutable: true,
      maxAge: "365d",
      fallthrough: false,
      setHeaders: (res, path) => {
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        );
        if (path.endsWith(".glb")) res.setHeader("content-type", "model/gltf-binary");
        if (path.endsWith(".stl")) res.setHeader("content-type", "model/stl");
      },
    }),
  );

  // Production: serve the built web app.
  const web = new URL("../../web/dist/", import.meta.url).pathname;
  if (existsSync(web)) {
    app.use(express.static(web));
    // A share from another app that the service worker didn't catch (not installed yet, D-046):
    // open Add anyway; the shared data is lost.
    app.post("/share", (_req, res) => res.redirect(303, "/add"));
    app.get("/{*path}", (_req, res) => res.sendFile(`${web}index.html`));
  }

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    // Bad SQL typed into the DB browser is the caller's mistake, not a server error.
    if ((err as { code?: string }).code === "ERR_SQLITE_ERROR")
      return res.status(400).json({ error: (err as Error).message });
    if (err instanceof ZodError)
      return res.status(400).json({ error: "Invalid request", issues: err.issues });
    if (err instanceof BurrowError || err instanceof AiError || err instanceof UpstreamError)
      return res.status(err.status >= 400 ? err.status : 502).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: (err as Error).message ?? "Internal error" });
  };
  app.use(onError);
  return app;
}

/** Home's numbers and lists (GET /overview), also packed for offline use (D-047). */
export async function overview(deps: Deps) {
  const { store, paperless } = deps;
  const inboxCount = await countInbox(deps).catch(() => null);
  return {
    stats: store.stats(),
    needsDetails: store.needsDetails(500).length,
    aiChecks: (() => {
      const xs = store.aiUnchecked(500);
      return {
        things: xs.length,
        fields: xs.reduce((n, x) => n + x.fields.length, 0),
        names: xs.slice(0, 3).map((x) => x.thing.name),
      };
    })(),
    places: (({ unplaced, roaming }) => ({ unplaced, roaming }))(store.placeTree()),
    duplicates: (() => {
      const xs = findDuplicates(store, deps.vision);
      return { pairs: xs.length, names: xs.slice(0, 3).map((x) => x.a.name) };
    })(),
    missing: store.list({ limit: 500 }).filter((t) => t.status === "missing"),
    recentlyAdded: store.list({ physical: true, limit: 8 }),
    // What people did (and AI on their behalf), not imports or apps.
    moves: (() => {
      const people = new Set(["you", "ai", ...deps.accounts.list().map((a) => a.username)]);
      return store
        .events({ types: ["thing.moved", "thing.status", "thing.created"], limit: 30 })
        .filter((e) => people.has(e.actor))
        .slice(0, 8);
    })(),
    papers: { mode: paperless.mode, inbox: inboxCount },
    ai: deps.ai.spend(),
  };
}

async function countInbox(deps: Deps): Promise<number> {
  const tax = await deps.paperless.taxonomy();
  const ids = tax.tags
    .filter((t) => t.is_inbox_tag || deps.inboxTagNames.includes(t.name.toLowerCase()))
    .map((t) => t.id);
  const [a, b] = await Promise.all([
    ids.length ? deps.paperless.documents({ tagsAny: ids, pageSize: 100 }) : { results: [] },
    deps.paperless.documents({ untriaged: true, pageSize: 100 }),
  ]);
  return new Set([...a.results, ...b.results].map((d) => d.id)).size;
}
