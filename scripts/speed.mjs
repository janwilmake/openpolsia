// How fast the apps are, from every visit (src/capabilities/hosting/app-visits.ts).
//
//   node scripts/speed.mjs [--hours 24] [--env production] [--app <name or company id>]
//
// All apps together, each release of the platform, and each app: visits, the
// share over 1 second, p50/p90/p99 ms on the server, the share that had to
// start the app (cold) and their p50, and the step that took most of the
// time. After "was": the same time before that, so a release that makes things
// slower shows. Targets: under 1% over 1 s, cold p50 under 500 ms.
//
// Then the visits that were the first of a server (isolate) that just started:
// how many, and their p50/p90 next to the others', for each release and each
// place (Cloudflare's airport codes). The start itself comes before our clock:
// the last table has it, from Cloudflare's own numbers of every event.
//
// Signs in as wrangler does (wrangler login), or with CLOUDFLARE_API_TOKEN
// (Account Analytics: Read). Reads only.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";

const DATASET = "openpolsia_app_visits";
const WORKER = "openpolsia-prod";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || "080fd9e0587416d2fa30ed1f527e2323";

/** The two questions about visits grouped by `by` (column: name). */
export function queries(by, { hours, env, app }) {
  const word = (s) => "'" + String(s).replace(/[^\w.-]/g, "") + "'";
  const keys = Object.entries(by).map(([name, column]) => `${column} AS ${name}`);
  const when = `if(timestamp > NOW() - INTERVAL '${hours}' HOUR, 'now', 'was') AS half`;
  const where = [`timestamp > NOW() - INTERVAL '${2 * hours}' HOUR`, env && `blob2 = ${word(env)}`, app && `(blob1 = ${word(app)} OR index1 = ${word(app)})`].filter(Boolean).join(" AND ");
  const group = `FROM ${DATASET} WHERE ${where} GROUP BY ${[...Object.keys(by), "half"].join(", ")}`;
  const p = (q, weight = "_sample_interval") => `quantileExactWeighted(${q})(double1, ${weight})`;
  const cold = "if(blob4 = 'cold' OR blob4 = 'cold object', _sample_interval, 0)";
  return [
    `SELECT ${[...keys, when].join(", ")}, SUM(_sample_interval) AS visits, SUM(if(double1 > 1000, _sample_interval, 0)) AS slow, ${p(0.5)} AS p50, ${p(0.9)} AS p90, ${p(0.99)} AS p99, SUM(if(blob4 != '', _sample_interval, 0)) AS ran, SUM(${cold}) AS cold, ${p(0.5, cold)} AS cold50, MIN(timestamp) AS since ${group} ORDER BY visits DESC LIMIT 1000`,
    `SELECT ${[...keys, when].join(", ")}, blob5 AS step, SUM(double1 * _sample_interval) AS ms ${group}, step ORDER BY ms DESC LIMIT 5000`
  ];
}

/** Visits a server that just started answered first, against the others. */
export function freshQuery(by, o) {
  const [sql] = queries(by, o);
  const p = (q, kind) => `quantileExactWeighted(${q})(double1, if(blob10 = '${kind}', _sample_interval, 0))`;
  const keys = [...Object.entries(by).map(([name, column]) => `${column} AS ${name}`), ""].join(", ");
  const group = Object.keys(by).length ? ` GROUP BY ${Object.keys(by).join(", ")}` : "";
  const where = sql.match(/ WHERE (.*) GROUP BY /)[1].replace(`'${2 * o.hours}' HOUR`, `'${o.hours}' HOUR`);
  return `SELECT ${keys}SUM(_sample_interval) AS visits, SUM(if(blob10 = 'fresh', _sample_interval, 0)) AS fresh, ${p(0.5, "fresh")} AS fresh50, ${p(0.9, "fresh")} AS fresh90, ${p(0.5, "running")} AS rest50, ${p(0.9, "running")} AS rest90, MIN(timestamp) AS since FROM ${DATASET} WHERE ${where} AND blob10 != ''${group} ORDER BY visits DESC LIMIT 15`;
}

export function freshLines(rows, name) {
  const two = (n, a, b) => (Number(n) ? `${ms(a)}/${ms(b)}` : "-");
  return rows.filter((r) => Number(r.visits)).map((r) => [name(r), String(r.visits), String(r.fresh), pct(r.fresh, r.visits), two(r.fresh, r.fresh50, r.fresh90), two(r.visits - r.fresh, r.rest50, r.rest90)]);
}

/** Cloudflare's numbers of the starts themselves, for each release. */
const STARTS = (since) => `{ viewer { accounts(filter: { accountTag: "${ACCOUNT}" }) { workersInvocationsAdaptive(limit: 10, filter: { scriptName: "${WORKER}", datetime_geq: "${since}" }, orderBy: [sum_requests_DESC]) { sum { requests startupCpuTimeUs } quantiles { startupCpuTimeUsP99 memoryUsageBytesP50 } dimensions { scriptVersion } } } } }`;
export function startLines(rows) {
  return rows.map((r) => [r.dimensions.scriptVersion.slice(0, 8), String(r.sum.requests), (r.sum.startupCpuTimeUs / 1000 / r.sum.requests).toFixed(1), ms(r.quantiles.startupCpuTimeUsP99 / 1000), ms(r.quantiles.memoryUsageBytesP50 / 1e6)]);
}

const pct = (a, b) => (Number(b) ? ((100 * a) / b).toFixed(1) + "%" : "-");
const ms = (n) => String(Math.round(Number(n) || 0));

/** Lines from the two answers: what is now, and what it was. */
export function lines(rows, steps, name) {
  const of = (r) => JSON.stringify([name(r), r.half]);
  const most = new Map();
  for (const s of steps) if (!most.has(of(s))) most.set(of(s), s.step);
  const cells = (r) => [r.visits, pct(r.slow, r.visits), `${ms(r.p50)}/${ms(r.p90)}/${ms(r.p99)}`, pct(r.cold, r.ran), Number(r.cold) ? ms(r.cold50) : "-", most.get(of(r)) || "-"].map(String);
  const was = new Map(rows.filter((r) => r.half === "was").map((r) => [name(r), r]));
  return rows.filter((r) => r.half === "now").map((r) => [name(r), ...cells(r), ...(was.has(name(r)) ? cells(was.get(name(r))).slice(0, 3) : ["-", "-", "-"])]);
}

function table(title, body, columns = ["visits", "over 1s", "p50/90/99", "cold", "cold p50", "most time in", "was", "over 1s", "p50/90/99"]) {
  const all = [[title, ...columns], ...body];
  const width = all[0].map((_, i) => Math.max(...all.map((r) => r[i].length)));
  console.log("\n" + all.map((r) => r.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join("  ")).join("\n"));
}

async function main() {
  const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const o = { hours: Math.min(1000, Math.max(1, Math.round(Number(arg("--hours")) || 24))), env: arg("--env"), app: arg("--app") };
  const token = process.env.CLOUDFLARE_API_TOKEN || execFileSync("npx", ["wrangler", "auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop();
  const ask = async (sql) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: sql });
    if (!res.ok) throw new Error(`Analytics Engine: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()).data;
  };
  const show = async (title, by, name, sort) => {
    const [rows, steps] = await Promise.all(queries(by, o).map(ask));
    if (sort) rows.sort(sort);
    table(title, lines(rows, steps, name));
  };
  console.log(`The last ${o.hours} hours, and the ${o.hours} before ("was")`);
  await show("all", {}, () => "all apps");
  // Newest first: a release is in one half or runs into the next
  await show("release", { release: "blob9" }, (r) => r.release.slice(0, 8) || "unknown", (a, b) => (a.since < b.since ? 1 : -1));
  await show("app", { company: "index1", app: "blob1", env: "blob2" }, (r) => `${r.company.slice(0, 8)} ${r.app}${r.env === "preview" ? " (preview)" : ""}`);
  const newest = (a, b) => (a.since < b.since ? 1 : -1);
  for (const [title, by, name, sort] of [["first of a server", {}, () => "all apps"], ["release", { release: "blob9" }, (r) => r.release.slice(0, 8) || "unknown", newest], ["place", { place: "blob6" }, (r) => r.place || "unknown"]]) {
    const rows = await ask(freshQuery(by, o));
    if (!rows.some((r) => Number(r.visits))) {
      console.log("\nfirst of a server: no visits with this yet");
      break;
    }
    table(title, freshLines(sort ? rows.sort(sort) : rows, name), ["visits", "first", "share", "first p50/90", "others p50/90"]);
  }
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query: STARTS(new Date(Date.now() - o.hours * 3600e3).toISOString()) }) });
  const starts = (await res.json().catch(() => null))?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (starts) table("server starts", startLines(starts), ["events", "start ms per event", "start p99 ms", "memory MB"]);
  else console.log(`\nserver starts: Cloudflare gave none (${res.status})`);
}
// (not when a check imports it: that one is a bundle of another name)
if (basename(process.argv[1] || "") === "speed.mjs") await main();
