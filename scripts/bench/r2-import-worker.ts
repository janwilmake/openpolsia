// The platform's side of a bulk R2 import, for scripts/bench/r2-import-bench.mjs
// (workerd through Miniflare): the real copy code of both ways, on a local
// R2 bucket and D1 database.
// - POST /old {keys}: the alarm's step of before (r2Step: one kit get per
//   object, three at a time, ScopedFiles.put each)
// - POST /new {keys}: one runner's page (copyR2Page: getMany, putMany)
import { ScopedFiles } from "../../src/capabilities/files/files";
import { ImportError, kitR2Get, kitR2GetMany } from "../../src/capabilities/hosting/app-import";
import { IMPORT_JOB_LIMITS, JobPause, StepBudget, copyR2Page, r2Step, type ImportJobState } from "../../src/capabilities/hosting/import-jobs";
import { importVerdict } from "../../src/capabilities/hosting/app-import-runner";

interface Env {
  FILES: R2Bucket;
  DB: D1Database;
  TOKEN: string;
}
const BASE = "https://old.example.workers.dev";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const u = new URL(request.url);
    const { keys } = (await request.json()) as { keys: { key: string; size: number; etag?: string }[] };
    const kit = { base: BASE, token: env.TOKEN, binding: "MEDIA" };
    let delta = 0;
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId: "c1", tier: "paid", scope: { kind: "app", app: "bench", env: "production" }, onSize: (d) => (delta += d) });
    const pauses = (e: unknown) => e instanceof ImportError || e instanceof JobPause;
    if (u.pathname === "/old") {
      const state: ImportJobState = { cursor: null, listed: true, r2: keys.map((k) => ({ key: k.key, size: k.size })) };
      let done = 0;
      // As many steps as it takes (each with its own subrequests)
      while (state.r2?.length) {
        const out = await r2Step({
          source: { list: async () => ({ objects: [], cursor: null, calls: 0 }), get: (key) => kitR2Get({ ...kit, key }), concurrency: IMPORT_JOB_LIMITS.r2Concurrency, gapMs: 0 },
          state,
          budget: new StepBudget(),
          put: async (key, got) => {
            await files.put(`r2/MEDIA/${key}`, got.body, { size: got.size, contentType: got.contentType });
          },
          verdict: importVerdict,
          pauses,
          save: () => true
        });
        done += out.add.done;
      }
      return Response.json({ done });
    }
    let calls = 0;
    const r = await copyR2Page(
      { job: "bench", page: 1, keys, kit: { ...kit, many: u.searchParams.get("many") !== "0" }, target: { companyId: "c1", app: "bench", env: "production", bucket: "MEDIA" }, sameSize: false },
      {
        existing: async (ks) => {
          const held = await files.held(ks.map((k) => ({ path: `r2/MEDIA/${k}`, size: keys.find((x) => x.key === k)!.size })));
          const out = new Map<string, { size: number; etag?: string }>();
          for (const k of ks) {
            const h = held.files.get(`r2/MEDIA/${k}`);
            if (h) out.set(k, h);
          }
          return out;
        },
        getMany: (ks, maxBytes) => kitR2GetMany({ ...kit, keys: ks, maxBytes }),
        get: (key) => kitR2Get({ ...kit, key }),
        putMany: (items) => files.putMany(items, { concurrency: IMPORT_JOB_LIMITS.putConcurrency }),
        delta: () => delta,
        verdict: importVerdict,
        pauses,
        left: () => 10_000 - calls,
        spend: (n) => (calls += n)
      },
      0
    );
    return Response.json({ done: r.done.length, again: r.again.length, failed: r.failed.length, stop: r.stop || null });
  }
};
