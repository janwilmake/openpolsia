// Prototype app runtime for OpenPolsia (not production code).
//
// Three ways to serve the same test app (src/test-app.ts):
//
//   /s/<app>[/...]                      edge path: this Worker loads the app with
//                                       Worker Loader and calls its fetch handler.
//                                       No Durable Object on the hot path.
//   /db/<company>/<app>/<db>/<op>       stateful path: one AppHost DO per
//                                       company:app:db, hosting the app's App
//                                       class as ONE facet.
//   /co/<company>/<app>[/...]           today's shape: every request goes through
//                                       one DO per company (CompanyLike), which
//                                       loads the app (?variant=i = a distinct
//                                       Dynamic Worker, for the 10-worker test).
//   /cof/<company>/<i>/<op>             CompanyLike hosting facet f<i> of variant i
//                                       (the 10-worker test with facets).
//
// The app's code lives in ControlPlane (stands in for CompanyDO). The
// loader callback asks it for the code only on a cold load; which version
// is live is cached per isolate for META_TTL_MS, so warm requests never
// touch a DO on the stateless path.
import { DurableObject } from "cloudflare:workers";
import { TEST_APP_SOURCE } from "./test-app";

interface Limits {
  cpuMs?: number;
  subRequests?: number;
}
interface WorkerCode {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string | { js?: string; text?: string; json?: unknown }>;
  env?: Record<string, unknown>;
  globalOutbound?: Fetcher | null;
  limits?: Limits;
}
interface LoadedWorker {
  getEntrypoint(name?: string | null, options?: { props?: unknown; limits?: Limits }): Fetcher;
  getDurableObjectClass(name: string): unknown;
}
interface Loader {
  get(id: string, getCode: () => WorkerCode | Promise<WorkerCode>): LoadedWorker;
}
interface Facets {
  get(name: string, getStartupOptions: () => { class: unknown } | Promise<{ class: unknown }>): Fetcher;
  abort(name: string, reason: unknown): void;
  delete(name: string): void;
}

interface Env {
  LOADER: Loader;
  APP_HOST: DurableObjectNamespace<AppHost>;
  COMPANY: DurableObjectNamespace<CompanyLike>;
  CONTROL: DurableObjectNamespace<ControlPlane>;
}

interface AppMeta {
  app: string;
  version: string;
  cpuMs: number;
}

const APP_COMPAT_DATE = "2026-11-01";
const META_TTL_MS = 60_000;
const SUBREQUESTS = 50;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

function errorResponse(e: any, where: string): Response {
  const overloaded = !!(e && e.overloaded);
  return json(
    { ok: false, where, error: String((e && e.message) || e).slice(0, 500), overloaded, retryable: !!(e && e.retryable) },
    overloaded ? 503 : 500,
    { "x-error": overloaded ? "overloaded" : "error" }
  );
}

// ---------- Code loading (with a per-isolate meta cache) ----------

const metaCache = new Map<string, { meta: AppMeta; at: number }>();
let metaMisses = 0;
let coldLoads = 0;

function control(env: Env) {
  return env.CONTROL.get(env.CONTROL.idFromName("control"));
}

async function appMeta(env: Env, app: string): Promise<{ meta: AppMeta; cached: boolean }> {
  const hit = metaCache.get(app);
  if (hit && Date.now() - hit.at < META_TTL_MS) return { meta: hit.meta, cached: true };
  metaMisses++;
  const meta = await control(env).getMeta(app);
  if (!meta) throw new Error(`no app ${app}`);
  metaCache.set(app, { meta, at: Date.now() });
  return { meta, cached: false };
}

interface LoadInfo {
  cold: boolean;
  codeMs: number;
}

/** The loaded app, by a stable id. The callback (code from the control
 *  plane) runs only when this id isn't loaded yet. */
function loadApp(env: Env, meta: AppMeta, suffix: string, extraEnv: Record<string, unknown>, info: LoadInfo): LoadedWorker {
  const id = `${meta.app}:${meta.version}${suffix}`;
  return env.LOADER.get(id, async () => {
    info.cold = true;
    coldLoads++;
    const t0 = Date.now();
    const code = await control(env).getCode(meta.app);
    info.codeMs = Date.now() - t0;
    return {
      compatibilityDate: APP_COMPAT_DATE,
      mainModule: "index.js",
      modules: { "index.js": { js: code.source } },
      env: { ...extraEnv },
      globalOutbound: null,
      limits: { cpuMs: meta.cpuMs, subRequests: SUBREQUESTS }
    };
  });
}

function timingHeaders(res: Response, t0: number, info: LoadInfo, metaCached: boolean): Response {
  const out = new Response(res.body, res);
  out.headers.set("x-total-ms", String(Date.now() - t0));
  out.headers.set("x-cold", info.cold ? "1" : "0");
  out.headers.set("x-code-ms", String(info.codeMs));
  out.headers.set("x-meta-cached", metaCached ? "1" : "0");
  return out;
}

// ---------- Edge worker ----------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const t0 = Date.now();
    const u = new URL(request.url);
    const parts = u.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] === "s" && parts[1]) {
        // Stateless edge path
        const { meta, cached } = await appMeta(env, parts[1]);
        const cold = u.searchParams.get("cold");
        const info: LoadInfo = { cold: false, codeMs: 0 };
        const worker = loadApp(env, meta, cold ? `:cold:${cold}` : "", {}, info);
        const res = await worker.getEntrypoint(null, { limits: { cpuMs: meta.cpuMs, subRequests: SUBREQUESTS } }).fetch(request);
        return timingHeaders(res, t0, info, cached);
      }
      if (parts[0] === "db" && parts.length >= 5) {
        const [, company, app, db] = parts;
        const stub = env.APP_HOST.get(env.APP_HOST.idFromName(`${company}:${app}:${db}`));
        const res = await stub.fetch(request);
        const out = new Response(res.body, res);
        out.headers.set("x-total-ms", String(Date.now() - t0));
        return out;
      }
      if ((parts[0] === "co" || parts[0] === "cof") && parts.length >= 3) {
        const stub = env.COMPANY.get(env.COMPANY.idFromName(parts[1]));
        const res = await stub.fetch(request);
        const out = new Response(res.body, res);
        out.headers.set("x-total-ms", String(Date.now() - t0));
        return out;
      }
      if (parts[0] === "stats") return json({ metaMisses, coldLoads, metaCache: [...metaCache.keys()] });
      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      return errorResponse(e, "edge");
    }
  }
};

// ---------- Control plane (stands in for CompanyDO: holds app code) ----------

export class ControlPlane extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS app (name TEXT PRIMARY KEY, version TEXT NOT NULL, cpu_ms INTEGER NOT NULL, source TEXT NOT NULL)");
      const version = await hash(TEST_APP_SOURCE);
      // "t1": normal app limits; "big": the storage test (big inserts)
      for (const [name, cpu] of [["t1", 500], ["big", 30000]] as const) {
        sql.exec(
          "INSERT INTO app (name, version, cpu_ms, source) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version, cpu_ms = excluded.cpu_ms, source = excluded.source",
          name,
          version,
          cpu,
          TEST_APP_SOURCE
        );
      }
    });
  }
  getMeta(app: string): AppMeta | null {
    const row = this.ctx.storage.sql.exec<{ version: string; cpu_ms: number }>("SELECT version, cpu_ms FROM app WHERE name = ?", app).toArray()[0];
    return row ? { app, version: row.version, cpuMs: row.cpu_ms } : null;
  }
  getCode(app: string): { source: string } {
    const row = this.ctx.storage.sql.exec<{ source: string }>("SELECT source FROM app WHERE name = ?", app).toArray()[0];
    if (!row) throw new Error(`no app ${app}`);
    return { source: row.source };
  }
}

async function hash(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- AppHost: one per company:app:db, the App class as ONE facet ----------

export class AppHost extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const t0 = Date.now();
    const u = new URL(request.url);
    // /db/<company>/<app>/<db>/<op>
    const parts = u.pathname.split("/").filter(Boolean);
    const app = parts[2];
    const op = parts[parts.length - 1];
    const facets = (this.ctx as any).facets as Facets | undefined;
    try {
      if (!facets) throw new Error("no ctx.facets here");
      if (op === "__size") {
        return json({ ok: true, parentSize: this.ctx.storage.sql.databaseSize });
      }
      if (op === "__delete") {
        // Drop the facet (and its storage) and our own storage
        facets.delete("app");
        await this.ctx.storage.deleteAll();
        return json({ ok: true, parentSizeAfter: this.ctx.storage.sql.databaseSize });
      }
      const { meta, cached } = await appMeta(this.env, app);
      const info: LoadInfo = { cold: false, codeMs: 0 };
      const worker = loadApp(this.env, meta, "", {}, info);
      const facet = facets.get("app", () => ({ class: worker.getDurableObjectClass("App") }));
      const res = await facet.fetch(request);
      return timingHeaders(res, t0, info, cached);
    } catch (e) {
      return errorResponse(e, "apphost");
    }
  }
}

// ---------- CompanyLike: today's path (one DO per company loads every app) ----------

export class CompanyLike extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const t0 = Date.now();
    const u = new URL(request.url);
    const parts = u.pathname.split("/").filter(Boolean);
    const facets = (this.ctx as any).facets as Facets | undefined;
    try {
      if (parts[0] === "co") {
        // /co/<company>/<app>[/...]: stateless, through the company DO
        const { meta, cached } = await appMeta(this.env, parts[2]);
        const variant = u.searchParams.get("variant");
        const info: LoadInfo = { cold: false, codeMs: 0 };
        const worker = loadApp(this.env, meta, variant ? `:v${variant}` : "", variant ? { VARIANT: variant } : {}, info);
        const res = await worker.getEntrypoint(null, { limits: { cpuMs: meta.cpuMs, subRequests: SUBREQUESTS } }).fetch(request);
        const out = timingHeaders(res, t0, info, cached);
        out.headers.set("x-do-start", String(t0));
        out.headers.set("x-do-end", String(Date.now()));
        return out;
      }
      // /cof/<company>/<i>/<op>: facet f<i> running variant i
      if (!facets) throw new Error("no ctx.facets here");
      const i = parts[2];
      const { meta, cached } = await appMeta(this.env, "t1");
      const info: LoadInfo = { cold: false, codeMs: 0 };
      const worker = loadApp(this.env, meta, `:fv${i}`, { VARIANT: i }, info);
      const facet = facets.get(`f${i}`, () => ({ class: worker.getDurableObjectClass("App") }));
      const res = await facet.fetch(request);
      const out = timingHeaders(res, t0, info, cached);
      out.headers.set("x-do-start", String(t0));
      out.headers.set("x-do-end", String(Date.now()));
      return out;
    } catch (e) {
      const res = errorResponse(e, "company");
      res.headers.set("x-do-start", String(t0));
      res.headers.set("x-do-end", String(Date.now()));
      return res;
    }
  }
}
