// The founder app used in every test, as source text: the control plane DO
// holds it, and the edge worker / AppHost / CompanyLike load it through
// Worker Loader only on a cold load. Same shape as a real OpenPolsia app:
// a default fetch handler (stateless) and an App class (with a database).
export const TEST_APP_SOURCE = `import { DurableObject } from "cloudflare:workers";

const BODY = '{"ok":true}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json" } });

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname.endsWith("/sleep")) {
      const ms = Math.min(Number(u.searchParams.get("ms")) || 1000, 10000);
      await sleep(ms);
      return json({ ok: true, slept: ms, variant: env.VARIANT ?? null });
    }
    return new Response(BODY, { headers: { "content-type": "application/json" } });
  }
};

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL)");
  }
  async fetch(request) {
    const u = new URL(request.url);
    const op = u.pathname.split("/").pop();
    const sql = this.ctx.storage.sql;
    switch (op) {
      case "read": {
        // One row read (not count(*), which would bill a full scan)
        const row = sql.exec("SELECT id, at FROM hits ORDER BY id DESC LIMIT 1").toArray()[0] || null;
        return json({ ok: true, last: row });
      }
      case "write": {
        sql.exec("INSERT INTO hits (at) VALUES (?)", Date.now());
        return json({ ok: true });
      }
      case "sleep": {
        const ms = Math.min(Number(u.searchParams.get("ms")) || 1000, 10000);
        await sleep(ms);
        return json({ ok: true, slept: ms, variant: this.env.VARIANT ?? null });
      }
      case "fill": {
        // Large rows: rows x kb KiB of random bytes (incompressible)
        const rows = Math.min(Number(u.searchParams.get("rows")) || 16, 256);
        const kb = Math.min(Number(u.searchParams.get("kb")) || 1024, 1900);
        const t0 = Date.now();
        let done = 0;
        try {
          for (let i = 0; i < rows; i++) {
            sql.exec("INSERT INTO blobs (data) VALUES (randomblob(?))", kb * 1024);
            done++;
          }
        } catch (e) {
          let size = -1;
          try { size = sql.databaseSize; } catch {}
          return json({ ok: false, error: String((e && e.message) || e), done, size }, 500);
        }
        return json({ ok: true, wrote: rows * kb * 1024, ms: Date.now() - t0, size: sql.databaseSize });
      }
      case "size": {
        const blobs = sql.exec("SELECT count(*) AS n FROM blobs").one().n;
        return json({ ok: true, size: sql.databaseSize, blobs });
      }
      case "clear": {
        sql.exec("DELETE FROM blobs");
        sql.exec("DELETE FROM hits");
        return json({ ok: true, size: sql.databaseSize });
      }
      default:
        return json({ ok: false, error: "unknown op " + op }, 404);
    }
  }
}
`;
