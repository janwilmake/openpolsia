// What a Durable Object facet can do, checked on Cloudflare (phase 2 of the
// app runtime, see src/app-host.ts): one parent DO (Host) per name, holding
// one facet of a class loaded with the Worker Loader. Run check.mjs against
// the deployed worker; results in RESULTS.md.
import { DurableObject } from "cloudflare:workers";

const CHILD = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.mem = 0;
    ctx.blockConcurrencyWhile(async () => {
      this.boot = ((await ctx.storage.get("boots")) || 0) + 1;
      await ctx.storage.put("boots", this.boot);
    });
  }
  async fetch(request) {
    const u = new URL(request.url);
    const p = u.pathname.replace(/^\\/c\\/[^/]+\\/[^/]+/, "");
    if (p === "/mem") return Response.json({ mem: ++this.mem, boot: this.boot });
    if (p === "/kv") {
      await this.ctx.storage.put("obj", { a: 1, d: new Date(0) });
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (x)");
      this.ctx.storage.sql.exec("INSERT INTO t VALUES (1)");
      const obj = await this.ctx.storage.get("obj");
      return Response.json({ kv: obj, isDate: obj.d instanceof Date, rows: this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM t").one().n, list: [...(await this.ctx.storage.list()).keys()] });
    }
    if (p === "/alarm-native") {
      try {
        await this.ctx.storage.setAlarm(Date.now() + 2000);
        return Response.json({ ok: true, alarm: await this.ctx.storage.getAlarm() });
      } catch (e) {
        return Response.json({ ok: false, error: String(e) });
      }
    }
    if (p === "/fired") return Response.json({ fired: (await this.ctx.storage.get("fired")) || 0, alarmInfo: (await this.ctx.storage.get("alarmInfo")) || null });
    if (p === "/ws-hib") {
      const pair = new WebSocketPair();
      try {
        this.ctx.acceptWebSocket(pair[1]);
      } catch (e) {
        return Response.json({ ok: false, error: String(e) }, { status: 500 });
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (p === "/ws-plain") {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].addEventListener("message", (e) => pair[1].send("plain:" + e.data + ":" + (++this.mem)));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (p === "/grow") {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS big (b)");
      for (let i = 0; i < 3; i++) this.ctx.storage.sql.exec("INSERT INTO big VALUES (randomblob(1000000))");
      return Response.json({ size: this.ctx.storage.sql.databaseSize });
    }
    if (p === "/sockets") return Response.json({ n: this.ctx.getWebSockets().length });
    if (p === "/count") {
      const tables = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray().map((r) => r.name);
      const keys = [...(await this.ctx.storage.list()).keys()];
      return Response.json({ tables, keys, size: this.ctx.storage.sql.databaseSize });
    }
    return new Response("App " + p);
  }
  async webSocketMessage(ws, message) {
    ws.send("hib:" + message + ":" + this.ctx.getWebSockets().length);
  }
  async alarm(info) {
    await this.ctx.storage.put("fired", ((await this.ctx.storage.get("fired")) || 0) + 1);
    await this.ctx.storage.put("alarmInfo", info || null);
  }
  async __alarm(info) {
    return this.alarm(info);
  }
  async hello(name) {
    return "hello " + name + " from App, mem " + (++this.mem);
  }
}
export class Room extends DurableObject {
  async fetch(request) { return new Response("Room " + new URL(request.url).pathname); }
  async count() {
    const n = ((await this.ctx.storage.get("n")) || 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
`;

interface Env {
  LOADER: any;
  HOST: DurableObjectNamespace<Host>;
}

export class Host extends DurableObject<Env> {
  private facet(cls: string): any {
    const worker = this.env.LOADER.get("facet-check-v5", () => ({
      compatibilityDate: "2026-11-01",
      mainModule: "child.js",
      modules: { "child.js": { js: CHILD } },
      env: {},
      globalOutbound: null
    }));
    return (this.ctx as any).facets.get("f", () => ({ class: worker.getDurableObjectClass(cls) }));
  }
  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    const [, , cls] = u.pathname.split("/");
    await this.ctx.storage.put("cls", cls);
    const facet = this.facet(cls);
    if (u.pathname.endsWith("/rpc")) {
      try {
        return Response.json({ ok: true, value: cls === "Room" ? await facet.count() : await facet.hello("parent") });
      } catch (e) {
        return Response.json({ ok: false, error: String(e) });
      }
    }
    // The parent's own alarm, forwarded to the facet's alarm() by RPC
    // facets.delete: is the facet's data gone when it is opened again?
    if (u.pathname.endsWith("/wipe")) {
      const base = u.origin + u.pathname.replace(/\/wipe$/, "");
      const before = await (await facet.fetch(new Request(base + "/kv"))).json();
      const counted = await (await facet.fetch(new Request(base + "/count"))).json();
      let deleted: unknown = "ok";
      try {
        (this.ctx as any).facets.delete("f");
      } catch (e) {
        deleted = String(e);
      }
      const after = await (await this.facet(cls).fetch(new Request(base + "/count"))).json();
      return Response.json({ before, counted, deleted, after });
    }
    // Does the parent's databaseSize include its facet's database?
    if (u.pathname.endsWith("/sizes")) {
      const base = u.origin + u.pathname.replace(/\/sizes$/, "");
      const parentBefore = this.ctx.storage.sql.databaseSize;
      const grown = await (await facet.fetch(new Request(base + "/grow"))).json();
      const parentAfter = this.ctx.storage.sql.databaseSize;
      return Response.json({ parentBefore, facetAfter: grown, parentAfter });
    }
    // facets.abort while a hibernated WebSocket is open (ws-abort.mjs)
    if (u.pathname.endsWith("/abort")) {
      (this.ctx as any).facets.abort("f", new Error("aborted by the parent"));
      return Response.json({ aborted: true });
    }
    // The same, in a later request (the facet opened fresh)
    if (u.pathname.endsWith("/count-later")) return this.facet(cls).fetch(new Request(u.origin + u.pathname.replace(/\/count-later$/, "/count")));
    if (u.pathname.endsWith("/parent-alarm")) return Response.json((await this.ctx.storage.get("parentAlarm")) || null);
    if (u.pathname.endsWith("/alarm-forward") || u.pathname.endsWith("/alarm-forward2")) {
      await this.ctx.storage.put("how", u.pathname.endsWith("2") ? "method" : "alarm");
      await this.ctx.storage.setAlarm(Date.now() + 2000);
      return Response.json({ ok: true, parentAlarm: await this.ctx.storage.getAlarm() });
    }
    try {
      return await facet.fetch(request);
    } catch (e) {
      return Response.json({ ok: false, where: "facet.fetch", error: String(e) }, { status: 500 });
    }
  }
  async alarm(info?: any) {
    const cls = ((await this.ctx.storage.get("cls")) as string) || "App";
    const how = ((await this.ctx.storage.get("how")) as string) || "alarm";
    try {
      if (how === "alarm") await this.facet(cls).alarm({ retryCount: info?.retryCount ?? 0, isRetry: !!info?.isRetry });
      else await this.facet(cls).__alarm({ retryCount: info?.retryCount ?? 0, isRetry: !!info?.isRetry });
      await this.ctx.storage.put("parentAlarm", { ok: true, how, info: info ? { retryCount: info.retryCount, isRetry: info.isRetry } : null });
    } catch (e) {
      await this.ctx.storage.put("parentAlarm", { ok: false, how, error: String(e) });
      throw e;
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const u = new URL(request.url);
    const m = u.pathname.match(/^\/c\/([A-Za-z]+)\/([a-z0-9-]+)/);
    if (!m) return new Response("not found", { status: 404 });
    const stub = env.HOST.get(env.HOST.idFromName(`${m[1]}:${m[2]}`));
    return stub.fetch(request);
  }
};
