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
import { REGISTRANT_CONFIRM_PATH } from "../src/capabilities/domains/registrant-email";
import { sha256Hex } from "../src/platform/encode";
import { forgetStatus } from "../src/platform/status";
import { regionEnv } from "../src/platform/region-files";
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
// (for /domain-confirm: the link's table, the company's name)
main.exec(readFileSync(join(ROOT, "migrations/0181_registrant_email.sql"), "utf8").split("-- The proof kept")[0]);
main.exec(`CREATE TABLE IF NOT EXISTS "company" (id TEXT PRIMARY KEY, name TEXT); INSERT INTO "company" (id, name) VALUES ('c1', 'Acme')`);
// Its slug (the domain-confirm page's Buy link, company-path.ts): the real migration
main.exec(readFileSync(join(ROOT, "migrations/0004_company_slug.sql"), "utf8"));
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
    assert.deepEqual(lines.filter((l) => l.startsWith("Contact: ")).map((l) => l.slice(9)), ["mailto:support@firmkit.ai", "mailto:jan@wilmake.com"]);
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

await test("/dpa on both brands: controller and processor, the party (W until 20 December 2026 for older accounts, then the BV, as /terms names it), the one admin, sub-processors on /security (Annex 3), 30 days, 48 hours, deletion and the history's 30 days, audits, SCCs, the annexes", async () => {
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const party = "W, a sole proprietorship in Groningen, the Netherlands";
  // Before and after the new accounts are the BV's (entity.ts; the two dates: notices-test)
  for (const BV_FROM of ["", "2026-12-01T00:00:00Z"]) {
    env.BV_FROM = BV_FROM;
    const terms = flat(await (await call("https://openpolsia.com/terms")).text());
    // /terms from 21 December 2026: the version 2027-02-01, whose party is the BV for every account (entity.ts BV_ALL_FROM)
    assert.ok(terms.includes("Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, the Netherlands. KvK 42216559, VAT NL870221140B01"), "the terms name the BV");
    for (const host of SITES) {
      const res = await call(`https://${host}/dpa`);
      assert.equal(res.status, 200, host);
      const html = flat(await res.text());
      assert.ok(html.includes(party) && html.includes("(KvK 64843769, VAT NL002291615B66)"), `${host}: the party`);
      assert.equal(html.includes("made on or after 1 December 2026: Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, the Netherlands (KvK 42216559, VAT NL870221140B01)"), !!BV_FROM);
      // The party is the one the terms name; Wilmake B.V. otherwise only as whose director is the one admin
      if (!BV_FROM) assert.ok(!/Herengracht|KvK 42216559/.test(html), "no other party than the terms name");
      assert.ok(html.includes("Only one person has platform-admin access: the director of Wilmake B.V."), `${host}: who has admin access`);
      assert.ok(html.includes("also shows in that company's own activity once it ran") && html.includes("Direct access to our Cloudflare account"), `${host}: admin access visible to the company, and what isn't logged`);
      assert.ok(html.includes("a delete that fails is retried until it is done") && html.includes("kept 7 years after the company is deleted"), `${host}: retried deletes; the acceptance record`);
      for (const id of ["annex-1", "tom", "annex-3"]) assert.ok(html.includes(`id="${id}"`), `${host}: #${id}`);
      assert.ok(html.includes("<td>Cloudflare</td>"), `${host}: Annex 3 has the sub-processors of /security`);
      assert.ok(html.includes("Module 3 (processor to processor)") && html.includes("Government requests."), `${host}: transfers`);
      assert.ok(html.includes("don't train AI models on it") && html.includes("<strong>Your part.</strong>"), `${host}: no own use; the customer's part`);
      assert.ok(html.includes("Deleted data can stay up to 30 days in our databases' point-in-time history"), `${host}: the history's 30 days`);
      // Jan's decisions of 15 Dec 2026: no special-category, criminal or children's data; €1,000 at least; audits after our breach on us; Amsterdam
      assert.ok(html.includes("<strong>Not allowed for now:</strong> special categories of personal data"), `${host}: sensitive data not allowed`);
      assert.ok(html.includes("the greater of what you paid us in the 12 months before the claim and €1,000") && html.includes("disputes go to the Rechtbank Amsterdam"), `${host}: liability and court`);
      assert.ok(html.includes("unless it is needed because of a breach of ours or a supervisory authority orders it: then we do"), `${host}: who pays an audit`);
      assert.doesNotMatch(html.slice(html.indexOf("<h2>Data Processing Agreement"), html.indexOf("class=\"footer\"")), /Claude/, `${host}: we don't use our own Claude in a company (Jan, 20 Dec 2026)`);
      assert.ok(html.includes("<strong>controller</strong>") && html.includes("<strong>processor</strong>"));
      assert.ok(html.includes('href="/security#subprocessors"'));
      assert.ok(html.includes("at least 30 days before we add or replace one"));
      assert.ok(html.includes("within 48 hours after we become aware of a breach"));
      assert.ok(/we stop using its end-user data at once, keep it for 7 days so you can restore the company, and then delete it\./.test(html));
      assert.ok(html.includes("through documentation"));
      assert.ok(html.includes("EU Standard Contractual Clauses"));
      assert.doesNotMatch(html, /\{\{|<!--\/?if:/);
      if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
      const sub = flat(await (await call(`https://${host}/security`)).text());
      assert.equal(sub.includes("runs the systems for Wilmake B.V."), !!BV_FROM, "W, the BV's sub-processor until the move");
      // One list: /dpa's Annex 3 is /security's table, row for row (the BV's rows too)
      const subsOf = (h: string) => {
        const t = h.slice(h.indexOf('<table class="subs">'), h.indexOf("</table>", h.indexOf('<table class="subs">')));
        return [...t.matchAll(/<tr>[\s\S]*?<\/tr>/g)].map((m) => m[0].replace(/\s+/g, " "));
      };
      assert.ok(subsOf(html).length > 8, `${host}: Annex 3 has the list`);
      assert.deepEqual(subsOf(html), subsOf(sub), `${host}: Annex 3 equals /security's list`);
      assert.doesNotMatch(sub, /\{\{|<!--\/?if:/);
    }
  }
  delete env.BV_FROM;
});

// ---------- /domain-data ----------

await test("/domain-data on both brands: what the law wants public (what we keep, how it is checked, what is public, requests answered within 72 hours); the days and the linked pages match the code", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/domain-data`);
    assert.equal(res.status, 200, host);
    const html = (await res.text()).replace(/\s+/g, " ");
    for (const id of ["keep", "check", "public", "request"]) assert.ok(html.includes(`id="${id}"`), `${host}: #${id}`);
    assert.ok(html.includes("at the latest within 72 hours") && html.includes('href="mailto:support@firmkit.ai"'), host);
    assert.ok(html.includes("Cloudflare may email the registrant a link") && html.includes("not clicked within 15 days") && html.includes("No email? Then usually nothing is needed. If the domain is suspended, we email you.") && !/remind/i.test(html) && html.includes("Not confirmed: nothing is bought") && html.includes("At least two years after the domain ends"), host);
    assert.doesNotMatch(html, /\{\{|<!--\/?if:/);
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
    assert.ok((await (await call(`https://${host}/security`)).text()).includes('href="/domain-data"'), `${host}: linked from /security`);
  }
});

await test("/domain-confirm/<token> on both brands, signed out: a button, only its same-site POST confirms; not for search engines", async () => {
  for (const [i, host] of SITES.entries()) {
    const token = "opdc_" + String(i).repeat(43);
    main.prepare(`INSERT INTO registrant_email_link (token_hash, email, user_id, company_id, domain, created_at, expires_at) VALUES (?, 'kim@klant.example', 'u1', 'c1', 'klant.nl', '', ?)`).run(await sha256Hex("domain-confirm:" + token), Date.now() + 60_000);
    const url = `https://${host}${REGISTRANT_CONFIRM_PATH}${token}`;
    const post = (site: string) => worker.fetch(new Request(url, { method: "POST", headers: { "sec-fetch-site": site } }), env, ctx);
    const confirmed = () => main.prepare(`SELECT COUNT(*) AS n FROM registrant_email_link WHERE confirmed_at IS NOT NULL`).get()!.n;
    const html = await (await call(url)).text();
    assert.ok(html.includes("kim@klant.example") && html.includes(`klant.nl through ${host === "firmkit.ai" ? "Firmkit" : "OpenPolsia"}`) && html.includes('method="post"') && html.includes("noindex"), host);
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
    assert.equal((await post("cross-site")).status, 403, host);
    assert.equal(confirmed(), i, `${host}: not yet`);
    assert.equal((await post("same-origin")).status, 200, host);
    assert.equal(confirmed(), i + 1, host);
  }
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

await test("/status while the platform's D1 is read-only (DB_READ_ONLY = \"1\", regionEnv): up, 200, \"readOnly\": true and the message; off: no readOnly; signing in says why it can't", async () => {
  forgetStatus();
  try {
    const ro = regionEnv({ ...env, DB_READ_ONLY: "1" });
    const json = await worker.fetch(new Request("https://openpolsia.com/status.json"), ro, ctx);
    assert.equal(json.status, 200);
    const j = await json.json<any>();
    assert.equal(j.ok, true);
    assert.equal(j.readOnly, true);
    const html = await (await worker.fetch(new Request("https://firmkit.ai/status"), ro, ctx)).text();
    assert.ok(html.includes("The platform is being moved to the EU for a few minutes: try again shortly."), html.slice(0, 200));
    forgetStatus();
    assert.equal((await (await call("https://openpolsia.com/status.json")).json<any>()).readOnly, undefined);
    // Signing in (email, Google, Microsoft): a 503 with the message (entry.ts), not "too many" or the provider's error
    for (const via of ["email", "google", "microsoft"]) {
      const req = new Request("https://openpolsia.com/sign-in", { method: "POST", body: `via=${via}&email=ann%40example.com`, headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", origin: "https://openpolsia.com", "sec-fetch-site": "same-origin", "cf-connecting-ip": "203.0.113.9" } });
      const r = await worker.fetch(req, ro, ctx);
      assert.equal(r.status, 503, via);
      assert.match(await r.text(), /The platform is being moved to the EU for a few minutes: try again shortly\./, via);
    }
  } finally {
    forgetStatus();
  }
});

// ---------- Footers ----------

await test("footers: the landing page (both brands) and the dashboard link Security, Status, Privacy, Terms and Source", async () => {
  // The site's one footer (site-chrome.ts)
  const links = ['<a href="/security">Security</a>', '<a href="/status">Status</a>', '<a href="/privacy">Privacy</a>', '<a href="/terms">Terms</a>', '<a href="https://github.com/janwilmake/openpolsia">AGPL-3.0 on GitHub</a>'];
  for (const host of SITES) {
    const html = await (await call(`https://${host}/`)).text();
    const footer = html.slice(html.indexOf('<footer class="sf">'), html.indexOf("</footer>"));
    for (const l of links) assert.ok(footer.includes(l), `${host}: ${l}`);
  }
  const dash = dashboardHTML({ email: "a@example.com", companies: [] });
  const footer = dash.slice(dash.indexOf("<footer"), dash.indexOf("</footer>"));
  for (const l of links) assert.ok(footer.includes(l), `dashboard: ${l}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
