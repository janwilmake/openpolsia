// Objects a second of a bulk R2 import through the move kit, before and
// after the runners, in workerd (Miniflare): an old worker with the kit
// (packages/firmkit-move) and its R2 bucket of small objects, and the
// platform's copy code (r2-import-worker.ts) on a local R2 and D1.
//   old: the alarm's step of before, one invocation at a time (r2Step)
//   new: 8 runners at once, a page each (copyR2Page with getMany)
//   new, kit 1.2: 8 runners, one kit get per object (no getMany)
// LAT=ms adds that wait to each request to the old worker (a network hop;
// locally there is none). Run: node scripts/bench/r2-import-bench.mjs
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const N = Number(process.env.N || 3000);
const SIZE = Number(process.env.SIZE || 8000);
const RUNNERS = Number(process.env.RUNNERS || 8);
const PAGE = 200;
const TOKEN = `fkm1.${Math.floor(Date.now() / 1000) + 86400}.c1.old.example.workers.dev.${"cd".repeat(32)}`;

const bundle = await build({
  entryPoints: [join(ROOT, "scripts/bench/r2-import-worker.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: "es2022",
  external: ["cloudflare:workers", "node:*"]
});
const KIT = readFileSync(join(ROOT, "packages/firmkit-move/index.js"), "utf8");
const OLD = `import { withFirmkitMove } from "firmkit-move";
const inner = withFirmkitMove({
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/seed") {
      const from = Number(u.searchParams.get("from")), n = Number(u.searchParams.get("n")), size = Number(u.searchParams.get("size"));
      await Promise.all(Array.from({ length: n }, (_, i) => {
        const b = new Uint8Array(size);
        crypto.getRandomValues(b.subarray(0, Math.min(size, 65536)));
        return env.MEDIA.put("item/" + String(from + i).padStart(7, "0") + ".json", b, { httpMetadata: { contentType: "application/json" } });
      }));
      return new Response("ok");
    }
    return new Response("old app");
  }
});
export default {
  async fetch(request, env, ctx) {
    const lat = Number(env.LAT || 0);
    if (lat && new URL(request.url).pathname.startsWith("/__firmkit/")) await scheduler.wait(lat);
    return inner.fetch(request, env, ctx);
  }
};`;

async function run(lat) {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "platform",
          compatibilityDate: "2025-04-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
          env: { FILES: { type: "r2", name: "files" }, DB: { type: "d1", id: "bench" }, TOKEN: { type: "text", value: TOKEN } }
        },
        dev: { outboundService: { type: "worker", worker: "old" } }
      },
      {
        config: {
          name: "old",
          compatibilityDate: "2025-04-01",
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: OLD }, "firmkit-move": { type: "esm", contents: KIT } } },
          env: { MEDIA: { type: "r2", name: "media" }, FIRMKIT_EXPORT_TOKEN: { type: "text", value: TOKEN }, LAT: { type: "text", value: String(lat) } }
        }
      }
    ]
  });
  try {
    const db = await mf.getD1Database("DB", "platform");
    for (const m of ["0013_daily_caps.sql", "0022_files.sql"]) {
      const sql = readFileSync(join(ROOT, "migrations", m), "utf8").replace(/--.*$/gm, "");
      for (const q of sql.split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(q).run();
    }
    await db.prepare(`CREATE TABLE IF NOT EXISTS "company" (id TEXT, user_id TEXT)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL, updated_at TEXT)`).run();
    const old = await mf.getWorker("old");
    for (let i = 0; i < N; i += 250) await (await old.fetch(`https://old.example.workers.dev/seed?from=${i}&n=${Math.min(250, N - i)}&size=${SIZE}`)).text();
    const media = await mf.getR2Bucket("MEDIA", "old");
    const keys = [];
    let cursor;
    do {
      const r = await media.list({ limit: 1000, cursor });
      keys.push(...r.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag })));
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    const platform = await mf.getWorker("platform");
    const post = async (path, ks) => {
      const res = await platform.fetch(`https://platform.local${path}`, { method: "POST", body: JSON.stringify({ keys: ks }) });
      const j = await res.json();
      if (!res.ok || j.stop || j.again || j.failed) throw new Error(`${path}: ${JSON.stringify(j).slice(0, 300)}`);
      return j.done;
    };
    const pages = (ks) => Array.from({ length: Math.ceil(ks.length / PAGE) }, (_, i) => ks.slice(i * PAGE, (i + 1) * PAGE));
    const third = Math.floor(N / 5);
    const result = {};
    // Before: one step at a time (the company DO's alarm)
    let t = performance.now();
    let n = 0;
    for (const p of pages(keys.slice(0, third))) n += await post("/old", p);
    result.old = n / ((performance.now() - t) / 1000);
    // Runners, kit 1.4 (getMany)
    const parallel = async (ks, path) => {
      const queue = pages(ks);
      let done = 0;
      const start = performance.now();
      await Promise.all(Array.from({ length: RUNNERS }, async () => {
        for (let p = queue.shift(); p; p = queue.shift()) done += await post(path, p);
      }));
      return done / ((performance.now() - start) / 1000);
    };
    result.runners12 = await parallel(keys.slice(third, 2 * third), "/new?many=0");
    result.runners14 = await parallel(keys.slice(2 * third), "/new");
    const objects = await (await mf.getR2Bucket("FILES", "platform")).list({ limit: 1000 });
    if (!objects.objects.length) throw new Error("nothing copied");
    return result;
  } finally {
    await mf.dispose();
  }
}

const lats = (process.env.LAT || "0,50").split(",").map(Number);
console.log(`${N} objects of ${SIZE} bytes, pages of ${PAGE}, ${RUNNERS} runners`);
for (const lat of lats) {
  const r = await run(lat);
  const f = (x) => x.toFixed(1).padStart(8);
  console.log(`old worker ${String(lat).padStart(3)} ms away: before ${f(r.old)}/s   runners, kit 1.2 ${f(r.runners12)}/s (${(r.runners12 / r.old).toFixed(1)}x)   runners, kit 1.4 ${f(r.runners14)}/s (${(r.runners14 / r.old).toFixed(1)}x)`);
}
