// Is the 10-in-flight limit per distinct Dynamic Worker, or per invocation?
// 20 concurrent slow requests to the SAME loaded worker / the SAME facet in
// one DO, and (for contrast) at the edge, where each request is its own
// invocation.
import { writeFileSync, mkdirSync } from "node:fs";

const R = process.env.RUNTIME_URL;
if (!R) throw new Error("set RUNTIME_URL (https://openpolsia-proto-runtime.<subdomain>.workers.dev)");
const run = Date.now().toString(36);
const out = {};

async function burst(name, warmUrl, url, n) {
  await fetch(warmUrl).then((r) => r.text());
  const rows = await Promise.all(
    Array.from({ length: n }, async () => {
      const t0 = performance.now();
      const r = await fetch(url);
      const body = await r.text();
      return { status: r.status, ms: Math.round(performance.now() - t0), err: r.status === 200 ? "" : body.slice(0, 160) };
    })
  );
  out[name] = {
    n,
    ok: rows.filter((r) => r.status === 200).length,
    failed: rows.filter((r) => r.status !== 200).length,
    okMs: rows.filter((r) => r.status === 200).map((r) => r.ms),
    sampleError: rows.find((r) => r.err)?.err || null
  };
  console.log(name, JSON.stringify(out[name]));
}

await burst("company-DO-same-entrypoint-x20", `${R}/co/same-${run}/t1`, `${R}/co/same-${run}/t1/sleep?ms=3000`, 20);
await burst("apphost-same-facet-x20", `${R}/db/same-${run}/t1/db/read`, `${R}/db/same-${run}/t1/db/sleep?ms=3000`, 20);
await burst("edge-same-worker-x20", `${R}/s/t1`, `${R}/s/t1/sleep?ms=3000`, 20);
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/same-worker.json", import.meta.url), JSON.stringify(out, null, 2));
