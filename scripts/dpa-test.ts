// Checks for the DPA accepted per company (src/platform/company-dpa.ts,
// migration 0156): node scripts/check.mjs dpa (also in subprocessors).
// Covered: the version is the "Last updated" date /dpa shows, in both
// variants (W's and the BV's), and the hash is of the text as served (one
// source); before migration 0156 (not available, the page still works); the card: the
// owner and admins accept it, a member and a stranger can't, cross-site
// refused, the tick required, the fields checked; the row and the company's
// activity (the version and the legal name only); the filled-in copy for
// the team only (a stranger gets 404, signed out goes to sign-in): both
// parties (the processor whose the owner's account is: entity.ts partyOf,
// before and after BV_FROM and BV_ALL_FROM), the customer's details, who
// and when, the version and hash, /dpa's text exactly as served and the
// sub-processors once (its Annex 3), A4 print CSS; the template branded before
// the customer's fields go in; a text changed since the acceptance (the card
// and the copy say so); a member sees the state, not the form;
// updateCompany's dpa (alone, owner or admin, the copy's link) and its log
// (argsSummary: only the legal name); kept 7 years after the company is
// deleted, without the privacy contact, then pruned.
// The real worker (src/worker.ts) with D1 on Node's SQLite and a fake
// company DO, as in subprocessors-test.ts.
import { saveIdentity } from "../src/platform/company-identity";
import { pruneRetention } from "../src/platform/retention-list";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { companyInfoTools } from "../src/mcp/tools/company";
import { DPA_ACTION, DPA_KEPT_DAYS, dpaCopyHTML, dpaText, dpaVersionOf, isoOfDay, lastDpa, retireDpa } from "../src/platform/company-dpa";
import { forgetAudit } from "../src/platform/audit";
import { BV, BV_ALL_FROM, W, day } from "../src/platform/entity";
import { argsSummary } from "../src/mcp/mcp";
import { renderPricePage } from "../src/platform/pages/price-pages";
import { BRANDS } from "../src/platform/brand";
import dpaPageHTML from "../public/dpa.html";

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

// ---------- D1 on Node's SQLite (as in members-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const meta = () => ({ changes: Number((db.prepare("SELECT changes() AS n").get() as any).n), last_row_id: 0 });
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: meta() }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
        const r = db.prepare(q).run(...args);
        return { results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
      }
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: meta() };
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
// Every migration but 0156 (it comes below, after the check of before it)
const MIGRATIONS = join(ROOT, "migrations");
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) if (f < "0156") main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
for (const [id, email] of [
  ["u1", "owner@example.com"],
  ["u2", "admin@example.com"],
  ["u3", "member@example.com"],
  ["u4", "other@example.com"]
]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, nowIso, nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme Care', 'acme', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c2', 'u1', 'Beta', 'beta', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', ?), ('c1', 'u3', 'member', ?)`).run(nowIso, nowIso);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

const doCalls: { company: string; name: string }[] = [];
const doFetches: string[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (_caller: any, name: string) => {
      if (!(await mcpToolListWithoutCompany()).some((t) => t.name === name)) return { unknownTool: true };
      doCalls.push({ company: id, name });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], isError: false };
    },
    mcpAccountNote: async () => {},
    teamNote: async () => {},
    fetch: async (r: Request) => (doFetches.push(`${id} ${new URL(r.url).pathname}`), Response.json({ ok: true }))
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", RESEND_API_KEY: "re_test" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("no network in checks: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const jsonPost = (cookie: string, body: unknown) => ({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body) });
const details = { legalName: "Acme Care B.V.", regNo: "KvK 12345678", address: "Damrak 1, 1012 LG Amsterdam, the Netherlands", accept: true };
const accept = async (userId: string, body: unknown = details) => call(`${ORIGIN}/api/company/c1/dpa`, jsonPost(await sessionCookie(userId), body));

const DAY = 86400_000;
let VERSION = "";
await test("the version is the \"Last updated\" date /dpa shows, in both variants; the hash is of the text as served", async () => {
  for (const BV_FROM of ["", new Date(Date.now() - 10 * DAY).toISOString()]) {
    const e = { ...env, BV_FROM };
    const served = await renderPricePage("/dpa", dpaPageHTML, e);
    const m = served.match(/Last updated: ([^<]+)<\/p>/);
    assert.ok(m, `/dpa shows its date (BV_FROM ${BV_FROM || "unset"})`);
    const t = await dpaText(e);
    assert.equal(t.version, isoOfDay(m![1]), "the version is the date shown");
    assert.match(t.version, /^20\d\d-\d\d-\d\d$/);
    assert.ok(served.includes(t.html) && t.html.startsWith("<h2>Data Processing Agreement</h2>"), "the text is /dpa's, as served");
    assert.ok(!t.html.includes("{{") && !t.html.includes("<!--if:"), "every marker and block resolved");
    assert.match(t.hash, /^[0-9a-f]{64}$/);
    assert.equal(dpaVersionOf(t.html), t.version);
  }
  VERSION = (await dpaText(env)).version;
  assert.equal(isoOfDay("15 December 2026"), "2026-12-15");
  assert.equal(isoOfDay("5 January 2027"), "2027-01-05");
  assert.equal(isoOfDay("Dec 15, 2026"), null);
});

await test("before migration 0156: not available, nothing written; the company page works", async () => {
  const r = await accept("u1");
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /isn't available yet/);
  assert.equal(await lastDpa(DB, "c1"), null);
  const page = await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u1") } });
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('id="dpa"'), "the form shows (accepting says it isn't available)");
});

main.exec(readFileSync(join(ROOT, "migrations/0156_company_dpa.sql"), "utf8"));

await test("the saved details fill the form in for the owner only, and only this company's own; nothing is accepted by that", async () => {
  const pageOf = async (who: string, slug: string) => (await call(`${ORIGIN}/dashboard/${slug}`, { headers: { cookie: await sessionCookie(who) } })).text();
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.startsWith("0214"))) main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  assert.ok(await saveIdentity(DB, "c1", { name: "Ada Example", organization: "Acme Care B.V.", email: "owner@example.com", phone: "+31612345678", street: "Damrak 1", city: "Amsterdam", postalCode: "1012 LG", state: "Noord-Holland", country: "NL", registrationNumber: "12345678" }, "page"));
  const owner = await pageOf("u1", "acme");
  for (const s of ['name="legalName" value="Acme Care B.V."', 'name="regNo" value="12345678"', 'name="address" value="Damrak 1, 1012 LG Amsterdam, Noord-Holland, NL"', '<input type="checkbox" name="accept" required>']) assert.ok(owner.includes(s), s);
  const admin = await pageOf("u2", "acme");
  assert.ok(admin.includes('name="legalName" value=""') && !admin.includes("Damrak"), "an admin: an empty form, as before");
  const other = await pageOf("u1", "beta");
  assert.ok(other.includes('name="legalName" value=""') && !other.includes("Damrak"), "their other company: not Acme's details");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa`)[0].n, 0, "nothing accepted");
  main.exec(`DELETE FROM company_identity`);
});

await test("without script: the form posts to the page itself, so nothing typed gets into the address; the page comes back and nothing is accepted", async () => {
  for (const who of ["u1", "u2"]) {
    const cookie = await sessionCookie(who);
    const card = (await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie } })).text()).split('id="dpa"')[1];
    const form = card.match(/<form\b[^>]*>/)![0];
    assert.match(form, / method="post"/);
    assert.doesNotMatch(form + card.match(/<button\b[^>]*>/)![0], /action=|formmethod/);
    const typed = { method: "POST", headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...details, legalName: "Typed Name B.V.", accept: "on" }).toString() };
    const res = await call(`${ORIGIN}/dashboard/acme`, typed);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("location"), null);
    assert.ok((await res.text()).includes("dpaAccept(this)"), "the form again");
    // ... nor by the same fields sent to where the script sends them
    assert.equal((await call(`${ORIGIN}/api/company/c1/dpa`, typed)).status, 400);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa`)[0].n, 0, "nothing accepted");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE action = ?`, DPA_ACTION)[0].n, 0);
});

await test("the card: a member, a stranger and a cross-site post can't accept; the tick and the fields are checked", async () => {
  assert.equal((await accept("u3")).status, 404, "a member");
  assert.equal((await accept("u4")).status, 404, "a stranger");
  const cross = await call(`${ORIGIN}/api/company/c1/dpa`, { method: "POST", headers: { cookie: await sessionCookie("u2"), "sec-fetch-site": "cross-site", "content-type": "application/json" }, body: JSON.stringify(details) });
  assert.equal(cross.status, 403, "cross-site");
  assert.equal((await call(`${ORIGIN}/api/company/c1/dpa`, { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(details) })).status, 401, "signed out");
  for (const bad of [{ ...details, accept: false }, { ...details, accept: "yes" }, { ...details, legalName: "" }, { ...details, regNo: " " }, { ...details, address: "x" }, { ...details, contactEmail: "not an address" }, { ...details, legalName: "x".repeat(201) }]) {
    const r = await accept("u2", bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa`)[0].n, 0, "nothing written");
});

await test("an admin accepts: the row, the company's activity (version and legal name only), the card's state", async () => {
  const r = await accept("u2", { ...details, contactEmail: "privacy@acme.example" });
  assert.equal(r.status, 200, await r.clone().text());
  const out: any = await r.json();
  assert.equal(out.ok, true);
  assert.equal(out.version, VERSION);
  assert.equal(out.copy, "/dashboard/acme/dpa");
  const row = q(`SELECT * FROM company_dpa WHERE company_id = 'c1'`)[0];
  assert.equal(row.dpa_hash, (await dpaText(env)).hash, "the hash of the text accepted");
  assert.deepEqual(
    { legal: row.legal_name, reg: row.reg_no, addr: row.address, contact: row.contact_email, v: row.dpa_version, by: row.accepted_by, email: row.accepted_by_email, via: row.via },
    { legal: "Acme Care B.V.", reg: "KvK 12345678", addr: details.address, contact: "privacy@acme.example", v: VERSION, by: "u2", email: "admin@example.com", via: "page" }
  );
  const audit = q(`SELECT actor_id, action, detail, via FROM company_audit WHERE company_id = 'c1' AND action = ?`, DPA_ACTION);
  assert.deepEqual(audit.at(-1), { actor_id: "u2", action: DPA_ACTION, detail: `version ${VERSION}: Acme Care B.V.`, via: "page" });
  const ownerPage = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(ownerPage.includes('id="dpa"') && ownerPage.includes("Acme Care B.V.") && ownerPage.includes('href="/dashboard/acme/dpa"') && ownerPage.includes("dpaAccept(this)"), "the owner: the state and the form to change it");
  const memberPage = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u3") } })).text();
  assert.ok(memberPage.includes('id="dpa"') && memberPage.includes('href="/dashboard/acme/dpa"') && !memberPage.includes("dpaAccept"), "a member: the state and the copy, no form");
});

await test("the filled-in copy: the team only; both parties, who and when, the version, /dpa's text, the sub-processors; prints on A4", async () => {
  assert.equal((await call(`${ORIGIN}/dashboard/acme/dpa`, { headers: { cookie: await sessionCookie("u4") } })).status, 404, "a stranger");
  const out = await call(`${ORIGIN}/dashboard/acme/dpa`);
  assert.ok(out.status === 302 || out.status === 303, "signed out: to sign-in");
  for (const who of ["u1", "u2", "u3"]) {
    const r = await call(`${ORIGIN}/dashboard/acme/dpa`, { headers: { cookie: await sessionCookie(who) } });
    assert.equal(r.status, 200, who);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  const html = await (await call(`${ORIGIN}/dashboard/acme/dpa`, { headers: { cookie: await sessionCookie("u3") } })).text();
  const t = await dpaText(env);
  for (const s of ["Acme Care B.V.", "KvK 12345678", details.address, "privacy@acme.example", "admin@example.com", VERSION, t.hash, "on behalf of Acme Care B.V.", "<h3>1. Who</h3>", "Annex 3. Sub-processors", "Cloudflare", "@page{size:A4", 'name="robots" content="noindex"']) {
    assert.ok(html.includes(s), `the copy has ${s}`);
  }
  assert.ok(html.includes(t.html), "/dpa's text exactly as served");
  assert.equal(html.match(/<table class="subs">/g)?.length, 1, "one sub-processor table: /dpa's Annex 3");
  assert.equal(html.match(/Annex 3\. Sub-processors<\/h3>/g)?.length, 1, "Annex 3 once");
  assert.equal(html.match(/<h2>Sub-processors<\/h2>/g), null, "no list of its own after the text");
  assert.ok(!html.includes("{{") && !html.includes("<!--if:"), "every marker and block resolved");
  assert.ok(!html.includes('class="changed"'), "the text accepted is the text now");
  // BV_FROM unset: every account is W's, as /dpa says
  assert.match(html, /<td>Processor<\/td><td>W, a sole proprietorship in Groningen, the Netherlands\. KvK 64843769/);
  assert.ok(!html.includes(BV.name) || html.indexOf(BV.name) > html.indexOf("</table>"), "no Wilmake B.V. in the parties before the sale");
  const unknown = await call(`${ORIGIN}/dashboard/beta/dpa`, { headers: { cookie: await sessionCookie("u1") } });
  assert.match(await unknown.text(), /Not accepted yet/, "a company without one: says so");
});

await test("updateCompany dpa: alone, the owner or an admin, the copy's link", async () => {
  const t = (role: string, userId: string) =>
    (companyInfoTools({ db: DB, env, companyId: "c1", companySlug: "acme", sql: { exec: () => [] }, mcp: { origin: ORIGIN, grantId: "g9", role, userId, actor: `${userId}@example.com` } } as any).updateCompany as any).execute;
  assert.match((await t("member", "u3")({ dpa: details })).error, /owner and admins/);
  assert.match((await t("owner", "u1")({ dpa: details, name: "X" })).error, /alone/);
  assert.match((await t("owner", "u1")({ dpa: { ...details, accept: false } })).error, /accept: true/);
  const r = await t("owner", "u1")({ dpa: { ...details, legalName: "Acme Care Holding B.V." } });
  assert.equal(r.updated, true);
  assert.equal(r.dpa.copy, `${ORIGIN}/dashboard/acme/dpa`);
  assert.equal(r.dpa.version, VERSION);
  assert.equal((await lastDpa(DB, "c1"))?.legalName, "Acme Care Holding B.V.", "the last one counts");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa WHERE company_id = 'c1'`)[0].n, 2, "the earlier one kept");
  assert.deepEqual(q(`SELECT actor_id, via FROM company_audit WHERE action = ? ORDER BY id DESC LIMIT 1`, DPA_ACTION)[0], { actor_id: "u1", via: "mcp" });
  const list = await mcpToolListWithoutCompany();
  const schema = JSON.stringify(list.find((x: any) => x.name === "updateCompany"));
  assert.ok(schema.includes('"dpa"') && schema.includes("legalName"), "in updateCompany's schema");
  const logged = argsSummary({ dpa: { ...details, contactEmail: "jane@acme.example" } }, "updateCompany");
  assert.ok(logged.includes("Acme Care B.V.") && !logged.includes("Damrak") && !logged.includes("12345678") && !logged.includes("jane@"), `the log has only the legal name: ${logged}`);
});

await test("the processor in the copy is whose the owner's account is (partyOf), with no impossible dates", async () => {
  const accepted = (await lastDpa(DB, "c1"))!;
  const copy = (BV_FROM: string, ownerCreatedAt: string, now: number) =>
    dpaCopyHTML({ ...env, BV_FROM }, { company: { id: "c1", name: "Acme Care", slug: "acme" }, ownerEmail: "owner@example.com", ownerCreatedAt, accepted, brand: BRANDS.openpolsia }, now);
  const processor = (h: string) => h.match(/<td>Processor<\/td><td>([^<]*)<\/td>/)![1];
  const from = Date.parse(BV_ALL_FROM) - 30 * DAY;
  const bvFrom = new Date(from).toISOString();
  // Before the sale: W
  assert.match(processor(await copy("", "2026-01-01T00:00:00Z", from + DAY)), /^W, a sole proprietorship/);
  // After BV_FROM, an account made after it: the BV
  assert.equal(processor(await copy(bvFrom, new Date(from + DAY).toISOString(), from + 2 * DAY)), `${BV.name}, ${BV.address}. KvK ${BV.kvk}, VAT ${BV.vat}`);
  // An account made before it: W until the day before BV_ALL_FROM, then the BV
  const older = processor(await copy(bvFrom, "2026-01-01T00:00:00Z", from + 2 * DAY));
  assert.ok(older.startsWith(`W, a sole proprietorship in ${W.address}`) && older.includes(`up to and including ${day(Date.parse(BV_ALL_FROM) - DAY)}. From ${day(Date.parse(BV_ALL_FROM))}: ${BV.name}`), older);
  assert.equal(processor(await copy(bvFrom, "2026-01-01T00:00:00Z", Date.parse(BV_ALL_FROM) + DAY)).split(",")[0], BV.name, "from BV_ALL_FROM: the BV");
  // The text in the copy is the variant /dpa serves then
  const served = await renderPricePage("/dpa", dpaPageHTML, { ...env, BV_FROM: bvFrom }, from + 2 * DAY);
  const t = await dpaText({ ...env, BV_FROM: bvFrom }, from + 2 * DAY);
  assert.ok(served.includes(t.html) && (await copy(bvFrom, "2026-01-01T00:00:00Z", from + 2 * DAY)).includes(t.html));
});

await test("the template is branded before the customer's fields go in: a legal name stays as typed", async () => {
  const accepted = { ...(await lastDpa(DB, "c1"))!, legalName: "Open Polsia Fans B.V.", address: "openpolsia.com Street 1, Amsterdam" };
  const h = await dpaCopyHTML(env, { company: { id: "c1", name: "Open Polsia Club", slug: "acme" }, ownerEmail: null, ownerCreatedAt: nowIso, accepted, brand: BRANDS.firmkit });
  assert.ok(h.includes("Open Polsia Fans B.V.") && h.includes("openpolsia.com Street 1") && h.includes("Open Polsia Club"), "the customer's own words, untouched");
  assert.ok(!h.includes("Firmkit Fans") && !h.includes("Firmkit Club"));
  const plain = await dpaCopyHTML(env, { company: { id: "c1", name: "Acme", slug: "acme" }, ownerEmail: null, ownerCreatedAt: nowIso, accepted, brand: BRANDS.openpolsia });
  assert.notEqual(h.replace(/Open Polsia (Fans|Club)/g, ""), plain.replace(/Open Polsia (Fans|Club)|Acme/g, ""), "the template itself in the host's brand");
  assert.ok(!/\u0000/.test(h), "no slot left");
  const xss = await dpaCopyHTML(env, { company: { id: "c1", name: "Acme", slug: "acme" }, ownerEmail: null, ownerCreatedAt: nowIso, accepted: { ...accepted, legalName: "<script>x</script>" }, brand: BRANDS.firmkit });
  assert.ok(!xss.includes("<script>x</script>") && xss.includes("&lt;script&gt;"), "escaped");
});

await test("a text changed since the acceptance: the card says a new version, the copy says so above the text", async () => {
  const before = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u2") } })).text();
  assert.ok(!before.includes("New version"), "the same text: nothing to say");
  main.prepare(`UPDATE company_dpa SET dpa_hash = 'aaaa', dpa_version = '2000-01-01' WHERE company_id = 'c1'`).run();
  const page = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u2") } })).text();
  assert.ok(page.includes("New version"));
  const copy = await (await call(`${ORIGIN}/dashboard/acme/dpa`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(copy.includes('class="changed"') && copy.includes("It changed since this acceptance (version 2000-01-01)") && copy.includes("2000-01-01, SHA-256 aaaa"));
});

await test("the company deleted: the acceptances stay 7 years (proof of the contract) without the privacy contact, then go", async () => {
  // (as deleteCompanyEverything does, companies.ts)
  await forgetAudit(DB, "c1");
  await retireDpa(DB, "c1");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'c1'`)[0].n, 0, "the activity goes");
  assert.ok(readFileSync(join(ROOT, "src/platform/companies.ts"), "utf8").match(/await forgetAudit\(env\.DB, companyId\)[\s\S]{0,300}await retireDpa\(env\.DB, companyId\)/), "deleteCompanyEverything retires them");
  const kept = q(`SELECT legal_name, dpa_version, accepted_at, accepted_by_email, contact_email, deleted_at FROM company_dpa WHERE company_id = 'c1'`);
  assert.equal(kept.length, 2);
  assert.ok(kept.every((r) => r.deleted_at && r.contact_email === null && r.legal_name && r.dpa_version && r.accepted_at));
  assert.equal(await lastDpa(DB, "c1"), null, "no longer the company's");
  await pruneRetention(DB, Date.now() + 365 * DAY, ["company_dpa"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa WHERE company_id = 'c1'`)[0].n, 2, "a year on: kept");
  await pruneRetention(DB, Date.now() + (DPA_KEPT_DAYS + 1) * DAY, ["company_dpa"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_dpa WHERE company_id = 'c1'`)[0].n, 0, "after 7 years: gone");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
