// Tests for .nl domains at Openprovider (src/capabilities/domains/openprovider.ts,
// domain-openprovider.ts, and registrar.ts choosing the registrar by ending):
// moving a domain in (only with its DNS here and the owner's agreement; the
// transfer code sent once and kept nowhere; refusals; an answer that got
// lost; a registry that takes its time), its price (in euros too), paid
// renewals carried out once, the lists of both registrars, transfer out, and
// the page. Nothing live: Openprovider, Cloudflare, Resend and the ECB's
// rates are faked; any other request fails the test.
// Run: npm run check:openprovider
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleDomainSalesRoutes } from "../src/capabilities/domains/domain-sales-routes";
import { carryOutRenewals, checkOpenproviderBalance, closeTransferIn, startTransferIn, transferInTick, transferInView } from "../src/capabilities/domains/domain-openprovider";
import { checkNameForAi, agentBuyDomain, domainSalesTick, checkoutParams, domainStripe, followRegistration, reconcileRegistrations, refreshRegistrations, refundPurchase, registerPaid, regView, startPurchase, requestTransferOut, settlePurchase, type RegRow } from "../src/capabilities/domains/domain-sales";
import { ENDINGS, atOpenprovider, forgetOpenproviderLogin, holderNumbers, holderProblem, opDate, streetParts } from "../src/capabilities/domains/openprovider";
import { importRegistration } from "../src/capabilities/domains/domain-admin";
import { keepsOf, choiceProblem } from "../src/mcp/delete-keeps";
import { transferBlockers } from "../src/platform/handover";
import { getRegistration, listCovers, listRegistrations, setAutoRenew } from "../src/capabilities/domains/registrar";
import { setRatesForTests } from "../src/capabilities/ads/ads-fx";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  reset();
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86_400_000;
const QUARTER = 15 * 60_000;
const CODE = "Verhuis-Code#1!";

function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => ((r: any) => (r ? { ...r } : null))(db.prepare(sql).get(...args)),
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) } as unknown as D1Database;
}

let db: DatabaseSync;
let env: any;
const q = (sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const reg = (d: string) => q(`SELECT * FROM domain_registration WHERE domain = ?`, d)[0] as RegRow & { renew_accepted_for: string | null };
const move = (d: string) => q(`SELECT * FROM domain_transfer_in WHERE domain = ? ORDER BY rowid DESC`, d)[0];

// ---------- The outside world, faked ----------

interface Fake {
  domains: { id: number; name: string; status: string; autorenew: string; renewal: string; created: string }[];
  /** What the next transfer does: a status, an error code, or "lost" (done there, no answer) */
  transfer: "ACT" | "REQ" | "lost" | "dead" | number;
  renew: "ok" | "lost" | "lag" | number;
  /** What the next registration does, the same way */
  register: "ACT" | "REQ" | "PEN" | "lost" | "dead" | number;
  zoneRefused?: boolean;
  /** Openprovider's words with a refusal */
  says?: string;
  /** Names its list leaves out for a moment */
  hidden?: string[];
  zoneStatus?: string | null;
  records?: any[];
  /** The domain has a DNS zone already */
  zone: boolean;
  price: { currency: string; price: number } | null;
  balance: number;
  down: boolean;
  hangs: boolean;
  badTokens: number;
  calls: { method: string; path: string; body: any }[];
  emails: { to: string; subject: string; text: string }[];
}
let op: Fake;
const opStamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const END = Date.parse("2027-08-14T23:59:59Z");

function reset() {
  op = { domains: [], transfer: "ACT", renew: "ok", register: "ACT", zone: true, price: { currency: "USD", price: 4.92 }, balance: 100, down: false, hangs: false, badTokens: 0, calls: [], emails: [] };
  forgetOpenproviderLogin();
  setRatesForTests(null);
  db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('bakker.nl', 'c1', 'registrar', 'z1', 'dns-move', '${now}');
  `);
  env = { DB: fakeD1(db), CF_REGISTRAR_ACCOUNT_ID: "acc_reg", CF_REGISTRAR_TOKEN: "cf_tok", OPENPROVIDER_USERNAME: "api", OPENPROVIDER_PASSWORD: "pw-secret", OPENPROVIDER_OPEN: "1", RESEND_API_KEY: "re", ADMIN_EMAILS: "admin@op.example", BETTER_AUTH_URL: "https://openpolsia.com" };
}

const add = (name: string, o: Partial<Fake["domains"][number]> = {}) => op.domains.push({ id: 100 + op.domains.length, name, status: "ACT", autorenew: "on", renewal: opStamp(END), created: "2015-03-02 10:00:00", ...o });
const said = (code: number, data: unknown = null, status = 200, desc = "") => new Response(JSON.stringify({ code, data, desc }), { status });
const shown = (d: Fake["domains"][number]) => ({ id: d.id, domain: { name: d.name.split(".")[0], extension: d.name.split(".")[1] }, status: d.status, autorenew: d.autorenew, renewal_date: d.renewal, expiration_date: opStamp((Date.parse(d.renewal.replace(" ", "T") + "Z") || END) + 2 * DAY), creation_date: d.created });

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(String(typeof input === "string" ? input : input.url));
  const method = String(init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.hostname === "api.resend.com") {
    op.emails.push({ to: String(body.to), subject: body.subject, text: body.text || body.html || "" });
    return new Response(JSON.stringify({ id: "em" }), { status: 200 });
  }
  if (url.hostname === "api.cloudflare.com") {
    assert.ok(!/\.(nl|eu|be|de|fr|at|ch|li|pl|cz|si|it|se|ro|sk|fi|lt|lv|ee)\b/.test(decodeURIComponent(url.pathname)), "never asked at Cloudflare's registrar: " + url.pathname);
    const ok = (result: unknown, info?: unknown) => new Response(JSON.stringify({ success: true, errors: [], result, result_info: info }), { status: 200 });
    if (url.pathname.endsWith("/registrar/registrations")) return ok([], { total_count: 0, total_pages: 1 });
    if (url.pathname.endsWith("/zones") && method === "GET") return ok(op.zone ? [{ id: "z1", name: url.searchParams.get("name"), status: op.zoneStatus || "active", name_servers: ["lola.ns.cloudflare.com", "stanley.ns.cloudflare.com"] }] : []);
    if (url.pathname.endsWith("/zones") && method === "POST") {
      op.calls.push({ method: "ZONE", path: body.name, body });
      if (op.zoneRefused) return new Response(JSON.stringify({ success: false, errors: [{ code: 1049, message: "not a registered domain" }], result: null }), { status: 400 });
      op.zone = true;
      return ok({ id: "z1", status: "pending", name_servers: ["lola.ns.cloudflare.com", "stanley.ns.cloudflare.com"] });
    }
    if (/\/zones\/z1\/dns_records$/.test(url.pathname)) {
      if (method === "POST") op.calls.push({ method: "RECORD", path: `${body.type} ${body.name}`, body });
      return ok(method === "POST" ? { id: "r1", ...body } : op.records || []);
    }
    if (/\/zones\/z1\/dns_records\//.test(url.pathname) && method === "DELETE") {
      op.calls.push({ method: "UNRECORD", path: url.pathname.split("/").at(-1)!, body });
      op.records = (op.records || []).filter((r: any) => r.id !== url.pathname.split("/").at(-1));
      return ok({});
    }
    if (url.pathname.endsWith("/zones/z1") && method === "GET") return op.zone ? ok({ id: "z1", name: op.calls.find((c) => c.method === "ZONE")?.path, status: op.zoneStatus || "active" }) : new Response(JSON.stringify({ success: false, errors: [{ code: 1001, message: "no zone" }], result: null }), { status: 404 });
    if (url.pathname.endsWith("/zones/z1") && method === "DELETE") {
      op.calls.push({ method: "UNZONE", path: "z1", body });
      op.zone = false;
      return ok({ id: "z1" });
    }
    throw new Error("unexpected Cloudflare call " + url.pathname);
  }
  if (url.hostname !== "api.openprovider.eu") throw new Error("a live request in a test: " + url.href);
  const p = url.pathname.replace("/v1", "");
  op.calls.push({ method, path: p + url.search, body });
  if (op.down) throw new TypeError("network");
  if (op.hangs) throw new DOMException("timed out", "TimeoutError");
  if (p === "/auth/login") {
    assert.deepEqual([body.username, body.password], ["api", "pw-secret"]);
    return said(0, { token: "t" + op.calls.length, reseller_id: 1 });
  }
  assert.match(String(init.headers.Authorization), /^Bearer t\d+$/);
  if (op.badTokens > 0) {
    op.badTokens--;
    return said(196, null, 401, "Authentication/Authorization Failed");
  }
  if (p === "/resellers") return said(0, { balance: op.balance });
  if (p === "/domains/prices") return op.price ? said(0, { price: { reseller: op.price, product: { currency: "USD", price: 1 } } }) : said(399, null, 500);
  if (p === "/domains" && method === "GET") {
    const n = url.searchParams.get("domain_name_pattern");
    // As a pattern: names that only begin the same come along
    const list = op.domains.filter((d) => (!n || d.name.startsWith(n)) && !op.hidden?.includes(d.name));
    return said(0, { results: list.map(shown), total: list.length });
  }
  if (p === "/domains/check") {
    // (a name whose request failed is free again: ordering it twice is possible)
    const n = `${body.domains[0].name}.${body.domains[0].extension}`;
    return said(0, { results: [{ domain: n, status: op.domains.some((d) => d.name === n && d.status !== "FAI" && d.status !== "DEL") ? "active" : "free", is_premium: n === "duur.nl", price: op.price ? { reseller: op.price, product: { currency: "USD", price: 99 } } : undefined }] });
  }
  if (p === "/customers") return said(0, { handle: body.company_name || !op.calls.some((c) => c.path === "/customers" && c.body.company_name) ? "AL000001-NL" : "AL000002-NL" });
  if (p === "/domains" && method === "POST") {
    if (op.register === "dead") throw new TypeError("network");
    if (typeof op.register === "number") return said(op.register, null, 500, op.says || "The registry said no");
    const year = opStamp(Date.now() + 365 * DAY);
    add(`${body.domain.name}.${body.domain.extension}`, { status: op.register === "REQ" || op.register === "PEN" ? op.register : "ACT", autorenew: body.autorenew, renewal: year, created: opStamp(Date.now()) });
    if (op.register === "lost") throw new TypeError("network");
    return said(0, { id: 1, status: op.register, activation_date: opStamp(Date.now()), renewal_date: year });
  }
  if (p === "/domains/transfer") {
    if (op.transfer === "dead") throw new TypeError("network");
    if (typeof op.transfer === "number") return said(op.transfer, null, 500, "The authorization code is incorrect");
    add(`${body.domain.name}.${body.domain.extension}`, { status: op.transfer === "REQ" ? "REQ" : "ACT", autorenew: body.autorenew });
    if (op.transfer === "lost") throw new TypeError("network");
    return said(0, { status: op.transfer });
  }
  const one = p.match(/^\/domains\/(\d+)(\/renew)?$/);
  const d = one && op.domains.find((x) => x.id === Number(one[1]));
  if (d && one![2] && method === "POST") {
    if (typeof op.renew === "number") return said(op.renew, null, 500, "no");
    assert.equal(body.period, 1);
    if (op.renew === "lag") return said(0, { status: "ACT" });
    d.renewal = opStamp(Date.parse(d.renewal.replace(" ", "T") + "Z") + 365 * DAY);
    if (op.renew === "lost") throw new TypeError("network");
    return said(0, { status: "ACT" });
  }
  if (d && method === "PUT") {
    if (d.autorenew === body.autorenew) return said(1, null, 500, "No changes in the data");
    d.autorenew = body.autorenew;
    return said(0, { status: "ACT" });
  }
  throw new Error(`unexpected Openprovider call ${method} ${p}`);
}) as typeof fetch;

const form = (o: Record<string, unknown> = {}) => ({ domain: "bakker.nl", code: CODE, agree: "1", price: "542", ...o });
const ask = (o: Record<string, unknown> = {}, companyId = "c1", userId = "u1") => startTransferIn(env, { companyId, userId, userEmail: "ada@acme.example", form: form(o), ip: "1.2.3.4" });
const older = (table: string, ms: number, where: string) => db.exec(`UPDATE ${table} SET created_at = '${new Date(Date.now() - ms).toISOString()}', updated_at = '${new Date(Date.now() - ms).toISOString()}' WHERE ${where}`);
const count = (method: string, path: RegExp) => op.calls.filter((c) => c.method === method && path.test(c.path)).length;

// ---------- Moving in ----------

await test("the registrar goes by the ending", async () => {
  assert.deepEqual(["bakker.nl", "BAKKER.NL", "bakker.com", "www.bakker.nl", "nl", "bakker.nl.com"].map(atOpenprovider), [true, true, false, false, false, false]);
  assert.equal(opDate("2027-08-14 23:59:59"), "2027-08-14T23:59:59.000Z");
  assert.equal(opDate("0000-00-00 00:00:00"), undefined);
});

await test("a move in: holder and nameservers from the registry, a domain of the company, the code kept nowhere", async () => {
  const v = await transferInView(env, "c1", "https://www.Bakker.nl/");
  assert.deepEqual(v, { domain: "bakker.nl", problem: null, renewalCents: 542, costCents: 492 });
  assert.deepEqual(await ask(), { ok: true, state: "done" });
  const sent = op.calls.find((c) => c.path === "/domains/transfer")!.body;
  assert.deepEqual(sent, { domain: { name: "bakker", extension: "nl" }, auth_code: CODE, autorenew: "on", import_contacts_from_registry: true, import_nameservers_from_registry: true });
  const r = reg("bakker.nl");
  assert.deepEqual([r.company_id, r.user_id, r.state, r.expires_at, r.auto_renew, r.renewal_cost_cents, r.margin_bps, r.zone_id, r.agreed_ip], ["c1", "u1", "registered", "2027-08-14T23:59:59.000Z", 1, 492, 1000, "z1", "1.2.3.4"]);
  assert.match(r.agreed_version!, /sidn\.nl.*transfer-in/);
  assert.equal(move("bakker.nl").state, "done");
  const mail = op.emails.find((m) => m.to === "ada@acme.example")!;
  assert.equal(mail.subject, "bakker.nl has moved in");
  assert.match(mail.text, /paid until 2027-08-14/);
  assert.match(mail.text, /\$5\.42/);
  for (const t of q(`SELECT name FROM sqlite_master WHERE type = 'table'`)) assert.ok(!JSON.stringify(q(`SELECT * FROM "${t.name}"`)).includes("Verhuis-Code"), "the code in " + t.name);
  assert.ok(!JSON.stringify(op.emails).includes("Verhuis-Code"));
});

await test("not before the DNS is here, not another company's, only .nl, not without agreeing", async () => {
  for (const [o, why, c] of [
    [{ domain: "elders.nl" }, /DNS of elders\.nl here first/, "c1"],
    [{}, /DNS of bakker\.nl here first/, "c2"],
    [{ domain: "bakker.com" }, /Only \.nl/, "c1"],
    [{ domain: "shop.bakker.nl" }, /no subdomain/, "c1"],
    [{ agree: "" }, /Tick the box/, "c1"],
    [{ code: "" }, /Paste the transfer code/, "c1"],
    [{ code: "has space" }, /Paste the transfer code/, "c1"],
    [{ price: "400" }, /now costs \$5\.42/, "c1"],
    [{ price: undefined }, /now costs/, "c1"]
  ] as const) {
    const r = await ask(o, c);
    assert.ok(!r.ok && why.test(r.error), JSON.stringify([o, r]));
  }
  assert.equal(count("POST", /transfer/), 0);
  assert.equal(q(`SELECT * FROM domain_transfer_in`).length, 0);
});

await test("nothing at all without Openprovider's login", async () => {
  delete env.OPENPROVIDER_PASSWORD;
  assert.equal((await ask()).ok, false);
  await transferInTick(env);
  await carryOutRenewals(env);
  await checkOpenproviderBalance(env);
  assert.equal(op.calls.length, 0);
});

await test("not open to everyone yet: only our own people", async () => {
  delete env.OPENPROVIDER_OPEN;
  assert.match(((await ask()) as any).error, /isn't available yet/);
  assert.ok(!/Move a domain here/.test((await page("/dashboard/c1/domains")).html));
  env.ADMIN_EMAILS = "admin@op.example, Ada@acme.example";
  assert.match((await page("/dashboard/c1/domains")).html, /Move a domain here/);
  assert.deepEqual(await ask(), { ok: true, state: "done" });
});

await test("refusals in plain words; the founder can try again; ours to solve: the owner hears", async () => {
  for (const [code, why, ours] of [[318, /isn't right/, 0], [358, /isn't right/, 0], [352, /has ended/, 0], [328, /locked/, 0], [542, /too soon/, 0], [309, /our own contract for \.nl domains isn't signed\. That is our mistake/, 1], [999, /looking at it/, 1]] as const) {
    op.transfer = code;
    op.emails = [];
    db.exec("DELETE FROM alert_log");
    const r = await ask();
    assert.ok(!r.ok && why.test(r.error), JSON.stringify(r));
    assert.equal(op.emails.length, ours, String(code));
    if (code === 309) assert.match(op.emails[0].text, /control panel: Account, Contracts/);
    assert.equal(move("bakker.nl").state, "failed");
  }
  assert.equal(reg("bakker.nl"), undefined);
  op.transfer = "ACT";
  assert.deepEqual(await ask(), { ok: true, state: "done" });
});

await test("a limit of tries a day", async () => {
  op.transfer = 318;
  for (let i = 0; i < 10; i++) await ask();
  const r = await ask();
  assert.ok(!r.ok && /Limit: 10/.test(r.error));
  assert.equal(count("POST", /transfer/), 10);
});

await test("the answer got lost but it moved: the tick finds it, never asks twice", async () => {
  op.transfer = "lost";
  assert.deepEqual(await ask(), { ok: true, state: "moving" });
  const again = await ask();
  assert.ok(!again.ok && /moving already/.test(again.error));
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  assert.equal(reg("bakker.nl").state, "registered");
  assert.equal(move("bakker.nl").state, "done");
  await transferInTick(env);
  assert.equal(count("POST", /transfer/), 1);
  assert.equal(op.emails.filter((m) => /has moved in/.test(m.subject)).length, 1);
});

await test("arrives long after the founder heard it didn't: still theirs, with an email; another company can't ask meanwhile", async () => {
  op.transfer = "dead";
  await ask();
  older("domain_transfer_in", 20 * 60_000, "1=1");
  await transferInTick(env);
  assert.equal(move("bakker.nl").state, "failed");
  db.exec(`UPDATE owned_zone SET company_id = 'c2'`);
  assert.equal((await transferInView(env, "c2", "bakker.nl")).problem, null, "its DNS is theirs now");
  // In by hand for c2 meanwhile: never to c1, the owner hears
  add("bakker.nl");
  await transferInTick(env);
  assert.equal(reg("bakker.nl"), undefined);
  assert.equal(op.emails.filter((m) => m.to.includes("admin@")).length, 1);
  op.domains = [];
  op.emails = [];
  db.exec(`UPDATE owned_zone SET company_id = 'c1'`);
  add("bakker.nl");
  const again = await ask();
  assert.ok(!again.ok && /in our registrar account already/.test(again.error));
  assert.ok(!op.emails.some((m) => m.to.includes("admin@")));
  await transferInTick(env);
  assert.deepEqual([move("bakker.nl").state, reg("bakker.nl").company_id], ["done", "c1"]);
  assert.ok(op.emails.some((m) => /has moved in/.test(m.subject)));
});

await test("no answer, then a clear refusal of the next try: the first one still arrives", async () => {
  for (const code of [514, 318]) {
    reset();
    op.transfer = "dead";
    await ask();
    older("domain_transfer_in", 20 * 60_000, "1=1");
    await transferInTick(env);
    op.transfer = code;
    assert.equal((await ask()).ok, false);
    add("bakker.nl");
    await transferInTick(env);
    assert.equal(reg("bakker.nl")?.company_id, "c1", String(code));
    assert.ok(op.emails.some((m) => /has moved in/.test(m.subject)));
  }
});

await test("a move never holds a company for good: imported elsewhere by hand, refused there after all, closed by us, no login", async () => {
  op.transfer = "REQ";
  await ask();
  op.domains[0].status = "ACT";
  db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  assert.ok((await importRegistration(env, { domain: "bakker.nl", company: "c2", autoRenew: true })).ok);
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  assert.deepEqual([move("bakker.nl").state, reg("bakker.nl").company_id], ["failed", "c2"]);
  // Accepted, then refused by the registry: said so
  reset();
  op.transfer = "REQ";
  await ask();
  op.domains[0].status = "FAI";
  older("domain_transfer_in", 20 * 60_000, "1=1");
  await transferInTick(env);
  assert.deepEqual([move("bakker.nl").state, move("bakker.nl").no_answer], ["failed", 1]);
  assert.match(move("bakker.nl").error, /registry didn't accept/);
  // (only listed late: still theirs)
  op.domains[0].status = "ACT";
  await transferInTick(env);
  assert.equal(reg("bakker.nl")?.company_id, "c1");
  reset();
  op.transfer = "REQ";
  await ask();
  delete env.OPENPROVIDER_PASSWORD;
  await transferInTick(env);
  assert.ok(op.emails.some((m) => /login isn't set/.test(m.subject)));
  assert.equal((await closeTransferIn(env, { domain: "bakker.nl" })).ok, true);
  assert.equal((await closeTransferIn(env, { domain: "bakker.nl" })).ok, false);
  assert.ok(!(await transferBlockers(env.DB, "c1", "u2")).some((b) => /moving here/.test(b)));
});

await test("its renewal at once is only its own: no other founder's domain is charged by it", async () => {
  env.PRICING_V3_BILLING_FROM = "2026-01-01";
  op.transfer = "REQ";
  await ask();
  Object.assign(op.domains[0], { status: "ACT", renewal: opStamp(Date.now() + 10 * DAY) });
  add("ander.nl", { renewal: opStamp(Date.now() + 10 * DAY) });
  assert.ok((await importRegistration(env, { domain: "ander.nl", company: "c2", autoRenew: true })).ok);
  const before = JSON.stringify(reg("ander.nl"));
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  assert.equal(reg("bakker.nl").state, "registered");
  assert.equal(JSON.stringify(reg("ander.nl")), before);
});

await test("in our account already, without a company: no code gets it, the owner hears", async () => {
  add("bakker.nl");
  op.transfer = "dead";
  const r = await ask({ code: "totally-wrong" });
  assert.ok(!r.ok && /in our registrar account already/.test(r.error));
  await transferInTick(env);
  assert.equal(reg("bakker.nl"), undefined);
  assert.equal(count("POST", /transfer/), 0);
  assert.equal(op.emails.filter((m) => m.to.includes("admin@")).length, 1);
});

await test("the company changed hands or is gone during the move: nobody's, the owner hears", async () => {
  for (const sql of [`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`, `DELETE FROM "company" WHERE id = 'c1'`]) {
    reset();
    op.transfer = "lost";
    await ask();
    db.exec(sql);
    older("domain_transfer_in", 5 * 60_000, "1=1");
    await transferInTick(env);
    assert.equal(reg("bakker.nl"), undefined);
    assert.ok(op.emails.some((m) => m.to.includes("admin@") && /changed hands|is gone/.test(m.subject)));
  }
});

await test("while it moves: no handover, no delete of the company or the account", async () => {
  op.transfer = "REQ";
  await ask();
  assert.ok((await transferBlockers(env.DB, "c1", "u2")).some((b) => /bakker\.nl is moving here/.test(b)));
  const k = { ...(await keepsOf(env.DB, "c1")), targets: [], notes: [], stripe: false };
  assert.match(choiceProblem(k, new URLSearchParams())!, /bakker\.nl is moving here/);
  db.exec(`UPDATE domain_transfer_in SET state = 'done'`);
  assert.equal(choiceProblem({ ...k, ...(await keepsOf(env.DB, "c1")) }, new URLSearchParams()), null);
  assert.ok(!(await transferBlockers(env.DB, "c1", "u2")).some((b) => /moving here/.test(b)));
});

await test("the price went up during the move: what they agreed to stays the confirmed one", async () => {
  op.transfer = "REQ";
  await ask();
  op.domains[0].status = "ACT";
  op.price = { currency: "USD", price: 9 };
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  assert.deepEqual([reg("bakker.nl").renewal_cost_cents, reg("bakker.nl").renewal_confirmed_cents], [900, 492]);
});

await test("moved in with days left: its renewal is asked at once; without money auto-renew goes off, never on our balance", async () => {
  env.PRICING_V3_BILLING_FROM = "2026-01-01";
  op.transfer = "REQ";
  await ask();
  Object.assign(op.domains[0], { status: "ACT", renewal: opStamp(Date.now() + 10 * DAY) });
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  const x = reg("bakker.nl");
  assert.ok(x.renewal_paid_for === x.expires_at || op.domains[0].autorenew === "off", JSON.stringify([x.renewal_paid_for, op.domains[0].autorenew]));
});

await test("no answer and never started: failed after a while, the founder told, nothing registered", async () => {
  op.transfer = "dead";
  assert.deepEqual(await ask(), { ok: true, state: "moving" });
  older("domain_transfer_in", 5 * 60_000, "1=1");
  await transferInTick(env);
  assert.equal(move("bakker.nl").state, "started");
  older("domain_transfer_in", 20 * 60_000, "1=1");
  // Openprovider down: nothing is decided
  op.down = true;
  await transferInTick(env);
  assert.equal(move("bakker.nl").state, "started");
  op.down = false;
  await transferInTick(env);
  assert.equal(move("bakker.nl").state, "failed");
  assert.match(op.emails.at(-1)!.subject, /didn't move/);
  assert.equal(reg("bakker.nl"), undefined);
});

await test("the registry takes its time: done once it is active; the import not possible yet: tried again", async () => {
  op.transfer = "REQ";
  assert.deepEqual(await ask(), { ok: true, state: "moving" });
  older("domain_transfer_in", 3 * DAY, "1=1");
  await transferInTick(env);
  assert.equal(reg("bakker.nl"), undefined);
  assert.ok(op.emails.some((m) => /takes long/.test(m.subject)));
  op.domains[0].status = "ACT";
  op.price = null;
  await transferInTick(env);
  assert.equal(reg("bakker.nl"), undefined);
  assert.equal(move("bakker.nl").state, "requested");
  op.price = { currency: "USD", price: 4.92 };
  older("domain_transfer_in", 3 * DAY, "1=1");
  await transferInTick(env);
  assert.equal(reg("bakker.nl").state, "registered");
});

await test("a price in euros at the day's rate, rounded up; without a rate no price", async () => {
  op.price = { currency: "EUR", price: 4.2 };
  setRatesForTests({ USD: 1.1701 });
  // 4.2 * 1.1701 = 4.91442 -> 4.92, + 10% = 5.42 (rounded up)
  assert.equal((await transferInView(env, "c1", "bakker.nl")).renewalCents, 542);
  op.price = { currency: "XXX", price: 4.2 };
  assert.match((await transferInView(env, "c1", "bakker.nl")).problem!, /price isn't known/);
});

// ---------- Afterwards ----------

const moved = async () => {
  assert.deepEqual(await ask(), { ok: true, state: "done" });
  op.calls = [];
  op.emails = [];
  return reg("bakker.nl");
};
const pay = (d = "bakker.nl") => db.exec(`UPDATE domain_registration SET renewal_paid_for = expires_at, renew_next_at = NULL WHERE domain = '${d}'`);

await test("a token that ended: one new login, then the answer", async () => {
  add("bakker.nl");
  op.badTokens = 1;
  assert.equal((await getRegistration(env, false, "bakker.nl")).ok, true);
  assert.equal(count("POST", /login/), 2);
  op.badTokens = 5;
  assert.equal((await getRegistration(env, false, "bakker.nl")).ok, false);
  assert.equal(count("POST", /login/), 3);
});

await test("a paid renewal is carried out once, and the new end date kept", async () => {
  await moved();
  assert.equal(await carryOutRenewals(env), 0, "nothing paid: nothing renewed");
  pay();
  assert.equal(await carryOutRenewals(env), 1);
  assert.equal(reg("bakker.nl").expires_at, "2028-08-13T23:59:59.000Z");
  db.exec(`UPDATE domain_registration SET renew_next_at = NULL`);
  assert.equal(await carryOutRenewals(env), 0);
  assert.equal(count("POST", /renew/), 1);
});

await test("the renewal's answer got lost: not renewed twice", async () => {
  await moved();
  pay();
  op.renew = "lost";
  await carryOutRenewals(env);
  assert.equal(await carryOutRenewals(env), 0, "once an hour");
  op.renew = "ok";
  db.exec(`UPDATE domain_registration SET renew_next_at = NULL`);
  assert.equal(await carryOutRenewals(env), 1);
  assert.equal(count("POST", /renew/), 1);
  assert.equal(reg("bakker.nl").expires_at, "2028-08-13T23:59:59.000Z");
});

await test("accepted but the date doesn't move: never sent again, the owner hears after a day", async () => {
  await moved();
  pay();
  op.renew = "lag";
  for (let i = 0; i < 5; i++) {
    await carryOutRenewals(env);
    db.exec(`UPDATE domain_registration SET renew_next_at = NULL`);
  }
  assert.equal(count("POST", /renew/), 1);
  assert.equal(op.emails.length, 0);
  await carryOutRenewals(env, Date.now() + 2 * DAY);
  assert.match(op.emails[0].subject, /accepted, the end date didn't move/);
  assert.equal(count("POST", /renew/), 1);
});

await test("a date a few days off: still paid, still one renewal; no renewal date: no end date", async () => {
  await moved();
  pay();
  for (const d of [2, -3]) {
    op.domains[0].renewal = opStamp(END + d * DAY);
    await refreshRegistrations(env);
    assert.deepEqual([reg("bakker.nl").expires_at, reg("bakker.nl").renewal_paid_for], ["2027-08-14T23:59:59.000Z", "2027-08-14T23:59:59.000Z"]);
  }
  assert.equal(await carryOutRenewals(env), 1);
  await refreshRegistrations(env);
  assert.equal(reg("bakker.nl").expires_at, "2028-08-10T23:59:59.000Z");
  assert.equal(count("POST", /renew/), 1);
  op.domains[0].renewal = "0000-00-00 00:00:00";
  assert.equal((await getRegistration(env, false, "bakker.nl")).result!.expires_at, null);
});

await test("too early for the registry: quiet; no balance: the owner hears; leaving: not renewed", async () => {
  await moved();
  pay();
  op.renew = 324;
  await carryOutRenewals(env);
  assert.equal(op.emails.length, 0);
  op.renew = 310;
  pay();
  await carryOutRenewals(env);
  assert.match(op.emails[0].subject, /balance too low/);
  pay();
  op.calls = [];
  db.exec(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = '${new Date().toISOString()}'`);
  await carryOutRenewals(env);
  assert.equal(count("POST", /renew/), 0);
});

await test("Openprovider not answering before a renewal: not renewed blind", async () => {
  await moved();
  pay();
  op.down = true;
  assert.equal(await carryOutRenewals(env), 0);
  assert.equal(count("POST", /renew/), 0);
});

await test("Openprovider hangs: one wait, then no calls for a while", async () => {
  op.hangs = true;
  for (let i = 0; i < 5; i++) assert.equal((await getRegistration(env, false, "bakker.nl")).ok, false);
  assert.equal(op.calls.length, 1);
});

await test("our login stopped working: the owner hears", async () => {
  op.down = true;
  await checkOpenproviderBalance(env);
  assert.match(op.emails[0].subject, /doesn't answer us/);
});

await test("a low balance: the owner hears, once in a few days", async () => {
  await checkOpenproviderBalance(env);
  assert.equal(op.emails.length, 0);
  op.balance = 3;
  await checkOpenproviderBalance(env);
  await checkOpenproviderBalance(env);
  assert.equal(op.emails.length, 1);
});

await test("auto-renew, the daily refresh and the lists of both registrars", async () => {
  await moved();
  add("bakkerij.nl", { status: "DEL" });
  assert.equal((await setAutoRenew(env, false, "bakker.nl", false)).ok, true);
  assert.equal(op.domains[0].autorenew, "off");
  assert.equal((await setAutoRenew(env, false, "bakker.nl", false)).ok, true, "no change is fine");
  const l = (await listRegistrations(env, false))!;
  assert.deepEqual([l.complete, l.items.map((i) => i.domain_name)], [true, ["bakker.nl"]]);
  await refreshRegistrations(env);
  assert.equal(reg("bakker.nl").state, "registered");
  assert.deepEqual((await reconcileRegistrations(env))!.missing, []);
  op.down = true;
  const silent = (await listRegistrations(env, false))!;
  assert.deepEqual([listCovers(silent, false, "bakker.nl"), listCovers(silent, false, "bakker.com")], [false, true], "no answer is never 'not there', and says nothing about Cloudflare's");
  await refreshRegistrations(env);
  assert.equal(reg("bakker.nl").state, "registered");
});

await test("leaving: no 60 days, the owner gets Openprovider's steps; gone there: transferred out", async () => {
  await moved();
  db.exec(`UPDATE domain_registration SET registered_at = '${new Date().toISOString()}'`);
  assert.equal(regView(reg("bakker.nl")).transferLockedUntil, undefined);
  assert.deepEqual(await requestTransferOut(env, { companyId: "c1", domain: "bakker.nl", userEmail: "ada@acme.example" }), { ok: true });
  assert.ok(op.emails.some((m) => m.to.includes("admin@") && /Openprovider control panel/.test(m.text)));
  op.domains = [];
  await refreshRegistrations(env);
  assert.equal(reg("bakker.nl").state, "transferred_out");
});

// ---------- The page ----------

async function page(path: string, o: { post?: Record<string, string>; user?: string } = {}) {
  const url = new URL("https://openpolsia.com" + path);
  const auth: any = { api: { getSession: async () => ({ user: { id: o.user || "u1", email: "ada@acme.example" } }) } };
  const r = (await handleDomainSalesRoutes(
    new Request(url, o.post ? { method: "POST", body: new URLSearchParams(o.post).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } } : {}),
    env,
    url,
    auth
  ))!;
  return { status: r.status, to: r.headers.get("location"), html: await r.text() };
}

await test("the page: the offer, the DNS first, the form, the move, a wrong code without showing it", async () => {
  assert.match((await page("/dashboard/c1/domains")).html, /Move a domain here/);
  assert.match((await page("/dashboard/c1/domains?transfer=elders.nl")).html, /Move the DNS of elders\.nl/);
  const f = (await page("/dashboard/c1/domains?transfer=bakker.nl")).html;
  assert.match(f, /name="price" value="542"/);
  assert.match(f, /general-terms-and-conditions-for-nl-registrants/);
  assert.ok(!/<script/i.test(f));
  const x = (await page("/dashboard/c1/domains?transfer=" + encodeURIComponent('"><img src=x>.nl'))).html;
  assert.ok(!x.includes("<img src=x>"));
  op.transfer = 318;
  const wrong = await page("/api/company/c1/registrations/transfer-in", { post: form() as any });
  assert.equal(wrong.status, 400);
  assert.match(wrong.html, /isn&#39;t right|isn't right/);
  assert.ok(!wrong.html.includes("Verhuis-Code"));
  op.transfer = "ACT";
  const ok = await page("/api/company/c1/registrations/transfer-in", { post: form() as any });
  assert.deepEqual([ok.status, ok.to], [303, "https://openpolsia.com/dashboard/c1/domains?done=moved_in"]);
  assert.match((await page("/dashboard/c1/domains")).html, /bakker\.nl/);
  // Not the owner: nothing
  assert.equal((await page("/api/company/c1/registrations/transfer-in", { post: form() as any, user: "u2" })).status, 404);
  delete env.OPENPROVIDER_USERNAME;
  assert.ok(!/Move a domain here/.test((await page("/dashboard/c1/domains")).html));
});

// ---------- Buying ----------

const HOLDER = { name: "Ada Lovelace", email: "ada@acme.example", phone: "+31 6 1234 5678", street: "Kerkstraat 12-B", city: "Amsterdam", postal_code: "1011AA", country: "nl", state: "Noord-Holland" };
const buy = (domain = "nieuw.nl", o: Record<string, string> = {}) =>
  startPurchase(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", form: { domain, years: "1", agree: "1", ...HOLDER, ...o }, origin: "https://openpolsia.com", brand: "openpolsia" as any, ip: "1.2.3.4" } as any);
const checkouts: any[] = [];
const refunds: any[] = [];
domainStripe.customer = async () => "cus_ada";
domainStripe.checkout = async (_e: any, o: any) => (checkouts.push(o), { id: `cs_${checkouts.length}`, url: `https://checkout.stripe.com/c/pay/cs_${checkouts.length}` });
domainStripe.expire = async () => undefined as any;
domainStripe.refund = (async (_e: any, o: any) => (refunds.push(o), { id: "re_1", amount: 542 })) as any;
/** Paid on Stripe (the webhook's part is in domain-sales-test.ts), then registered */
const paid = async (domain = "nieuw.nl", o: Record<string, string> = {}) => {
  const r = await buy(domain, o);
  assert.ok(r.ok, JSON.stringify(r));
  db.prepare(`UPDATE domain_registration SET state = 'paid', payment_intent_id = 'pi_1', paid_at = ? WHERE domain = ?`).run(new Date().toISOString(), domain);
  await registerPaid(env, reg(domain));
};
const registers = () => op.calls.filter((c) => c.method === "POST" && c.path === "/domains");

await test("a .nl's price for the founder and their AI: what it costs us + 10%; taken, premium, no price", async () => {
  const f = (await checkNameForAi(env, { companyId: "c1", name: "nieuw.nl", years: 5, origin: "https://openpolsia.com" })) as any;
  assert.deepEqual([f.available, f.years, f.priceUsd, f.renewalPerYearUsd], [true, 1, 5.42, 5.42]);
  assert.match(f.registrar, /Openprovider/);
  assert.ok(!/Cloudflare/.test(JSON.stringify(f)), JSON.stringify(f));
  assert.ok(!/link of its own/.test(f.registrantChoice));
  add("bezet.nl");
  assert.equal(((await checkNameForAi(env, { companyId: "c1", name: "bezet.nl", origin: "x" })) as any).available, false);
  assert.equal(((await checkNameForAi(env, { companyId: "c1", name: "duur.nl", origin: "x" })) as any).available, false);
  op.price = null;
  assert.ok(!((await checkNameForAi(env, { companyId: "c1", name: "nieuw.nl", origin: "x" })) as any).available);
});

await test("not open to everyone yet: no .nl for other founders, on the page, for their AI and at the checkout", async () => {
  env.OPENPROVIDER_OPEN = "";
  env.ADMIN_EMAILS = "owner@op.example";
  assert.equal(((await checkNameForAi(env, { companyId: "c1", name: "nieuw.nl", origin: "x" })) as any).available, false);
  assert.match((await page("/dashboard/c1/domains?buy=nieuw.nl")).html, /Not available/);
  assert.equal((await buy()).ok, false);
  assert.equal(op.calls.length, 0, "nothing asked at Openprovider");
  env.ADMIN_EMAILS = "ada@acme.example";
  assert.equal((await buy()).ok, true);
});

await test("the page of a .nl: one year, the registry's terms, no Cloudflare registrar", async () => {
  const h = (await page("/dashboard/c1/domains?buy=nieuw.nl&years=3")).html;
  assert.match(h, /general-terms-and-conditions-for-nl-registrants/);
  assert.match(h, /Openprovider/);
  assert.ok(!/domain-registration-agreement|within 15 days|2 years/.test(h));
});

await test("the AI gets the page's link, never charges a .nl by itself", async () => {
  const r = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: "nieuw.nl", years: 1, origin: "https://openpolsia.com" } as any)) as any;
  assert.equal(r.bought, false);
  assert.match(r.url, /\/dashboard\/c1\/domains\?buy=nieuw\.nl/);
  for (const domain of ["www.nieuw.nl", "nieuw.nl.", "https://NIEUW.nl/", " nieuw.nl "]) {
    const x = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain, years: 1, origin: "https://openpolsia.com" } as any)) as any;
    assert.deepEqual([x.bought, /buy=nieuw\.nl$/.test(x.url)], [false, true], domain);
  }
  const direct = await startPurchase(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", form: { domain: "www.nieuw.nl", years: "1", agree: "1", ...HOLDER }, origin: "x", brand: "openpolsia", agent: true } as any);
  assert.match((direct as any).error, /on its page/);
  assert.equal(q(`SELECT * FROM domain_registration`).length, 0);
  env.OPENPROVIDER_OPEN = "";
  assert.match(((await agentBuyDomain(env, { userId: "u1", userEmail: "x@y.example", companyId: "c1", domain: "nieuw.nl", years: 1, origin: "x" } as any)) as any).error, /can't be bought here yet/);
});

await test("refused before paying: a PO box, no house number, two years, a low or unknown balance", async () => {
  for (const [o, why] of [[{ street: "Postbus 12" }, /PO box/], [{ street: "Kerkstraat" }, /house number/], [{ years: "2" }, /1 year/]] as const) {
    const r = (await buy("nieuw.nl", o as any)) as any;
    assert.equal(r.ok, false);
    assert.match(r.error, why);
  }
  op.balance = 5;
  assert.match(((await buy()) as any).error, /Nothing was charged/);
  assert.ok(op.emails.some((m) => /balance too low/.test(m.subject)));
  assert.equal(q(`SELECT * FROM domain_registration`).length, 0);
});

await test("bought: the zone first, its nameservers and the holder at the registry, then registered", async () => {
  op.zone = false;
  await paid();
  assert.match(checkouts.at(-1).description, /Openprovider/);
  const r = reg("nieuw.nl");
  assert.deepEqual([r.state, r.auto_renew, r.cost_cents, r.price_cents], ["registered", 1, 492, 542]);
  assert.match(String(r.agreed_version), /sidn\.nl/);
  assert.ok(Date.parse(r.expires_at!) > Date.now() + 360 * DAY);
  const order = op.calls.map((c) => c.method + " " + c.path).filter((c) => /^ZONE|POST \/(customers|domains)$/.test(c));
  assert.deepEqual(order, ["ZONE nieuw.nl", "POST /customers", "POST /domains"]);
  const h = op.calls.find((c) => c.path === "/customers")!.body;
  assert.deepEqual([h.name.first_name, h.name.last_name, h.address.street, h.address.number, h.address.suffix, h.address.country], ["Ada", "Lovelace", "Kerkstraat", "12", "B", "NL"]);
  assert.deepEqual(h.phone, { country_code: "+31", area_code: "61", subscriber_number: "2345678" });
  const b = registers()[0].body;
  assert.deepEqual([b.period, b.owner_handle, b.name_servers.map((n: any) => n.name)], [1, "AL000001-NL", ["lola.ns.cloudflare.com", "stanley.ns.cloudflare.com"]]);
  const mail = op.emails.find((m) => /is yours/.test(m.subject))!;
  assert.match(mail.text, /Openprovider/);
  assert.ok(!/15 days/.test(mail.text));
});

await test("the answer got lost: found by the tick, registered once, nothing refunded", async () => {
  const before = refunds.length;
  op.register = "lost";
  await paid();
  assert.equal(reg("nieuw.nl").state, "registering");
  op.register = "ACT";
  await followRegistration(env, reg("nieuw.nl"));
  assert.deepEqual([reg("nieuw.nl").state, registers().length, refunds.length], ["registered", 1, before]);
});

await test("the registry takes its time: waits, also when a later try is refused; then registered", async () => {
  op.register = "REQ";
  await paid();
  await followRegistration(env, reg("nieuw.nl"), Date.now() + 3600_000);
  assert.deepEqual([reg("nieuw.nl").state, registers().length], ["registering", 1]);
  op.domains[0].status = "ACT";
  await followRegistration(env, reg("nieuw.nl"));
  assert.equal(reg("nieuw.nl").state, "registered");
});

await test("no answer: never refunded blind, tried again later", async () => {
  const before = refunds.length;
  op.register = "dead";
  await paid();
  assert.deepEqual([reg("nieuw.nl").state, refunds.length], ["registering", before]);
  op.register = "ACT";
  await followRegistration(env, reg("nieuw.nl"), Date.now() + 2 * 3600_000);
  assert.deepEqual([reg("nieuw.nl").state, registers().length], ["registered", 2]);
});

await test("refused by the registry: refunded, not registered; no balance: the owner hears, no refund yet", async () => {
  const before = refunds.length;
  op.register = 366;
  await paid();
  assert.notEqual(reg("nieuw.nl").state, "registered");
  assert.equal(refunds.length, before + 1);
  // The founder reads a plain reason, the owner the registry's own
  const mail = op.emails.find((m) => /couldn't be registered/.test(m.subject))!;
  assert.ok(/Openprovider didn't accept/.test(mail.text) && !/The registry said no/.test(mail.text), mail.text);
  assert.ok(op.emails.some((m) => /not registered/.test(m.subject) && /The registry said no/.test(m.text)));
  op.register = 310;
  await paid("ander.nl");
  assert.deepEqual([reg("ander.nl").state, refunds.length], ["registering", before + 1]);
  assert.ok(op.emails.some((m) => /balance too low/.test(m.subject)));
});

await test("the other endings: each registry's terms, one year, no move in yet", async () => {
  for (const [d, terms] of [["nieuw.eu", "eurid.eu"], ["nieuw.de", "denic.de"], ["nieuw.fr", "afnic.fr"], ["nieuw.at", "nic.at"], ["nieuw.ch", "nic.ch"], ["nieuw.li", "nic.ch"], ["nieuw.cz", "nic.cz"], ["nieuw.si", "register.si"]]) {
    reset();
    const h = (await page("/dashboard/c1/domains?buy=" + d)).html;
    assert.ok(h.includes(terms) && /Openprovider/.test(h), d);
    assert.ok(!/sidn|SIDN|domain-registration-agreement/.test(h), d);
    const f = (await checkNameForAi(env, { companyId: "c1", name: d, origin: "x" })) as any;
    assert.deepEqual([f.available, f.priceUsd], [true, 5.42], d);
    op.records = [];
    await paid(d, { organization: "Acme BV" });
    if (["nieuw.de", "nieuw.at", "nieuw.ch", "nieuw.li", "nieuw.si"].includes(d)) {
      // The zone first: the next try registers, and this one doesn't count
      assert.deepEqual([reg(d).state, reg(d).attempts, registers().length], ["paid", 0, 0], d);
      op.records = [{ id: "r1", type: "CNAME", name: d, content: "fallback.openpolsia.com" }];
      await registerPaid(env, reg(d));
    }
    assert.equal(reg(d).state, "registered", d);
    assert.ok(String(reg(d).agreed_version).includes(terms), d);
    const after = ({ "nieuw.eu": /EURid may email/, "nieuw.de": /someone in Germany/, "nieuw.at": /21 days/ } as any)[d];
    if (after) assert.ok(after.test(h) && op.emails.some((m) => /is yours/.test(m.subject) && after.test(m.text)), d);
    assert.equal(registers()[0].body.domain.extension, d.split(".")[1]);
    const order = op.calls.map((c) => c.method + " " + c.path).filter((c) => /^RECORD CNAME nieuw|POST \/domains$/.test(c));
    if (["nieuw.de", "nieuw.at", "nieuw.ch", "nieuw.li", "nieuw.si"].includes(d)) assert.equal(order[0], "RECORD CNAME " + d, "an address in the zone before the registration");
    else assert.equal(order[0], "POST /domains");
    assert.match((await transferInView(env, "c1", "other." + d.split(".")[1])).problem!, /Only \.nl domains/);
  }
});

await test(".be and .pl aren't sold: not on the page, by the AI, by an old link or form, nor to our own people", async () => {
  assert.deepEqual(Object.keys(ENDINGS).filter((e) => ENDINGS[e].off).sort(), ["be", "pl"]);
  for (const ext of ["be", "pl"]) {
    for (const open of ["1", ""]) {
      reset();
      env.OPENPROVIDER_OPEN = open;
      env.ADMIN_EMAILS = "ada@acme.example";
      const d = "nieuw." + ext;
      const no = new RegExp(`(OpenPolsia doesn't|we don't) sell \\.${ext} domains yet`);
      const ai = (await checkNameForAi(env, { companyId: "c1", name: d, origin: "x" })) as any;
      assert.deepEqual([ai.available, no.test(ai.reason), "priceUsd" in ai], [false, true, false], d);
      const link = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: d, years: 1, origin: "x", brand: "openpolsia" as any })) as any;
      assert.ok(no.test(link.error) && !link.url, JSON.stringify(link));
      const h = (await page(`/dashboard/c1/domains?buy=${d}&years=1&edit=1`)).html;
      assert.ok(no.test(h.replace(/&#39;/g, "'")) && !/name="agree"|Pay on Stripe/.test(h), d);
      const post = await page("/api/company/c1/registrations/checkout", { post: { domain: d, years: "1", agree: "1", ...HOLDER } });
      assert.ok(post.status !== 303 && no.test(post.html.replace(/&#39;/g, "'")), String(post.status));
      const r = (await buy(d)) as any;
      assert.ok(!r.ok && no.test(r.error), JSON.stringify(r));
      assert.deepEqual([q(`SELECT * FROM domain_registration`).length, op.calls.length], [0, 0], "nothing kept or asked at Openprovider");
    }
  }
  // In the name of the site they are on
  const url = new URL("https://firmkit.ai/dashboard/c1/domains?buy=nieuw.be");
  const auth: any = { api: { getSession: async () => ({ user: { id: "u1", email: "ada@acme.example" } }) } };
  assert.match(await (await handleDomainSalesRoutes(new Request(url), env, url, auth))!.text(), /Firmkit doesn(&#39;|')t sell \.be domains yet/);
});

/** A .be or .pl from when it was sold */
const sold = async (d: string, o: Record<string, string> = {}) => {
  const e = ENDINGS[d.split(".")[1]];
  const off = e.off;
  delete e.off;
  try {
    const r = await buy(d, o);
    assert.ok(r.ok, JSON.stringify(r));
  } finally {
    e.off = off;
  }
};

await test("a .be or .pl paid on a checkout from before: refunded, never ordered, and the founder reads why", async () => {
  const payment = domainStripe.payment;
  try {
    for (const d of ["nieuw.be", "nieuw.pl"]) {
      reset();
      const before = refunds.length;
      await sold(d);
      const row = reg(d);
      domainStripe.payment = (async () => ({ id: "pi_old", status: "succeeded", currency: "usd", amount_received: row.price_cents, customer: "cus_ada", payment_method: "pm_1", metadata: { registration_id: row.id } })) as any;
      await settlePurchase(env, row.id, "pi_old");
      assert.deepEqual([reg(d).state, refunds.length, registers().length, count("POST", /customers/)], ["refunded", before + 1, 0, 0], d);
      const mail = op.emails.find((m) => /couldn't be registered/.test(m.subject))!;
      assert.match(mail.text, /we don't sell \.(be|pl) domains yet\./);
      assert.match(mail.text, /is refunded/);
      await domainSalesTick(env, Date.now() + QUARTER);
      assert.deepEqual([reg(d).state, refunds.length, registers().length], ["refunded", before + 1, 0], d);
    }
  } finally {
    domainStripe.payment = payment;
  }
});

await test("a .be or .pl that exists keeps working: one under way, its status, renewal and moving out", async () => {
  for (const d of ["nieuw.be", "nieuw.pl"]) {
    reset();
    const before = refunds.length;
    await sold(d);
    // Asked for before the change, registered after it
    db.exec(`UPDATE domain_registration SET state = 'registering', cf_status = 'requested', payment_intent_id = 'pi_1', paid_at = '${new Date().toISOString()}', registering_at = '${new Date().toISOString()}'`);
    add(d, { status: "REQ" });
    await followRegistration(env, reg(d), Date.now() + QUARTER);
    assert.equal(reg(d).state, "registering");
    op.domains[0].status = "ACT";
    await followRegistration(env, reg(d), Date.now() + 2 * QUARTER);
    assert.deepEqual([reg(d).state, reg(d).expires_at, refunds.length], ["registered", new Date(END).toISOString().replace(/\.\d+Z/, ".000Z"), before], d);
    await refreshRegistrations(env);
    assert.equal(reg(d).cf_status, "active");
    assert.ok((await page("/dashboard/c1/domains")).html.includes(d));
    pay(d);
    assert.equal(await carryOutRenewals(env), 1, d);
    assert.equal(count("POST", /renew/), 1);
    const out = await requestTransferOut(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: d } as any);
    assert.ok(out.ok, JSON.stringify(out));
  }
});

await test("the registry finds the nameservers not ready: tried again, no refund yet", async () => {
  const before = refunds.length;
  op.register = 244;
  await paid("nieuw.eu");
  assert.deepEqual([reg("nieuw.eu").state, refunds.length], ["registering", before]);
  op.register = "ACT";
  await followRegistration(env, reg("nieuw.eu"), Date.now() + 3600_000);
  assert.equal(reg("nieuw.eu").state, "registered");
});

await test("who may hold one: .eu and .fr only in Europe, .fr and .at with a first name in full; nothing charged", async () => {
  const why = async (d: string, o: Record<string, string>) => ((await buy(d, o)) as any).error as string | undefined;
  assert.match((await why("nieuw.eu", { country: "US", state: "CA" }))!, /holder with an address in the EU/);
  assert.match((await why("nieuw.eu", { country: "CH", state: "ZH" }))!, /holder with an address in the EU/);
  assert.match((await why("nieuw.fr", { country: "GB", state: "Kent" }))!, /or Switzerland/);
  assert.match((await why("nieuw.fr", { name: "A. Lovelace", organization: "Acme" }))!, /first name in full/);
  for (const name of ["A Lovelace", "J.P. Huber", "J.P Huber", "J-P. Huber", "J.-P. Huber"]) assert.match((await why("nieuw.at", { name }))!, /first name in full/, name);
  for (const name of ["Bo Li", "Al Novak", "Jan-Peter Huber", "Li Huber"]) {
    assert.equal(await why("nieuw.at", { name }), undefined, name);
    db.exec("DELETE FROM domain_registration");
  }
  assert.match((await why("nieuw.fr", {}))!, /companies only/);
  assert.equal(await why("nieuw.fr", { country: "RE", state: "Reunion", organization: "Acme" }), undefined);
  db.exec("DELETE FROM domain_registration");
  assert.equal(q(`SELECT * FROM domain_registration`).length, 0);
  assert.equal(await why("nieuw.cz", { country: "US", state: "CA" }), undefined);
});

// ---------- Endings that ask a company's number ----------

const ACME = { organization: "Acme BV", registration_number: "4221 6559", vat_number: "nl 8702.21.140 b01" };
const NUMBERED: [string, RegExp, string[]][] = [
  ["nieuw.it", /nic\.it/, ["vat"]],
  ["nieuw.se", /internetstiftelsen\.se/, ["registration"]],
  ["nieuw.ro", /rotld\.ro/, ["registration", "vat"]],
  ["nieuw.sk", /sk-nic\.sk/, ["registration"]],
  ["nieuw.fi", /traficom\.fi/, ["registration"]],
  ["nieuw.lt", /domreg\.lt/, ["registration"]],
  ["nieuw.lv", /nic\.lv/, []],
  ["nieuw.ee", /internet\.ee/, ["vat"]]
];

await test("endings with a company's number: the page asks only theirs, the registry gets only those", async () => {
  for (const [d, terms, asks] of NUMBERED) {
    reset();
    const ext = d.split(".")[1];
    const h = (await page("/dashboard/c1/domains?buy=" + d)).html;
    assert.ok(terms.test(h) && /Openprovider/.test(h), d);
    assert.deepEqual([/name="registration_number" required/.test(h), /name="vat_number" required/.test(h), /name="organization" required/.test(h)], [asks.includes("registration"), asks.includes("vat"), true], d);
    const f = (await checkNameForAi(env, { companyId: "c1", name: d, origin: "x" })) as any;
    assert.match(f.holder, /companies only/, d);
    // These registries look at the zone first: nothing is asked before it is there
    const first = ["it", "ro", "sk", "fi", "lt", "ee"].includes(ext);
    await paid(d, ACME);
    assert.deepEqual([reg(d).state, registers().length, count("RECORD", /^CNAME nieuw\.\w+$/)], first ? ["paid", 0, 1] : ["registered", 1, 0], d);
    op.records = [{ id: "r1", type: "CNAME", name: d, content: "fallback.openpolsia.com" }];
    if (first) await registerPaid(env, reg(d));
    assert.deepEqual([reg(d).state, registers().length], ["registered", 1], d);
    // Kept with the purchase: only the numbers asked
    const kept = JSON.parse(reg(d).contact);
    assert.deepEqual([kept.registrationNumber, kept.vatNumber], [asks.includes("registration") ? "42216559" : undefined, asks.includes("vat") ? "NL870221140B01" : undefined], d);
    const customers = op.calls.filter((c) => c.path === "/customers").map((c) => c.body);
    const c = customers[0];
    assert.deepEqual([c.company_name, c.vat, c.additional_data], ["Acme BV", kept.vatNumber, kept.registrationNumber ? { company_registration_number: "42216559" } : undefined], d);
    const b = registers()[0].body;
    assert.deepEqual(b.additional_data, ext === "se" ? { iisse_acceptance: "1" } : undefined, d);
    // .lv: a person as the administrative contact
    assert.equal(customers.length, ext === "lv" ? 2 : 1, d);
    if (ext === "lv") assert.deepEqual([customers[1].company_name, customers[1].name.full_name, b.owner_handle === b.admin_handle, b.tech_handle === b.owner_handle], [undefined, "Ada Lovelace", false, true]);
    else assert.ok(b.owner_handle === b.admin_handle && b.admin_handle === b.tech_handle, d);
  }
});

await test("what goes to the registry for .se .sk .fi .ro, exactly: the contact's own fields, and the order", async () => {
  const COMMON = {
    company_name: "Acme BV",
    additional_data: { company_registration_number: "42216559" },
    name: { first_name: "Ada", last_name: "Lovelace", initials: "A.L.", full_name: "Ada Lovelace" },
    address: { street: "Kerkstraat", number: "12", suffix: "B", zipcode: "1011AA", city: "Amsterdam", country: "NL", state: "Noord-Holland" },
    phone: { country_code: "+31", area_code: "61", subscriber_number: "2345678" },
    email: "ada@acme.example"
  };
  const ns = [{ name: "lola.ns.cloudflare.com", seq_nr: 1 }, { name: "stanley.ns.cloudflare.com", seq_nr: 2 }];
  for (const [ext, contact, order] of [
    ["se", { extension_additional_data: [{ name: "se", data: { company_registration_number: "42216559" } }] }, { additional_data: { iisse_acceptance: "1" } }],
    ["sk", { extension_additional_data: [{ name: "sk", data: { user_type: "CORP", customer_uin: "42216559" } }] }, {}],
    ["fi", { extension_additional_data: [{ name: "fi", data: { org_type: "1" } }] }, {}],
    ["ro", { vat: "NL870221140B01" }, {}]
  ] as const) {
    reset();
    op.records = [{ id: "r1", type: "CNAME", name: "nieuw." + ext, content: "fallback.openpolsia.com" }];
    await paid("nieuw." + ext, ACME);
    assert.deepEqual(op.calls.filter((c) => c.path === "/customers").map((c) => c.body), [{ ...COMMON, ...contact }], ext);
    assert.deepEqual(registers().map((c) => c.body), [{ domain: { name: "nieuw", extension: ext }, period: 1, autorenew: "on", owner_handle: "AL000001-NL", admin_handle: "AL000001-NL", tech_handle: "AL000001-NL", name_servers: ns, ...order }], ext);
  }
  // The others have no field of their own
  for (const ext of ["it", "lt", "lv", "ee"]) {
    reset();
    op.records = [{ id: "r1", type: "CNAME", name: "nieuw." + ext, content: "fallback.openpolsia.com" }];
    await paid("nieuw." + ext, ACME);
    for (const c of op.calls.filter((c) => c.path === "/customers")) assert.ok(!("extension_additional_data" in c.body), ext);
    assert.ok(!("additional_data" in registers()[0].body), ext + ": no declaration the holder didn't make");
  }
});

await test("without the number, or with a person's: refused before paying, nothing kept", async () => {
  const why = async (d: string, o: Record<string, string>) => ((await buy(d, { ...ACME, ...o })) as any).error as string | undefined;
  assert.match((await why("nieuw.se", { organization: "" }))!, /companies only/);
  assert.match((await why("nieuw.se", { registration_number: "" }))!, /registration number/);
  // (nine digits in the Netherlands is a person's number)
  assert.match((await why("nieuw.se", { registration_number: "123456782" }))!, /registration number/);
  assert.match((await why("nieuw.it", { vat_number: "870221140" }))!, /VAT number/);
  assert.match((await why("nieuw.ro", { vat_number: "" }))!, /VAT number/);
  // A country whose numbers we don't know: said plainly, whatever was typed
  for (const d of ["nieuw.se", "nieuw.fi", "nieuw.lt", "nieuw.ro", "nieuw.ee"]) assert.match((await why(d, { country: "US", state: "CA", registration_number: "123-45-6789", vat_number: "123-45-6789" }))!, /can't be bought here yet for a company in US: .* we can't check one from there/, d);
  assert.match((await why("nieuw.se", { country: "DE", state: "Bayern", registration_number: "12345678901" }))!, /in DE, like HRB 12345: .*A person's id or tax number isn't taken/);
  assert.match((await why("nieuw.it", { country: "US", state: "CA" }))!, /Switzerland, the UK, San Marino or Vatican City/);
  assert.match((await why("nieuw.it", { country: "IT", state: "Milano", vat_number: "IT12345678901" }))!, /two letters/);
  assert.match((await why("nieuw.sk", { country: "US", state: "CA" }))!, /Iceland, Liechtenstein or Norway/);
  assert.match((await why("nieuw.lv", { country: "LV", state: "Riga" }))!, /can't be bought here/);
  assert.match((await why("nieuw.lt", { name: "A. Lovelace" }))!, /first name in full/);
  assert.match((await why("123456-7890.se", {}))!, /personal number/);
  for (const d of ["nieuw.es", "nieuw.pt", "nieuw.dk"]) assert.equal(atOpenprovider(d), false, d);
  assert.equal(q(`SELECT * FROM domain_registration`).length, 0);
  assert.equal(registers().length, 0);
});

await test("numbers as their registry writes them", () => {
  const n = (d: string, country: string, registration: string, vat = "") => Object.values(holderNumbers(d, country, { registration, vat }));
  assert.deepEqual(n("a.se", "se", "556677 8899"), ["556677-8899"]);
  assert.deepEqual(n("a.se", "SE", "811231-1234"), [], "a person's");
  assert.deepEqual(n("a.fi", "FI", "12345678"), ["1234567-8"]);
  const all = (kind: "registration" | "vat", rows: [string, string, string][]) => {
    for (const [c, v, want] of rows) assert.equal((kind === "vat" ? n("a.it", c, "", v) : n("a.lt", c, v))[0] || "", want, `${kind} ${c} ${v}`);
  };
  // A company's, as people write them
  all("registration", [
    ["DE", "HRB 12345 B", "HRB 12345 B"], ["DE", "HRB 123", "HRB 123"], ["DE", "hrb123", "HRB 123"], ["DE", "GnR 45", "GnR 45"], ["RO", "J40/1234/2020", "J40/1234/2020"], ["RO", "J2024001234567", "J2024001234567"],
    ["FR", "123 456 789 00012", "123456789"], ["FR", "123 456 789", "123456789"], ["HU", "01-09-123456", "01-09-123456"], ["AT", "FN 123456 a", "FN 123456a"], ["CH", "CHE-123.456.789", "CHE-123.456.789"], ["ES", "B-12345678", "B12345678"],
    ["IT", "MI-1234567", "MI-1234567"], ["IT", "12345678901", "12345678901"], ["PL", "0000123456", "0000123456"], ["PT", "501 234 567", "501234567"], ["IE", "123456", "123456"], ["IS", "560882-0419", "560882-0419"], ["GB", "SC123456", "SC123456"],
    ["BG", "123456789", "123456789"], ["CY", "HE 12345", "HE 12345"], ["LU", "B 123456", "B123456"], ["MT", "C 12345", "C 12345"], ["LI", "FL-0002.123.456-7", "FL-0002.123.456-7"], ["NO", "912 345 678", "912345678"]
  ]);
  // A person's id, tax or social security number, or from a country whose form we don't know
  all("registration", [
    ["ES", "12345678Z", ""], ["ES", "X1234567L", ""], ["IT", "RSSMRA80A01H501U", ""], ["PL", "44051401359", ""], ["PL", "1234563218", ""], ["RO", "1800101221144", ""], ["RO", "F40/1234/2020", ""], ["BG", "8001010000", ""], ["PT", "123456789", ""],
    ["PT", "45 1234567", ""], ["US", "123-45-6789", ""], ["US", "12-3456789", ""], ["NL", "123456782", ""], ["DE", "12345678901", ""], ["DE", "none", ""], ["BE", "80010112345", ""], ["DK", "010180-1234", ""], ["FI", "010180-123A", ""],
    ["GB", "QQ123456C", ""], ["HR", "12345678901", ""], ["HU", "8123456789", ""], ["IE", "1234567T", ""], ["IS", "010180-1239", ""], ["LT", "38001011234", ""], ["NO", "01018012345", ""], ["SI", "0101980500123", ""], ["SK", "800101/1234", ""],
    ["CZ", "800101/1234", ""], ["AT", "1234010180", ""], ["CH", "756.1234.5678.97", ""], ["GR", "123456789", ""], ["BR", "123.456.789-09", ""]
  ]);
  all("vat", [
    ["GR", "123456789", "EL123456789"], ["GR", "EL123456789", "EL123456789"], ["GR", "GR 123456789", "EL123456789"], ["CH", "CHE-123.456.789 MWST", "CHE123456789MWST"], ["GB", "XI123456789", "XI123456789"], ["BE", "BE 0123.456.789", "BE0123456789"],
    ["FR", "FR 12 123456789", "FR12123456789"], ["ES", "ESB12345678", "ESB12345678"], ["HU", "12345678-2-41", "HU12345678"], ["HU", "HU12345678-2-41", "HU12345678"], ["HU", "HU12345678", "HU12345678"], ["NO", "912 345 678", "NO912345678MVA"],
    ["NO", "NO 912 345 678 MVA", "NO912345678MVA"], ["PT", "PT501234567", "PT501234567"], ["IE", "IE1234567TH", "IE1234567TH"], ["SK", "SK2012345678", "SK2012345678"], ["CY", "CY10123456X", "CY10123456X"]
  ]);
  all("vat", [
    ["ES", "12345678Z", ""], ["CZ", "CZ8001011234", ""], ["LV", "LV01018012345", ""], ["NL", "DE123456789", ""], ["NL", "123456782", ""], ["PT", "PT123456789", ""], ["PT", "PT212345678", ""], ["PT", "PT451234567", ""], ["IT", "RSSMRA80A01H501U", ""],
    ["BG", "BG8001010000", ""], ["IE", "IE1234567TA", ""], ["SK", "SK1012345678", ""], ["CY", "CY00123456X", ""], ["HU", "18001011234", ""], ["RO", "1800101221144", ""], ["US", "123-45-6789", ""], ["US", "12-3456789", ""], ["US", "US123456789", ""], ["VA", "12345", ""]
  ]);
  assert.deepEqual(n("a.nl", "NL", "42216559", "NL870221140B01"), [], "not asked: not kept");
});

await test("an Italian company: its number without IT, its province in capitals", async () => {
  op.records = [{ id: "r1", type: "CNAME", name: "nieuw.it", content: "fallback.openpolsia.com" }];
  await paid("nieuw.it", { ...ACME, country: "IT", state: "mi", vat_number: "IT 12345678901" });
  const c = op.calls.find((x) => x.path === "/customers")!.body;
  assert.deepEqual([c.vat, c.address.state], ["12345678901", "MI"]);
});

await test("the registry waits for the holder: the founder hears once, the owner only after its days; refused: refunded", async () => {
  const before = refunds.length;
  op.records = [{ id: "r1", type: "CNAME", name: "nieuw.it", content: "fallback.openpolsia.com" }];
  op.register = "REQ";
  await paid("nieuw.it", ACME);
  const told = () => op.emails.filter((m) => /is being registered/.test(m.subject));
  assert.equal(told().length, 1);
  assert.match(told()[0].text, /within 14 days/);
  const id = reg("nieuw.it").id;
  assert.match((await page("/dashboard/c1/domains?done=paid&purchase=" + id)).html, /within 14 days/);
  for (const days of [1, 5, 14]) await followRegistration(env, reg("nieuw.it"), Date.now() + days * DAY);
  assert.deepEqual([reg("nieuw.it").state, told().length, op.emails.some((m) => /stuck/.test(m.subject))], ["registering", 1, false]);
  await followRegistration(env, reg("nieuw.it"), Date.now() + 16 * DAY);
  assert.ok(op.emails.some((m) => /stuck/.test(m.subject)));
  op.domains[0].status = "FAI";
  await followRegistration(env, reg("nieuw.it"), Date.now() + 16 * DAY);
  await followRegistration(env, reg("nieuw.it"), Date.now() + 16 * DAY + QUARTER);
  assert.deepEqual([reg("nieuw.it").state, refunds.length, registers().length], ["refunded", before + 1, 1]);
});

await test("it waits for information first, then the registry has it: the founder hears that once; .nl's founder not", async () => {
  const told = (d: string) => op.emails.filter((m) => m.subject === `${d} is being registered`).length;
  for (const [d, mails] of [["nieuw.se", 1], ["nieuw.nl", 0]] as const) {
    reset();
    op.register = "PEN";
    await paid(d, ACME);
    assert.equal(told(d), 0, "not asked for yet");
    for (const [i, status] of ["PEN", "REQ", "REQ", "PEN", "REQ"].entries()) {
      op.domains[0].status = status;
      await followRegistration(env, reg(d), Date.now() + (i + 1) * QUARTER);
    }
    assert.deepEqual([told(d), reg(d).state, reg(d).cf_status], [mails, "registering", "requested"], d);
  }
});

await test("Openprovider doesn't list it for a moment: no refund, no second order; only two runs in a row", async () => {
  const before = refunds.length;
  for (const status of ["REQ", "PEN"]) {
    reset();
    op.register = status as any;
    await paid("nieuw.se", ACME);
    op.register = "ACT";
    const run = (i: number, hidden: boolean) => {
      op.hidden = hidden ? ["nieuw.se"] : [];
      return followRegistration(env, reg("nieuw.se"), Date.now() + i * QUARTER);
    };
    for (const [i, hidden] of [true, false, true, false].entries()) await run(i + 1, hidden);
    assert.deepEqual([reg("nieuw.se").state, refunds.length, registers().length], ["registering", before, 1], status);
    // Missed once, then registered: nothing left of it (the daily check reads it too)
    await run(5, true);
    op.domains[0].status = "ACT";
    await run(6, false);
    assert.deepEqual([reg("nieuw.se").state, reg("nieuw.se").missing_since, refunds.length, registers().length], ["registered", null, before, 1], status);
  }
});

await test("registered days after the payment: connecting is tried again for a day from then, as the email says", async () => {
  const asked = () => op.calls.filter((c) => c.method === "GET" && /domain_name_pattern=nieuw/.test(c.path)).length;
  op.register = "REQ";
  await paid("nieuw.se", ACME);
  // Asked for five days ago, as its date there says; seen registered now
  const then = new Date(Date.now() - 5 * DAY).toISOString();
  db.exec(`UPDATE domain_registration SET paid_at = '${then}', registering_at = '${then}'`);
  op.domains[0].status = "ACT";
  op.domains[0].created = opStamp(Date.now() - 5 * DAY);
  await followRegistration(env, reg("nieuw.se"));
  const row = reg("nieuw.se");
  assert.deepEqual([row.state, row.registered_at!.slice(0, 10), row.connected_at], ["registered", then.slice(0, 10), null]);
  assert.match(op.emails.find((m) => /is yours/.test(m.subject))!.text, /try again every 15 minutes for a day/);
  const tries = async (at: number) => {
    const n = asked();
    await domainSalesTick(env, at);
    return asked() - n;
  };
  assert.ok((await tries(Date.now() + QUARTER)) > 0, "tried again");
  assert.ok((await tries(Date.now() + DAY - QUARTER)) > 0, "until a day after");
  assert.equal(await tries(Date.now() + DAY + QUARTER), 0, "then not anymore");
});

await test("many slow ones don't hold up the others: the longest unchecked goes first", async () => {
  op.register = "REQ";
  await paid("nieuw.se", ACME);
  const then = new Date(Date.now() - 2 * DAY).toISOString();
  db.exec(`UPDATE domain_registration SET paid_at = '${then}', registering_at = '${then}'`);
  const slow = reg("nieuw.se");
  const cols = Object.keys(slow);
  // (older than the fast one, so without an order they are read first)
  for (let i = 0; i < 45; i++) {
    add(`traag${i}.se`, { status: "REQ" });
    const row: any = { ...slow, id: `dr_${i}`, domain: `traag${i}.se`, payment_intent_id: `pi_slow${i}`, checkout_session_id: null };
    db.prepare(`INSERT INTO domain_registration (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  }
  op.register = "lost";
  await paid("snel.nl");
  const before = refunds.length;
  const looked = () => new Set(op.calls.filter((c) => c.method === "GET" && /domain_name_pattern=(traag|nieuw|snel)/.test(c.path)).map((c) => c.path)).size;
  op.calls = [];
  let runs = 0;
  while (reg("snel.nl").state === "registering" && runs < 10) await domainSalesTick(env, Date.now() + ++runs * QUARTER);
  assert.ok(runs <= 3, `registered in run ${runs}`);
  for (; runs < 3; ) await domainSalesTick(env, Date.now() + ++runs * QUARTER);
  assert.equal(looked(), 47, "each was looked at within three runs");
  // One bought now is looked at in the next run, before all that were
  op.register = "lost";
  await paid("vers.nl");
  await domainSalesTick(env, Date.now() + 4 * QUARTER);
  assert.deepEqual([reg("vers.nl").state, refunds.length], ["registered", before]);
});

await test("our contract for the ending isn't signed: the founder reads it is ours, is refunded; the owner what to do", async () => {
  const before = refunds.length;
  op.register = 309;
  op.says = "You have not signed the latest version of the contract for registering this domain";
  await paid("nieuw.se", ACME);
  assert.deepEqual([reg("nieuw.se").state, refunds.length, registers().length], ["refunded", before + 1, 1]);
  const mail = op.emails.find((m) => /couldn't be registered/.test(m.subject))!;
  assert.match(mail.text, /our own contract for \.se domains isn't signed yet: that is our mistake, nothing is wrong with your details/);
  assert.match(mail.text, /is refunded/);
  assert.ok(!/latest version/.test(mail.text));
  const owner = op.emails.filter((m) => m.to.includes("admin@") && /contract for \.se isn't signed/.test(m.subject));
  assert.equal(owner.length, 1);
  assert.match(owner[0].text, /control panel: Account, Contracts/);
});

await test("the company's numbers are in no email, alert, log or answer of the AI", async () => {
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  let d = "nieuw.ro";
  const none = (where: string) => {
    const at = JSON.stringify([op.emails, lines, reg(d).error, regView(reg(d))]);
    assert.ok(!/42216559|4221 ?6559|J40\/1234|870221140|8702\.21/.test(at), where + ": " + at.match(/.{80}(42216559|4221 ?6559|J40\/1234|870221140|8702\.21).{20}/)?.[0]);
  };
  try {
    for (d of ["nieuw.ro", "nieuw.se", "nieuw.ee", "nieuw.sk"]) for (const [what, register, says] of [
      ["registered", "ACT", ""],
      ["no answer", "dead", ""],
      ["no balance", 310, "Too little for NL870221140B01"],
      ["nameservers", 244, "NL870221140B01: not ready"],
      ["refused", 366, "VAT number NL 8702.21.140.B01 and company number 4221 6559 (42216559, 870221140B01) are invalid"],
      ["contract", 309, "No contract for NL870221140B01"],
      ["asked", "REQ", ""],
      ["waits", "PEN", ""]
    ] as const) {
      reset();
      op.records = [{ id: "r1", type: "CNAME", name: d, content: "fallback.openpolsia.com" }];
      op.register = register;
      // (Openprovider can only repeat what it got)
      op.says = d === "nieuw.ee" ? says.replace(/4221 ?6559/g, "NL870221140B01") : d === "nieuw.ro" ? says : says.replace(/NL ?8702\.?21\.?140\.?B01|870221140B01/g, "42216559");
      await paid(d, ACME);
      assert.ok(JSON.stringify(op.calls.find((c) => c.path === "/customers")!.body).match(/42216559|870221140/), "the registry gets them");
      if (register === 366) assert.ok(op.emails.some((m) => /VAT number \(number\) and company number \(number\)/.test(m.text)), "the owner reads the rest of the reason");
      for (const i of [1, 2, 3]) await followRegistration(env, reg(d), Date.now() + i * DAY);
      if (register === "REQ" && d !== "nieuw.ro") assert.ok(op.emails.some((m) => /is being registered/.test(m.subject)), d);
      none(`${d} ${what}`);
      const ai = [await checkNameForAi(env, { companyId: "c1", name: d, origin: "x" }), await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: d, years: 1, origin: "x", brand: "openpolsia" as any })];
      assert.ok(!/42216559|870221140/.test(JSON.stringify(ai)), what + ": the AI's answer");
      assert.ok(!/42216559|870221140/.test((await page("/dashboard/c1/domains")).html), what + ": the page");
    }
    // Refused before paying: what was typed isn't in the reason
    const no = (await buy("nieuw.ro", { ...ACME, registration_number: "123456782" })) as any;
    assert.ok(!no.ok && !/123456782/.test(no.error + lines.join()));
  } finally {
    console.log = log;
  }
});

await test("the endings without numbers: their holder goes to the registry as before", async () => {
  for (const d of ["nieuw.nl", "nieuw.eu", "nieuw.cz", "nieuw.fr"]) {
    for (const [country, state] of [["nl", "Noord-Holland"], ["it", "mi"]]) {
      reset();
      await paid(d, { ...ACME, country, state });
      const c = op.calls.filter((x) => x.path === "/customers").map((x) => x.body);
      assert.equal(c.length, 1, d);
      assert.deepEqual(c[0].address, { street: "Kerkstraat", number: "12", suffix: "B", zipcode: "1011AA", city: "Amsterdam", country: country.toUpperCase(), state }, d);
      assert.deepEqual(Object.keys(c[0]).sort(), ["address", "company_name", "email", "name", "phone"], d);
      const b = registers()[0].body;
      assert.deepEqual([b.additional_data, b.admin_handle === b.owner_handle], [undefined, true], d);
      assert.deepEqual(Object.keys(JSON.parse(reg(d).contact)).filter((k) => /number/i.test(k)), [], d);
    }
  }
});

await test("the numbers stay out of the saved details; a refused one-button form keeps what was typed", async () => {
  const r = (await buy("nieuw.se", { ...ACME, save: "1" })) as any;
  assert.ok(r.ok, JSON.stringify(r));
  const saved = q(`SELECT * FROM company_identity WHERE company_id = 'c1'`);
  assert.equal(saved.length, 1);
  assert.ok(!/42216559|870221140/.test(JSON.stringify(saved)));
  db.exec("DELETE FROM domain_registration");
  assert.match((await page("/dashboard/c1/domains?buy=nieuw.se")).html, /name="use_saved" value="1"[\s\S]*name="registration_number" required/);
  const no = await page("/api/company/c1/registrations/checkout", { post: { domain: "nieuw.se", years: "1", agree: "1", use_saved: "1", registration_number: '12"3' } });
  assert.equal(no.status, 400);
  assert.ok(/name="registration_number"[^>]*value="12&quot;3"/.test(no.html));
  const ok = await page("/api/company/c1/registrations/checkout", { post: { domain: "nieuw.se", years: "1", agree: "1", use_saved: "1", registration_number: "42216559" } });
  assert.equal(ok.status, 303);
  assert.equal(JSON.parse(reg("nieuw.se").contact).registrationNumber, "42216559");
  db.exec("DELETE FROM company_identity");
});

await test("Cloudflare refuses the zone: nothing asked at Openprovider, the owner hears why at the first try", async () => {
  op.zone = false;
  op.zoneRefused = true;
  await paid();
  assert.deepEqual([reg("nieuw.nl").state, registers().length], ["registering", 0]);
  assert.ok(op.emails.some((m) => /paid, not registered yet/.test(m.subject) && /not a registered domain/.test(m.text)));
});

await test("not registered: the zone this purchase made goes; not an older, used, active or filled one, nor after no answer", async () => {
  for (const [what, o, gone] of [
    ["made and empty", {}, true],
    ["was there before", { zone: true }, false],
    ["active meanwhile", { zoneStatus: "active" }, false],
    ["someone's meanwhile", { owner: "c2" }, false],
    ["with records", { records: [{ id: "mx1", type: "MX", name: "nieuw.nl", content: "mail.example" }] }, false],
    ["no answer: maybe registered", { register: "dead" }, false]
  ] as [string, any, boolean][]) {
    reset();
    op.zone = !!o.zone;
    op.zoneStatus = o.zoneStatus || "pending";
    op.records = o.records;
    op.register = o.register || 310;
    await paid();
    if (o.owner) db.exec(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('nieuw.nl', '${o.owner}', 'registrar', 'z1', 'dns-move', '2026-01-01')`);
    await refundPurchase(env, reg("nieuw.nl"), "no");
    assert.equal(op.calls.some((c) => c.method === "UNZONE"), gone, what);
  }
});

await test("another company's old DNS on the name goes once it is registered, never when that fails", async () => {
  const theirs = () => {
    db.exec(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('nieuw.nl', 'c2', 'registrar', 'z1', 'dns-move', '2026-01-01')`);
    op.records = [{ id: "mx1", type: "MX", name: "nieuw.nl", content: "mail.other.example" }];
  };
  for (const [register, stays] of [["REQ", true], ["ACT", false], [366, true], [310, true], ["dead", true]] as const) {
    reset();
    theirs();
    op.register = register;
    await paid();
    assert.equal(q(`SELECT * FROM owned_zone WHERE zone = 'nieuw.nl' AND company_id = 'c2'`).length, stays ? 1 : 0, String(register));
    assert.equal(op.calls.some((c) => c.method === "UNRECORD" || c.method === "UNZONE"), !stays, String(register));
    if (register === "REQ") {
      op.domains[0].status = "ACT";
      await followRegistration(env, reg("nieuw.nl"), Date.now() + 3600_000);
      assert.equal(reg("nieuw.nl").state, "registered");
      assert.equal(q(`SELECT * FROM owned_zone WHERE zone = 'nieuw.nl' AND company_id = 'c2'`).length, 0, "registered later");
    }
  }
});

await test("a name whose zone an admin gave another company: refused before paying", async () => {
  db.exec(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('nieuw.nl', 'c2', 'registrar', 'z1', 'admin', '2026-01-01')`);
  assert.match(((await buy()) as any).error, /another company here runs its DNS/);
});

await test("it stays pending: the owner hears after a day; waits for information: at once", async () => {
  op.register = "REQ";
  await paid();
  await followRegistration(env, reg("nieuw.nl"), Date.now() + 3600_000);
  assert.ok(!op.emails.some((m) => /stuck/.test(m.subject)));
  await followRegistration(env, reg("nieuw.nl"), Date.now() + 25 * 3600_000);
  assert.ok(op.emails.some((m) => /stuck/.test(m.subject)));
  reset();
  op.register = "PEN";
  await paid();
  assert.ok(op.emails.some((m) => /Openprovider needs an action/.test(m.subject)));
  assert.equal(reg("nieuw.nl").state, "registering");
});

await test("taken by Openprovider, then refused by the registry: refunded once, never asked again", async () => {
  const before = refunds.length;
  op.register = "REQ";
  await paid();
  assert.equal(reg("nieuw.nl").cf_status, "requested");
  op.domains[0].status = "FAI";
  op.register = "ACT";
  for (let i = 1; i < 4; i++) if (reg("nieuw.nl").state === "registering") await followRegistration(env, reg("nieuw.nl"), Date.now() + i * 3600_000);
  assert.deepEqual([reg("nieuw.nl").state, registers().length, refunds.length], ["refunded", 1, before + 1]);
});

await test("Stripe's page names the right registrar", () => {
  const text = (domain: string) => (checkoutParams({} as any, { customer: "c", cents: 1, name: "n", description: "d", metadata: { domain }, successUrl: "s", cancelUrl: "c", brand: "openpolsia" } as any) as any).custom_text.submit.message;
  assert.match(text("nieuw.nl"), /Registered at Openprovider/);
  assert.match(text("new.com"), /Registered at Cloudflare/);
});

await test("street and number in parts", async () => {
  const s = (v: string) => Object.values(streetParts(v) || {}).join("|");
  assert.deepEqual(["Kerkstraat 12", "Kerkstraat 12-B", "Kerkstraat 12 bis", "Plein 1944 5", "1e Dwarsstraat 7a", "12 Main Street", "Kerkstraat"].map(s), ["Kerkstraat|12|", "Kerkstraat|12|B", "Kerkstraat|12|bis", "Plein 1944|5|", "1e Dwarsstraat|7|a", "Main Street|12|", ""]);
  for (const [v, want] of [
    ["Plein 40-45 12", "Plein 40-45|12|"],
    ["Laan 1940-1945 5", "Laan 1940-1945|5|"],
    ["Rua X 12, Apt 4", "Rua X|12|Apt 4"],
    ["Kerkstraat 12, 2e verdieping", "Kerkstraat|12|2e verdieping"],
    ["Hauptstr. 5, 2. OG", "Hauptstr.|5|2 OG"],
    ["Straße des 17. Juni 135", "Straße des 17. Juni|135|"],
    ["Rue du 4 Septembre 10", "Rue du 4 Septembre|10|"],
    ["Avenue du 8 Mai 1945 12", "Avenue du 8 Mai 1945|12|"],
    ["5th Avenue 12", "5th Avenue|12|"],
    ["Kerkstraat 12A", "Kerkstraat|12|A"],
    ["Kerkstraat 12-3", "Kerkstraat|12|3"],
    ["Kerkstraat 12 hs", "Kerkstraat|12|hs"],
    ["18 Septemberplein 12", "18 Septemberplein|12|"],
    ["5 Meiplein 3", "5 Meiplein|3|"],
    ["12 bis rue de la Paix", "rue de la Paix|12|bis"],
    ["12bis rue de la Paix", "rue de la Paix|12|bis"],
    ["3 allée du 8 mai 1945", "allée du 8 mai 1945|3|"],
    ["Kerkstraat 12 - 14", "Kerkstraat|12|14"],
    ["Kerkstraat 12 t/m 14", "Kerkstraat|12|14"],
    ["Prinsengracht 12 A 3", "Prinsengracht|12|A 3"],
    ["Rue de la Loi 16 boîte 3", "Rue de la Loi|16|boîte 3"],
    ["Meir 12 bus 101", "Meir|12|bus 101"],
    ["Louizalaan 331-333 bus 4", "Louizalaan|331|333 bus 4"],
    ["Wiener Straße 12 Stiege 2 Tür 15", "Wiener Straße|12|Stiege 2 Tür 15"],
    ["Mariahilfer Straße 12/3/4", "Mariahilfer Straße|12|3/4"],
    ["Mariahilfer Straße 12 / 3 / 4", "Mariahilfer Straße|12|3/4"],
    ["Josefstädter Straße 1-3/2/10", "Josefstädter Straße|1|3/2/10"],
    ["Wiener Straße 12/Top 5", "Wiener Straße|12|Top 5"],
    ["Plein 1940-1945 12", "Plein 1940-1945|12|"],
    ["Hauptstr. 5 a", "Hauptstr.|5|a"],
    ["Q7, 24", "Q7|24|"],
    ["Appartement 4 12 rue Foch", ""],
    ["Bât. B 12 rue Foch", ""],
    ["Flat 2, 10 Downing Street", ""],
    ["12 Main Street 5", ""],
    ["Kerkstraat 12 behind the old church on the left", ""]
  ]) assert.equal(s(v), want, v);
  assert.equal(holderProblem({ street: "Kerkstraat 12", countryCode: "nl", name: "Ada Lovelace" } as any, "nieuw.nl"), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
