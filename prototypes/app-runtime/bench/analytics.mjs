// What Cloudflare's GraphQL Analytics shows for the prototype scripts and
// Durable Object namespaces (is facet activity attributed, and per object?).
//
//   node bench/analytics.mjs schema            fields of the datasets used
//   node bench/analytics.mjs query <sinceISO>  the numbers since then
//
// Auth: wrangler's own OAuth token (run `npx wrangler whoami` first so it is
// fresh). Read from ~/.wrangler/config/default.toml, never printed.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!ACCOUNT) throw new Error("set CLOUDFLARE_ACCOUNT_ID");
const SCRIPTS = ["openpolsia-proto-runtime", "openpolsia-proto-baseline"];
const RESULTS = join(dirname(fileURLToPath(import.meta.url)), "results");

function token() {
  const toml = readFileSync(join(homedir(), ".wrangler/config/default.toml"), "utf8");
  const m = toml.match(/^oauth_token\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error("no oauth_token in wrangler config (run npx wrangler login)");
  return m[1];
}

async function gql(query, variables = {}) {
  let body;
  // The API sometimes answers "no healthy upstream" (not JSON): retry
  for (let attempt = 0; ; attempt++) {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables })
    });
    const text = await res.text();
    try {
      body = JSON.parse(text);
      break;
    } catch {
      if (attempt >= 4) throw new Error(`graphql: ${res.status} ${text.slice(0, 200)}`);
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  if (body.errors?.length) console.error("graphql errors:", JSON.stringify(body.errors).slice(0, 1500));
  return body.data;
}

const DATASETS = [
  "durableObjectsInvocationsAdaptiveGroups",
  "durableObjectsPeriodicGroups",
  "durableObjectsStorageGroups",
  "durableObjectsSqlStorageGroups",
  "workersInvocationsAdaptive",
  "workerLoadersAdaptiveGroups"
];

async function schema() {
  // Types of the account-level datasets, then their dimensions/sums/max fields
  const acct = await gql(`{ __type(name: "account") { fields { name type { name ofType { name ofType { name ofType { name } } } } } } }`);
  const fields = acct.__type.fields;
  const out = {};
  const typeName = (t) => t?.name || typeName(t?.ofType);
  console.log(
    "account datasets mentioning durable/loader/dynamic:",
    fields.map((f) => f.name).filter((n) => /durable|loader|dynamic|facet/i.test(n))
  );
  for (const ds of DATASETS) {
    const f = fields.find((x) => x.name === ds);
    if (!f) {
      out[ds] = "not in schema";
      continue;
    }
    const tn = typeName(f.type);
    const t = await gql(`query($n: String!) { __type(name: $n) { fields { name type { name ofType { name ofType { name } } } } } }`, { n: tn });
    const groups = {};
    for (const g of t.__type.fields) {
      const gt = typeName(g.type);
      if (!gt || /^(String|Int|Float|Time|Date|uint64|float64|string)$/i.test(gt)) {
        groups[g.name] = gt;
        continue;
      }
      const sub = await gql(`query($n: String!) { __type(name: $n) { fields { name } } }`, { n: gt });
      groups[g.name] = sub.__type?.fields?.map((x) => x.name) ?? gt;
    }
    out[ds] = groups;
  }
  console.log(JSON.stringify(out, null, 2));
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, "analytics-schema.json"), JSON.stringify(out, null, 2));
}

/** The prototype's DO namespaces: id -> class (via the REST API). */
async function namespaces() {
  let body;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces?per_page=1000`, {
      headers: { authorization: `Bearer ${token()}` }
    });
    const text = await res.text();
    try {
      body = JSON.parse(text);
      break;
    } catch {
      if (attempt >= 4) throw new Error(`namespaces: ${res.status} ${text.slice(0, 200)}`);
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  const map = {};
  for (const n of body.result || []) if (SCRIPTS.includes(n.script)) map[n.id] = `${n.script}/${n.class}`;
  return map;
}

async function query(since) {
  const ns = await namespaces();
  console.log("namespaces", ns);
  const until = new Date().toISOString();
  const date = since.slice(0, 10);
  const q = await gql(
    `query($a: String!, $since: Time!, $until: Time!, $date: Date!, $scripts: [String!], $ns: [String!]) {
      viewer { accounts(filter: { accountTag: $a }) {
        workers: workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until, scriptName_in: $scripts }) {
          dimensions { scriptName status }
          sum { requests subrequests errors cpuTimeUs }
          quantiles { cpuTimeP50 cpuTimeP99 wallTimeP50 wallTimeP99 }
        }
        doInv: durableObjectsInvocationsAdaptiveGroups(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until, scriptName_in: $scripts }) {
          dimensions { scriptName namespaceId status type }
          sum { requests errors responseBodySize wallTime }
        }
        doInvByObject: durableObjectsInvocationsAdaptiveGroups(limit: 20, orderBy: [sum_requests_DESC], filter: { datetime_geq: $since, datetime_leq: $until, scriptName_in: $scripts }) {
          dimensions { namespaceId objectId name type }
          sum { requests wallTime }
        }
        doPeriodic: durableObjectsPeriodicGroups(limit: 50, filter: { datetimeMinute_geq: $since, datetimeMinute_leq: $until, namespaceId_in: $ns }) {
          dimensions { namespaceId }
          sum { activeTime cpuTime duration exceededCpuErrors exceededMemoryErrors inboundWebsocketMsgCount rowsRead rowsWritten storageDeletes storageReadUnits storageWriteUnits subrequests }
        }
        doPeriodicByObject: durableObjectsPeriodicGroups(limit: 20, orderBy: [sum_rowsWritten_DESC], filter: { datetimeMinute_geq: $since, datetimeMinute_leq: $until, namespaceId_in: $ns }) {
          dimensions { namespaceId objectId name }
          sum { activeTime cpuTime duration rowsRead rowsWritten }
        }
        doStorage: durableObjectsStorageGroups(limit: 300, orderBy: [datetime_ASC], filter: { date_geq: $date }) {
          dimensions { datetime namespaceIds }
          max { storedBytes }
        }
        doSqlStorage: durableObjectsSqlStorageGroups(limit: 300, orderBy: [datetime_ASC], filter: { date_geq: $date, namespaceId_in: $ns }) {
          dimensions { datetime namespaceId }
          max { storedBytes }
        }
      } }
    }`,
    { a: ACCOUNT, since, until, date, scripts: SCRIPTS, ns: Object.keys(ns) }
  );
  // Keep only the prototype's namespaces, and name them
  const acc = q?.viewer?.accounts?.[0] || {};
  const label = (rows, key = "namespaceId") =>
    (rows || [])
      .filter((r) => ns[r.dimensions[key]] || (Array.isArray(r.dimensions.namespaceIds) && r.dimensions.namespaceIds.some((x) => ns[x])))
      .map((r) => ({ ...r, ns: ns[r.dimensions[key]] || (r.dimensions.namespaceIds || []).map((x) => ns[x] || x).join(",") }));
  const data = {
    workers: acc.workers,
    doInv: label(acc.doInv),
    doInvByObject: label(acc.doInvByObject),
    doPeriodic: label(acc.doPeriodic),
    doPeriodicByObject: label(acc.doPeriodicByObject),
    doStorage: label(acc.doStorage, "namespaceIds"),
    doSqlStorage: label(acc.doSqlStorage)
  };
  console.log(JSON.stringify(data, null, 2));
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, "analytics.json"), JSON.stringify({ since, until, namespaces: ns, data }, null, 2));
}

/** Unfiltered groups (debugging what the filters hide). */
async function raw(since) {
  const q = await gql(
    `query($a: String!, $since: Time!, $until: Time!, $ns: [String!]) { viewer { accounts(filter: { accountTag: $a }) {
      w: workersInvocationsAdaptive(limit: 30, orderBy: [sum_requests_DESC], filter: { datetime_geq: $since, datetime_leq: $until, scriptName: "__unknown__" }) { dimensions { scriptTag eventType isDispatcher dispatchNamespaceName usageModel } sum { requests cpuTimeUs subrequests } }
      d: durableObjectsInvocationsAdaptiveGroups(limit: 20, orderBy: [sum_requests_DESC], filter: { datetime_geq: $since, datetime_leq: $until }) { dimensions { scriptName namespaceId type } sum { requests } }
      p: durableObjectsPeriodicGroups(limit: 10, orderBy: [sum_rowsWritten_DESC], filter: { datetimeMinute_geq: $since, datetimeMinute_leq: $until, namespaceId_in: $ns }) { dimensions { namespaceId } sum { rowsWritten cpuTime } }
      dn: durableObjectsInvocationsAdaptiveGroups(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until, namespaceId_in: $ns }) { dimensions { namespaceId scriptName scriptVersion type status } sum { requests wallTime } }
      dobj: durableObjectsInvocationsAdaptiveGroups(limit: 12, orderBy: [sum_requests_DESC], filter: { datetime_geq: $since, datetime_leq: $until, namespaceId_in: $ns }) { dimensions { name scriptVersion } sum { requests } }
      dmin: durableObjectsInvocationsAdaptiveGroups(limit: 40, orderBy: [datetimeMinute_ASC], filter: { datetime_geq: $since, datetime_leq: $until, namespaceId_in: $ns, scriptVersion: "" }) { dimensions { datetimeMinute namespaceId } sum { requests } }
      st: durableObjectsStorageGroups(limit: 5, orderBy: [datetime_DESC], filter: { datetime_geq: $since }) { dimensions { datetime namespaceIds } max { storedBytes } }
      sqLatest: durableObjectsSqlStorageGroups(limit: 3, orderBy: [datetime_DESC], filter: { datetime_geq: $since }) { dimensions { datetime } max { storedBytes } }
      sqp: durableObjectsSqlStorageGroups(limit: 50, orderBy: [datetime_DESC], filter: { datetime_geq: $since, namespaceId_in: $ns }) { dimensions { datetime namespaceId } max { storedBytes } }
    } } }`,
    { a: ACCOUNT, since, until: new Date().toISOString(), ns: Object.keys(await namespaces()) }
  );
  console.log(JSON.stringify(q, null, 1));
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "schema") await schema();
else if (cmd === "raw") await raw(arg);
else if (cmd === "query") await query(arg || new Date(Date.now() - 6 * 3600e3).toISOString());
else console.log("usage: node bench/analytics.mjs schema | query <sinceISO>");
