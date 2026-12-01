// A small worker that runs the app runtime at the edge (app-edge.ts) in
// workerd, for what Node can't check: the real Worker Loader called from a
// worker's fetch handler, env.FILES-less sandboxes with the AppGateway from
// the worker's ctx.exports, RPC from the worker to a Durable Object (records,
// code, files, reports), and a class App app going to the DO. The company DO
// is stood in for by EdgeDevDO: CompanyApps (apps.ts) on the DO's own SQLite
// with a paid plan, no AI, no D1 tables. Run:
//   npx wrangler dev -c scripts/app-edge-dev.wrangler.json --port 8798
//   curl -s http://localhost:8798/__check | jq
// /__check deploys a static app, a worker app and a class App app, sends
// requests to them through AppEdge.serve and reports what came back.
import { DurableObject } from "cloudflare:workers";
import { CompanyApps, ensureAppTables } from "../src/apps";
import { AppEdge, type EdgeControl } from "../src/app-edge";
import type { AppEnv, AppTarget, EdgeReport } from "../src/app-serve";
import { CARD_TABLE_SQL } from "../src/cards";
import { SECRET_TABLE_SQL, saveSecret } from "../src/secrets";
import { MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import type { Env } from "../src/types";

export { AppGateway } from "../src/apps";

const COMPANY = "devco";
const SLUG = "acme";

export class EdgeDevDO extends DurableObject<Env> {
  private _apps?: CompanyApps;
  private reports: EdgeReport[] = [];
  private get apps(): CompanyApps {
    if (!this._apps) {
      const sql = this.ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
      sql.exec(CARD_TABLE_SQL);
      sql.exec(SECRET_TABLE_SQL);
      sql.exec(MAIL_QUOTA_TABLE_SQL);
      ensureAppTables(sql);
      this._apps = new CompanyApps({ sql, state: this.ctx, env: this.env, companyId: async () => COMPANY, isPaid: async () => true });
    }
    return this._apps;
  }
  appEdgeRecord(app: string, env: AppEnv, known?: string) {
    return this.apps.edgeRecord(app, env, known);
  }
  private failCodeOnce = false;
  appEdgeCode(app: string, env: AppEnv, versionId: string) {
    if (this.failCodeOnce) {
      this.failCodeOnce = false;
      throw new Error("code fetch failed (dev check)");
    }
    return this.apps.edgeCode(app, env, versionId);
  }
  appEdgeFile(filesId: string, path: string) {
    return this.apps.edgeFile(filesId, path);
  }
  async appEdgeReport(report: EdgeReport) {
    this.reports.push(report);
    return this.apps.edgeReport(report);
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/app-serve") return this.apps.serveFromWorker(request);
    if (url.pathname === "/setup") {
      // (the tables come with the apps)
      void this.apps;
      const sql = this.ctx.storage.sql;
      let n = 0;
      const write = (title: string, content: string) => {
        sql.exec("DELETE FROM document WHERE title = ?", title);
        sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${Date.now()}-${++n}`, title, content, new Date(Date.now() + n).toISOString());
      };
      await saveSecret(sql, this.env.BETTER_AUTH_SECRET, COMPANY, { name: "DEV_KEY", value: "dev_secret_value_42" });
      write("apps/site/index.html", "<h1>home</h1>");
      write("apps/api/index.js", `export default { async fetch(request, env) {
        const u = new URL(request.url);
        console.log("api saw " + u.pathname);
        if (u.pathname === "/go") return new Response(null, { status: 303, headers: { location: "https://checkout.stripe.com/x" } });
        if (u.pathname === "/boom") throw new Error("dev boom");
        // Through AppGateway (ctx.exports of the worker): OpenPolsia's own hosts are refused
        if (u.pathname === "/fetch") { const r = await fetch("https://openpolsia.com/"); return new Response(r.status + " " + (await r.text())); }
        return Response.json({ key: env.DEV_KEY || null, keys: Object.keys(env).sort() });
      } };`);
      write("apps/api/openpolsia.json", '{"secrets": ["DEV_KEY"]}');
      write("apps/notes/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch(request) { this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (x)"); this.ctx.storage.sql.exec("INSERT INTO t VALUES (1)"); return new Response("notes " + this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM t").one().n) } }');
      const out: Record<string, unknown> = {};
      for (const name of ["site", "api", "notes"]) out[name] = (await this.apps.deploy({ name, goLive: true }, SLUG)).error || "ok";
      return Response.json(out);
    }
    // A new version of api, and its next code fetch fails once
    if (url.pathname === "/api-v2") {
      const sql = this.ctx.storage.sql;
      sql.exec("UPDATE document SET content = content || ? WHERE title = 'apps/api/index.js'", "\n// v2");
      const out = await this.apps.deploy({ name: "api", goLive: true }, SLUG);
      this.failCodeOnce = true;
      return Response.json({ deployed: out.error || "ok" });
    }
    if (url.pathname === "/reports") {
      this.apps.flushLogs();
      const logs = [...this.ctx.storage.sql.exec("SELECT app, env, level, text FROM app_log ORDER BY id")];
      return Response.json({ reports: this.reports.length, requests: this.reports.reduce((s, r) => s + r.requests, 0), hits: this.reports.reduce((s, r) => s + r.hits.length, 0), logs });
    }
    return new Response("not found", { status: 404 });
  }
}

const edge = new AppEdge({ limits: { flushMs: 200 } });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(COMPANY));
    const target = (app: string): AppTarget => ({ companyId: COMPANY, slug: SLUG, app, env: "production", via: app === "site" ? "subdomain" : "app-host" });
    if (url.pathname === "/__check") {
      const setup = await (await stub.fetch("https://do/setup")).json();
      const visit = async (app: string, path: string) => {
        const res = await edge.serve(new Request(`https://${app === "site" ? "" : app + "--"}${SLUG}.openpolsia.com${path}`, { redirect: "manual" }), env, ctx, target(app));
        return { status: res.status, location: res.headers.get("location"), body: (await res.text()).slice(0, 200) };
      };
      const results = {
        setup,
        site: await visit("site", "/"),
        apiEnv: await visit("api", "/env"),
        apiAgain: await visit("api", "/env"),
        apiRedirect: await visit("api", "/go"),
        apiBoom: await visit("api", "/boom"),
        apiFetch: await visit("api", "/fetch"),
        notes1: await visit("notes", "/"),
        notes2: await visit("notes", "/"),
        // The Worker Loader keeps a callback that failed: the edge fetches
        // the code first, so a failed fetch is one 503 and the next works
        apiV2: await stub.fetch("https://do/api-v2").then((r) => r.json()),
        apiAfterFailedFetch: await (async () => {
          await new Promise((r) => setTimeout(r, 2100));
          await visit("api", "/env");
          await new Promise((r) => setTimeout(r, 300));
          return [await visit("api", "/env"), await visit("api", "/env")];
        })()
      };
      // Let the batch go (flushMs), then read what the DO kept
      await new Promise((r) => setTimeout(r, 600));
      await edge.flushAll(env);
      const reports = await (await stub.fetch("https://do/reports")).json();
      return Response.json({ ...results, reports });
    }
    // Any other request: served as the app named in ?app= (default site)
    return edge.serve(request, env, ctx, target(url.searchParams.get("app") || "site"));
  }
};

// So the DO stub matches what the edge expects
export type _Check = EdgeDevDO extends EdgeControl ? true : never;
