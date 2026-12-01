// A small worker that runs the AI's bash (bash-sandbox.ts) with the real
// guard (net-guard.ts), real DNS-over-HTTPS and the real images API code
// (image-transform.ts) on the local Images binding, inside workerd. For
// checking what Node can't: just-bash's browser build in the Workers runtime,
// binary bytes through a real fetch, and the Images binding. Nothing of the
// company DO is involved (documents are in memory). Run:
//   npx wrangler dev -c scripts/bash-dev.wrangler.json --port 8799
//   curl -s http://localhost:8799/ | jq
// (local only: the Images binding runs on the local simulator, which
// supports resize, rotate and format but ignores segment, blur, trim, ...)
import { DocsSandbox, type DocStore } from "../src/bash-sandbox";
import { BinaryStrings, ResponseOrigins, createGuardedFetch, resolveDoh, type Route } from "../src/net-guard";
import { handleImageTransform, IMAGE_TRANSFORM_PATH } from "../src/image-transform";
import { DOC_REV_SQL, sqlDocStore } from "../src/bash-routes";
import { DurableObject } from "cloudflare:workers";

interface DevEnv {
  IMAGES: ImagesBinding;
  DB: D1Database;
  REV_DO: DurableObjectNamespace;
}

/** The document revision triggers and sqlDocStore on a real Durable Object
 *  SQLite (GET /rev): writes from anywhere count the revision up, and bash
 *  doesn't overwrite a document changed while its command ran. */
export class RevTestDO extends DurableObject {
  async fetch(): Promise<Response> {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
    sql.exec(DOC_REV_SQL);
    sql.exec("DELETE FROM document");
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('m', 'Mission', 'Hello', '2026-01-01')");
    const store = sqlDocStore(sql);
    const afterInsert = store.rev("m");
    sql.exec("UPDATE document SET content = 'Hallo' WHERE id = 'm'");
    const afterSameLengthUpdate = store.rev("m");
    const sb = new DocsSandbox({ store });
    const edit = await sb.exec("sed -i 's/Hallo/Hi there/' /docs/Mission");
    const afterBashSave = store.rev("m");
    // Another writer during a command: simulated by writing between mount and save
    await sb.exec("cat /docs/Mission");
    sql.exec("UPDATE document SET content = 'Elsewhere' WHERE id = 'm'");
    const lost = await sb.exec("echo mine > /tmp/x; cat /tmp/x > /docs/Mission");
    return Response.json({
      afterInsert,
      afterSameLengthUpdate,
      edit: edit.saved,
      afterBashSave,
      // refresh() at the start of the command already sees "Elsewhere", so the
      // write wins here: the revision check is for writes during a command
      contentNow: store.content("m"),
      lostSaved: lost.saved.length,
      revs: [...sql.exec("SELECT * FROM document_rev")]
    });
  }
}

// 64x48 RGBA PNG
const HERO =
  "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";

const b64ToBytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export default {
  async fetch(request: Request, env: DevEnv): Promise<Response> {
    if (new URL(request.url).pathname === "/rev") return env.REV_DO.get(env.REV_DO.idFromName("t")).fetch(request);
    const docs = new Map<string, { title: string; content: string; rev: number }>([["d1", { title: "apps/site/images/hero.png", content: HERO, rev: 1 }]]);
    let n = 1;
    const store: DocStore = {
      list: () => [...docs.entries()].reverse().map(([id, d]) => ({ id, title: d.title, rev: d.rev })),
      rev: (id) => docs.get(id)?.rev ?? null,
      content: (id) => docs.get(id)?.content ?? null,
      folderSizes: () => new Map(),
      create: (title, content) => {
        const id = "d" + ++n;
        docs.set(id, { title, content, rev: 1 });
        return id;
      },
      update: (id, content) => {
        const d = docs.get(id);
        if (d) {
          d.content = content;
          d.rev++;
        }
      }
    };
    const log: unknown[] = [];
    const binary = new BinaryStrings();
    const origins = new ResponseOrigins();
    const route = async (u: URL): Promise<Route> => {
      if (u.hostname === "openpolsia.com" && u.pathname === IMAGE_TRANSFORM_PATH) {
        return { kind: "internal", label: "images", handle: (req) => handleImageTransform(env, { companyId: "dev-company", tier: "paid", source: "bash" }, req) };
      }
      if (u.hostname.endsWith("openpolsia.com") || u.hostname.endsWith("openpolsia.app")) return { kind: "blocked", reason: "not in this dev worker" };
      return { kind: "public" };
    };
    const guard = createGuardedFetch({
      route,
      publicFetch: (req) => fetch(req),
      resolve: (h) => resolveDoh(h),
      reserve: async () => true,
      dailyLimit: 500,
      log: (e) => log.push(e),
      secrets: [],
      secretValues: async () => ({}),
      origins,
      binary
    });
    const sb = new DocsSandbox({ store, fetch: guard.fetch, beginCommand: guard.beginCommand, mask: guard.mask, requestCount: guard.requestsThisCommand, responseCount: guard.responsesThisCommand, binary, origins });

    const commands = [
      "wc -c /docs/apps/site/images/hero.png",
      "curl -sS -X POST -T /docs/apps/site/images/hero.png 'https://openpolsia.com/api/images/transform?width=32&format=webp' -o /docs/apps/site/images/hero-32.webp",
      "curl -sS -F 'file=@/docs/apps/site/images/hero.png' 'https://openpolsia.com/api/images/transform?width=16&rotate=90&format=png' -o /docs/apps/site/images/hero-rot.png",
      "curl -sS -X POST -T /docs/apps/site/images/hero.png 'https://openpolsia.com/api/images/transform?segment=foreground&format=png' -o /docs/apps/site/images/hero-cut.png",
      "curl -sS -X POST -T /docs/apps/site/images/hero.png 'https://openpolsia.com/api/images/transform?width=0'",
      "curl -sS -o /docs/apps/site/images/logo.png https://www.google.com/images/branding/googlelogo/1x/googlelogo_color_272x92dp.png",
      "curl -sS https://example.com | head -c 120",
      "curl -sS https://127.0.0.1/",
      "curl -sS https://localhost.localhost/",
      "curl -sS http://example.com/"
    ];
    const results: unknown[] = [];
    for (const c of commands) {
      const r = await sb.exec(c);
      results.push({ command: c, stdout: sb.isBinaryOutput(r.stdout) ? "(binary)" : r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 300), exitCode: r.exitCode, saved: r.saved, notSaved: r.notSaved });
    }
    // What the saved images are, according to the Images binding
    const images: Record<string, unknown> = {};
    for (const d of docs.values()) {
      try {
        const bytes = b64ToBytes(d.content);
        images[d.title] = { bytes: bytes.length, info: await env.IMAGES.info(new Response(bytes).body!) };
      } catch (e) {
        images[d.title] = { error: String(e) };
      }
    }
    return Response.json({ results, images, log }, { headers: { "content-type": "application/json" } });
  }
};
