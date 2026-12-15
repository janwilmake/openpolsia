// Checks for the sub-processor list and the company switch "This company
// holds customer data" (src/platform/subprocessors.ts, customer-data.ts,
// migration 0154): node scripts/check.mjs subprocessors.
// Covered: the list itself (ids, rows); every processor on /security, or
// waiting for its 30 days' notice (listedFrom null), and the page today
// exactly as on 13 December; every requireDpa names a listed processor,
// and every processor the switch claims to turn off is checked somewhere;
// requireDpa refuses with the switch on and no DPA, and only then; the
// sign-in link that still goes out with app email off; the AI models'
// makers; before migration 0154 (off, can't be turned on); the switch
// (owner and admins only, on the page and through updateCompany, in the
// activity); the attestation: a connection refused on that company until
// its person ticks the sentence on the link (theirs only, in the team,
// signed in), other companies untouched, 180 days, again after the switch
// is turned on anew; the Allow page's boxes; who confirmed, for admins.
// The real worker (src/worker.ts) with D1 on Node's SQLite and a fake
// company DO.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { SUBPROCESSORS, dpaRefusal, dpaRefuses, forgetSwitch, holdsCustomerData, requireDpa, subprocessor, subprocessorRows, switchedOff, type SubprocessorId } from "../src/platform/subprocessors";
import { ATTEST_DAYS, attestText, attestValid, attestationMissing, recordAttestation, setCustomerData } from "../src/platform/customer-data";
import { renderPricePage } from "../src/platform/pages/price-pages";
import { signInLinkMail } from "../src/capabilities/email/app-mail";
import { aiDpaCheck, aiProcessor } from "../src/capabilities/hosting/app-ai";
import { sendCompanyEmail } from "../src/capabilities/email/mail";
import { handleAppPlacesApi } from "../src/capabilities/hosting/app-places-api";
import { appAuthEnv } from "../src/capabilities/hosting/app-auth";
import { FRONTIER_MODELS } from "../src/capabilities/hosting/app-ai-frontier";
import { AD_PROCESSOR } from "../src/capabilities/ads/ads";
import { consentPageHTML } from "../src/mcp/pages/connect-pages";
import { companyInfoTools } from "../src/mcp/tools/company";
import { DEFAULT_BRAND } from "../src/platform/brand";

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
// Every migration before 0154 (it comes below, after the checks of before it)
const MIGRATIONS = join(ROOT, "migrations");
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) if (f < "0154") main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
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

function connect(userId: string, client = "Claude"): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', ?, ?)`).run(grant, userId, client, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  main.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`).run(hash, grant, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return { token, grant };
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

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_min:%'`).run();
  const res = await call(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, data: JSON.parse(r.result.content[0].text) };
}
const form = (cookie: string, body: string) => ({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body });
const jsonPost = (cookie: string, body: unknown) => ({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body) });

// ---------- The list ----------

await test("the list: unique ids, each row's text and region once, Cloudflare the one DPA for now", () => {
  const ids = SUBPROCESSORS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  const firsts = new Map<string, string>();
  for (const s of SUBPROCESSORS) {
    if (!firsts.has(s.row)) {
      firsts.set(s.row, s.id);
      assert.ok(s.uses && s.region, `${s.id}: the first of its row says what for and where`);
    } else assert.ok(!s.uses && !s.region, `${s.id}: its row's text is ${firsts.get(s.row)}'s`);
    assert.ok(s.dpa || s.off || s.stays, `${s.id}: without a DPA, the switch turns it off (off) or says why not (stays)`);
  }
  // The rows of one row stand together (the page joins neighbours)
  const order = SUBPROCESSORS.map((s) => s.row).filter((r, i, a) => r !== a[i - 1]);
  assert.equal(new Set(order).size, order.length, "each row's processors are next to each other");
  assert.deepEqual(SUBPROCESSORS.filter((s) => s.dpa).map((s) => s.id), ["cloudflare"], "flip dpa as DPAs are signed: then change this line");
});

await test("/security: every processor in its table, or waiting for its 30 days' notice; today exactly the rows of 13 December", async () => {
  const html = readFileSync(join(ROOT, "public/security.html"), "utf8");
  assert.ok(html.includes("{{SUBPROCESSORS}}"), "the table's rows come from subprocessors.ts");
  assert.doesNotMatch(html, /<td>(Twilio|Resend|Stripe)<\/td>/, "no row written by hand");
  const page = await renderPricePage("/security", html, env);
  assert.doesNotMatch(page, /\{\{SUBPROCESSORS\}\}/);
  const table = page.slice(page.indexOf('<table class="subs">'), page.indexOf("</table>", page.indexOf('<table class="subs">')));
  for (const s of SUBPROCESSORS) {
    const on = !!s.listedFrom && Date.parse(s.listedFrom) <= Date.now();
    if (on) assert.ok(table.includes(s.name), `${s.id} on /security`);
    else console.log(`     waiting for notice (listedFrom null): ${s.id}`);
  }
  // Changing the published list takes 30 days' notice by email (dpa.html §5): these are the rows of 13 December 2026
  const rows = [...table.matchAll(/<tr><td>([^<]+)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(rows, ["Cloudflare", "Cloudflare Registrar and the registry", "Stripe", "Resend", "Google", "Twilio", "Anthropic, OpenAI, Google", "Google Ads, Meta, Snap, Microsoft Advertising"]);
  // A processor's day comes: its row appears then, and not before
  const later = subprocessorRows(Date.parse("2099-01-01"));
  assert.equal(later, subprocessorRows(), "nothing has a listedFrom in the future now");
});

await test("every requireDpa names a listed processor; every processor the switch turns off is checked somewhere", () => {
  const files = String(require("node:child_process").execSync("git ls-files src", { cwd: ROOT })).split("\n").filter((f) => /\.ts$/.test(f));
  const named = new Set<string>();
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), "utf8");
    for (const m of src.matchAll(/requireDpa\([^()]*?"([a-z-]+)"\)/g)) named.add(m[1]);
    for (const m of src.matchAll(/requireDpa\([^()]*?\? "([a-z-]+)" : "([a-z-]+)"\)/g)) (named.add(m[1]), named.add(m[2]));
  }
  for (const id of Object.values(AD_PROCESSOR)) named.add(id);
  for (const m of [...Object.keys(FRONTIER_MODELS), "@cf/deepgram/nova-3"]) {
    const id = aiProcessor(m);
    if (id) named.add(id);
  }
  for (const id of named) assert.ok(SUBPROCESSORS.some((s) => s.id === id), `requireDpa(…, "${id}") names a processor of the list`);
  for (const s of SUBPROCESSORS) if (s.off && !s.dpa) assert.ok(named.has(s.id), `${s.id}: the company page says the switch turns it off, but nothing checks it`);
});

await test("the AI models' makers; Cloudflare's own models need none", () => {
  assert.equal(aiProcessor("@cf/deepgram/aura-2-en"), "deepgram");
  assert.equal(aiProcessor("@cf/meta/llama-3.1-8b-instruct"), null);
  assert.equal(aiProcessor("@cf/openai/whisper"), null);
});

await test("the sign-in link app email still sends: the helper's text exactly; anything else is app email", () => {
  // As app-runtime.ts sendSignInLink writes it
  const link = "https://shop.example.com/auth/email?t=" + encodeURIComponent("v1.abc_DEF-123.xyz");
  const name = "Shop & Co";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const mail = {
    subject: "Your sign-in link for " + name,
    html: "<p>Click to sign in to " + esc(name) + ":</p><p><a href=\"" + esc(link) + "\">Sign in</a></p><p>The link works once, for 15 minutes. If you didn't ask for it, you can ignore this email.</p>",
    text: "Sign in to " + name + ": " + link + "\n\nThe link works once, for 15 minutes. If you didn't ask for it, you can ignore this email."
  };
  assert.ok(signInLinkMail(mail));
  assert.ok(!signInLinkMail({ ...mail, text: mail.text + "\nOur sale starts Monday!" }));
  assert.ok(!signInLinkMail({ ...mail, html: mail.html + "<p>Sale</p>" }));
  assert.ok(!signInLinkMail({ ...mail, subject: "Your order" }));
  assert.ok(!signInLinkMail({ ...mail, text: mail.text.replace("/auth/email", "/promo") }));
  assert.ok(!signInLinkMail({ ...mail, attachments: [{}] }));
});

// ---------- Before migration 0154 ----------

await test("before migration 0154: the switch reads off everywhere and can't be turned on; calls work as before", async () => {
  forgetSwitch();
  assert.equal(await holdsCustomerData(DB, "c1"), false);
  assert.equal(await requireDpa(DB, "c1", "unipile"), null);
  assert.equal(await attestationMissing(DB, "g", "c1"), null);
  const out = await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  assert.ok("error" in out);
  const owner = connect("u1");
  assert.equal((await tool(owner.token, "whoami", { company: "acme" })).isError, false);
});

main.exec(readFileSync(join(ROOT, "migrations/0154_customer_data.sql"), "utf8"));

// ---------- requireDpa ----------

await test("requireDpa: refuses with the switch on and no DPA, in Jan's words; off, or a DPA: nothing", async () => {
  forgetSwitch();
  assert.equal(dpaRefuses(false, "unipile"), null);
  assert.equal(dpaRefuses(true, "cloudflare"), null);
  assert.equal(dpaRefuses(true, "unipile"), dpaRefusal("unipile"));
  assert.match(dpaRefusal("unipile"), /only uses processors with a DPA; Unipile has none yet\. An admin can change this in the company's settings\./);
  assert.equal(await requireDpa(DB, "c1", "unipile"), null, "off by default");
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  for (const id of ["unipile", "twilio", "deepgram", "anthropic", "openai", "google-ai", "google-apis", "resend", "google-signin", "microsoft-signin", "whatsapp"] as SubprocessorId[]) {
    assert.equal(await requireDpa(DB, "c1", id), dpaRefusal(id), id);
  }
  assert.equal(await requireDpa(DB, "c1", "cloudflare"), null);
  assert.equal(await requireDpa(DB, "c2", "unipile"), null, "another company: its own switch");
  // A DPA signed (dpa: true): through again
  (subprocessor("unipile") as { dpa: boolean }).dpa = true;
  assert.equal(await requireDpa(DB, "c1", "unipile"), null);
  (subprocessor("unipile") as { dpa: boolean }).dpa = false;
  assert.ok(switchedOff().some((t) => /Unipile/.test(t)));
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  assert.equal(await requireDpa(DB, "c1", "unipile"), null);
  // Another worker's copy: within SWITCH_CACHE_MS
  main.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = 'c1'`).run(nowIso);
  assert.equal(await requireDpa(DB, "c1", "unipile"), null, "kept a moment");
  forgetSwitch("c1");
  assert.ok(await requireDpa(DB, "c1", "unipile"));
  main.prepare(`UPDATE "company" SET customer_data_at = NULL WHERE id = 'c1'`).run();
  forgetSwitch();
});

await test("at the call sites: app AI by the model's maker (Cloudflare's own models go on), company email, Places, app sign-in", async () => {
  await setCustomerData(DB, "c2", true, { kind: "user", userId: "u1" });
  const anthropic = Object.keys(FRONTIER_MODELS).find((m) => FRONTIER_MODELS[m].provider === "anthropic")!;
  await assert.rejects(aiDpaCheck({ db: DB }, "c2", anthropic), /Anthropic has none yet/);
  await assert.rejects(aiDpaCheck({ db: DB }, "c2", "@cf/deepgram/aura-2-en"), /Deepgram has none yet/);
  await aiDpaCheck({ db: DB }, "c2", "@cf/meta/llama-3.1-8b-instruct");
  await aiDpaCheck({ db: DB }, "c1", anthropic);
  const sent = await sendCompanyEmail({ sql: null, resendApiKey: "re_x", companySlug: "beta", companyName: "Beta", db: DB, companyId: "c2" } as any, { to: "someone@example.com", subject: "Hi", body: "Hello" });
  assert.match((sent as { error: string }).error, /^Not sent: .*Resend has none yet/);
  const places = await handleAppPlacesApi(new Request("https://places.googleapis.com/v1/places:searchText", { method: "POST" }), { companyId: "c2", app: "site", env: "production" }, { key: "k", db: DB, fetch, hold: async () => null, settle: async () => {} });
  assert.equal(places.status, 403);
  assert.match(JSON.stringify(await places.json()), /Google has none yet/);
  const auth = await appAuthEnv(env, "c2", "site", "production");
  assert.ok(auth.AUTH_SECRET && !auth.AUTH_URL, "no Google or Microsoft button: email links only");
  assert.ok((await appAuthEnv(env, "c1", "site", "production")).AUTH_URL, "the other company keeps them");
  await setCustomerData(DB, "c2", false, { kind: "user", userId: "u1" });
});

// ---------- The switch ----------

await test("the switch on the company page: the owner and admins, not a member; in the activity; the card lists what goes off", async () => {
  const member = await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u3"), { on: true }));
  assert.equal(member.status, 404);
  const other = await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u4"), { on: true }));
  assert.equal(other.status, 404);
  const cross = await call(`${ORIGIN}/api/company/c1/customer-data`, { ...jsonPost(await sessionCookie("u2"), { on: true }), headers: { cookie: await sessionCookie("u2"), "sec-fetch-site": "cross-site", "content-type": "application/json" } });
  assert.equal(cross.status, 403);
  const admin = await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u2"), { on: true }));
  assert.equal(admin.status, 200, await admin.clone().text());
  assert.equal(((await admin.json()) as any).on, true);
  assert.ok(doFetches.includes("c1 /phone/changed"), "its apps' phone keys go");
  const audit = q(`SELECT actor_id, action, detail, via FROM company_audit WHERE company_id = 'c1' AND action = 'company.customerData'`);
  assert.deepEqual(audit.at(-1), { actor_id: "u2", action: "company.customerData", detail: "on", via: "page" });
  const page = await (await call(`${ORIGIN}/dashboard/c1`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(page.includes('id="customer-data"') && page.includes("This company holds customer data") && / checked onchange="customerData/.test(page));
  assert.ok(page.includes("Unipile") && page.includes("No AI confirmed yet"));
  const memberPage = await (await call(`${ORIGIN}/dashboard/c1`, { headers: { cookie: await sessionCookie("u3") } })).text();
  assert.ok(!memberPage.includes('id="customer-data"'), "not for a member");
  assert.equal((await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u2"), { on: "yes" }))).status, 400);
});

// ---------- The attestation ----------

const owner = connect("u1");
const admin = connect("u2", "ChatGPT");

await test("a connection is refused on that company, every call, until its person ticks the sentence; other companies work", async () => {
  const before = doCalls.length;
  const r = await tool(owner.token, "whoami", { company: "acme" });
  assert.equal(r.isError, true);
  assert.match(r.data.error, /Acme Care holds customer data/);
  assert.equal(r.data.attestUrl, `${ORIGIN}/attest/c1?grant=${owner.grant}`);
  assert.equal(doCalls.length, before, "nothing reached the company");
  assert.equal((await tool(owner.token, "listFiles", { company: "acme" })).isError, true, "reads too");
  assert.equal((await tool(owner.token, "members", { company: "acme" })).isError, true, "members too");
  assert.equal((await tool(owner.token, "whoami", { company: "beta" })).isError, false, "Beta is untouched");
  assert.equal((await tool(owner.token, "listCompanies")).isError, false, "account tools work");
});

await test("the link: signed in, the connection's own person, in the team; the box must be ticked; then it works, for this connection only", async () => {
  const path = `/attest/c1?grant=${owner.grant}`;
  const out = await call(ORIGIN + path);
  assert.equal(out.status, 302, "signed out: to the sign-in page");
  assert.match(out.headers.get("location") || "", /\/sign-in\?next=/);
  const notMine = await call(ORIGIN + path, { headers: { cookie: await sessionCookie("u2") } });
  assert.equal(notMine.status, 400, "another person's connection");
  const cookie = await sessionCookie("u1");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(attestText("Acme Care").replace(/'/g, "&#39;")) || html.includes(attestText("Acme Care")), "the sentence");
  assert.ok(html.includes('type="checkbox" name="agree"') && html.includes("this is your word"));
  const empty = await call(ORIGIN + path, form(cookie, ""));
  assert.equal(empty.status, 400);
  assert.equal(q(`SELECT COUNT(*) AS n FROM ai_attestation`)[0].n, 0);
  const cross = await call(ORIGIN + path, { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "agree=1" });
  assert.equal(cross.status, 403, "same origin only");
  const ok = await call(ORIGIN + path, form(cookie, "agree=1"));
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Confirmed/);
  const row = q(`SELECT company_id, grant_id, user_id, client_name, text, via FROM ai_attestation`)[0];
  assert.deepEqual(row, { company_id: "c1", grant_id: owner.grant, user_id: "u1", client_name: "Claude", text: attestText("Acme Care"), via: "link" });
  assert.ok(q(`SELECT 1 FROM company_audit WHERE company_id = 'c1' AND action = 'ai.attest' AND actor_id = 'u1'`).length);
  assert.equal((await tool(owner.token, "whoami", { company: "acme" })).isError, false);
  assert.equal((await tool(admin.token, "whoami", { company: "acme" })).isError, true, "the admin's own connection still asks");
  // Not in the team
  const stranger = connect("u4");
  assert.equal((await call(`${ORIGIN}/attest/c1?grant=${stranger.grant}`, { headers: { cookie: await sessionCookie("u4") } })).status, 400);
});

await test("admins see who confirmed, and when; a member doesn't", async () => {
  const m = await tool(owner.token, "members", { company: "acme" });
  assert.equal(m.isError, false, JSON.stringify(m.data));
  assert.deepEqual(m.data.customerData.aiConfirmed.map((a: any) => [a.email, a.app]), [["owner@example.com", "Claude"]]);
  const page = await (await call(`${ORIGIN}/dashboard/c1`, { headers: { cookie: await sessionCookie("u2") } })).text();
  assert.ok(page.includes("owner@example.com") && page.includes("Claude"));
});

await test("180 days, then asked again; turned off and on again: earlier ticks don't count", async () => {
  const now = Date.now();
  const since = new Date(now - 10 * 86400_000).toISOString();
  assert.ok(attestValid(new Date(now - 5 * 86400_000).toISOString(), since, now));
  assert.ok(!attestValid(new Date(now - 11 * 86400_000).toISOString(), since, now), "before the switch went on");
  assert.ok(!attestValid(new Date(now - (ATTEST_DAYS + 1) * 86400_000).toISOString(), null, now), "too old");
  assert.equal(await attestationMissing(DB, owner.grant, "c1"), null);
  assert.ok(await attestationMissing(DB, owner.grant, "c1", now + (ATTEST_DAYS + 1) * 86400_000), "181 days later");
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  assert.equal((await tool(admin.token, "whoami", { company: "acme" })).isError, false, "off: everyone works");
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" }, now + 1000);
  assert.ok(await attestationMissing(DB, owner.grant, "c1", now + 2000), "on again: ask again");
  await recordAttestation(DB, { companyId: "c1", grantId: owner.grant, userId: "u1", clientName: "Claude", text: attestText("Acme Care"), via: "link" }, now + 3000);
  assert.equal(await attestationMissing(DB, owner.grant, "c1", now + 4000), null);
});

await test("updateCompany customerData: the owner's or an admin's AI, alone; a member's refused; the answer gives this connection's link", async () => {
  main.prepare(`UPDATE "company" SET customer_data_at = NULL WHERE id = 'c1'`).run();
  forgetSwitch();
  let changed = 0;
  const t = (role: string, userId: string) =>
    (companyInfoTools({ db: DB, env, companyId: "c1", sql: { exec: () => [] }, apps: { phoneChanged: () => void changed++ }, mcp: { origin: ORIGIN, grantId: "g9", role, userId } } as any).updateCompany as any).execute;
  assert.match((await t("member", "u3")({ customerData: true })).error, /owner and admins/);
  assert.match((await t("admin", "u2")({ customerData: true, name: "X" })).error, /alone/);
  const on = await t("admin", "u2")({ customerData: true });
  assert.equal(on.customerData, true);
  assert.equal(on.attestUrl, `${ORIGIN}/attest/c1?grant=g9`);
  assert.ok(Array.isArray(on.off) && on.off.length > 3);
  assert.equal(changed, 1, "its apps' phone keys go");
  assert.ok(await requireDpa(DB, "c1", "twilio"));
  assert.deepEqual(q(`SELECT actor_id, detail, via FROM company_audit WHERE action = 'company.customerData' ORDER BY id DESC LIMIT 1`)[0], { actor_id: "u2", detail: "on", via: "mcp" });
  assert.equal((await t("owner", "u1")({ customerData: false })).customerData, false);
  assert.equal(await requireDpa(DB, "c1", "twilio"), null);
});

await test("the Allow page: one box per company of theirs that holds customer data, the sentence and that it is their word", () => {
  const html = consentPageHTML(
    { clientName: "Claude", redirectHost: "claude.ai", hidden: {}, attest: [{ id: "c1", text: attestText("Acme Care") }], attestNote: "We can't check which plan your AI account is on: this is your word." },
    DEFAULT_BRAND
  );
  assert.ok(html.includes('type="checkbox" name="attest" value="c1"'));
  assert.ok(html.includes("covered by a data processing agreement with Acme Care"));
  assert.ok(html.includes("this is your word"));
  const none = consentPageHTML({ clientName: "Claude", redirectHost: "claude.ai", hidden: {} }, DEFAULT_BRAND);
  assert.ok(!none.includes('name="attest"'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
