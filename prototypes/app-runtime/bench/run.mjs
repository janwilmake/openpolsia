// Load tests for the prototype runtime. Run from prototypes/app-runtime:
//
//   node bench/run.mjs load <name> <url-or-base> <connections> <seconds> [--path <path> | --keys <n> --op <read|write>]
//   node bench/run.mjs suite        all load tests (a-d), ~1.5M requests
//   node bench/run.mjs cold         cold vs warm latency (sequential)
//   node bench/run.mjs limit10      one DO serving 12 / 20 distinct Dynamic Workers at once
//   node bench/run.mjs storage [gb] fill one facet's SQLite (default 1.25 GB), then delete it
//
// Results are printed and saved to bench/results/<name>.json.
import autocannon from "autocannon";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME = process.env.RUNTIME_URL;
const BASELINE = process.env.BASELINE_URL;
// The workers.dev URLs wrangler printed on deploy (kept out of the repo)
if (!RUNTIME || !BASELINE) throw new Error("set RUNTIME_URL and BASELINE_URL (https://openpolsia-proto-runtime.<subdomain>.workers.dev, ...)");
const RESULTS = join(dirname(fileURLToPath(import.meta.url)), "results");
mkdirSync(RESULTS, { recursive: true });

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
const round = (n) => (n == null ? null : Math.round(n * 10) / 10);

function save(name, data) {
  writeFileSync(join(RESULTS, `${name}.json`), JSON.stringify(data, null, 2));
}

/** One autocannon run; every response's latency kept for exact percentiles. */
export function load({ name, base, path = "/", connections, seconds, pathFn }) {
  return new Promise((resolve, reject) => {
    const lat = [];
    const codes = {};
    const samples = [];
    const started = Date.now();
    const inst = autocannon(
      {
        url: base + path,
        connections,
        duration: seconds,
        pipelining: 1,
        timeout: 30,
        requests: pathFn ? [{ setupRequest: (req) => ({ ...req, path: pathFn() }) }] : undefined,
        setupClient: (client) =>
          client.on("body", (buf) => {
            if (samples.length < 5) {
              const s = buf.toString();
              if (!s.includes('"ok":true')) samples.push(s.slice(0, 400));
            }
          })
      },
      (err, r) => {
        if (err) return reject(err);
        const secs = (Date.now() - started) / 1000;
        lat.sort((a, b) => a - b);
        const ok = codes["200"] || 0;
        const out = {
          name,
          url: base + (pathFn ? "<varied>" : path),
          connections,
          seconds: round(secs),
          responses: lat.length,
          ok,
          rps: Math.round(lat.length / secs),
          okRps: Math.round(ok / secs),
          p50: round(pct(lat, 50)),
          p95: round(pct(lat, 95)),
          p99: round(pct(lat, 99)),
          max: round(lat[lat.length - 1]),
          codes,
          errors: r.errors,
          timeouts: r.timeouts,
          errorSamples: samples
        };
        save(name, out);
        console.log(JSON.stringify(out));
        resolve(out);
      }
    );
    inst.on("response", (client, statusCode, resBytes, responseTime) => {
      lat.push(responseTime);
      codes[statusCode] = (codes[statusCode] || 0) + 1;
    });
  });
}

async function timed(url) {
  const t0 = performance.now();
  const res = await fetch(url);
  const body = await res.text();
  return {
    clientMs: round(performance.now() - t0),
    status: res.status,
    serverMs: Number(res.headers.get("x-total-ms")),
    codeMs: Number(res.headers.get("x-code-ms")),
    cold: res.headers.get("x-cold"),
    doStart: Number(res.headers.get("x-do-start")) || null,
    doEnd: Number(res.headers.get("x-do-end")) || null,
    body: body.slice(0, 300)
  };
}

function summarize(rows) {
  const c = rows.map((r) => r.clientMs).sort((a, b) => a - b);
  const s = rows.map((r) => r.serverMs).sort((a, b) => a - b);
  return {
    n: rows.length,
    clientP50: pct(c, 50),
    clientP95: pct(c, 95),
    serverP50: pct(s, 50),
    serverP95: pct(s, 95),
    loaderCallbackRan: rows.filter((r) => r.cold === "1").length,
    codeMsP50: pct(rows.map((r) => r.codeMs).sort((a, b) => a - b), 50),
    non200: rows.filter((r) => r.status !== 200).length
  };
}

async function cold() {
  const run = Date.now().toString(36);
  const N = 20;
  const out = {};
  const seq = async (fn) => {
    const rows = [];
    for (let i = 0; i < N; i++) rows.push(await timed(fn(i)));
    return rows;
  };
  // Warm up the shared pieces (control plane, TLS) first
  for (let i = 0; i < 5; i++) await timed(`${RUNTIME}/s/t1`);
  out.baseline = summarize(await seq(() => BASELINE + "/"));
  out.edgeWarm = summarize(await seq(() => `${RUNTIME}/s/t1`));
  out.edgeColdNewCodeId = summarize(await seq((i) => `${RUNTIME}/s/t1?cold=${run}-${i}`));
  await timed(`${RUNTIME}/db/coldco/t1/warm/read`);
  out.dbWarm = summarize(await seq(() => `${RUNTIME}/db/coldco/t1/warm/read`));
  out.dbNewObjectSameCode = summarize(await seq((i) => `${RUNTIME}/db/coldco/t1/new-${run}-${i}/read`));
  out.companyWarm = summarize(await seq(() => `${RUNTIME}/co/coldco/t1`));
  out.companyNewCodeId = summarize(await seq((i) => `${RUNTIME}/co/coldco/t1?variant=${run}-${i}`));
  save("cold", out);
  console.log(JSON.stringify(out, null, 2));
}

async function limit10() {
  const run = Date.now().toString(36);
  const out = {};
  for (const [kind, n] of [["entrypoint", 12], ["entrypoint", 20], ["facet", 12]]) {
    const co = `lim-${kind}-${n}-${run}`;
    // Wake the DO first so its own start isn't in the numbers
    await timed(kind === "facet" ? `${RUNTIME}/cof/${co}/0/read` : `${RUNTIME}/co/${co}/t1`);
    const t0 = Date.now();
    const rows = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        timed(
          kind === "facet"
            ? `${RUNTIME}/cof/${co}/${run}-${i + 1}/sleep?ms=3000`
            : `${RUNTIME}/co/${co}/t1/sleep?ms=3000&variant=${run}-${i + 1}`
        ).then((r) => ({ i: i + 1, ...r, startOffset: r.doStart ? r.doStart - t0 : null, doMs: r.doEnd && r.doStart ? r.doEnd - r.doStart : null }))
      )
    );
    out[`${kind}-${n}`] = rows.map(({ i, status, clientMs, doMs, body }) => ({ i, status, clientMs, doMs, body: body.slice(0, 200) }));
    console.log(kind, n);
    console.table(out[`${kind}-${n}`]);
  }
  save("limit10", out);
}

async function storage(gb = 1.25) {
  const db = `${RUNTIME}/db/stor/big/fill-${Date.now().toString(36)}`;
  const target = gb * 1024 ** 3;
  const rowsPerReq = 32; // 32 x 1 MiB per request
  const log = [];
  let size = 0;
  let failed = null;
  while (size < target) {
    const r = await timed(`${db}/fill?rows=${rowsPerReq}&kb=1024`);
    let body = {};
    try {
      body = JSON.parse(r.body);
    } catch {}
    size = body.size ?? size;
    log.push({ status: r.status, size, ms: body.ms, clientMs: r.clientMs });
    process.stdout.write(`${r.status} ${(size / 1024 ** 2).toFixed(0)} MB (${body.ms} ms)\n`);
    if (r.status !== 200) {
      failed = r.body;
      break;
    }
  }
  const facet = JSON.parse((await timed(`${db}/size`)).body);
  const parent = JSON.parse((await timed(`${db}/__size`)).body);
  const cleared = JSON.parse((await timed(`${db}/clear`)).body);
  const deleted = JSON.parse((await timed(`${db}/__delete`)).body);
  // After the delete: a fresh, empty facet (then delete that too)
  const after = JSON.parse((await timed(`${db}/size`)).body);
  await timed(`${db}/__delete`);
  const out = { target, requests: log.length, failed, finalFacet: facet, parent, cleared, deleted, after, log };
  save("storage", out);
  console.log(JSON.stringify({ ...out, log: undefined }, null, 2));
}

async function suite() {
  const S = Number(process.env.SECONDS || 20);
  const runs = [];
  // a. Stateless: baseline vs edge-loaded dynamic worker
  for (const c of [50, 200]) {
    runs.push(await load({ name: `a-baseline-c${c}`, base: BASELINE, path: "/", connections: c, seconds: S }));
    runs.push(await load({ name: `a-edge-dynamic-c${c}`, base: RUNTIME, path: "/s/t1", connections: c, seconds: S }));
  }
  // d. Today's shape: every request through one company DO
  for (const c of [50, 200]) {
    runs.push(await load({ name: `d-company-do-c${c}`, base: RUNTIME, path: "/co/bench-co/t1", connections: c, seconds: S }));
  }
  // b. Stateful, one key
  for (const op of ["read", "write"]) {
    for (const c of [50, 200]) {
      runs.push(await load({ name: `b-single-${op}-c${c}`, base: RUNTIME, path: `/db/bench-co/t1/single/${op}`, connections: c, seconds: S }));
    }
  }
  // c. Stateful, 100 keys
  for (const op of ["read", "write"]) {
    runs.push(
      await load({
        name: `c-many100-${op}-c200`,
        base: RUNTIME,
        connections: 200,
        seconds: S,
        pathFn: () => `/db/bench-co/t1/k${Math.floor(Math.random() * 100)}/${op}`
      })
    );
  }
  console.table(runs.map(({ name, connections, responses, rps, okRps, p50, p95, p99, codes, errors }) => ({ name, connections, responses, rps, okRps, p50, p95, p99, codes: JSON.stringify(codes), errors })));
  console.log("total responses", runs.reduce((a, r) => a + r.responses, 0));
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "load") {
  const [name, url, c, s] = args;
  const u = new URL(url);
  await load({ name, base: u.origin, path: u.pathname + u.search, connections: Number(c), seconds: Number(s) });
} else if (cmd === "suite") await suite();
else if (cmd === "cold") await cold();
else if (cmd === "limit10") await limit10();
else if (cmd === "storage") await storage(Number(args[0]) || 1.25);
else console.log("usage: node bench/run.mjs suite|cold|limit10|storage [gb]|load <name> <url> <connections> <seconds>");
