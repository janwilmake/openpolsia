// A small worker that runs the app runtime (app-edge.ts, app-host.ts) in
// workerd, for what Node can't check: the real Worker Loader called from a
// worker's fetch handler, sandboxes with the AppGateway from the worker's
// ctx.exports, RPC from the worker to Durable Objects (records, code, files,
// reports), a class App on its own AppHost with env.OBJECTS (fetch, RPC,
// WebSockets), alarms forwarded from the facet to its AppHost, and moving a
// database out of the company DO. The company DO is stood in for by
// EdgeDevDO: CompanyApps (apps.ts) on the DO's own SQLite with a paid plan,
// no AI, no D1 tables. Run:
//   npx wrangler dev -c scripts/app-edge-dev.wrangler.json --port 8798
//   curl -s http://localhost:8798/__check | jq    (apps, objects, alarms)
//   curl -s http://localhost:8798/__move | jq     (a database moved)
//   curl -s http://localhost:8798/__budget | jq   (the monthly budget stops and resumes apps)
//   curl -s http://localhost:8798/__usage | jq    (what was metered this month)
//   curl -s http://localhost:8798/__signal | jq   (a class App: visitor, AI's curl, previews; all 200)
//   WebSockets: ws://localhost:8798/ws?app=notes (App "main"; /wsplain
//   without hibernation),
//   ws://localhost:8798/room/r1?app=notes (a Room through env.OBJECTS)
import { DurableObject } from "cloudflare:workers";
import { CompanyApps, ensureAppTables } from "../src/apps";
import { AppEdge, forwardToApp, type EdgeControl } from "../src/app-edge";
import { BinaryStrings, bashClientIp, createGuardedFetch, forAppRequest } from "../src/net-guard";
import type { AppEnv, AppTarget, EdgeReport } from "../src/app-serve";
import { CARD_TABLE_SQL } from "../src/cards";
import { SECRET_TABLE_SQL, saveSecret } from "../src/secrets";
import { MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import type { Env } from "../src/types";

export { AppGateway } from "../src/apps";
export { AppTail } from "../src/app-tail";
export { AppHost, AppObjects } from "../src/app-host";

const COMPANY = "devco";

const LEGACY_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, data BLOB)");
    if (request.method === "POST") {
      sql.exec("INSERT INTO items (body, data) VALUES (?, randomblob(16))", "item");
      await this.ctx.storage.put("last", { at: new Date(), n: sql.exec("SELECT COUNT(*) AS n FROM items").one().n });
    }
    if (new URL(request.url).pathname === "/seed") {
      // A rowid table with gaps, foreign keys to a later table, typed values
      sql.exec("CREATE TABLE IF NOT EXISTS tags (label TEXT)");
      for (let i = 0; i < 6; i++) sql.exec("INSERT INTO tags (label) VALUES (?)", "t" + i);
      sql.exec("DELETE FROM tags WHERE rowid IN (2, 4)");
      sql.exec("CREATE TABLE IF NOT EXISTS z_lists (id INTEGER PRIMARY KEY, name TEXT)");
      sql.exec("CREATE TABLE IF NOT EXISTS a_items (id INTEGER PRIMARY KEY, list INTEGER NOT NULL REFERENCES z_lists(id))");
      sql.exec("INSERT INTO z_lists VALUES (1, 'x'), (2, 'y')");
      sql.exec("INSERT INTO a_items VALUES (1, 2), (2, 1)");
      sql.exec("CREATE TABLE IF NOT EXISTS nums (x)");
      sql.exec("INSERT INTO nums VALUES (9e999), (-0.0), (1.0), (1), (9007199254740993)");
      // Keyset pages (more than one page of 1000): a composite key of mixed
      // types, and a rowid table with a gap
      sql.exec("CREATE TABLE IF NOT EXISTS mixed (k, n INTEGER, PRIMARY KEY (k, n)) WITHOUT ROWID");
      for (let i = 0; i < 1200; i++) sql.exec("INSERT INTO mixed VALUES (?, ?)", i % 4 === 0 ? i : i % 4 === 1 ? i + 0.5 : i % 4 === 2 ? "t" + i : new Uint8Array([i % 256, i >> 8]), i % 2);
      for (let i = 0; i < 100; i++) sql.exec("INSERT INTO mixed VALUES (CAST(? AS REAL), 0)", String(5000 + i));
      sql.exec("INSERT INTO mixed VALUES (CAST('9007199254740993' AS INTEGER), 0), (CAST('9007199254740993' AS INTEGER), 1)");
      sql.exec("CREATE TABLE IF NOT EXISTS many (label TEXT)");
      for (let i = 0; i < 1500; i++) sql.exec("INSERT INTO many VALUES (?)", "m" + i);
      sql.exec("DELETE FROM many WHERE rowid = 1000");
      // A key whose collation differs from its column's: 'k0499' and
      // 'K0499' tie under NOCASE, across the page boundary
      sql.exec("CREATE TABLE IF NOT EXISTS ci (a TEXT COLLATE NOCASE, PRIMARY KEY (a COLLATE BINARY)) WITHOUT ROWID");
      sql.exec("INSERT INTO ci VALUES ('a_first')");
      for (let i = 0; i < 600; i++) sql.exec("INSERT INTO ci VALUES (?), (?)", "k" + String(i).padStart(4, "0"), "K" + String(i).padStart(4, "0"));
      await this.ctx.storage.put({ typed: new Uint16Array([1, 65535]), map: new Map([["k", new Set([1])]]), re: /a+/g, big: 5n, neg: -0 });
      return new Response("seeded");
    }
    // Ways around the write guard an app could try (they must fail when full)
    if (new URL(request.url).pathname === "/proto-write") {
      const proto = Object.getPrototypeOf(sql);
      proto.exec.call(sql, "INSERT INTO items (body) VALUES ('proto')");
      return new Response("wrote");
    }
    if (new URL(request.url).pathname === "/multi") { sql.exec("SELECT 1; INSERT INTO items (body) VALUES ('multi')"); return new Response("wrote"); }
    if (new URL(request.url).pathname === "/txn") { await this.ctx.storage.transaction(async (txn) => { await txn.put("t", 1); }); return new Response("wrote"); }
    if (new URL(request.url).pathname === "/pragma") { sql.exec("PRAGMA user_version = 3"); return new Response("wrote"); }
    if (new URL(request.url).pathname === "/types") {
      const t = await this.ctx.storage.get("typed"), m = await this.ctx.storage.get("map"), re = await this.ctx.storage.get("re");
      return Response.json({ typed: t instanceof Uint16Array && t[1] === 65535, map: m instanceof Map && m.get("k") instanceof Set, re: re instanceof RegExp && re.flags === "g", big: (await this.ctx.storage.get("big")) === 5n, neg: Object.is(await this.ctx.storage.get("neg"), -0), rowids: sql.exec("SELECT rowid AS r FROM tags ORDER BY rowid").toArray().map((r) => r.r), nums: sql.exec("SELECT quote(x) AS q FROM nums ORDER BY rowid").toArray().map((r) => r.q) });
    }
    const last = await this.ctx.storage.get("last");
    return Response.json({ n: sql.exec("SELECT COUNT(*) AS n FROM items").one().n, last: last ? last.n : null, date: last ? last.at instanceof Date : null });
  }
}
`;

/** A class App with another Durable Object class (env.OBJECTS), alarms,
 *  the key-value API and a WebSocket (hibernation) */
const NOTES_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const u = new URL(request.url);
    const sql = this.ctx.storage.sql;
    if (u.pathname.startsWith("/room/")) {
      const room = this.env.OBJECTS.Room.get(u.pathname.split("/")[2]);
      if (request.method === "POST") return Response.json({ n: await room.join("ann") });
      return room.fetch(request);
    }
    if (u.pathname === "/ws") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // Without hibernation: the object stays busy while it is open (metered)
    if (u.pathname === "/wsplain") {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].addEventListener("message", (e) => pair[1].send("plain got " + e.data));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (u.pathname === "/alarm") { await this.ctx.storage.setAlarm(Date.now() + 1500); return Response.json({ alarm: await this.ctx.storage.getAlarm() }); }
    if (u.pathname === "/fired") return Response.json({ fired: (await this.ctx.storage.get("fired")) || 0 });
    if (u.pathname === "/kv") { this.mem = (this.mem || 0) + 1; await this.ctx.storage.put("d", new Date(0)); return Response.json({ mem: this.mem, date: (await this.ctx.storage.get("d")) instanceof Date }); }
    sql.exec("CREATE TABLE IF NOT EXISTS t (x)");
    sql.exec("INSERT INTO t VALUES (1)");
    return new Response("notes " + sql.exec("SELECT COUNT(*) AS n FROM t").one().n);
  }
  async alarm(info) { await this.ctx.storage.put("fired", ((await this.ctx.storage.get("fired")) || 0) + 1); }
  async webSocketMessage(ws, message) { ws.send("app got " + message + " (" + this.ctx.getWebSockets().length + " open)"); }
}
export class Room extends DurableObject {
  async join(who) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS p (who)");
    this.ctx.storage.sql.exec("INSERT INTO p VALUES (?)", who);
    return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM p").one().n;
  }
  async fetch(request) {
    if (request.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("room " + new URL(request.url).pathname);
  }
  async webSocketMessage(ws, message) { ws.send("room got " + message); }
}
`;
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
  // The AppHosts' door (as CompanyDO's)
  appHostCode(app: string, env: AppEnv, versionId: string) {
    return this.apps.edgeCode(app, env, versionId);
  }
  appHostSpec(app: string, env: AppEnv, cls: string, name: string, incarnation: string) {
    return this.apps.hostSpec(app, env, cls, name, incarnation);
  }
  appObjectRegister(app: string, env: AppEnv, cls: string, name: string, incarnation: string, internal?: boolean) {
    return this.apps.registerObject(app, env, cls, name, incarnation, internal);
  }
  appObjectLease(app: string, env: AppEnv, cls: string, name: string) {
    return this.apps.objectLease(app, env, cls, name);
  }
  appObjectSize(app: string, env: AppEnv, cls: string, name: string, bytes: number) {
    this.apps.noteObjectSize(app, env, cls, name, bytes);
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
      write("apps/notes/index.js", NOTES_APP);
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
    // Moving a database out of this DO, on real facets: an app whose
    // database is still a facet here gets rows and key-value pairs, then
    // moves to its AppHost (app-db-move.ts)
    if (url.pathname === "/move-check") {
      const apps = this.apps as any;
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM document WHERE title = 'apps/legacy/index.js'");
      sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, 'apps/legacy/index.js', ?, ?)", "l" + Date.now(), LEGACY_APP, new Date().toISOString());
      const dep = await this.apps.deploy({ name: "legacy", goLive: true }, SLUG);
      sql.exec("UPDATE app SET db_home_production = NULL WHERE name = 'legacy'");
      this.apps.recordsChanged();
      const a = apps.app("legacy");
      const v = apps.version(a.production_version);
      const seeded = [];
      for (let i = 0; i < 3; i++) seeded.push(await (await apps.legacyFetch(a, "production", v, new Request("https://legacy/add", { method: "POST" }))).text());
      seeded.push(await (await apps.legacyFetch(a, "production", v, new Request("https://legacy/seed"))).text());
      const moved = await this.apps.moveLater("legacy", "production", true);
      // The retired old facet is frozen: a request to it is refused
      const retired = (await apps.legacyFetch(apps.app("legacy"), "production", v, new Request("https://legacy/", { method: "POST" }))).status;
      const q = await this.apps.queryDb({ name: "legacy", env: "production", sql: "SELECT COUNT(*) AS n FROM items" });
      const after = await (await this.apps.serve("legacy", "production", new Request("https://legacy/kv"))).response.text();
      const types = await (await this.apps.serve("legacy", "production", new Request("https://legacy/types"))).response.text();
      // Back to the old facet, then out again
      const backOut = this.apps.moveBack("legacy", "production");
      const back = "error" in backOut ? backOut : await backOut;
      const typesBack = await (await this.apps.serve("legacy", "production", new Request("https://legacy/types"))).response.text();
      const again = await this.apps.moveLater("legacy", "production", true);
      // The write guard in the facet: the company "full", a write refused, a read fine
      this.apps.noteObjectSize("legacy", "production", "App", "main", 60 * 1024 ** 3);
      const fullWrite = (await this.apps.serve("legacy", "production", new Request("https://legacy/", { method: "POST" }))).response.status;
      const sneaky: Record<string, number> = {};
      for (const p of ["/proto-write", "/multi", "/txn", "/pragma"]) sneaky[p] = (await this.apps.serve("legacy", "production", new Request("https://legacy" + p))).response.status;
      const fullRead = (await this.apps.serve("legacy", "production", new Request("https://legacy/types"))).response.status;
      this.apps.noteObjectSize("legacy", "production", "App", "main", 16384);
      const okWrite = (await this.apps.serve("legacy", "production", new Request("https://legacy/", { method: "POST" }))).response.status;
      const okProto = (await this.apps.serve("legacy", "production", new Request("https://legacy/proto-write"))).response.status;
      return Response.json({ deployed: dep.error || "ok", seeded, moved, retired, rows: q.rows, after, types, back, typesBack, again, fullWrite, sneaky, fullRead, okWrite, okProto, log: this.apps.moveLog(4) });
    }
    // The AI's curl to its own app (bash-routes.ts ownApp): the guarded
    // fetch (its request carries an AbortSignal for its timeout), the app
    // request as bash makes it, then serveForCompany; a class App then
    // runs on its AppHost by RPC (host.op), which can't carry a signal
    if (url.pathname === "/bash-curl") {
      const appEnv: AppEnv = url.searchParams.get("env") === "preview" ? "preview" : "production";
      const a = (this.apps as any).app("notes");
      const t: AppTarget = { companyId: COMPANY, slug: SLUG, app: "notes", env: appEnv, via: "app-host", token: appEnv === "preview" ? a.preview_token : undefined };
      const ip = await bashClientIp(COMPANY);
      const guard = createGuardedFetch({
        route: async () => ({ kind: "internal", label: "own_app", handle: async (req) => this.apps.serveForCompany(t, forAppRequest(req, ip)) }),
        publicFetch: async () => new Response("no public fetch here", { status: 599 }),
        resolve: async () => [],
        reserve: async () => true,
        dailyLimit: 1000,
        log: () => {},
        secrets: [],
        secretValues: async () => ({}),
        binary: new BinaryStrings()
      });
      this.apps.flushLogs();
      const before = Number(([...this.ctx.storage.sql.exec("SELECT COALESCE(MAX(id), 0) AS n FROM app_log")][0] as any).n);
      const r = await guard.fetch(`https://notes--${SLUG}.openpolsia.com${url.searchParams.get("path") || "/"}`);
      this.apps.flushLogs();
      const errors = [...this.ctx.storage.sql.exec("SELECT text FROM app_log WHERE id > ? AND app = 'notes' AND text LIKE '%DataCloneError%'", before)].length;
      return Response.json({ status: r.status, body: r.body.slice(0, 200), dataCloneErrors: errors });
    }
    if (url.pathname === "/notes-token") return Response.json({ token: (this.apps as any).app("notes")?.preview_token || null });
    // An incoming request (a visitor's, as the DO gets it) passed straight
    // to an RPC method: whether it carries a signal RPC can't serialize
    if (url.pathname === "/probe-incoming") {
      const host = this.env.APP_HOST.get(this.env.APP_HOST.idFromName("probe")) as any;
      try {
        await host.op({}, request);
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({ error: String((e as Error)?.message || e) });
      }
    }
    // Metering (usage.ts): this month's rows and status; /budget?on=1 makes
    // the budget reached ($1 and $2 of rows written), on=0 raises it
    if (url.pathname === "/usage") {
      const month = new Date().toISOString().slice(0, 7);
      return Response.json({ rows: this.apps.usage.rows(month), status: await this.apps.usageStatus(true) });
    }
    if (url.pathname === "/budget") {
      if (url.searchParams.get("on") === "1") {
        this.apps.usage.setCap(1);
        this.apps.usage.add("notes", { rows_written: 2e6 });
      } else this.apps.usage.setCap(20);
      return Response.json({ status: await this.apps.usageStatus(true) });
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
    if (url.pathname === "/__move") return stub.fetch("https://do/move-check");
    if (url.pathname === "/__check") {
      const setup = await (await stub.fetch("https://do/setup")).json();
      const visit = async (app: string, path: string) => {
        const res = await edge.serve(new Request(`https://${app === "site" ? "" : app + "--"}${SLUG}.openpolsia.app${path}`, { redirect: "manual" }), env, ctx, target(app));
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
        roomJoin: await (async () => {
          const res = await edge.serve(new Request(`https://notes--${SLUG}.openpolsia.app/room/r1`, { method: "POST" }), env, ctx, target("notes"));
          return { status: res.status, body: await res.text() };
        })(),
        roomFetch: await visit("notes", "/room/r1"),
        kv: [await visit("notes", "/kv"), await visit("notes", "/kv")],
        alarmSet: await visit("notes", "/alarm"),
        alarmFired: await (async () => {
          await new Promise((r) => setTimeout(r, 4000));
          return visit("notes", "/fired");
        })(),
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
      // Give the AppHosts' reports their 5 seconds
      await new Promise((r) => setTimeout(r, 5500));
      const usage = await (await stub.fetch("https://do/usage")).json();
      return Response.json({ ...results, reports, usage });
    }
    // A class App on its AppHost reached every way: (a) a visitor (this
    // very request, as workerd hands it to the worker: at the edge, and
    // through the company DO), (b) the AI's curl, (c) the preview of both.
    // All 200. The probes: whether an incoming request (worker, DO) can be
    // passed by RPC at all, and that a request with a signal can't.
    if (url.pathname === "/__signal") {
      const setup = await (await stub.fetch("https://do/setup")).json();
      const { token } = (await (await stub.fetch("https://do/notes-token")).json()) as { token: string };
      const notes = (appEnv: AppEnv): AppTarget => ({ ...target("notes"), env: appEnv, ...(appEnv === "preview" ? { token } : {}) });
      const out = async (res: Response) => ({ status: res.status, body: (await res.text()).slice(0, 120) });
      const probe = async (req: Request) => {
        try {
          return { status: (await (env.APP_HOST.get(env.APP_HOST.idFromName("probe")) as any).op({}, req)).status };
        } catch (e) {
          return { error: String((e as Error)?.message || e).slice(0, 120) };
        }
      };
      return Response.json({
        setup,
        visitor: await out(await edge.serve(request, env, ctx, notes("production"))),
        visitorViaDO: await out(await forwardToApp(request, env, notes("production"))),
        visitorPreview: await out(await edge.serve(request, env, ctx, notes("preview"))),
        visitorPreviewViaDO: await out(await forwardToApp(request, env, notes("preview"))),
        bashCurl: await (await stub.fetch("https://do/bash-curl?env=production")).json(),
        bashCurlPreview: await (await stub.fetch("https://do/bash-curl?env=preview")).json(),
        probeWorkerIncoming: await probe(request),
        probeDOIncoming: await (await stub.fetch("https://do/probe-incoming")).json(),
        probeWithSignal: await probe(new Request("https://probe/", { signal: new AbortController().signal }))
      });
    }
    if (url.pathname === "/__usage") return stub.fetch("https://do/usage");
    // The monthly budget in workerd: reached, apps answer the budget page
    // (after the edge's next record check); raised, they run again
    if (url.pathname === "/__budget") {
      const visit = async (app: string, path: string) => {
        const res = await edge.serve(new Request(`https://${app}--${SLUG}.openpolsia.app${path}`), env, ctx, target(app));
        return { status: res.status, body: (await res.text()).slice(0, 120) };
      };
      const before = [await visit("api", "/env"), await visit("notes", "/")];
      const reached = await (await stub.fetch("https://do/budget?on=1")).json();
      await new Promise((r) => setTimeout(r, 2100));
      await visit("api", "/env");
      await new Promise((r) => setTimeout(r, 300));
      const during = [await visit("api", "/env"), await visit("notes", "/"), await visit("site", "/")];
      const raised = await (await stub.fetch("https://do/budget?on=0")).json();
      await new Promise((r) => setTimeout(r, 2100));
      await visit("api", "/env");
      await new Promise((r) => setTimeout(r, 300));
      const after = [await visit("api", "/env"), await visit("notes", "/")];
      return Response.json({ before, reached: (reached as any).status.reached, during, raised: (raised as any).status.reached, after });
    }
    // Any other request: served as the app named in ?app= (default site)
    return edge.serve(request, env, ctx, target(url.searchParams.get("app") || "site"));
  }
};

// So the DO stub matches what the edge expects
export type _Check = EdgeDevDO extends EdgeControl ? true : never;
