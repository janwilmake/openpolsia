// Checks for the trust pages: node scripts/check.mjs trust. The real worker
// (src/worker.ts) with D1 on Node's SQLite and a fake R2 bucket.
// - /.well-known/security.txt (RFC 9116) on both brand sites: the contacts,
//   Expires in the future and at most a year ahead, the policy, languages
//   and canonical on the brand's own host; only RFC fields.
// - /security and /dpa on both brands, in the host's brand: the sections,
//   the sub-processors, the same contacts as security.txt; the DPA names
//   the contracting party exactly as /terms does.
// - /status and /status.json: the live checks (worker, D1, R2), at most
//   once a minute, the incident history ("No incidents."), 503 while a check
//   fails.
// - The footers of the landing page and the dashboard: Security, Status,
//   Privacy, Terms, Source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { SECURITY_CONTACTS, SECURITY_TXT_EXPIRES } from "../src/platform/pages/guides";
import { forgetStatus } from "../src/platform/status";
import { INCIDENTS } from "../src/platform/incidents";
import { dashboardHTML } from "../src/platform/pages/account-pages";

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite, counting queries; a fake R2 ----------

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
let queries = 0;
let dbDown = false;
const stmt = (q: string, args: unknown[] = []): any => ({
  bind: (...a: unknown[]) => stmt(q, a),
  first: async () => {
    queries++;
    if (dbDown) throw new Error("D1 unavailable");
    const r = (main.prepare(q).all(...(args as any[])) as any[])[0];
    return r ? { ...r } : null;
  },
  all: async () => {
    queries++;
    if (dbDown) throw new Error("D1 unavailable");
    return { results: (main.prepare(q).all(...(args as any[])) as any[]).map((r) => ({ ...r })), success: true, meta: {} };
  },
  run: async () => {
    queries++;
    if (dbDown) throw new Error("D1 unavailable");
    main.prepare(q).run(...(args as any[]));
    return { success: true, results: [], meta: {} };
  }
});
const DB = { prepare: (q: string) => stmt(q), batch: async () => [], exec: async (q: string) => main.exec(q) } as unknown as D1Database;
const heads: string[] = [];
const FILES = { head: async (key: string) => (heads.push(key), null) } as unknown as R2Bucket;

const env: any = { DB, FILES, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(url: string): Promise<Response> {
  const req = new Request(url, { redirect: "manual", headers: { "cf-connecting-ip": "203.0.113.1" } });
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("unexpected fetch: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const SITES = ["openpolsia.com", "firmkit.ai"];

// ---------- security.txt ----------

await test("security.txt on both brands: contacts, Expires within a year, policy, languages, canonical on the brand's host; only RFC 9116 fields", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/.well-known/security.txt`);
    assert.equal(res.status, 200, host);
    assert.match(res.headers.get("content-type") || "", /^text\/plain; charset=utf-8/);
    const txt = await res.text();
    const lines = txt.trim().split("\n");
    assert.ok(lines.every((l) => /^(Contact|Expires|Policy|Preferred-Languages|Canonical|Encryption|Acknowledgments|Hiring|CSAF): \S/.test(l)), txt);
    assert.deepEqual(lines.filter((l) => l.startsWith("Contact: ")).map((l) => l.slice(9)), ["mailto:support@firmkit.cc", "mailto:jan@wilmake.com"]);
    assert.equal(lines.filter((l) => l.startsWith("Expires: ")).length, 1, "one Expires");
    assert.ok(lines.includes(`Expires: ${SECURITY_TXT_EXPIRES}`));
    assert.ok(lines.includes(`Policy: https://${host}/security`));
    assert.ok(lines.includes("Preferred-Languages: en, nl"));
    assert.ok(lines.includes(`Canonical: https://${host}/.well-known/security.txt`));
  }
  const expires = Date.parse(SECURITY_TXT_EXPIRES);
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(SECURITY_TXT_EXPIRES), "an RFC 3339 time");
  assert.ok(expires > Date.now(), "security.txt has expired: renew SECURITY_TXT_EXPIRES (pages/guides.ts) and re-read the file");
  assert.ok(expires - Date.now() <= 366 * 86400_000, "at most a year ahead");
});

// ---------- /security and /dpa ----------

await test("/security on both brands: every section, the sub-processors, the contacts of security.txt; in the host's brand", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/security`);
    assert.equal(res.status, 200, host);
    const html = await res.text();
    for (const id of ["data", "encryption", "backups", "access", "your-data", "audit", "money", "source", "report", "subprocessors"]) assert.ok(html.includes(`id="${id}"`), `${host}: #${id}`);
    for (const p of ["Cloudflare", "Stripe", "Resend", "Google", "Twilio", "Anthropic, OpenAI", "Stripe Identity", "Microsoft Advertising"]) assert.ok(html.includes(p), `${host}: ${p}`);
    for (const c of SECURITY_CONTACTS) assert.ok(html.includes(`href="${c}"`), `${host}: ${c}`);
    assert.ok(html.includes('href="https://github.com/janwilmake/openpolsia"') && html.includes("AGPL-3.0"));
    assert.ok(html.includes('href="/status"') && html.includes('href="/dpa"') && html.includes('href="/.well-known/security.txt"'));
    if (host === "firmkit.ai") assert.ok(/Firmkit/.test(html) && !/Open ?Polsia/.test(html), "Firmkit's brand");
  }
});

await test("/dpa on both brands: controller and processor, the party named as /terms names it, sub-processors on /security, 30 days, 48 hours, deletion, audits, SCCs", async () => {
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const terms = flat(await (await call("https://openpolsia.com/terms")).text());
  const { BV, W, bvRunsIt } = await import("../src/platform/entity");
  const [now, other] = bvRunsIt() ? [BV, W] : [W, BV];
  const party = bvRunsIt() ? "Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, the Netherlands" : "W, a sole proprietorship in Groningen, the Netherlands";
  assert.ok(terms.includes(party) && terms.includes(`KvK ${now.kvk}, VAT ${now.vat}`), "the terms name the party so");
  for (const host of SITES) {
    const res = await call(`https://${host}/dpa`);
    assert.equal(res.status, 200, host);
    const html = flat(await res.text());
    assert.ok(html.includes(party) && html.includes(`(KvK ${now.kvk}, VAT ${now.vat})`), `${host}: the party`);
    assert.ok(html.includes("<strong>controller</strong>") && html.includes("<strong>processor</strong>"));
    assert.ok(html.includes('href="/security#subprocessors"'));
    assert.ok(html.includes("at least 30 days before we add or replace one"));
    assert.ok(html.includes("within 48 hours"));
    assert.ok(html.includes("we delete its end-user data at once"));
    assert.ok(html.includes("through documentation"));
    assert.ok(html.includes("EU Standard Contractual Clauses"));
    assert.ok(!html.includes(other.vat), "no other party than the terms name");
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
  }
});

await test("the move to the BV: /dpa names W until 1 Feb 2027 and the BV from that minute, the minute /terms and /privacy switch; its section numbers are the terms' of that day", async () => {
  const { BV, ENTITY_FROM, W, bvRunsIt } = await import("../src/platform/entity");
  const { entityBlocks } = await import("../src/platform/pages/price-pages");
  const { SCHEDULED_VERSIONS, legalPageAt } = await import("../src/platform/terms-versions");
  const flat = (s: string) => s.replace(/\s+/g, " ");
  assert.equal(SCHEDULED_VERSIONS.find((v) => v.id === "2027-02-01")?.effectiveAt, ENTITY_FROM);
  const at = Date.parse(ENTITY_FROM);
  assert.deepEqual([bvRunsIt(at - 1), bvRunsIt(at)], [false, true]);
  const source = readFileSync(join(ROOT, "public", "dpa.html"), "utf8");
  for (const [t, now] of [[at - 1, W], [at, BV]] as const) {
    const dpa = flat(entityBlocks(source, bvRunsIt(t)));
    const terms = flat(legalPageAt("terms", t));
    assert.ok(!dpa.includes("<!--"), "no block left");
    assert.equal(dpa.split(`KvK ${now.kvk}, VAT ${now.vat}`).length, 3, `${now.name}: the party and the contact`);
    assert.ok(terms.includes(`${now.address}. KvK ${now.kvk}, VAT ${now.vat}.`), `${now.name}: the same contact in the terms`);
    assert.ok(!dpa.includes((now === W ? BV : W).vat));
    const [, liability, changes, law] = dpa.match(/liability \((\d+)\), changes \((\d+)\) and law \((\d+)\)/) || [];
    assert.ok(terms.includes(`<h3>${liability}. Warranty and liability</h3>`) && terms.includes(`<h3>${changes}. Changes to these terms</h3>`) && terms.includes(`<h3>${law}. Law</h3>`), now.name);
  }
  assert.match(flat(entityBlocks(source, true)), /Last updated: 1 February 2027<.*Until 31 January 2027 the processor was W, a sole proprietorship in Groningen \(KvK 64843769\)/);
});

// ---------- /status ----------

await test("/status: live checks (worker, D1, R2), up, the incident history; JSON for monitors; cached a minute", async () => {
  forgetStatus();
  queries = 0;
  heads.length = 0;
  for (const host of SITES) {
    const res = await call(`https://${host}/status`);
    assert.equal(res.status, 200, host);
    assert.equal(res.headers.get("cache-control"), "public, max-age=60");
    const html = await res.text();
    assert.ok(html.includes("All systems up"), host);
    for (const name of ["Sites, apps and MCP", "Database", "File storage"]) assert.ok(html.includes(`<td>${name}</td><td class="up">Up</td>`), `${host}: ${name}`);
    if (INCIDENTS.length === 0) assert.ok(html.includes("<p>No incidents.</p>"));
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
  }
  const json = await (await call("https://openpolsia.com/status.json")).json<any>();
  assert.equal(json.ok, true);
  assert.deepEqual(json.checks.map((c: any) => [c.name, c.ok]), [["Sites, apps and MCP", true], ["Database", true], ["File storage", true]]);
  assert.deepEqual(json.incidents, INCIDENTS);
  // Three answers, one run of the checks
  assert.equal(queries, 1, "D1 asked once");
  assert.deepEqual(heads, ["status/probe"], "R2 asked once");
});

await test("/status: a failing check is shown as Down, with 503 (also the JSON)", async () => {
  forgetStatus();
  dbDown = true;
  try {
    const res = await call("https://openpolsia.com/status");
    assert.equal(res.status, 503);
    const html = await res.text();
    assert.ok(html.includes("Something is down") && html.includes('<td>Database</td><td class="down">Down</td>') && html.includes('<td>File storage</td><td class="up">Up</td>'));
    assert.ok(!html.includes("D1 unavailable"), "no error text shown");
    const json = await call("https://openpolsia.com/status.json");
    assert.equal(json.status, 503);
    assert.equal((await json.json<any>()).ok, false);
  } finally {
    dbDown = false;
    forgetStatus();
  }
});

// ---------- Footers ----------

await test("footers: the landing page (both brands) and the dashboard link Security, Status, Privacy, Terms and Source", async () => {
  const links = ['<a href="/security">Security</a>', '<a href="/status">Status</a>', '<a href="/privacy">Privacy</a>', '<a href="/terms">Terms</a>', '<a href="https://github.com/janwilmake/openpolsia">Source</a>'];
  for (const host of SITES) {
    const html = await (await call(`https://${host}/`)).text();
    const footer = html.slice(html.indexOf("<footer>"), html.indexOf("</footer>"));
    for (const l of links) assert.ok(footer.includes(l), `${host}: ${l}`);
  }
  const dash = dashboardHTML({ email: "a@example.com", companies: [] });
  const footer = dash.slice(dash.indexOf("<footer"), dash.indexOf("</footer>"));
  for (const l of links) assert.ok(footer.includes(l), `dashboard: ${l}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
