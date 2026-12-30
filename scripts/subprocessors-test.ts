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
// is turned on anew; who confirmed, for admins.
// The review of #654: account tools naming such a company (move, delete,
// activate, switch, restore), daily ideas and startIdea,
// inbound forwarding, the phone key, the sign-in link checked against the
// app's own secret and hosts, and reads that fail (never a guess).
// The real worker (src/worker.ts) with D1 on Node's SQLite and a fake
// company DO.
import { PHONE_AI_TERMS } from "../src/platform/phone-ai-terms";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { PROCESSORS, dpaRefusal, dpaRefuses, forgetSwitch, holdsCustomerData, requireDpa, subprocessor, type SubprocessorId } from "../src/platform/subprocessors";
import { CONTROLLERS_HEADING, SUBPROCESSORS, subprocessorRows, switchedOff } from "../src/platform/subprocessor-list";
import { RESEND_WAITS, dpaWaits, forgetDpaWaits, requireResend } from "../src/platform/dpa-waits";
import { FORWARDS_PAUSED } from "../src/capabilities/email/mail-routes";
import { ATTEST_DAYS, CUSTOMER_DATA_HINT, FORWARD_RULES_WAIT_OFF, FORWARD_WAITS_OFF, PHONE_KEY_NOT_REPLACED, attestAnswer, attestText, attestValid, attestationMissing, recordAttestation, setCustomerData } from "../src/platform/customer-data";
import { SwitchUnreadable, requireDpaStrict } from "../src/platform/subprocessors";
import { forgetTrouble } from "../src/platform/db-retry";
import { forwardInbound } from "../src/capabilities/email/inbound-mail";
import { phoneOffForCustomerData } from "../src/capabilities/phone/phone";
import { renderPricePage } from "../src/platform/pages/price-pages";
import { signInLinkMail } from "../src/capabilities/email/app-mail";
import { aiDpaCheck, aiProcessor } from "../src/capabilities/hosting/app-ai";
import { sendCompanyEmail } from "../src/capabilities/email/mail";
import { handleAppPlacesApi } from "../src/capabilities/hosting/app-places-api";
import { appAuthEnv } from "../src/capabilities/hosting/app-auth";
import { AD_PROCESSOR } from "../src/capabilities/ads/ads";
import { tiktokAds } from "../src/capabilities/ads/ads-tiktok";
import { consentPageHTML } from "../src/mcp/pages/connect-pages";
import { companyInfoTools } from "../src/mcp/tools/company";
import { DEFAULT_BRAND } from "../src/platform/brand";
import { PHONE_KEY_NAME } from "../src/capabilities/phone/phone-keys";
import { seal } from "../src/platform/secrets";
import { fakeCompany } from "./app-fakes";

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
/** As while these have no DPA with us (the switch then stops them), or one */
const withoutDpa = <T>(ids: SubprocessorId[], fn: () => Promise<T>) => withDpa(ids, fn, false);
async function withDpa<T>(ids: SubprocessorId[], fn: () => Promise<T>, dpa = true): Promise<T> {
  const was = ids.map((id) => PROCESSORS[id].dpa);
  for (const id of ids) PROCESSORS[id].dpa = dpa;
  try {
    return await fn();
  } finally {
    ids.forEach((id, i) => (PROCESSORS[id].dpa = was[i]));
  }
}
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

await test("the list: unique ids, each row's text and region once, the DPAs: Cloudflare, the AI makers behind its AI Gateway, Resend, Twilio and OpenAI for calls", () => {
  const ids = SUBPROCESSORS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), Object.keys(PROCESSORS).sort(), "subprocessor-list.ts has a row for each of subprocessors.ts, and only those");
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
  // Anthropic, OpenAI and Google's models: reached through Cloudflare AI Gateway (Unified Billing), Cloudflare's sub-processors (Jan, 15 Dec 2026)
  assert.deepEqual(SUBPROCESSORS.filter((s) => s.dpa).map((s) => s.id), ["cloudflare", "anthropic", "openai", "google-ai", "resend", "openai-voice"], "flip dpa as DPAs are signed: then change this line");
});

await test("/security: every processor in its table, or waiting for its 30 days' notice; on 20 December 2026 exactly the rows of 13 December and Openprovider", async () => {
  const html = readFileSync(join(ROOT, "public/security.html"), "utf8");
  assert.ok(html.includes("{{SUBPROCESSORS}}"), "the table's rows come from subprocessors.ts");
  assert.doesNotMatch(html, /<td>(Twilio|Resend|Stripe)<\/td>/, "no row written by hand");
  // A fixed day: five rows come on the page by themselves on 16 January 2027
  const day = Date.parse("2026-12-20T12:00:00Z");
  const page = await renderPricePage("/security", html, env, day);
  assert.doesNotMatch(page, /\{\{SUBPROCESSORS\}\}/);
  const table = page.slice(page.indexOf('<table class="subs">'), page.indexOf("</table>", page.indexOf('<table class="subs">')));
  for (const s of SUBPROCESSORS) {
    const on = !!s.listedFrom && Date.parse(s.listedFrom) <= day;
    if (on) assert.ok(table.includes(s.name), `${s.id} on /security`);
    else console.log(`     not on the page yet (${s.listedFrom ?? "no notice sent"}): ${s.id}`);
  }
  // Changing the published list takes 30 days' notice by email (dpa.html §5): these are the rows of 13 December 2026
  // and Openprovider, a separate controller (from 20 December 2026, with the release),
  // the separate controllers (Jan, 15 Dec 2026) apart under their own heading, after the sub-processors
  const rows = [...table.matchAll(/<tr><td>([^<]+)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(rows, ["Cloudflare", "Anthropic, OpenAI, Google", "Stripe", "Resend", "Twilio", "Cloudflare Registrar and the registry", "Openprovider and the registry", "Google", "Google Ads, Meta, Snap, Microsoft Advertising"]);
  const heading = table.indexOf(`<tr><th colspan="3">${CONTROLLERS_HEADING}</th></tr>`);
  assert.ok(heading > table.indexOf("<td>Twilio") && heading < table.indexOf("Cloudflare Registrar"), "the controllers apart, under their heading");
  for (const s of SUBPROCESSORS) if (s.controller && table.includes(`<td>${s.name}`)) assert.ok(table.indexOf(`<td>${s.name}`, heading) > heading, `${s.id}: under the controllers' heading`);
  assert.deepEqual(SUBPROCESSORS.filter((s) => s.controller).map((s) => s.id).sort(), ["cloudflare-registrar", "google-ads", "google-apis", "google-signin", "meta-ads", "microsoft-ads", "microsoft-signin", "openprovider", "snap-ads", "tiktok-ads"]);
  assert.ok(!SUBPROCESSORS.some((s) => /deepgram/i.test(s.id + s.name)), "Deepgram: Cloudflare-hosted on Workers AI, under Cloudflare's DPA");
  assert.match(table, /Workers AI[^<]*Deepgram/, "Cloudflare's row says it hosts Deepgram's models");
  assert.match(table, /Separate controllers/);
  // A processor's day comes: its row appears then, and not before. These are
  // the ones the email of 16 December 2026 announced, 30 days ahead
  // (notice move-subprocessors-2027-01): from 16 January 2027
  const VOICE = "OpenAI (AI on the phone)";
  const VOICE_DAY = PHONE_AI_TERMS.effectiveAt.slice(0, 10);
  // Microsoft's sign-in, a separate controller: on where its secrets are set, so listed without waiting for that day (Jan, 30 Dec 2026)
  const MICROSOFT_DAY = "2026-12-30";
  const at = (iso: string) => [...subprocessorRows(Date.parse(iso)).matchAll(/<tr><td>([^<]+)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(SUBPROCESSORS.filter((s) => s.listedFrom && Date.parse(s.listedFrom) > Date.parse("2026-12-15")).map((s) => [s.id, s.listedFrom]), [["whatsapp", "2027-01-16"], ["openai-voice", VOICE_DAY], ["openprovider", "2026-12-20"], ["microsoft-signin", MICROSOFT_DAY], ...["google-apis", "tiktok-ads"].map((id) => [id, "2027-01-16"])]);
  assert.ok(!at("2099-01-01").some((r) => /Claude/.test(r)), "our own Claude isn't a sub-processor (Jan, 20 Dec 2026)");
  const today = rows.filter((r) => !r.startsWith("W (") && !r.startsWith("Wilmake"));
  const firstController = today.indexOf("Cloudflare Registrar and the registry");
  // Openprovider, the second registrar: a separate controller next to the first (dpa.html §5)
  assert.deepEqual(at("2026-12-19T23:59:59Z"), today.filter((r) => !r.startsWith("Openprovider")));
  // AI on the phone: no 30 days' notice, only for companies that turned it on (dpa.html §5); from the terms with it
  assert.deepEqual(at(new Date(Date.parse(VOICE_DAY) - 1000).toISOString()), today, "the list doesn't change before the day");
  const voice = [...today.slice(0, firstController), VOICE, ...today.slice(firstController)];
  assert.deepEqual(at("2027-01-15T23:59:59Z"), [...voice, "Microsoft"]);
  assert.match(subprocessorRows(Date.parse(VOICE_DAY)), /Only after your yes, for AI on the phone:.*<td>Ireland \(our contract is with OpenAI Ireland Ltd\.\); also processed in the US<\/td>/);
  const later = [...today.slice(0, firstController), "Meta (WhatsApp)", VOICE, ...today.slice(firstController), "Microsoft", "Google", "TikTok"];
  assert.deepEqual(at("2027-01-16T00:00:00Z"), later);
  assert.deepEqual(at("2099-01-01"), later, "nothing else has a day");
  // Unipile: off since 18 Dec 2026, so on no public list; no DPA yet (requested 15 Dec 2026), and its proxies outside the EU said
  const unipile = SUBPROCESSORS.find((s) => s.id === "unipile")!;
  assert.ok(!unipile.dpa && unipile.listedFrom === null && !unipile.controller && /proxy providers, also outside the EU/.test(unipile.uses!));
});

await test("every requireDpa names a listed processor; every processor the switch turns off is checked somewhere", () => {
  const files = String(require("node:child_process").execSync("git ls-files src", { cwd: ROOT })).split("\n").filter((f) => /\.ts$/.test(f));
  const named = new Set<string>();
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), "utf8");
    for (const m of src.matchAll(/requireDpa(?:Strict)?\([^()]*?"([a-z-]+)"\)/g)) named.add(m[1]);
    for (const m of src.matchAll(/requireDpa\([^()]*?\? "([a-z-]+)" : "([a-z-]+)"\)/g)) (named.add(m[1]), named.add(m[2]));
    // (where a failed read must throw, not refuse: apps.ts phoneKey, app-auth.ts appAuthEnv)
    for (const m of src.matchAll(/subprocessor\("([a-z-]+)"\)\.dpa/g)) named.add(m[1]);
  }
  for (const id of Object.values(AD_PROCESSOR)) named.add(id);
  // app-ai.ts: each gateway model's maker (anthropic, openai, google, any other)
  for (const maker of ["anthropic", "openai", "google", "xai"]) named.add(aiProcessor({ via: "gateway", maker })!);
  for (const id of named) assert.ok(SUBPROCESSORS.some((s) => s.id === id), `requireDpa(…, "${id}") names a processor of the list`);
  for (const s of SUBPROCESSORS) if (s.off && !s.dpa) assert.ok(named.has(s.id), `${s.id}: the company page says the switch turns it off, but nothing checks it`);
});

await test("the AI models' makers; models Cloudflare hosts (its own, Deepgram's) need none; every other maker is one processor", () => {
  for (const maker of ["deepgram", "meta", "openai"]) assert.equal(aiProcessor({ via: "workers-ai", maker }), null, `@cf/${maker}: hosted by Cloudflare`);
  assert.deepEqual(["anthropic", "openai", "google", "xai", "black-forest-labs"].map((maker) => aiProcessor({ via: "gateway", maker })), ["anthropic", "openai", "google-ai", "ai-makers", "ai-makers"]);
  assert.equal(subprocessor("ai-makers").dpa, false);
});

await test("the sign-in link app email still sends: the helper's own email exactly, one of the app's hosts, a token sealed with its secret for this recipient; next becomes \"/\"; nothing else goes", async () => {
  const SECRET_A = "app-auth-secret-of-this-app";
  const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
  // As app-runtime.ts seal and linkFor make it
  const seal = async (data: unknown, secret = SECRET_A) => {
    const body = b64u(new TextEncoder().encode(JSON.stringify(data)));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return body + "." + b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("link|" + body))));
  };
  const opened = (text: string) => JSON.parse(Buffer.from(decodeURIComponent(text.match(/\?t=([^\s]+)/)![1]).split(".")[0], "base64url").toString());
  const to = "visitor@example.com";
  const payload = { email: to, next: "/account/orders?tab=open", jti: b64u(crypto.getRandomValues(new Uint8Array(16))), exp: Date.now() + 15 * 60_000, m: 1 };
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const mailOf = async (o: { host?: string; name?: string; data?: unknown; secret?: string } = {}) => {
    const host = o.host ?? "shop--acme.openpolsia.app";
    const name = o.name ?? host;
    const link = `https://${host}/auth/email?t=` + encodeURIComponent(await seal(o.data ?? payload, o.secret));
    return {
      to,
      subject: "Your sign-in link for " + name,
      html: "<p>Click to sign in to " + esc(name) + ":</p><p><a href=\"" + esc(link) + "\">Sign in</a></p><p>The link works once, for 15 minutes. If you didn't ask for it, you can ignore this email.</p>",
      text: "Sign in to " + name + ": " + link + "\n\nThe link works once, for 15 minutes. If you didn't ask for it, you can ignore this email."
    };
  };
  const check = { secret: SECRET_A, hosts: ["shop--acme.openpolsia.app", "shop.acme-care.example", "www.acme-care.example"] };
  const out = await signInLinkMail(await mailOf(), check);
  assert.ok(out, "a legit link with a deep next goes out");
  const sent = opened(out!.text);
  assert.deepEqual(sent, { ...payload, next: "/" }, "sealed again with next \"/\": nothing of the app's rides along");
  assert.ok(out!.html!.includes(esc(out!.text.match(/https:\/\/\S+/)![0])), "the html has the same new link");
  // The new token opens with the app's secret, as the helper checks it
  const tok = decodeURIComponent(out!.text.match(/\?t=([^\s]+)/)![1]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET_A), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify("HMAC", key, Buffer.from(tok.split(".")[1], "base64url"), new TextEncoder().encode("link|" + tok.split(".")[0])));
  assert.ok(await signInLinkMail(await mailOf({ name: "Acme Care, the shop" }), check), "any name the app gives itself (opts.name)");
  assert.ok(await signInLinkMail(await mailOf({ host: "www.acme-care.example" }), check), "every own hostname of the app");
  assert.equal(await signInLinkMail(await mailOf(), null), null, "no sign-in for this app");
  assert.equal(await signInLinkMail(await mailOf({ host: "x7sk3j9d2-data-in-the-host.evil.example" }), check), null, "another host");
  assert.equal(await signInLinkMail(await mailOf({ name: "x".repeat(101) }), check), null, "a name over 100 characters");
  assert.equal(await signInLinkMail(await mailOf({ secret: "another-secret" }), check), null, "not sealed with its secret");
  assert.equal(await signInLinkMail(await mailOf({ data: { ...payload, email: "other@example.com" } }), check), null, "for another recipient");
  assert.equal(await signInLinkMail(await mailOf({ data: { ...payload, m: 0 } }), check), null, "not an emailed link");
  assert.equal(await signInLinkMail(await mailOf({ data: { ...payload, exp: Date.now() + 86400_000 } }), check), null, "longer than the link's minutes");
  assert.equal(await signInLinkMail(await mailOf({ data: { ...payload, extra: "customer list" } }), check), null, "data in the token");
  const mail = await mailOf();
  assert.equal(await signInLinkMail({ ...mail, text: mail.text + "\nOur sale starts Monday!" }, check), null);
  assert.equal(await signInLinkMail({ ...mail, html: mail.html + "<p>Sale</p>" }, check), null);
  assert.equal(await signInLinkMail({ ...mail, subject: "Your order" }, check), null);
  assert.equal(await signInLinkMail({ ...mail, attachments: [{}] }, check), null);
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
main.exec(`ALTER TABLE "company" ADD COLUMN dpa_waits_at TEXT`); // 0223
main.exec(readFileSync(join(ROOT, "migrations/0204_ideas_email_news.sql"), "utf8"));

// ---------- requireDpa ----------

await test("requireDpa: refuses with the switch on and no DPA, in Jan's words; off, or a DPA: nothing", async () => {
  forgetSwitch();
  assert.equal(dpaRefuses(false, "unipile"), null);
  assert.equal(dpaRefuses(true, "cloudflare"), null);
  assert.equal(dpaRefuses(true, "unipile"), dpaRefusal("unipile"));
  assert.match(dpaRefusal("unipile"), /^This company only uses providers with a data processing agreement \(DPA\) for all they do with its data; Unipile has none\. An admin can change this on the company's page, under Stricter privacy\.$/);
  assert.equal(await requireDpa(DB, "c1", "unipile"), null, "off by default");
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  for (const id of ["unipile", "google-apis", "whatsapp"] as SubprocessorId[]) assert.equal(await requireDpa(DB, "c1", id), dpaRefusal(id), id);
  // Resend: its DPA is part of its terms (Jan, 29 Dec 2026); without it it'd stop again
  assert.equal(await requireDpa(DB, "c1", "resend"), null);
  assert.equal(await withoutDpa(["resend"], () => requireDpa(DB, "c1", "resend")), dpaRefusal("resend"));
  // Twilio: its own use of calls and texts (Jan, 30 Dec 2026)
  assert.equal(await requireDpa(DB, "c1", "twilio"), dpaRefusal("twilio"));
  assert.equal(await requireDpa(DB, "c1", "cloudflare"), null);
  assert.equal(await requireDpa(DB, "c2", "unipile"), null, "another company: its own switch");
  // A DPA signed (dpa: true): through again
  (subprocessor("unipile") as { dpa: boolean }).dpa = true;
  assert.equal(await requireDpa(DB, "c1", "unipile"), null);
  (subprocessor("unipile") as { dpa: boolean }).dpa = false;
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

await test("at the call sites: app AI by the model's maker (Cloudflare's own models and those behind its AI Gateway go on), company email, Places, app sign-in", async () => {
  await setCustomerData(DB, "c2", true, { kind: "user", userId: "u1" });
  const gw = (maker: string) => ({ via: "gateway" as const, maker });
  const anthropic = gw("anthropic");
  // Claude, GPT and Gemini go on: through Cloudflare AI Gateway, Cloudflare's sub-processors (dpa: true)
  for (const m of ["anthropic", "openai", "google"]) await aiDpaCheck({ db: DB }, "c2", gw(m));
  // Any other maker doesn't, and the refusal says which do
  await assert.rejects(aiDpaCheck({ db: DB }, "c2", gw("xai")), /xai has none yet\. Allowed: Cloudflare's models \(@cf\/\.\.\.\) and anthropic\/\.\.\., openai\/\.\.\., google\/\.\.\./);
  // A maker without a DPA would still be refused at this call site
  (subprocessor("anthropic") as { dpa: boolean }).dpa = false;
  try {
    await assert.rejects(aiDpaCheck({ db: DB }, "c2", anthropic), /anthropic has none yet\. Allowed: Cloudflare's models \(@cf\/\.\.\.\) and openai/);
  } finally {
    (subprocessor("anthropic") as { dpa: boolean }).dpa = true;
  }
  // Deepgram's models are Cloudflare-hosted on Workers AI (Cloudflare's DPA): no maker to ask
  for (const maker of ["deepgram", "meta", "black-forest-labs"]) await aiDpaCheck({ db: DB }, "c2", { via: "workers-ai", maker });
  await aiDpaCheck({ db: DB }, "c1", gw("xai"));
  const send = () => sendCompanyEmail({ sql: null, resendApiKey: "re_x", companySlug: "beta", companyName: "Beta", db: DB, companyId: "c2" } as any, { to: "someone@example.com", subject: "Hi", body: "Hello" }).catch((e) => ({ error: String(e) }));
  assert.match(((await withoutDpa(["resend"], send)) as { error: string }).error, /^Not sent: .*Resend has none\./);
  assert.doesNotMatch(String(((await send()) as { error?: string }).error), /DPA|customer data/, "with its DPA: past the switch");
  const places = await handleAppPlacesApi(new Request("https://places.googleapis.com/v1/places:searchText", { method: "POST" }), { companyId: "c2", app: "site", env: "production" }, { key: "k", db: DB, fetch, hold: async () => null, settle: async () => {} });
  assert.equal(places.status, 403);
  assert.match(JSON.stringify(await places.json()), /Google has none\./);
  const auth = await appAuthEnv(env, "c2", "site", "production");
  assert.ok(auth.AUTH_SECRET && auth.AUTH_URL, "the Google and Microsoft buttons stay");
  assert.ok((await appAuthEnv(env, "c1", "site", "production")).AUTH_URL, "and at the other company");
  await setCustomerData(DB, "c2", false, { kind: "user", userId: "u1" });
});

// ---------- The switch ----------

await test("what goes off, a line each: the ad networks together, no sign-in, nothing that nobody can use yet, and every processor without a DPA that people can use", async () => {
  const off = switchedOff();
  assert.ok(off.includes("New ads on Google, Meta, Snapchat and Microsoft"), off.join("\n"));
  assert.ok(!off.some((l) => /^Sign-in/.test(l)), "Google and Microsoft sign-in stay on");
  // Resend has a DPA: no line, and back if it didn't hold. Phone (Twilio) and WhatsApp (Meta) are off
  assert.ok(!off.some((l) => /^Email/.test(l)) && off.some((l) => /^Phone: numbers, calls and texts, so also AI on the phone$/.test(l)) && off.includes("WhatsApp"), off.join("\n"));
  assert.equal((await withoutDpa(["resend"], async () => switchedOff())).filter((l) => /^(Email from the company|Phone: numbers)/.test(l)).length, 2);
  assert.equal(off.filter((l) => /^Apps showing this company's files/.test(l)).length, 1);
  // Not open yet: other AI makers (AI_MAKERS_FROM), Unipile (UNIPILE_CONNECT), TikTok (TIKTOK_ADS_OPEN). When one opens, its line comes back
  assert.ok(!off.some((l) => /makers other than|Unipile|TikTok/.test(l)), off.join("\n"));
  assert.ok(switchedOff({ UNIPILE_CONNECT: "on" }).some((l) => /Unipile/.test(l)));
  assert.ok(tiktokAds.unavailable({} as any), "TikTok's ads aren't open: its row's `open` says the same");
  assert.ok(switchedOff({ TIKTOK_ADS_OPEN: "1" }).some((l) => /^New ads on .*TikTok/.test(l)));
  for (const s of SUBPROCESSORS) if (!s.dpa && s.off && (!s.open || s.open({}, Date.now()))) assert.ok(off.some((l) => l.includes(s.off!)), s.id);
  // The card says what stays on: Google and Microsoft sign-in (above), and payments, true while Stripe has no DPA in the list and no `off`
  assert.ok(SUBPROCESSORS.find((s) => s.id === "stripe")!.stays && /except sign-in with Google or Microsoft in its apps and payments through Stripe/.test(CUSTOMER_DATA_HINT));
});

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
  const page = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(page.includes('id="customer-data"') && page.includes("Only use providers with a data processing agreement") && / checked onchange="customerData/.test(page));
  assert.ok(page.includes("Turned off now:") && page.includes("No AI can work here yet"));
  for (const line of switchedOff(env)) assert.ok(page.includes(`<li>${line}</li>`), line);
  assert.match(page, /<div class="card" id="stricter-privacy"><h2>Stricter privacy<\/h2><section id="customer-data"/);
  assert.ok(!page.includes("This company holds customer data") && !page.includes('id="outside-eu"'), "the new name; not an EU company: no second switch");
  const memberPage = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u3") } })).text();
  assert.ok(!memberPage.includes('id="customer-data"'), "not for a member");
  assert.equal((await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u2"), { on: "yes" }))).status, 400);
});

await test("the switch's old name is only where /mcp's frozen texts, their edits, the DPA and updateCompany's answer have it", () => {
  const left: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const f = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(f);
      else if (/\.(ts|js|html|md|txt)$/.test(e.name) && /[Tt]his company holds customer data|\} holds customer data/.test(readFileSync(join(ROOT, f), "utf8"))) left.push(f);
    }
  };
  for (const dir of ["src", "public", "skills", "research"]) walk(dir);
  // subprocessors.ts: CUSTOMER_DATA_OLD_LABEL; dpa.html: a new version, on the founder's yes
  assert.deepEqual(left.sort(), ["public/dpa.html", "src/platform/subprocessors.ts"]);
});

await test("Forward by rule, on the company page while its forwards wait: the rules listed, the owner's own switch apart; not for an admin", async () => {
  for (const m of ["0165_owner_mail.sql", "0220_forward_waits.sql"]) main.exec(readFileSync(join(MIGRATIONS, m), "utf8"));
  const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
  const at = new Date().toISOString();
  run(`UPDATE "company" SET forward_waits_at = ?, forward_rules_wait_at = ? WHERE id = 'c1'`, at, at);
  run(`INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, created_at) VALUES ('acme.example', 'sales', 'c1', 'forward', 'desk@else.example', ?)`, at);
  const page = async (u: string) => (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie(u) } })).text();
  const post = async (u: string, body: unknown) => (await call(`${ORIGIN}/api/company/c1/owner-mail`, jsonPost(await sessionCookie(u), body))).status;
  try {
    let html = await page("u1");
    assert.match(html, /<input type="checkbox" role="switch" data-rules="[^"]+" data-reload data-company="c1" onchange/);
    assert.match(html, /<span class="hint">sales@acme\.example to desk@else\.example \(not confirmed yet, so not forwarded\)<\/span>/);
    for (const l of [FORWARD_WAITS_OFF, FORWARD_RULES_WAIT_OFF]) assert.ok(html.includes(`<li>${l}</li>`), l);
    assert.ok(!(await page("u2")).includes("<span>Forward by rule"), "the owner's switch");
    assert.equal(await post("u2", { on: true, rules: true }), 404);
    // The rules alone, as listed on the page; changed since: 409 with the new list
    const seen = /data-rules="([^"]+)"/.exec(html)![1].replace(/&quot;/g, '"');
    run(`UPDATE mail_route SET forward_to = 'stranger@else.example' WHERE company_id = 'c1'`);
    const stale = await call(`${ORIGIN}/api/company/c1/owner-mail`, jsonPost(await sessionCookie("u1"), { on: true, rules: true, seen }));
    assert.deepEqual([stale.status, ((await stale.json()) as any).rules[0].to], [409, "stranger@else.example"]);
    assert.ok((await page("u1")).includes(FORWARD_RULES_WAIT_OFF), "still waits");
    run(`UPDATE mail_route SET forward_to = 'desk@else.example' WHERE company_id = 'c1'`);
    assert.equal(await post("u1", { on: true, rules: true, seen }), 200);
    html = await page("u1");
    assert.match(html, /data-rules="[^"]+" data-reload data-company="c1" checked/);
    assert.ok(html.includes(`<li>${FORWARD_WAITS_OFF}</li>`) && !html.includes(FORWARD_RULES_WAIT_OFF));
    // The AI's updateCompany forwardMail: only the owner's mailbox, and it names the rules
    const forwardMail = (on: boolean) => (companyInfoTools({ db: DB, env, companyId: "c1", sql: { exec: () => [] }, mcp: { origin: ORIGIN, grantId: "g9", role: "owner", userId: "u1" } } as any).updateCompany as any).execute({ forwardMail: on });
    const off = await forwardMail(false);
    assert.deepEqual([off.forwardMail, off.forwardRules.on, off.forwardRules.rules[0].to, off.note], [false, true, "desk@else.example", "New emails arrive in listMail."]);
    assert.match(off.forwardRules.note, /still forward/);
    assert.equal(await post("u1", { on: false, rules: true }), 200);
    const on = await forwardMail(true);
    assert.deepEqual([on.forwardMail, on.forwardRules.on, on.forwardRules.note], [true, false, FORWARDS_PAUSED]);
  } finally {
    run(`DELETE FROM mail_route WHERE company_id = 'c1'`);
    run(`UPDATE "company" SET forward_waits_at = NULL, forward_rules_wait_at = NULL, owner_mail_off = NULL WHERE id = 'c1'`);
  }
});

// ---------- The attestation ----------

const owner = connect("u1");
const admin = connect("u2", "ChatGPT");

await test("a connection is refused on that company, every call, until its person ticks the sentence; other companies work", async () => {
  const before = doCalls.length;
  const r = await tool(owner.token, "whoami", { company: "acme" });
  assert.equal(r.isError, true);
  assert.match(r.data.error, /^Nothing was done: Acme Care has "Only use providers with a data processing agreement" on \(on its page, under Stricter privacy\)/);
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
  const page = await (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie("u2") } })).text();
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
  assert.equal(on.switch, 'Stricter privacy: "Only use providers with a data processing agreement" (before: "This company holds customer data")');
  assert.equal(on.customerData, true);
  assert.equal(on.attestUrl, `${ORIGIN}/attest/c1?grant=g9`);
  assert.ok(Array.isArray(on.off) && on.off.length > 3);
  assert.equal(changed, 1, "its apps' phone keys go");
  assert.ok(await requireDpa(DB, "c1", "whatsapp"));
  assert.deepEqual(q(`SELECT actor_id, detail, via FROM company_audit WHERE action = 'company.customerData' ORDER BY id DESC LIMIT 1`)[0], { actor_id: "u2", detail: "on", via: "mcp" });
  assert.equal((await t("owner", "u1")({ customerData: false })).customerData, false);
  assert.equal(await requireDpa(DB, "c1", "whatsapp"), null);
});

// The Allow page's question, and every way to confirm after the sign-in: ai-confirm-test.ts

await test("the Allow page for ChatGPT: no refunds, adding of keys or buying named as something it can do; every other app's page as it was", () => {
  const page = (chatgpt?: boolean) => consentPageHTML({ clientName: "ChatGPT", redirectHost: "chatgpt.com", hidden: {}, account: { email: "kim@example.com", lang: "en", other: "/sign-in" }, chatgpt }, DEFAULT_BRAND);
  const items = (html: string) => [...html.matchAll(/<li>([^<]+)<\/li>/g)].map((m) => m[1]).join("\n");
  assert.doesNotMatch(items(page(true)), /refund|take payments|store keys|files and keys/i);
  assert.match(page(true), /can't charge or refund in your Stripe account itself, add keys, or buy domains, phone numbers or ads/);
  assert.doesNotMatch(page(true), /spending limits/);
  assert.match(items(page()), /Take and refund Stripe payments/);
  assert.match(page(), /spending limits/);
});

// ---------- The review's holes (#654) ----------

const late = connect("u1", "Cursor");

await test("account tools: every company they name (move's from and to, deleteCompany, activateCompany's replace, switchCompany, a company's restore) needs the tick", async () => {
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  const refused = async (name: string, args: Record<string, unknown>) => {
    const r = await tool(late.token, name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.attestUrl, `${ORIGIN}/attest/c1?grant=${late.grant}`, name);
  };
  await refused("move", { kind: "app", name: "site", from: "acme", to: "beta", dryRun: true });
  await refused("move", { kind: "repo", name: "x", from: "beta", to: "acme", dryRun: true });
  await refused("deleteCompany", { company: "acme" });
  await refused("activateCompany", { company: "beta", replace: "acme" });
  await refused("switchCompany", { company: "acme" });
  await refused("restoreFromTrash", { id: "company:c1" });
  const beta = await tool(late.token, "switchCompany", { company: "beta" });
  assert.ok(!beta.data.attestUrl, "Beta needs nothing");
});

await test("daily ideas: a company that holds customer data stays out (its name only), for an unconfirmed connection, and for a confirmed one while Resend has no DPA; startIdea on it is refused", async () => {
  const r = await tool(late.token, "dailyIdeas", { founderAsks: true });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.deepEqual(r.data.leftOut, ["Acme Care"]);
  assert.match(r.data.leftOutWhy, /until the founder confirms this AI account/);
  const rest = JSON.stringify({ ...r.data, leftOut: undefined });
  assert.ok(!rest.includes("Acme Care") && !rest.includes('"c1"'), "nothing else of it");
  assert.ok(rest.includes("Beta"));
  // Confirmed: in. Without a DPA with Resend, which sends the ideas email: still out
  await recordAttestation(DB, { companyId: "c1", grantId: late.grant, userId: "u1", clientName: "Cursor", text: attestText("Acme Care"), via: "link" });
  const again = await tool(late.token, "dailyIdeas", { founderAsks: true });
  assert.ok(!again.data.leftOut && JSON.stringify(again.data).includes("Acme Care"), JSON.stringify(again.data).slice(0, 300));
  const noDpa = await withoutDpa(["resend"], () => tool(late.token, "dailyIdeas", { founderAsks: true }));
  assert.deepEqual(noDpa.data.leftOut, ["Acme Care"]);
  assert.match(noDpa.data.leftOutWhy, /its owner allows email/);
  main.prepare(`DELETE FROM ai_attestation WHERE grant_id = ?`).run(late.grant);
  main.prepare(
    `INSERT INTO idea (id, user_id, company_id, email_id, code, token_hash, lang, kind, title, pitch, prompt, sent_at) VALUES ('i1', 'u1', 'c1', 'e1', 'K7F2', 'h1', 'en', 'fix', 'T', 'P', 'Brief', ?)`
  ).run(nowIso);
  const start = await tool(late.token, "startIdea", { code: "K7F2" });
  assert.equal(start.isError, true);
  assert.equal(start.data.attestUrl, `${ORIGIN}/attest/c1?grant=${late.grant}`);
  assert.ok(!JSON.stringify(start.data).includes("Brief"));
});

await test("inbound mail forwarding, while Resend has no DPA: not out again through it; it stays in the inbox", async () => {
  const fw = await withoutDpa(["resend"], () => forwardInbound(env, { id: "c1", slug: "acme" }, { from: "Ann <ann@example.com>", fromHeaders: ["Ann <ann@example.com>"], envelopeFrom: "ann@example.com", to: "acme@openpolsia.app", subject: "Hi", text: "Hello", headers: { get: () => null } } as any, "owner@example.com", "re_1"));
  assert.deepEqual(fw, { forwarded: false, why: "no DPA" });
});

await test("the phone: turning the switch on replaces the apps' key while Twilio has no DPA (none here: nothing to do)", async () => {
  assert.deepEqual(await phoneOffForCustomerData(env, "c1"), { rotated: false });
});

await test("the phone: with the switch on, a company's apps get no key; only with Twilio's DPA (dpa: true) they would, and nothing is replaced there", async () => {
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = DB as any;
    main.prepare(`INSERT INTO phone_account (company_id, user_id, account_sid, key_sid, key_secret_sealed, status, created_at, updated_at) VALUES ('c1', 'u1', 'AC00000000000000000000000000000001', 'SK1', ?, 'active', ?, ?)`).run(await seal(c.workerEnv.BETTER_AUTH_SECRET as string, "c1", PHONE_KEY_NAME, "key-secret"), nowIso, nowIso);
    assert.equal(await holdsCustomerData(DB, "c1"), true);
    assert.equal(await c.apps.phoneKey(), null);
    c.apps.phoneChanged();
    assert.equal((await withDpa(["twilio"], () => c.apps.phoneKey()))?.keySecret, "key-secret");
    // (a rotation would call Twilio: no network here)
    assert.deepEqual(await withDpa(["twilio"], () => phoneOffForCustomerData(env, "c1")), { rotated: false });
  } finally {
    main.prepare(`DELETE FROM phone_account WHERE company_id = 'c1'`).run();
    c.cleanup();
  }
});

await test("a switch or a tick that can't be read: never a guess; refused with 'try again', not the attestation", async () => {
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 DB is overloaded. Requests queued for too long."); } }) }) } as unknown as D1Database;
  forgetSwitch();
  forgetTrouble();
  await assert.rejects(holdsCustomerData(broken, "c9"), SwitchUnreadable);
  forgetTrouble();
  assert.match((await requireDpa(broken, "c9", "unipile"))!, /couldn't be read just now\. Try again/);
  forgetTrouble();
  const missing = await attestationMissing(broken, "g", "c9");
  assert.deepEqual(missing, { unreadable: true });
  const a = attestAnswer(ORIGIN, { id: "c9", name: "X" }, "g", missing!);
  assert.ok(!a.attestUrl && /Try again/.test(a.error));
  forgetTrouble();
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
});

// ---------- The re-review (#654) ----------

await test("an invite from such a company goes out without the inviter's own words while Resend has no DPA, with them now", async () => {
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  const mails: any[] = [];
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "https://api.resend.com/emails") return (mails.push(JSON.parse(String(init?.body))), Response.json({ id: "em_1" }));
    throw new Error("no network in checks: " + url);
  }) as typeof fetch;
  try {
    await recordAttestation(DB, { companyId: "c1", grantId: owner.grant, userId: "u1", clientName: "Claude", text: attestText("Acme Care"), via: "link" });
    const invite = (email: string) => tool(owner.token, "members", { company: "acme", action: "invite", email, role: "member", why: "Patient Jansen's follow-up needs you" });
    const r = await withoutDpa(["resend"], () => invite("newhire@example.com"));
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(mails.length, 1);
    assert.ok(!JSON.stringify(mails[0]).includes("Jansen"), "the why stays out of the email");
    await invite("second@example.com");
    assert.ok(mails.length === 2 && JSON.stringify(mails[1]).includes("Jansen"), "with a DPA: in it");
  } finally {
    globalThis.fetch = before;
  }
});

await test("a switch that can't be read: work that is tried again is tried again (forwards throw, requireDpaStrict throws), never ended as refused", async () => {
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 DB is overloaded. Requests queued for too long."); } }) }) } as unknown as D1Database;
  forgetSwitch();
  forgetTrouble();
  await assert.rejects(requireDpaStrict(broken, "c9", "unipile"), SwitchUnreadable);
  forgetTrouble();
  await assert.rejects(
    withoutDpa(["resend"], () => forwardInbound({ ...env, DB: broken }, { id: "c9", slug: "x" }, { from: "Ann <ann@example.com>", fromHeaders: [], envelopeFrom: "ann@example.com", to: "x@openpolsia.app", subject: "Hi", text: "Hello", headers: { get: () => null } } as any, "owner@example.com", "re_1")),
    SwitchUnreadable
  );
  forgetTrouble();
});

await test("a company that had the switch on before (0223): its email and its apps' Google and Microsoft sign-in wait for the owner's yes, one click; an admin can't; off and on again it still waits; another company never", async () => {
  const has = q(`SELECT customer_data_at AS at FROM "company" WHERE id = 'c1'`)[0].at;
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  main.prepare(`UPDATE "company" SET dpa_waits_at = ? WHERE id = 'c1'`).run(nowIso);
  forgetDpaWaits();
  const post = async (user: string, body: unknown) => {
    const r = await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie(user), body));
    return { status: r.status, body: (await r.json()) as any };
  };
  const c = fakeCompany({ companyId: "c1" });
  c.workerEnv.DB = DB as any;
  try {
    assert.equal(await requireResend(DB, "c1"), RESEND_WAITS);
    assert.equal(await requireResend(DB, "c2"), null, "another company");
    assert.equal(await c.apps.emailOnly(), true);
    const send = () => sendCompanyEmail({ sql: null, resendApiKey: "re_x", companySlug: "acme", companyName: "Acme Care", db: DB, companyId: "c1" } as any, { to: "someone@example.com", subject: "Hi", body: "Hello" }).catch((e) => ({ error: String(e) }));
    assert.match(((await send()) as { error: string }).error, /^Not sent: .*waits for the owner's yes/);
    const page = async (user: string) => (await call(`${ORIGIN}/dashboard/acme`, { headers: { cookie: await sessionCookie(user) } })).text();
    const owner = await page("u1");
    assert.ok(owner.includes("Allow email and sign-in") && owner.includes("Email from the company and its apps (sign-in links still go out)") && owner.includes("Sign-in with Google and Microsoft in its apps (email links still work)"));
    assert.ok(!owner.includes("sign-in with Google or Microsoft in its apps and payments through Stripe: those stay on"), "not said while it waits");
    const admin = await page("u2");
    assert.ok(!admin.includes(">Allow email and sign-in</button>") && admin.includes("They are off here until the owner says yes."));
    // Who may
    assert.equal((await post("u2", { allow: true })).status, 403);
    assert.equal((await post("u3", { allow: true })).status, 404);
    // A state that can't be read: never open, work that is tried again throws
    forgetDpaWaits();
    const down = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1_ERROR: down"); } }) }) } as unknown as D1Database;
    await assert.rejects(dpaWaits(down, "c1"), SwitchUnreadable);
    // Off: nothing waits; on again: as before
    await post("u1", { on: false });
    forgetDpaWaits();
    assert.equal(await dpaWaits(DB, "c1"), false);
    await post("u1", { on: true });
    forgetDpaWaits();
    assert.equal(await dpaWaits(DB, "c1"), true);
    assert.equal((await post("u1", { allow: true })).body.ok, true);
    assert.equal(await requireResend(DB, "c1"), null);
    forgetDpaWaits();
    assert.equal(await c.apps.emailOnly(), false);
    assert.deepEqual(q(`SELECT actor_id, detail FROM company_audit WHERE action = 'company.allowEmailAndSignIn'`), [{ actor_id: "u1", detail: "email through Resend, sign-in with Google and Microsoft" }]);
    assert.ok(!(await page("u1")).includes("They are off here until"));
  } finally {
    c.cleanup();
    main.prepare(`UPDATE "company" SET dpa_waits_at = NULL, customer_data_at = ? WHERE id = 'c1'`).run(has);
    forgetSwitch();
    forgetDpaWaits();
  }
});

await test("the dashboard, while Twilio has no DPA, says when the apps' phone key wasn't replaced there", async () => {
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  main.prepare(`INSERT INTO phone_account (company_id, user_id, account_sid, key_sid, status, created_at, updated_at) VALUES ('c1', 'u1', 'AC00000000000000000000000000000001', 'SK1', 'active', ?, ?)`).run(nowIso, nowIso);
  const turnOn = async () => (await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u2"), { on: true }))).json() as Promise<any>;
  const kept = await withDpa(["twilio"], turnOn);
  assert.ok(kept.ok && !kept.phoneKeyNotReplaced, "Twilio has a DPA: the key stays");
  assert.equal(q(`SELECT key_sid FROM phone_account WHERE company_id = 'c1'`)[0].key_sid, "SK1");
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  const body = await turnOn();
  assert.equal(body.ok, true);
  assert.equal(body.phoneKeyNotReplaced, PHONE_KEY_NOT_REPLACED);
  main.prepare(`DELETE FROM phone_account WHERE company_id = 'c1'`).run();
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
