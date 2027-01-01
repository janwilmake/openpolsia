// Tests for WhatsApp per company (src/capabilities/phone/whatsapp.ts,
// whatsapp-signup.ts, the _whatsapp route of phone-hook.ts): off without
// its env; the sign-up page (sign-in, the owner only, same-origin, the
// company's own numbers, Meta's SDK under its CSP); Meta's answer (the
// state: single use, the founder it was made for, 60 minutes; the WABA id);
// the sender registered with the Senders API (JSON, the subaccount's
// credentials, our webhooks, found again rather than made twice); Meta's
// code in the number's SMS never read or kept; Twilio's webhook
// (signature good and bad, another account) into the inbox with its
// 24-hour window; sending (free-form only in the window, an approved
// template outside it, the caps); templates (made, sent for approval,
// listed); and the bill: WhatsApp's fees in the subaccount's totalprice,
// charged daily at + 10%; who may sign up (WHATSAPP_TEST_COMPANIES, and
// every company through /mcp/latest, its link's proof); only a number a
// text reaches. Twilio is faked; any other request fails.
// Node's SQLite stands in for D1, with every migration applied.
// Run: node scripts/check.mjs whatsapp
import { AppGateway } from "../src/capabilities/hosting/apps";
import { twimlSendsWhatsApp } from "../src/capabilities/phone/whatsapp-gate";
import { PROCESSORS, forgetSwitch } from "../src/platform/subprocessors";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seal } from "../src/platform/secrets";
import { twilioSignature } from "../src/capabilities/phone/twilio";
import { PHONE_AUTH_NAME, PHONE_KEY_NAME } from "../src/capabilities/phone/phone-keys";
import { chargeDay, closePhone, phoneAccount, releaseNumber, subCreds, PHONE_MARKUP_BPS } from "../src/capabilities/phone/phone";
import { switchPhone } from "../src/capabilities/phone/phone-move";
import { buildExport } from "../src/platform/account";
import { handlePhoneHook } from "../src/capabilities/phone/phone-hook";
import { handleWhatsAppSignup } from "../src/capabilities/phone/whatsapp-signup";
import {
  WA_UNAVAILABLE,
  businessInitiatedLimit,
  createTemplate,
  listTemplates,
  registerSender,
  sendWhatsApp,
  whatsappOff,
  whatsappSender,
  whatsappTick,
  refreshSender,
  WA_PLATFORM_PER_DAY,
  WHATSAPP,
  whatsappView,
  whatsappOpenProof,
  windowEndsAt,
  WA_OPEN_TTL_MS
} from "../src/capabilities/phone/whatsapp";
import { phoneTools } from "../src/capabilities/phone/phone-tools";
import { editionIds } from "../src/mcp/editions";
import { atLatest } from "../src/mcp/mcp-stable";
import { CLAUDE_DIRECTORY_PATH, MCP_LATEST_PATH, MCP_PATH, MCP_PATHS } from "../src/mcp/mcp-paths";
import { sendSocialReply, storeInboxMessages, metaRefusal, inboxAccounts, answerRefusal, pruneInboxMessages, pruneSocialInboxes } from "../src/capabilities/social/inbox";
import { INBOX_PROVIDERS } from "../src/capabilities/social/inbox-providers";
import { loadInboxProviders } from "../src/capabilities/social/inbox-all";
import { DAILY_CAPS } from "../src/platform/caps";
import { USE_KINDS } from "../src/capabilities/payments/finances";
import { fileObjects } from "./file-index-fakes";
import { setPaid } from "./paid-fixture";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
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
const AUTH = "test-auth-secret";
const ORIGIN = "https://op.test";
const SUB = "AC" + "a".repeat(32);
const SUB_TOKEN = "subaccount-auth-token-0123456789";
const NUMBER = "+14155550123";
const CONTACT = "+31612345678";
const WABA = "102938475610";
const MAIN_SID = "AC" + "0".repeat(32);
const MAIN_TOKEN = "main-auth-token-value";
const META_SECRET = "meta-app-secret-value";
/** Meta's Graph API, faked: the code it takes, the app and WABAs its debug_token names */
const meta = { calls: [] as URL[], code: "fb-code-123456789", appId: "1234567890", targets: [WABA] as string[] };

// ---------- D1 on Node's SQLite, every migration ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

async function fresh(o: { migrations?: boolean } = {}) {
  doDb = new DatabaseSync(":memory:");
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (o.migrations === false && f.startsWith("0143_")) continue;
    db.exec(readFileSync(join(dir, f), "utf8"));
  }
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${now}', 1), ('c3', 'u1', 'Acme Two', 'acme-two', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
    INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:test', '${now}');
    INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN${"1".repeat(32)}', 'c1', '${NUMBER}', 'US', 'local', 'phone', 1150000, '2099-01-01T00:00:00.000Z', '${now}', '${now}');
  `);
  setPaid(db, "u1");
  db.prepare(`INSERT INTO phone_account (company_id, user_id, account_sid, auth_token_sealed, key_sid, key_secret_sealed, status, daily_cap_cents, dialing_set, created_at, updated_at) VALUES ('c1', 'u1', ?, ?, 'SK${"c".repeat(32)}', ?, 'active', 1000, 1, ?, ?)`).run(
    SUB,
    await seal(AUTH, "c1", PHONE_AUTH_NAME, SUB_TOKEN),
    await seal(AUTH, "c1", PHONE_KEY_NAME, "restricted-key-secret"),
    now,
    now
  );
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));

/** The company DO's SQLite (social_message, social/inbox.ts) with the DO's sql.exec shape */
let doDb = new DatabaseSync(":memory:");
const doSql = { exec: (query: string, ...a: any[]) => doDb.prepare(query).all(...a).map((r: any) => ({ ...r })) };
const inboxRows = () => doSql.exec(`SELECT * FROM social_message ORDER BY rowid`);

const WA_ENV = { META_WA_APP_ID: "1234567890", META_WA_CONFIG_ID: "998877665544", TWILIO_WA_PARTNER_SOLUTION_ID: "5544332211", META_WA_APP_SECRET: META_SECRET };
function envOf(d1: D1Database, wa = true): any {
  // The companies' file index: in their objects (file-index.ts)
  const files = fileObjects(d1);
  return {
    DB: d1,
    BETTER_AUTH_SECRET: AUTH,
    BETTER_AUTH_URL: ORIGIN,
    LOCAL_DEV: "1",
    TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
    TWILIO_API_KEY_SID: "SK" + "1".repeat(32),
    TWILIO_API_KEY_SECRET: "main-secret-value",
    TWILIO_AUTH_TOKEN: "main-auth-token-value",
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: (id: string) => ({ ...files.door(id), fetch: async () => Response.json({ status: 200, contentType: "text/xml", body: "<Response/>" }), socialInboxIngest: async (msgs: any[]) => storeInboxMessages(doSql, msgs) })
    },
    ...(wa ? WA_ENV : {})
  };
}

// ---------- Twilio, faked ----------

interface Call {
  method: string;
  url: URL;
  user: string;
  json: any;
  form: URLSearchParams;
}
let tw: {
  calls: Call[];
  senders: any[];
  senderStatus: string;
  refuseSender: boolean;
  senderDown?: boolean;
  messagesDown?: boolean;
  contentDown?: boolean;
  contents: Map<string, { name: string; body: string; status: string; category?: string }>;
  usage: { category: string; price: string }[];
  /** A number's capabilities (IncomingPhoneNumbers): sms false, a calls-only number; numbersDown: no answer */
  callsOnly: Set<string>;
  /** Numbers whose texts go to no app (SmsUrl at the _none sink) */
  noTextsApp: Set<string>;
  /** Numbers whose texts go to a TwiML app of their own (sms_application_sid, no sms_url) */
  twimlApp: Set<string>;
  numbersDown?: boolean;
};
function resetTwilio() {
  tw = { calls: [], senders: [], senderStatus: "CREATING", refuseSender: false, contents: new Map(), usage: [], callsOnly: new Set(), noTextsApp: new Set(), twimlApp: new Set() };
  meta.targets = [WABA];
  meta.appId = "1234567890";
}
resetTwilio();
const bad = (status: number, message: string, code = 20001) => Response.json({ code, message, status }, { status });
let n = 0;
const sid = (p: string) => p + String(++n).padStart(32, "0");

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname === "graph.facebook.com") {
    meta.calls.push(url);
    if (url.pathname.endsWith("/oauth/access_token")) {
      if (url.searchParams.get("client_secret") !== META_SECRET || url.searchParams.get("code") !== meta.code) return Response.json({ error: { message: "bad code" } }, { status: 400 });
      return Response.json({ access_token: "business-token-xyz", token_type: "bearer" });
    }
    if (url.pathname.endsWith("/debug_token")) {
      if (url.searchParams.get("input_token") !== "business-token-xyz" || url.searchParams.get("access_token") !== `${WA_ENV.META_WA_APP_ID}|${META_SECRET}`) return Response.json({ error: {} }, { status: 400 });
      return Response.json({ data: { app_id: meta.appId, is_valid: true, granular_scopes: [{ scope: "whatsapp_business_messaging", target_ids: meta.targets }, { scope: "whatsapp_business_management", target_ids: meta.targets }] } });
    }
  }
  if (!url.hostname.endsWith("twilio.com")) throw new Error("no internet in tests: " + url.hostname);
  const auth = atob((req.headers.get("authorization") || "").replace(/^Basic /, ""));
  const user = auth.split(":")[0];
  const pass = auth.slice(user.length + 1);
  const ct = req.headers.get("content-type") || "";
  const text = req.method === "POST" ? await req.text() : "";
  const json = ct.includes("application/json") && text ? JSON.parse(text) : null;
  const form = req.method === "POST" && !json ? new URLSearchParams(text) : new URLSearchParams(url.search);
  tw.calls.push({ method: req.method, url, user, json, form });
  const p = url.pathname;
  // The main account's token: only the Accounts resource (closePhone)
  if (user === MAIN_SID && pass === MAIN_TOKEN && p === `/2010-04-01/Accounts/${SUB}.json`) return Response.json({ sid: SUB, status: form.get("Status") || "active" });
  if (user !== SUB || pass !== SUB_TOKEN) return bad(401, "subaccount credentials expected");
  if (url.hostname === "messaging.twilio.com") {
    if (p === "/v2/Channels/Senders" && req.method === "GET") return Response.json({ senders: tw.senders, meta: { key: "senders", next_page_url: null } });
    if (p === "/v2/Channels/Senders" && req.method === "POST") {
      if (!json) return bad(400, "JSON expected");
      if (tw.refuseSender) return bad(400, "Invalid WABA", 63100);
      const s = { sid: sid("XE"), status: "CREATING", sender_id: json.sender_id, configuration: json.configuration, webhook: json.webhook, profile: json.profile, properties: {} };
      tw.senders.push(s);
      return Response.json(s, { status: 201 });
    }
    const m = p.match(/^\/v2\/Channels\/Senders\/(XE\w+)$/);
    if (m) {
      const s = tw.senders.find((x) => x.sid === m[1]);
      if (!s) return bad(404, "not found");
      if (tw.senderDown) return bad(503, "down");
      if (req.method === "DELETE") {
        tw.senders = tw.senders.filter((x) => x !== s);
        return new Response(null, { status: 204 });
      }
      return Response.json({ ...s, status: tw.senderStatus, properties: { quality_rating: "GREEN", messaging_limit: "TIER_1K" } });
    }
  }
  if (url.hostname === "content.twilio.com") {
    if (p === "/v1/Content" && req.method === "POST") {
      const id = sid("HX");
      tw.contents.set(id, { name: json.friendly_name, body: json.types["twilio/text"].body, status: "unsubmitted" });
      return Response.json({ sid: id, friendly_name: json.friendly_name, language: json.language, variables: json.variables, types: json.types }, { status: 201 });
    }
    const one = p.match(/^\/v1\/Content\/(HX\w+)$/);
    if (one && req.method === "GET" && tw.contentDown) return bad(503, "down");
    if (one && req.method === "GET") {
      const c = tw.contents.get(one[1]);
      return c ? Response.json({ sid: one[1], friendly_name: c.name, types: { "twilio/text": { body: c.body } } }) : bad(404, "no content");
    }
    let m = p.match(/^\/v1\/Content\/(HX\w+)\/ApprovalRequests\/whatsapp$/);
    if (m && req.method === "POST") {
      const c = tw.contents.get(m[1]);
      if (!c) return bad(404, "no content");
      c.status = "received";
      c.category = json.category;
      return Response.json({ name: json.name, category: json.category, status: "received" }, { status: 201 });
    }
    m = p.match(/^\/v1\/Content\/(HX\w+)\/ApprovalRequests$/);
    if (m) {
      const c = tw.contents.get(m[1]);
      if (!c) return bad(404, "no content");
      return Response.json({ whatsapp: { name: c.name, status: c.status, category: c.category } });
    }
    if (p === "/v1/ContentAndApprovals") {
      return Response.json({
        contents: [...tw.contents].map(([id, c]) => ({ sid: id, friendly_name: c.name, language: "en", variables: {}, types: { "twilio/text": { body: c.body } }, approval_requests: { name: c.name, category: c.category, status: c.status, ...(c.status === "rejected" ? { rejection_reason: "Too promotional" } : {}) } })),
        meta: { key: "contents", next_page_url: null }
      });
    }
  }
  if (url.hostname === "api.twilio.com") {
    if (p === `/2010-04-01/Accounts/${SUB}/Messages.json` && req.method === "POST") return tw.messagesDown ? bad(500, "down") : Response.json({ sid: sid("SM"), status: "queued" }, { status: 201 });
    if (p === `/2010-04-01/Accounts/${SUB}/Usage/Records/Daily.json`) return Response.json({ usage_records: tw.usage.map((u) => ({ ...u, price_unit: "usd" })) });
    if (p === `/2010-04-01/Accounts/${SUB}/Calls.json`) return Response.json({ calls: [] });
    if (/^\/2010-04-01\/Accounts\/AC\w+\/IncomingPhoneNumbers\/PN\w+\.json$/.test(p) && req.method === "DELETE") return new Response(null, { status: 204 });
    const pn = p.match(new RegExp(`^/2010-04-01/Accounts/${SUB}/IncomingPhoneNumbers/(PN\\w+)\\.json$`));
    if (pn && req.method === "GET") {
      if (tw.numbersDown) return bad(503, "down");
      const calls = tw.callsOnly.has(pn[1]);
      const sink = tw.noTextsApp.has(pn[1]) ? "_none" : "phone";
      if (tw.twimlApp.has(pn[1])) return Response.json({ sid: pn[1], capabilities: { voice: true, sms: true, mms: true, fax: false }, sms_url: "", sms_application_sid: "AP" + "9".repeat(32) });
      return Response.json({ sid: pn[1], capabilities: { voice: true, sms: !calls, mms: !calls, fax: false }, sms_url: `${ORIGIN}/api/phone/c1/${sink}/live/sms`, sms_application_sid: "" });
    }
  }
  return bad(404, "no such route: " + req.method + " " + url.hostname + p);
}) as typeof fetch;

// ---------- Sessions and requests ----------

const authFake: any = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const m = /s=(u\d)/.exec(headers.get("cookie") || "");
      return m ? { user: { id: m[1], email: `${m[1]}@example.test` } } : null;
    }
  }
};
const page = (env: any, path: string, o: { method?: string; user?: string; body?: string; type?: string; site?: string; nav?: boolean } = {}) => {
  const url = new URL(ORIGIN + path);
  const headers: Record<string, string> = {};
  if (o.user) headers.cookie = `s=${o.user}`;
  if (o.type) headers["content-type"] = o.type;
  if (o.site) headers["sec-fetch-site"] = o.site;
  if (o.nav) headers["sec-fetch-mode"] = "navigate";
  return handleWhatsAppSignup(new Request(url, { method: o.method || "GET", headers, body: o.body }), env, url, authFake) as Promise<Response>;
};
/** Meta's answer from the page; FB.login's code as Meta gives it unless the body names one */
const done = (env: any, user: string | undefined, body: any, site = "same-origin") =>
  page(env, "/whatsapp/connect/done", { method: "POST", user, body: JSON.stringify("code" in body ? body : { ...body, code: meta.code }), type: "application/json", site });

const startCall = (env: any, user: string, body: any, site = "same-origin") => page(env, "/whatsapp/connect/start", { method: "POST", user, body: JSON.stringify(body), type: "application/json", site });

/** The one page opened, then its button (/start beside Meta's popup): the
 *  page, the start's answer, and the page's config with the state */
async function startPage(env: any, user = "u1") {
  const pg = await page(env, "/whatsapp/connect?company=acme", { user });
  const html = await pg.text();
  const m = /<script type="application\/json" id="wa-cfg">([^<]*)<\/script>/.exec(html);
  const r = await startCall(env, user, { company: "c1", number: NUMBER, name: "Acme Bakery" });
  const j: any = await r.clone().json().catch(() => ({}));
  return { page: pg, html, r, cfg: m ? { ...JSON.parse(m[1]), state: j.state } : null };
}

/** A request from Twilio to the phone hook, signed with `token` */
async function hook(env: any, path: string, params: Record<string, string>, token = SUB_TOKEN) {
  const url = ORIGIN + path;
  const body = new URLSearchParams(params).toString();
  const sig = await twilioSignature(token, url, [...new URLSearchParams(params)]);
  return handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig }, body }), env, () => {});
}
const inbound = (env: any, from = CONTACT, extra: Record<string, string> = {}, token?: string) =>
  hook(env, "/api/phone/c1/_whatsapp/live/inbound", { AccountSid: SUB, MessageSid: sid("SM"), From: `whatsapp:${from}`, To: `whatsapp:${NUMBER}`, Body: "Hi, are you open on Sunday?", ProfileName: "Bea", WaId: from.slice(1), NumMedia: "0", ...extra }, token);

/** A company with WhatsApp on (signed up and registered, ONLINE) */
async function online() {
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const { cfg } = await startPage(env);
  const r = await done(env, "u1", { company: "c1", state: cfg.state, waba_id: WABA });
  assert.equal(r.status, 200, await r.clone().text());
  tw.senderStatus = "ONLINE";
  db.prepare(`UPDATE whatsapp_sender SET status = 'ONLINE', messaging_limit = 'TIER_250'`).run();
  return { db, d1, env };
}

// ---------- The tests ----------

await test("off without its env: the view and the page say WhatsApp onboarding is pending", async () => {
  const { d1 } = await fresh();
  const env = envOf(d1, false);
  assert.deepEqual(await whatsappView(env, "c1"), { whatsapp: WA_UNAVAILABLE });
  assert.equal(WA_UNAVAILABLE, "Not available yet: WhatsApp onboarding pending.");
  const r = await page(env, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /WhatsApp onboarding pending/);
  assert.equal((await sendWhatsApp(env, "c1", { to: CONTACT, text: "hi" })).ok, false);
});

await test("the page: signed out to the sign-in, another person refused, the owner gets the company's numbers", async () => {
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const out = await page(env, "/whatsapp/connect?company=acme", { nav: true });
  assert.equal(out.status, 302);
  assert.match(out.headers.get("location") || "", /\/sign-in\?next=%2Fwhatsapp%2Fconnect%3Fcompany%3Dacme/);
  assert.equal((await page(env, "/whatsapp/connect?company=acme")).status, 401, "not a browser: no redirect");
  assert.equal((await page(env, "/whatsapp/connect?company=acme", { user: "u2" })).status, 403, "not the owner");
  const ok = await page(env, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, new RegExp(`value="\\${NUMBER}" checked`));
  assert.match(html, /60 minutes/);
  assert.match(html, /your own Meta business/);
  assert.match(html, /<button type="button" id="wa-go" disabled>Continue with Facebook<\/button>/, "one page: the number, the name and Meta's button");
  assert.doesNotMatch(html, /<form/, "no form, no second page");
  // The page's script parses
  const js = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1];
  new Function(js);
  assert.equal((await page(env, "/whatsapp/connect?company=acme", { user: "u1", method: "POST", body: "x", type: "text/plain", site: "same-origin" })).status, 405, "the page takes no POST");
  assert.equal(q(db, `SELECT * FROM whatsapp_sender`).length, 0, "opening the page changes nothing");
  assert.match(ok.headers.get("content-security-policy") || "", /default-src 'none'/);
});

await test("the page: a company without a number, or without phone, says what to do first", async () => {
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  db.exec(`UPDATE phone_number SET released_at = '2026-01-01'`);
  const r = await page(env, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(r.status, 409);
  assert.match(await r.text(), /buy a phone number for WhatsApp/);
  db.exec(`UPDATE phone_account SET status = 'setup'`);
  assert.match(await (await page(env, "/whatsapp/connect?company=acme", { user: "u1" })).text(), /turn on our phone/);
});

await test("the button's start: same-origin only, the company's own number only; then Meta's SDK under its CSP with our app, configuration and Twilio's solution", async () => {
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  assert.equal((await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme" }, "cross-site")).status, 403);
  assert.equal((await startCall(env, "u1", { company: "c1", number: "+14155550199", name: "Acme" })).status, 400, "not the company's number");
  assert.equal((await startCall(env, "u1", { company: "c1", number: NUMBER, name: "A" })).status, 400, "a name too short");
  assert.equal((await startCall(env, "u2", { company: "c1", number: NUMBER, name: "Acme" })).status, 403, "not the owner");
  assert.equal(q(db, `SELECT * FROM whatsapp_sender`).length, 0);
  const { page: pg, r, html, cfg } = await startPage(env);
  assert.equal(pg.status, 200);
  assert.equal(r.status, 200);
  const csp = pg.headers.get("content-security-policy") || "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce && html.includes(`<script nonce="${nonce}"`), "the scripts carry the nonce");
  assert.match(csp, /script-src 'nonce-[^']+' https:\/\/connect\.facebook\.net;/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(pg.headers.get("cross-origin-opener-policy"), "same-origin-allow-popups");
  assert.equal(cfg.appId, WA_ENV.META_WA_APP_ID);
  assert.equal(cfg.configId, WA_ENV.META_WA_CONFIG_ID);
  assert.equal(cfg.solutionId, WA_ENV.TWILIO_WA_PARTNER_SOLUTION_ID);
  assert.match(html, /solutionID:cfg\.solutionId/);
  assert.match(html, /WA_EMBEDDED_SIGNUP/);
  assert.match(cfg.state, /^[A-Za-z0-9_-]{43}$/);
  const row = q(db, `SELECT * FROM whatsapp_sender`)[0];
  assert.equal(row.status, "signup");
  assert.equal(row.number, NUMBER);
  assert.equal(row.display_name, "Acme Bakery");
  assert.equal(row.signup_user, "u1");
  assert.notEqual(row.signup_nonce, cfg.state, "only its hash is kept");
});

await test("Meta's answer: session, owner, state (single use, this founder, 60 minutes), WABA id; then the sender at Twilio", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const { cfg } = await startPage(env);
  assert.equal((await done(env, undefined, { company: "c1", state: cfg.state, waba_id: WABA })).status, 401, "signed out");
  assert.equal((await done(env, "u2", { company: "c1", state: cfg.state, waba_id: WABA })).status, 403, "not the owner");
  assert.equal((await done(env, "u1", { company: "c1", state: cfg.state, waba_id: WABA }, "cross-site")).status, 403, "another site");
  assert.equal((await done(env, "u1", { company: "c1", state: "x".repeat(43), waba_id: WABA })).status, 403, "a state not made");
  assert.equal((await done(env, "u1", { company: "c1", state: cfg.state, waba_id: "<script>" })).status, 400, "a WABA id is digits");
  // (only the number read: does it receive texts, on the page and at the start)
  assert.deepEqual(tw.calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /2010-04-01/Accounts/${SUB}/IncomingPhoneNumbers/PN${"1".repeat(32)}.json`, `GET /2010-04-01/Accounts/${SUB}/IncomingPhoneNumbers/PN${"1".repeat(32)}.json`], "nothing made at Twilio yet");
  const r = await done(env, "u1", { company: "c1", state: cfg.state, waba_id: WABA });
  assert.equal(r.status, 200);
  const j: any = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.status, "CREATING");
  const post = tw.calls.find((c) => c.method === "POST" && c.url.pathname === "/v2/Channels/Senders")!;
  assert.equal(post.user, SUB, "the subaccount's own credentials");
  assert.deepEqual(post.json, {
    sender_id: `whatsapp:${NUMBER}`,
    configuration: { waba_id: WABA },
    webhook: { callback_url: `${ORIGIN}/api/phone/c1/_whatsapp/live/inbound`, callback_method: "POST", status_callback_url: `${ORIGIN}/api/phone/c1/_whatsapp/live/status`, status_callback_method: "POST" },
    profile: { name: "Acme Bakery" }
  });
  const row = q(db, `SELECT * FROM whatsapp_sender`)[0];
  assert.equal(row.waba_id, WABA);
  assert.match(row.sender_sid, /^XE/);
  assert.equal(row.signup_nonce, null, "the state is spent");
  assert.equal((await done(env, "u1", { company: "c1", state: cfg.state, waba_id: WABA })).status, 403, "used once");
  // An expired state
  const again = await startPage(env);
  db.prepare(`UPDATE whatsapp_sender SET signup_at = ?`).run(new Date(Date.now() - 61 * 60_000).toISOString());
  assert.equal((await done(env, "u1", { company: "c1", state: again.cfg.state, waba_id: WABA })).status, 403, "past 60 minutes");
});

await test("registration: found again rather than made twice; a refusal kept and retried; the status read again", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const { cfg } = await startPage(env);
  tw.refuseSender = true;
  const r: any = await (await done(env, "u1", { company: "c1", state: cfg.state, waba_id: WABA })).json();
  assert.equal(r.ok, false);
  assert.match(r.error, /Invalid WABA/);
  assert.equal(q(db, `SELECT status FROM whatsapp_sender`)[0].status, "failed");
  tw.refuseSender = false;
  const again = await registerSender(env, "c1");
  assert.ok(again.ok);
  assert.equal(tw.senders.length, 1);
  // Its answer lost: the row has no SID, Twilio has it: found by number
  db.exec(`UPDATE whatsapp_sender SET sender_sid = NULL, status = 'failed'`);
  assert.ok((await registerSender(env, "c1")).ok);
  assert.equal(tw.senders.length, 1, "not made twice");
  tw.senderStatus = "ONLINE";
  const v: any = await whatsappView(env, "c1");
  assert.equal(v.whatsapp, "on");
  assert.equal(v.qualityRating, "GREEN");
  assert.equal(v.messagingLimit, "TIER_1K");
  assert.equal(v.startedPerDay, 1000);
});

await test("Meta's code to the Twilio number during the sign-up: we read and keep none, no page shows it, and the text goes to the number's app; a number without an app can't start", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const { cfg } = (await startPage(env)) as any;
  assert.equal(cfg.code, undefined);
  assert.match((await whatsappView({ ...env }, "c1") as any).how, /by email from the phone app/);
  const sms = { AccountSid: SUB, MessageSid: sid("SM"), From: "+15550001111", To: NUMBER, Body: "<#> 482-913 is your WhatsApp code. Don't share it." };
  assert.equal((await hook(env, "/api/phone/c1/_none/live/sms", sms, "wrong-token")).status, 403);
  // To the company's phone app, as it came
  const got: string[] = [];
  const stub = { fetch: async (r: Request) => (got.push(`${new URL(r.url).pathname} ${await r.text()}`), new Response("<Response/>", { headers: { "content-type": "text/xml" } })) };
  await hook({ ...env, COMPANY_DO: { idFromName: (n: string) => n, get: () => stub } }, "/api/phone/c1/phone/live/sms", sms);
  assert.ok(got.some((x) => x.includes("482-913")), JSON.stringify(got));
  assert.doesNotMatch(JSON.stringify(q(db, `SELECT * FROM whatsapp_sender`)), /482-?913/); // (its ids and times are random: not a part of the code)
  assert.equal(q(db, `SELECT otp_sealed FROM whatsapp_sender`)[0].otp_sealed, null);
  assert.equal((await page(env, "/whatsapp/connect/code", { method: "POST", user: "u1", body: JSON.stringify({ company: "c1", state: cfg.state }), type: "application/json", site: "same-origin" })).status, 404);
  // No app on the number: the code would reach nobody
  db.exec(`UPDATE phone_number SET app = NULL`);
  const none = await startPage(env);
  assert.equal(none.page.status, 409);
  assert.match(none.html, /no app passes its texts on/);
  assert.equal(none.r.status, 409);
  // Connected already: it says so, not to put an app live
  db.exec(`UPDATE whatsapp_sender SET status = 'ONLINE'`);
  const on = await startPage(env);
  assert.equal(on.page.status, 200);
  assert.match(on.html, /WhatsApp is on/);
  assert.match(((await on.r.json()) as any).error, /on already/);
  db.exec(`DELETE FROM whatsapp_sender`);
  assert.match((await whatsappView(env, "c1") as any).how, /put the phone app live on the number/);
});

await test("inbound: signature checked with the subaccount's token, into the social inbox as a whatsapp dm with a 24-hour window", async () => {
  resetTwilio();
  const { db, env } = await online();
  assert.equal((await inbound(env, CONTACT, {}, "wrong-token")).status, 403, "bad signature");
  assert.equal((await inbound(env, CONTACT, { AccountSid: "AC" + "f".repeat(32) })).status, 403, "another account");
  assert.equal(doSql.exec(`SELECT name FROM sqlite_master WHERE name = 'social_message'`).length, 0, "nothing stored");
  const before = Date.now();
  const sms = sid("SM");
  const r = await inbound(env, CONTACT, { MessageSid: sms });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<Response><\/Response>/);
  await inbound(env, CONTACT, { MessageSid: sms });
  const rows = inboxRows();
  assert.equal(rows.length, 1, "Twilio's retry stored once");
  const msg = rows[0];
  assert.equal(msg.network, "whatsapp");
  assert.equal(msg.kind, "dm");
  assert.equal(msg.account_key, "wa" + NUMBER.slice(1), "wa and the number's digits (no +; never a social_account key)");
  assert.equal(msg.thread_ref, CONTACT);
  assert.equal(msg.author_id, CONTACT);
  assert.equal(msg.author_name, "Bea");
  assert.equal(msg.body, "Hi, are you open on Sunday?");
  assert.equal(msg.external_id, sms);
  const ends = Date.parse(msg.window_ends_at);
  assert.ok(ends >= before + 86_400_000 && ends <= Date.now() + 86_400_000);
  assert.ok((await windowEndsAt(env.DB, "c1", CONTACT)) >= before + 86_400_000);
  assert.equal(q(db, `SELECT contact FROM whatsapp_window`)[0].contact, CONTACT);
  // The inbox shows the sender as one of the company's accounts
  const accts = await inboxAccounts(env, env.DB, "c1");
  assert.deepEqual(accts.map((x) => [x.network, x.account_key, x.handle, x.token_enc]), [["whatsapp", "wa" + NUMBER.slice(1), NUMBER, ""]]);
  // A photo without text
  await inbound(env, "+31600000000", { Body: "", NumMedia: "1", MediaContentType0: "image/jpeg", MediaUrl0: "https://api.twilio.com/x" });
  const photo = inboxRows()[1];
  assert.equal(photo.body, "[a photo]");
  assert.equal(JSON.stringify(photo).includes("api.twilio.com"), false, "no media URL (it needs the account's credentials)");
});

await test("a company that holds customer data: WhatsApp stays closed without Meta's DPA, also if Twilio had one: nothing in the inbox, no answer out; off again: back", async () => {
  const { db, env } = await online();
  await inbound(env);
  db.exec(`DELETE FROM whatsapp_window`);
  try {
    db.prepare(`UPDATE company SET customer_data_at = ? WHERE id = 'c1'`).run(new Date().toISOString());
    forgetSwitch();
    const before = inboxRows().length;
    const r = await inbound(env);
    assert.equal(r.status, 200, "Twilio doesn't send it again");
    assert.equal(inboxRows().length, before);
    assert.equal(q(db, `SELECT COUNT(*) AS n FROM whatsapp_window`)[0].n, 0, "nothing kept of who wrote");
    const refused = async () => String(((await sendWhatsApp(env, "c1", { to: CONTACT, text: "Hi" })) as any).error);
    assert.match(await refused(), /Twilio has none\./);
    PROCESSORS.twilio.dpa = true;
    assert.match(await refused().finally(() => (PROCESSORS.twilio.dpa = false)), /WhatsApp\) has none\./);
    db.prepare(`UPDATE company SET customer_data_at = NULL WHERE id = 'c1'`).run();
    forgetSwitch();
    await inbound(env);
    assert.equal(inboxRows().length, before + 1);
  } finally {
    forgetSwitch();
  }
});

await test("... nor through an app's own requests to Twilio: a send, a TwiML answer, the lists it reads; texts and calls go on; another account's key is not ours", async () => {
  const { db, env } = await online();
  const KEY = "SK" + "c".repeat(32);
  const got: string[] = [];
  const wa = { sid: "SM1", from: `whatsapp:${CONTACT}`, to: `whatsapp:${NUMBER}`, body: "secret" };
  const sms = { sid: "SM2", from: CONTACT, to: NUMBER, body: "is this whatsapp: too?" };
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (!u.hostname.endsWith("twilio.com")) return before(input, init);
    got.push(`${req.method} ${u.pathname} ${req.method === "POST" ? await req.text() : ""}`.trim());
    if (/\/Messages\/SM1\.json$/.test(u.pathname)) return Response.json(wa);
    if (/\/Messages\/SM2\.json$/.test(u.pathname)) return Response.json(sms);
    if (/\/Media/.test(u.pathname)) return Response.json({ media_list: [] });
    if (u.hostname === "monitor.twilio.com") return Response.json({ alerts: [{ sid: "NO1", request_variables: "To=whatsapp%3A%2B1" }, { sid: "NO2", request_variables: "To=%2B1" }] });
    if (/\/Calls\.json$/.test(u.pathname) && req.method === "GET") return Response.json({ calls: [{ sid: "CA1", from: `whatsapp:${CONTACT}`, to: NUMBER }, { sid: "CA2", from: CONTACT, to: NUMBER }] });
    if (/\/Messages\.json$/.test(u.pathname) && req.method === "GET") return Response.json({ messages: [wa, sms], next_page_uri: "/next" });
    return Response.json({ sid: "SM9", status: "queued" }, { status: 201 });
  }) as typeof fetch;
  const gate = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c1", app: "phone", tier: "paid", env: "production" }, waitUntil() {} } }) as AppGateway;
  const base = `https://api.twilio.com/2010-04-01/Accounts/${SUB}`;
  const ask = (url: string, form?: Record<string, string> | FormData, key = KEY) =>
    gate.fetch(new Request(url, { method: form ? "POST" : "GET", headers: { authorization: "Basic " + btoa(key + ":x") }, body: form ? (form instanceof FormData ? form : new URLSearchParams(form)) : undefined }));
  const refused = async (what: string, url: string, form?: Record<string, string> | FormData) => {
    const n = got.length;
    const r = await ask(url, form);
    assert.equal(r.status, 403, what);
    assert.match(await r.text(), /WhatsApp\) has none\./, what);
    return got.length - n;
  };
  const on = (at: string | null) => (db.prepare(`UPDATE company SET customer_data_at = ? WHERE id = 'c1'`).run(at), forgetSwitch());
  try {
    // Off: as Twilio answers
    assert.equal((await ask(`${base}/Messages.json`, { From: `whatsapp:${NUMBER}`, To: `whatsapp:${CONTACT}`, Body: "Hi" })).status, 201);
    assert.equal(((await (await ask(`${base}/Messages.json`)).json()) as any).messages.length, 2);
    on(new Date().toISOString());
    assert.equal(await refused("a send", `${base}/Messages.json`, { From: `whatsapp:${NUMBER}`, To: `whatsapp:${CONTACT}`, Body: "Hi" }), 0);
    const multi = new FormData();
    multi.set("MessagingServiceSid", "MG1");
    multi.set("To", `WhatsApp:${CONTACT}`);
    assert.equal(await refused("a multipart send", `${base}/Messages.json`, multi), 0);
    assert.equal(await refused("a call whose TwiML sends one", `${base}/Calls.json`, { To: CONTACT, From: NUMBER, Twiml: `<Response><Message to="whatsapp:${CONTACT}">Hi</Message></Response>` }), 0);
    assert.equal(await refused("a list of them", `${base}/Messages.json?To=whatsapp:${encodeURIComponent(NUMBER)}`), 0);
    assert.equal(await refused("a list as CSV", `${base}/Messages.csv`), 0);
    assert.equal(await refused("one of them", `${base}/Messages/SM1.json`), 1);
    assert.equal(await refused("its files: only the message was asked", `${base}/Messages/SM1/Media.json`), 1);
    const list = (await (await ask(`${base}/Messages.json`)).json()) as any;
    assert.deepEqual([list.messages.map((m: any) => m.sid), list.next_page_uri], [["SM2"], "/next"]);
    assert.deepEqual(((await (await ask("https://monitor.twilio.com/v1/Alerts")).json()) as any).alerts.map((a: any) => a.sid), ["NO2"]);
    assert.deepEqual(((await (await ask(`${base}/Calls.json`)).json()) as any).calls.map((c: any) => c.sid), ["CA2"]);
    // Texts and calls go on, also with the word in the text
    assert.equal((await ask(`${base}/Messages.json`, { From: NUMBER, To: CONTACT, Body: "Our whatsapp: +1" })).status, 201);
    assert.match(got.at(-1)!, /Body=Our/, "with its body");
    assert.equal((await ask(`${base}/Messages/SM2.json`)).status, 200);
    assert.equal((await ask(`${base}/Messages/SM2/Media.json`)).status, 200);
    assert.equal((await ask(`${base}/Calls.json`, { To: CONTACT, From: NUMBER, Twiml: "<Response><Say>Our whatsapp: is closed</Say></Response>" })).status, 201);
    // The founder's own Twilio account: theirs
    assert.equal((await ask(`https://api.twilio.com/2010-04-01/Accounts/AC${"9".repeat(32)}/Messages.json`, { From: `whatsapp:${NUMBER}`, To: `whatsapp:${CONTACT}`, Body: "Hi" }, "SK" + "9".repeat(32))).status, 201);
    assert.ok([`<Message to='whatsapp:+1'>x</Message>`, `<Message action="/a>b" to="what&#115;app&#x3a;+1">x</Message>`, `<Dial><WhatsApp>+1</WhatsApp></Dial>`].every((x) => twimlSendsWhatsApp(`<Response>${x}</Response>`)) && !twimlSendsWhatsApp("<Response><Message>on whatsapp: +1</Message></Response>"));
  } finally {
    globalThis.fetch = before;
    on(null);
  }
});

await test("status callbacks: a failed message's code kept on the sender", async () => {
  const { db, env } = await online();
  const r = await hook(env, "/api/phone/c1/_whatsapp/live/status", { AccountSid: SUB, MessageSid: sid("SM"), MessageStatus: "failed", ErrorCode: "63016" });
  assert.equal(r.status, 204);
  assert.equal(q(db, `SELECT last_error_code FROM whatsapp_sender`)[0].last_error_code, "63016");
  assert.equal((await hook(env, "/api/phone/c1/_whatsapp/live/status", { AccountSid: SUB, MessageStatus: "failed" }, "nope")).status, 403);
});

await test("answers through the inbox (sendSocialReply): free-form in the window; after it only replySocial meta with an approved template", async () => {
  resetTwilio();
  const { env } = await online();
  loadInboxProviders();
  assert.ok(INBOX_PROVIDERS.whatsapp, "listed in social/inbox-all.ts");
  const messages = () => tw.calls.filter((c) => c.url.pathname.endsWith("/Messages.json"));
  // Nobody wrote: free-form refused, nothing sent
  const cold = await sendWhatsApp(env, "c1", { to: CONTACT, text: "Hello!" });
  assert.equal(cold.ok, false);
  assert.match((cold as any).error, /24-hour window/);
  assert.equal(messages().length, 0);
  // The contact writes: the founder's approved answer goes, free-form
  await inbound(env);
  const msg = inboxRows()[0];
  const ok: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Yes, 9 to 5." });
  assert.equal(ok.result, "Sent on WhatsApp.", JSON.stringify(ok));
  const sent = messages().pop()!;
  assert.equal(sent.form.get("From"), `whatsapp:${NUMBER}`);
  assert.equal(sent.form.get("To"), `whatsapp:${CONTACT}`);
  assert.equal(sent.form.get("Body"), "Yes, 9 to 5.");
  assert.equal(sent.form.get("StatusCallback"), `${ORIGIN}/api/phone/c1/_whatsapp/live/status`);
  // A day later: the inbox's own window refuses free-form
  doSql.exec(`UPDATE social_message SET window_ends_at = ?`, new Date(Date.now() - 60_000).toISOString());
  env.DB.prepare(`UPDATE whatsapp_window SET last_inbound_at = ?`).bind(new Date(Date.now() - 25 * 3_600_000).toISOString()).run();
  const late: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Still there?" });
  assert.match(late.error, /allows an answer to their DM only until/);
  // replySocial meta: checked (WhatsApp's own rule), and no other network takes it
  const ctx: any = { env, companyId: "c1", account: (await inboxAccounts(env, env.DB, "c1"))[0], msg, mode: "reply", text: "x" };
  assert.equal(await metaRefusal("whatsapp", undefined, ctx), null);
  assert.match((await metaRefusal("whatsapp", { contentSid: "nope" }, ctx))!.error, /contentSid/);
  assert.match((await metaRefusal("whatsapp", { contentSid: "HX" + "1".repeat(32), to: "+1" }, ctx))!.error, /contentSid and variables only/);
  assert.match((await metaRefusal("whatsapp", { contentSid: "HX" + "1".repeat(32), variables: { a: "x" } }, ctx))!.error, /numbered keys/);
  assert.match((await metaRefusal("x", { contentSid: "HX" + "1".repeat(32) }, ctx))!.error, /takes no meta/);
  // With a template the inbox lets it past its window; Twilio is asked whether Meta approved it
  const made: any = await createTemplate(env, "c1", { name: "order_ready", body: "Hi {{1}}, your order is ready.", category: "UTILITY", examples: { "1": "Ada" } });
  const meta = { contentSid: made.contentSid, variables: { "1": "Ada" } };
  assert.equal(answerRefusal(doSql, msg, "reply", Date.now(), meta, { ...ctx, text: "Hi Ada, your order is ready." }), null);
  const notYet: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Hi Ada, your order is ready.", meta });
  assert.match(notYet.error, /isn't approved/);
  assert.equal(notYet.close, undefined, "not approved yet: the card waits");
  tw.contents.get(made.contentSid)!.status = "approved";
  const tpl: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Hi Ada, your order is ready.", meta });
  assert.equal(tpl.result, "Sent on WhatsApp.", JSON.stringify(tpl));
  const t = messages().pop()!;
  assert.equal(t.form.get("ContentSid"), made.contentSid);
  assert.equal(t.form.get("ContentVariables"), JSON.stringify({ "1": "Ada" }));
  assert.equal(t.form.get("Body"), null);
  // The inbox's window_ends_at is never what decides free-form: our own record does
  await inbound(env, "+31699999999");
  const other = inboxRows().find((r: any) => r.author_id === "+31699999999");
  env.DB.prepare(`DELETE FROM whatsapp_window WHERE contact = '+31699999999'`).run();
  const lie: any = await sendSocialReply(env, doSql, "c1", { messageId: other.id, mode: "reply", text: "hi" });
  assert.match(lie.error, /24-hour window/);
  assert.equal(lie.close, true, "free-form after the window can never go: the card closes");
  // The sender gone (phone closed): its messages can't be answered
  env.DB.prepare(`UPDATE whatsapp_sender SET status = 'closed'`).run();
  const gone: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "hi" });
  assert.match(gone.error, /isn't connected any more/);
  // Not a template of this account (straight)
  env.DB.prepare(`UPDATE whatsapp_sender SET status = 'ONLINE'`).run();
  assert.equal((await sendWhatsApp(env, "c1", { to: "+31688888888", contentSid: "HX" + "9".repeat(32) })).ok, false);
});

await test("caps: business-initiated at Meta's tier (250 unverified) and ours; replies apart", async () => {
  assert.equal(businessInitiatedLimit(null), WHATSAPP.businessInitiatedUnverified);
  assert.equal(businessInitiatedLimit("TIER_250"), 250);
  assert.equal(businessInitiatedLimit("TIER_1K"), 1000);
  assert.equal(businessInitiatedLimit("TIER_10K"), WHATSAPP.businessInitiatedMax);
  assert.equal(businessInitiatedLimit("TIER_UNLIMITED"), WHATSAPP.businessInitiatedMax);
  resetTwilio();
  const { db, env } = await online();
  const made: any = await createTemplate(env, "c1", { name: "hello", body: "Hello!", category: "UTILITY" });
  tw.contents.get(made.contentSid)!.status = "approved";
  const day = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'wa_bi:c1', 250)`).run(day);
  const r = await sendWhatsApp(env, "c1", { to: "+31677777777", contentSid: made.contentSid });
  assert.equal(r.ok, false);
  assert.match((r as any).error, /250 WhatsApp messages/);
  // A reply in the window still goes
  await inbound(env);
  assert.equal((await sendWhatsApp(env, "c1", { to: CONTACT, text: "Thanks!" })).ok, true);
  // A paused phone sends nothing
  db.exec(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'cap'`);
  assert.match((await sendWhatsApp(env, "c1", { to: CONTACT, text: "Thanks!" }) as any).error, /paused/);
});

await test("templates: checked, made through the Content API, sent to Meta, listed with the approval status", async () => {
  resetTwilio();
  const { env } = await online();
  tw.calls.length = 0;
  assert.match((await createTemplate(env, "c1", { name: "Bad Name", body: "x" }) as any).error, /name/);
  assert.match((await createTemplate(env, "c1", { name: "a", body: "Hi {{2}}" }) as any).error, /in order/);
  assert.match((await createTemplate(env, "c1", { name: "a", body: "Hi {{1}}" }) as any).error, /example/);
  assert.match((await createTemplate(env, "c1", { name: "a", body: "Hi", category: "AUTHENTICATION" }) as any).error, /category/);
  assert.equal(tw.calls.length, 0, "nothing sent for a bad one");
  const made: any = await createTemplate(env, "c1", { name: "booking_reminder", language: "nl", body: "Hoi {{1}}, tot {{2}}!", examples: { "1": "Ada", "2": "morgen" } });
  assert.equal(made.status, "received");
  const c = tw.calls.find((x) => x.url.pathname === "/v1/Content")!;
  assert.deepEqual(c.json, { friendly_name: "booking_reminder", language: "nl", variables: { "1": "Ada", "2": "morgen" }, types: { "twilio/text": { body: "Hoi {{1}}, tot {{2}}!" } } });
  const a = tw.calls.find((x) => x.url.pathname.endsWith("/ApprovalRequests/whatsapp"))!;
  assert.deepEqual(a.json, { name: "booking_reminder", category: "UTILITY" });
  tw.contents.get(made.contentSid)!.status = "rejected";
  const list: any = await listTemplates(env, "c1");
  assert.equal(list.templates.length, 1);
  assert.equal(list.templates[0].status, "rejected");
  assert.equal(list.templates[0].rejected, "Too promotional");
  assert.equal(list.templates[0].body, "Hoi {{1}}, tot {{2}}!");
});

await test("billing: WhatsApp's per-message fees in the subaccount's totalprice are charged daily at Twilio's price + 10%, labelled", async () => {
  resetTwilio();
  const { db, d1, env } = await online();
  // Twilio's day: a number's fee (charged monthly by us, left out), SMS, and WhatsApp (Meta's template fee and Twilio's)
  tw.usage = [
    { category: "totalprice", price: "1.4000" },
    { category: "phonenumbers", price: "1.1500" },
    { category: "sms", price: "0.0100" },
    { category: "channels-whatsapp", price: "0.2400" },
    { category: "channels-whatsapp-template-utility", price: "0.2000" }
  ];
  const row = (await phoneAccount(d1, "c1"))!;
  const creds = (await subCreds(env, row))!;
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const charged = await chargeDay(env, row, creds, day);
  assert.equal(PHONE_MARKUP_BPS, 1000);
  assert.equal(charged, Math.round(0.25 * 1.1 * 1e6), "(1.40 - 1.15) + 10%");
  const led = q(db, `SELECT * FROM wallet_ledger WHERE kind = 'phone'`);
  assert.equal(led.length, 1);
  assert.equal(led[0].amount_micros, -275000);
  assert.match(led[0].note, /WhatsApp/);
  assert.equal(await chargeDay(env, row, creds, day), 0, "a rerun charges nothing");
  // More WhatsApp later that day: only the difference
  tw.usage[0].price = "1.5000";
  assert.equal(await chargeDay(env, row, creds, day), Math.round(0.1 * 1.1 * 1e6));
  assert.equal(USE_KINDS.phone, "Phone and WhatsApp");
});

await test("review 1: with the app's secret, Meta's code is exchanged and debug_token must grant the posted WABA id", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const env = { ...envOf(d1), META_WA_APP_SECRET: META_SECRET };
  meta.calls.length = 0;
  meta.targets = [WABA];
  meta.appId = WA_ENV.META_WA_APP_ID;
  let s = await startPage(env);
  const noCode: any = await (await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: WABA, code: "" })).json();
  assert.match(noCode.error, /no sign-in code/);
  s = await startPage(env);
  const wrongCode = await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: WABA, code: "fb-code-forged-0000" });
  assert.equal(wrongCode.status, 403);
  s = await startPage(env);
  meta.targets = ["999999999999"];
  const notGranted: any = await (await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: WABA, code: meta.code })).json();
  assert.match(notGranted.error, /isn't the one Meta's window gave access to/);
  s = await startPage(env);
  meta.targets = [WABA];
  meta.appId = "5555555555";
  assert.equal((await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: WABA, code: meta.code })).status, 403, "another app's token");
  assert.equal(tw.senders.length, 0, "nothing registered for a WABA not proven");
  assert.equal(q(db, `SELECT waba_id FROM whatsapp_sender`)[0].waba_id, null);
  s = await startPage(env);
  meta.appId = WA_ENV.META_WA_APP_ID;
  const ok: any = await (await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: WABA, code: meta.code })).json();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(q(db, `SELECT waba_id FROM whatsapp_sender`)[0].waba_id, WABA);
  assert.ok(meta.calls.some((u) => u.pathname.endsWith("/debug_token")));
  assert.equal(JSON.stringify(q(db, `SELECT * FROM whatsapp_sender`)).includes("business-token"), false, "the business token isn't kept");
});

await test("review 1 (2nd): without the app's secret WhatsApp stays off (no first-come fallback)", async () => {
  const { d1 } = await fresh();
  const env = { ...envOf(d1), META_WA_APP_SECRET: undefined };
  assert.deepEqual(await whatsappView(env, "c1"), { whatsapp: WA_UNAVAILABLE });
  assert.equal((await page(env, "/whatsapp/connect?company=acme", { user: "u1" })).status, 503);
  assert.equal((await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme" })).status, 503);
});

await test("review 2: a phone move takes WhatsApp along, over a closed sender and old windows at the target", async () => {
  resetTwilio();
  const { db, env } = await online();
  await inbound(env);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO whatsapp_sender (company_id, number, status, created_at, updated_at) VALUES ('c3', '+15550009999', 'closed', ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO whatsapp_window (company_id, contact, last_inbound_at) VALUES ('c3', '+31611111111', ?)`).run(at);
  const r = await switchPhone(env, SUB, { id: "c1" }, { id: "c3" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(q(db, `SELECT company_id, number, status FROM whatsapp_sender`), [{ company_id: "c3", number: NUMBER, status: "ONLINE" }]);
  assert.deepEqual(q(db, `SELECT company_id, contact FROM whatsapp_window`), [{ company_id: "c3", contact: CONTACT }]);
});

await test("review 3: closing the phone deletes the sender at Twilio and forgets the contacts; its number isn't released while WhatsApp is on", async () => {
  resetTwilio();
  let { db, env } = await online();
  const xe = q(db, `SELECT sender_sid FROM whatsapp_sender`)[0].sender_sid;
  const r = await releaseNumber(env, "c1", NUMBER);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /WhatsApp number: turn WhatsApp off first/);
  assert.ok(!tw.calls.some((c) => c.method === "DELETE"), "nothing released");
  assert.match(((await whatsappOff(env, "c1")) as any).ok ? "" : "x", /^$/);
  assert.ok(tw.calls.some((c) => c.method === "DELETE" && c.url.pathname === `/v2/Channels/Senders/${xe}`));
  assert.equal(q(db, `SELECT status FROM whatsapp_sender`)[0].status, "closed");
  assert.equal((await releaseNumber(env, "c1", NUMBER)).ok, true, "released once WhatsApp is off");
  // closePhone
  resetTwilio();
  ({ db, env } = await online());
  await inbound(env);
  const xe2 = q(db, `SELECT sender_sid FROM whatsapp_sender`)[0].sender_sid;
  assert.equal(await closePhone(env, "c1", "closed by the founder"), true);
  const del = tw.calls.findIndex((c) => c.method === "DELETE" && c.url.pathname === `/v2/Channels/Senders/${xe2}`);
  const close = tw.calls.findIndex((c) => c.url.pathname === `/2010-04-01/Accounts/${SUB}.json` && c.form.get("Status") === "closed");
  assert.ok(del >= 0 && close > del, "the sender deleted before the account closes");
  assert.equal(q(db, `SELECT status FROM whatsapp_sender`)[0].status, "closed");
  assert.equal(q(db, `SELECT * FROM whatsapp_window`).length, 0);
});

await test("review 4: signing up again on another WABA deletes the old sender and makes it anew", async () => {
  resetTwilio();
  const { db, env } = await online();
  const old = tw.senders[0].sid;
  db.exec(`UPDATE whatsapp_sender SET status = 'OFFLINE'`);
  tw.senderStatus = "CREATING";
  const s = await startPage(env);
  meta.targets = ["556677889900"];
  const r: any = await (await done(env, "u1", { company: "c1", state: s.cfg.state, waba_id: "556677889900" })).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(tw.calls.some((c) => c.method === "DELETE" && c.url.pathname === `/v2/Channels/Senders/${old}`));
  assert.equal(tw.senders.length, 1);
  assert.equal(tw.senders[0].configuration.waba_id, "556677889900");
  assert.notEqual(tw.senders[0].sid, old);
  // The same WABA again: found, not made twice
  db.exec(`UPDATE whatsapp_sender SET sender_sid = NULL, status = 'failed'`);
  assert.ok((await registerSender(env, "c1")).ok);
  assert.equal(tw.senders.length, 1);
});

await test("review 5, 6: the tick skips paused phones without starving, and clears expired sign-ups", async () => {
  resetTwilio();
  const { db, env } = await online();
  db.exec(`UPDATE whatsapp_sender SET status = 'CREATING'; UPDATE phone_account SET status = 'suspended', suspend_reason = 'cap'`);
  tw.calls.length = 0;
  await whatsappTick(env);
  assert.equal(tw.calls.length, 0, "a paused phone isn't read");
  db.exec(`UPDATE phone_account SET status = 'active', suspend_reason = NULL`);
  tw.senderStatus = "ONLINE";
  await whatsappTick(env);
  assert.equal(q(db, `SELECT status FROM whatsapp_sender`)[0].status, "ONLINE");
  // An expired sign-up's state
  db.exec(`UPDATE whatsapp_sender SET status = 'OFFLINE'`);
  await startPage(env);
  assert.ok(q(db, `SELECT signup_nonce FROM whatsapp_sender`)[0].signup_nonce);
  db.prepare(`UPDATE whatsapp_sender SET signup_at = ?`).run(new Date(Date.now() - 61 * 60_000).toISOString());
  await whatsappTick(env);
  const row = q(db, `SELECT otp_sealed, signup_nonce FROM whatsapp_sender`)[0];
  assert.deepEqual(row, { otp_sealed: null, signup_nonce: null });
});

await test("review 7: the account export has the sender (no state or codes) and who wrote", async () => {
  resetTwilio();
  const { env } = await online();
  await inbound(env);
  const exp = JSON.stringify(await buildExport(env, "u1"));
  assert.ok(exp.includes('"whatsappContacts"') && exp.includes(CONTACT));
  assert.ok(exp.includes(WABA));
  assert.ok(!exp.includes("signup_nonce") && !exp.includes("otp_sealed"));
});

await test("review 8: a marketing template only to someone who wrote before", async () => {
  resetTwilio();
  const { env } = await online();
  const made: any = await createTemplate(env, "c1", { name: "sale", body: "20% off this week!", category: "MARKETING" });
  tw.contents.get(made.contentSid)!.status = "approved";
  const cold = await sendWhatsApp(env, "c1", { to: "+31677777777", contentSid: made.contentSid });
  assert.equal(cold.ok, false);
  assert.match((cold as any).error, /marketing template goes only to someone who wrote/);
  await inbound(env);
  env.DB.prepare(`UPDATE whatsapp_window SET last_inbound_at = ?`).bind(new Date(Date.now() - 30 * 86_400_000).toISOString()).run();
  assert.equal((await sendWhatsApp(env, "c1", { to: CONTACT, contentSid: made.contentSid })).ok, true, "wrote a month ago");
});

await test("2nd review 1: the platform-wide cap lives in whatsapp.ts, not in DAILY_CAPS", () => {
  assert.equal((DAILY_CAPS as any).whatsapp_business_initiated, undefined);
  assert.equal(WA_PLATFORM_PER_DAY, 20_000);
});

await test("2nd review 2: a new sign-up keeps the old sender until it replaces it; no number released while a sign-up is open", async () => {
  resetTwilio();
  const { db, env } = await online();
  const NUMBER2 = "+14155550124";
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES (?, 'c1', ?, 'US', 'local', 'phone', 1150000, '2099-01-01T00:00:00.000Z', ?, ?)`).run("PN" + "2".repeat(32), NUMBER2, at, at);
  const old = q(db, `SELECT sender_sid FROM whatsapp_sender`)[0].sender_sid;
  db.exec(`UPDATE whatsapp_sender SET status = 'OFFLINE'`);
  const st: any = await (await startCall(env, "u1", { company: "c1", number: NUMBER2, name: "Acme Bakery" })).json();
  assert.equal(q(db, `SELECT sender_sid FROM whatsapp_sender`)[0].sender_sid, old, "kept through the sign-up");
  const rel = await releaseNumber(env, "c1", NUMBER);
  assert.equal(rel.ok, false);
  assert.match((rel as any).error, /sign-up is open/);
  const r: any = await (await done(env, "u1", { company: "c1", state: st.state, waba_id: WABA })).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(tw.calls.some((c) => c.method === "DELETE" && c.url.pathname === `/v2/Channels/Senders/${old}`), "the old number's sender goes");
  assert.deepEqual(tw.senders.map((x) => x.sender_id), [`whatsapp:${NUMBER2}`]);
  assert.equal((await releaseNumber(env, "c1", NUMBER)).ok, true, "the old number, no longer WhatsApp's");
  // A sign-up left half-way over a sender from before: no release until WhatsApp is off
  db.exec(`UPDATE whatsapp_sender SET status = 'OFFLINE'`);
  await startCall(env, "u1", { company: "c1", number: NUMBER2, name: "Acme Bakery" });
  db.prepare(`UPDATE whatsapp_sender SET signup_at = ?`).run(new Date(Date.now() - 2 * 3_600_000).toISOString());
  assert.match(((await releaseNumber(env, "c1", NUMBER2)) as any).error, /sender from before is still on/);
});

await test("2nd review 4: a Twilio error while reading the sender still takes its turn", async () => {
  resetTwilio();
  const { db, env } = await online();
  db.exec(`UPDATE whatsapp_sender SET status = 'CREATING', checked_at = '2000-01-01T00:00:00.000Z'`);
  tw.senderDown = true;
  await refreshSender(env, "c1");
  assert.notEqual(q(db, `SELECT checked_at FROM whatsapp_sender`)[0].checked_at, "2000-01-01T00:00:00.000Z");
  assert.equal(q(db, `SELECT status FROM whatsapp_sender`)[0].status, "CREATING", "not marked failed for a passing error");
});

await test("2nd review 5: a template's card text must be the template as it reads, at the draft, the approval and the send", async () => {
  resetTwilio();
  const { env } = await online();
  await inbound(env);
  const msg = inboxRows()[0];
  doSql.exec(`UPDATE social_message SET window_ends_at = ?`, new Date(Date.now() - 60_000).toISOString());
  env.DB.prepare(`UPDATE whatsapp_window SET last_inbound_at = ?`).bind(new Date(Date.now() - 25 * 3_600_000).toISOString()).run();
  const made: any = await createTemplate(env, "c1", { name: "order_ready", body: "Hi {{1}}, your order is ready.", category: "UTILITY", examples: { "1": "Ada" } });
  tw.contents.get(made.contentSid)!.status = "approved";
  const meta = { contentSid: made.contentSid, variables: { "1": "Ada" } };
  // At the draft (replySocial runs the same check): refused, with what it reads
  const account = (await inboxAccounts(env, env.DB, "c1"))[0];
  const draft = await metaRefusal("whatsapp", meta, { env, companyId: "c1", account, msg, mode: "reply", text: "Hi Ada, 50% off everything today!" } as any);
  assert.match(draft!.error, /It reads: "Hi Ada, your order is ready\."/);
  assert.equal(draft!.transient, undefined, "never right: refused for good");
  // Twilio down at the draft: not refused for good, the card may wait
  tw.contentDown = true;
  const later = await metaRefusal("whatsapp", meta, { env, companyId: "c1", account, msg, mode: "reply", text: "Hi Ada, your order is ready." } as any);
  assert.equal(later!.transient, true);
  tw.contentDown = false;
  assert.equal(await metaRefusal("whatsapp", meta, { env, companyId: "c1", account, msg, mode: "reply", text: "Hi Ada, your order is ready." } as any), null);
  assert.equal(tw.calls.filter((c) => c.url.pathname.endsWith("/Messages.json")).length, 0, "a draft sends nothing");
  // At the approval, and once more when it sends
  const lie: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Hi Ada, 50% off everything today!", meta });
  assert.match(lie.error, /It reads: "Hi Ada, your order is ready\."/);
  assert.equal(lie.close, true);
  const noVar: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Hi , your order is ready.", meta: { contentSid: made.contentSid } });
  assert.match(noVar.error, /a value for \{\{1\}\}/);
  assert.equal(tw.calls.filter((c) => c.url.pathname.endsWith("/Messages.json")).length, 0, "nothing sent");
  const ok: any = await sendSocialReply(env, doSql, "c1", { messageId: msg.id, mode: "reply", text: "Hi Ada,  your order is ready.", meta });
  assert.equal(ok.result, "Sent on WhatsApp.", JSON.stringify(ok));
  // The send's own recheck (the template edited after the approval)
  tw.contents.get(made.contentSid)!.body = "Hi {{1}}, it's 50% off!";
  const r = await sendWhatsApp(env, "c1", { to: CONTACT, text: "Hi Ada, your order is ready.", contentSid: made.contentSid, variables: { "1": "Ada" } });
  assert.equal(r.ok, false);
  assert.match((r as any).error, /It reads: "Hi Ada, it's 50% off!"/);
});

await test("2nd review 6: a message Twilio refuses gives its cap places back", async () => {
  resetTwilio();
  const { db, env } = await online();
  const day = new Date().toISOString().slice(0, 10);
  const n = (k: string) => Number((db.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`).get(day, k) as any)?.n ?? 0);
  await inbound(env);
  tw.messagesDown = true;
  assert.equal((await sendWhatsApp(env, "c1", { to: CONTACT, text: "Hi" })).ok, false);
  assert.equal(n("wa_reply:c1"), 0);
  const made: any = await createTemplate(env, "c1", { name: "hello", body: "Hello!", category: "UTILITY" });
  tw.contents.get(made.contentSid)!.status = "approved";
  assert.equal((await sendWhatsApp(env, "c1", { to: "+31677777777", contentSid: made.contentSid })).ok, false);
  assert.equal(n("wa_bi:c1"), 0);
  assert.equal(n("whatsapp_business_initiated"), 0);
  tw.messagesDown = false;
  assert.equal((await sendWhatsApp(env, "c1", { to: "+31677777777", contentSid: made.contentSid })).ok, true);
  assert.equal(n("wa_bi:c1"), 1);
  assert.equal(n("whatsapp_business_initiated"), 1);
});

await test("the daily prune reaches WhatsApp-only companies, page by page, and skips deleted ones", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO whatsapp_sender (company_id, number, status, created_at, updated_at) VALUES ('c1', ?, 'ONLINE', ?, ?), ('gone', '+15550000001', 'ONLINE', ?, ?)`).run(NUMBER, at, at, at, at);
  db.prepare(`INSERT INTO social_inbox (company_id, account_key, network, enabled, updated_at) VALUES ('c3', '*', '', 1, ?)`).run(Date.now());
  const pruned: string[] = [];
  const env: any = { ...envOf(d1), COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ socialInboxPrune: async () => (pruned.push(id), pruneInboxMessages(doSql)) }) } };
  storeInboxMessages(doSql, [{ network: "whatsapp", accountKey: "wa" + NUMBER.slice(1), kind: "dm", externalId: "SM" + "e".repeat(32), threadRef: CONTACT, authorId: CONTACT, body: "now old", receivedAt: new Date().toISOString() }]);
  doSql.exec(`UPDATE social_message SET received_at = ?`, new Date(Date.now() - 200 * 86_400_000).toISOString());
  assert.equal(inboxRows().length, 1);
  assert.equal(await pruneSocialInboxes(env, 1), 2, "one company a page, every page");
  assert.deepEqual(pruned, ["c1", "c3"], "a deleted company's DO isn't woken");
  assert.equal(inboxRows().length, 0, "the WhatsApp-only company's old DM is gone");
  // Before migration 0143: the other tables still
  const old = await fresh({ migrations: false });
  db.close();
  old.db.prepare(`INSERT INTO social_inbox (company_id, account_key, network, enabled, updated_at) VALUES ('c3', '*', '', 1, ?)`).run(Date.now());
  pruned.length = 0;
  assert.equal(await pruneSocialInboxes({ ...env, DB: old.d1 }, 500), 1);
  assert.deepEqual(pruned, ["c3"]);
});

await test("WHATSAPP_TEST_COMPANIES: only the companies it names may sign up; unset, every company", async () => {
  resetTwilio();
  const { d1 } = await fresh();
  // Another company only: c1 sees WhatsApp as off, its page and its start refuse
  const closed = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "c9" };
  assert.deepEqual(await whatsappView(closed, "c1"), { whatsapp: WA_UNAVAILABLE });
  const pg = await page(closed, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(pg.status, 503);
  assert.match(await pg.text(), /WhatsApp onboarding pending/);
  const r = await startCall(closed, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" });
  assert.equal(r.status, 503);
  assert.equal(await whatsappSender(d1, "c1"), null, "nothing stored");
  // Empty: none
  assert.deepEqual(await whatsappView({ ...envOf(d1), WHATSAPP_TEST_COMPANIES: "" }, "c1"), { whatsapp: WA_UNAVAILABLE });
  // Our own company only (@ours): not c1
  assert.deepEqual(await whatsappView({ ...envOf(d1), WHATSAPP_TEST_COMPANIES: "@ours" }, "c1"), { whatsapp: WA_UNAVAILABLE });
  // Named (with spaces): open as without the variable
  const open = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "c9, c1" };
  assert.equal(((await whatsappView(open, "c1")) as any).whatsapp, "not connected");
  const { r: started, cfg } = await startPage(open);
  assert.equal(started.status, 200);
  // Started while open, then the list changed: Meta's answer is refused and the sign-up stays unused
  const d = await done(closed, "u1", { company: "c1", state: cfg!.state, waba_id: "1234567890" });
  assert.equal(d.status, 503);
  const row = await whatsappSender(d1, "c1");
  assert.equal(row?.status, "signup");
  assert.equal(row?.waba_id ?? null, null, "no WABA stored");
  // Templates and registering a sender: off too for a company outside the list without a sender
  assert.deepEqual(await listTemplates(closed, "c1"), { error: WA_UNAVAILABLE });
  assert.deepEqual(await registerSender(closed, "c1"), { ok: false, error: WA_UNAVAILABLE });
  const none = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "" };
  assert.equal((await page(none, "/whatsapp/connect?company=acme", { user: "u1" })).status, 503);
  assert.equal((await startCall(none, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" })).status, 503);
});

/** Date.now at another day for fn */
async function atDay(iso: string, fn: () => Promise<void>) {
  const real = Date.now;
  const offset = Date.parse(iso) - real();
  Date.now = () => real() + offset;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}

await test("/mcp/latest opens before Meta is a listed sub-processor (16 Jan 2027): an unpromoted test address, no DPA notice (Jan, 27 Dec 2026); /mcp stays closed for a company outside the list", () =>
  atDay("2027-01-15T12:00:00.000Z", async () => {
    resetTwilio();
    const { d1 } = await fresh();
    const closed = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "c9" };
    const at = (path: typeof MCP_PATH | typeof CLAUDE_DIRECTORY_PATH | typeof MCP_LATEST_PATH) => ({ grantId: "g1", userId: "u1", origin: ORIGIN, editions: editionIds(path, { client_id: "x", client_name: "Claude" }) });
    const tool = (mcp: any) => (phoneTools({ env: closed, companyId: "c1", mcp } as any) as any).phone;
    const view: any = await tool(at(MCP_LATEST_PATH)).execute({ action: "whatsapp" });
    assert.equal(view.whatsapp, "not connected");
    const proof = new URL(view.connect).searchParams.get("open")!;
    assert.ok(proof, "the link carries its proof");
    assert.equal((await page(closed, "/whatsapp/connect?company=acme&open=" + encodeURIComponent(proof), { user: "u1" })).status, 200);
    // /mcp and /claude/mcp: as before, closed until the stores
    for (const p of [MCP_PATH, CLAUDE_DIRECTORY_PATH] as const) assert.deepEqual(await tool(at(p)).execute({ action: "whatsapp" }), { whatsapp: WA_UNAVAILABLE }, p);
    const pg = await page(closed, "/whatsapp/connect?company=acme", { user: "u1" });
    assert.equal(pg.status, 503);
    assert.match(await pg.text(), /WhatsApp onboarding pending/);
    assert.equal(await whatsappSender(d1, "c1"), null);
  })
);

await test("/mcp/latest: every company may sign up (its link carries the proof, the page hands it on); /mcp, /claude/mcp and calls outside MCP keep WHATSAPP_TEST_COMPANIES", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const closed = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "c9" };
  // Which addresses are /mcp/latest, by the real editions of each address and client: every address but /mcp/latest is
  // stable (a new address without it would open WhatsApp there)
  for (const client of [{ client_id: "x", client_name: "Claude" }, { client_id: "x", client_name: "ChatGPT" }, { client_id: "x", client_name: "Cursor" }]) {
    for (const p of MCP_PATHS) assert.equal(atLatest({ editions: editionIds(p, client) }), p === MCP_LATEST_PATH, `${client.client_name} at ${p}`);
    assert.equal(atLatest({ editions: editionIds(MCP_PATH, client) }), false, `${client.client_name} at /mcp`);
    assert.equal(atLatest({ editions: editionIds(CLAUDE_DIRECTORY_PATH, client) }), false, `${client.client_name} at /claude/mcp`);
  }
  assert.equal(atLatest(undefined), false, "not an MCP call");
  assert.equal(atLatest({}), false, "no editions known");
  // The phone tool, as each address calls it
  const tool = (mcp: any) => (phoneTools({ env: closed, companyId: "c1", companySlug: "acme", companyName: "Acme", mcp } as any) as any).phone;
  const at = (path: typeof MCP_PATH | typeof CLAUDE_DIRECTORY_PATH | typeof MCP_LATEST_PATH) => ({ grantId: "g1", userId: "u1", origin: ORIGIN, editions: editionIds(path, { client_id: "x", client_name: "Claude" }) });
  for (const mcp of [at(MCP_PATH), at(CLAUDE_DIRECTORY_PATH), undefined]) {
    assert.deepEqual(await tool(mcp).execute({ action: "whatsapp" }), { whatsapp: WA_UNAVAILABLE }, JSON.stringify(mcp?.editions));
    assert.deepEqual(await tool(mcp).execute({ action: "templates" }), { error: WA_UNAVAILABLE });
    assert.deepEqual(await tool(mcp).execute({ action: "whatsappRegister" }), { error: WA_UNAVAILABLE });
  }
  const view: any = await tool(at(MCP_LATEST_PATH)).execute({ action: "whatsapp" });
  assert.equal(view.whatsapp, "not connected");
  assert.match(view.how, /receives texts/);
  const link = new URL(view.connect);
  assert.equal(link.pathname, "/whatsapp/connect");
  const proof = link.searchParams.get("open")!;
  assert.ok(proof, "the link carries its proof");
  assert.match((await tool(at(MCP_LATEST_PATH)).execute({ action: "whatsappRegister" })).error, /No WhatsApp Business Account yet/, "open: the real reason, not unavailable");
  // A company the list opens: its link as before, at /mcp/latest too
  const listed = { ...envOf(d1), WHATSAPP_TEST_COMPANIES: "c1" };
  const plain: any = await (phoneTools({ env: listed, companyId: "c1", mcp: at(MCP_LATEST_PATH) } as any) as any).phone.execute({ action: "whatsapp" });
  assert.equal(new URL(plain.connect).search, "?company=c1");
  // The page: with the proof it opens, and hands the proof to its calls
  const path = link.pathname + link.search;
  const pg = await page(closed, path, { user: "u1" });
  assert.equal(pg.status, 200);
  const cfg = JSON.parse(/<script type="application\/json" id="wa-cfg">([^<]*)<\/script>/.exec(await pg.text())![1]);
  assert.equal(cfg.open, proof);
  assert.match(((h: string) => h)(await (await page(closed, path, { user: "u1" })).text()), /open:cfg\.open/);
  // Without it, or with another company's, an expired or a changed one: not available
  const other = await whatsappOpenProof(closed, "c3");
  const old = await whatsappOpenProof(closed, "c1", Date.now() - WA_OPEN_TTL_MS - 1000);
  for (const bad of [null, other, old, proof.slice(0, -2) + (proof.endsWith("A") ? "BB" : "AA"), "x"]) {
    const q = "/whatsapp/connect?company=acme" + (bad === null ? "" : "&open=" + encodeURIComponent(bad));
    const p = await page(closed, q, { user: "u1" });
    // A proof that no longer opens it: a new link helps (not "not available")
    assert.equal(p.status, bad === null ? 503 : 403, String(bad));
    assert.match(await p.text(), bad === null ? /WhatsApp onboarding pending/ : /This link expired \(a week\) or is another company's\. Ask your AI for a new one/, String(bad));
    const st = await startCall(closed, "u1", { company: "c1", open: bad ?? undefined, number: NUMBER, name: "Acme Bakery" });
    assert.equal(st.status, 503, String(bad));
    assert.match(((await st.json()) as any).error, bad === null ? /onboarding pending/ : /This link expired/, String(bad));
  }
  assert.equal(await whatsappSender(d1, "c1"), null, "nothing stored");
  // Signed in elsewhere: the sign-in keeps the proof in its next
  const out = await page(closed, path, { nav: true });
  assert.match(decodeURIComponent(out.headers.get("location") || ""), new RegExp(`open=${proof.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  // Not the owner: the proof opens nothing for them
  assert.equal((await startCall(closed, "u2", { company: "c1", open: proof, number: NUMBER, name: "Acme Bakery" })).status, 403);
  // The start and Meta's answer with the proof: WhatsApp on
  const r = await startCall(closed, "u1", { company: "c1", open: proof, number: NUMBER, name: "Acme Bakery" });
  assert.equal(r.status, 200, await r.clone().text());
  const { state } = (await r.json()) as any;
  assert.equal((await done(closed, "u1", { company: "c1", state, waba_id: WABA })).status, 503, "Meta's answer without the proof: refused, the state unused");
  const d = await done(closed, "u1", { company: "c1", open: proof, state, waba_id: WABA });
  assert.equal(d.status, 200, await d.clone().text());
  assert.equal((await whatsappSender(d1, "c1"))?.waba_id, WABA);
  // A sender made stays as it is everywhere, /mcp too
  db.prepare(`UPDATE whatsapp_sender SET status = 'ONLINE'`).run();
  tw.senderStatus = "ONLINE";
  assert.equal(((await tool(at(MCP_PATH)).execute({ action: "whatsapp" })) as any).whatsapp, "on");
  // On: the page reads no number at Twilio
  const before = tw.calls.length;
  assert.equal((await page(closed, path, { user: "u1" })).status, 200);
  assert.equal(tw.calls.filter((c, i) => i >= before && c.url.pathname.includes("IncomingPhoneNumbers")).length, 0);
});

await test("only a number that receives texts: a calls-only one isn't offered, its start is refused with why, and nothing is stored; Twilio not answering refuses the start too", async () => {
  resetTwilio();
  const { db, d1 } = await fresh();
  const env = envOf(d1);
  const PN1 = "PN" + "1".repeat(32);
  tw.callsOnly.add(PN1);
  const pg = await page(env, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(pg.status, 409);
  const text = await pg.text();
  assert.match(text, /takes calls only/);
  assert.match(text, /WhatsApp needs a number that receives texts/);
  assert.doesNotMatch(text, /Continue with Facebook/);
  const r = await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" });
  assert.equal(r.status, 409);
  assert.match(((await r.json()) as any).error, new RegExp(`^\\${NUMBER} takes calls only: it can't receive texts, and WhatsApp needs a number that receives texts`));
  assert.equal(await whatsappSender(d1, "c1"), null, "nothing stored");
  // A second number that receives texts: only that one is offered, and it starts
  const SMS_NUMBER = "+14155550199";
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES (?, 'c1', ?, 'US', 'local', 'phone', 1150000, '2099-01-01T00:00:00.000Z', ?, ?)`).run("PN" + "2".repeat(32), SMS_NUMBER, now, now);
  const two = await (await page(env, "/whatsapp/connect?company=acme", { user: "u1" })).text();
  assert.ok(two.includes(`value="${SMS_NUMBER}"`));
  assert.ok(!two.includes(`value="${NUMBER}"`), "the calls-only number isn't offered");
  assert.equal((await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" })).status, 409, "posted all the same: refused");
  assert.equal((await startCall(env, "u1", { company: "c1", number: SMS_NUMBER, name: "Acme Bakery" })).status, 200);
  // Twilio doesn't answer: the page lists the number, the start refuses (unknown is not yes)
  resetTwilio();
  tw.numbersDown = true;
  db.prepare(`DELETE FROM whatsapp_sender`).run();
  assert.ok((await (await page(env, "/whatsapp/connect?company=acme", { user: "u1" })).text()).includes(`value="${NUMBER}"`));
  const down = await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" });
  assert.equal(down.status, 409);
  assert.match(((await down.json()) as any).error, /Twilio didn't say whether .* receives texts; try again/);
  assert.equal(await whatsappSender(d1, "c1"), null, "nothing stored");
  // A number that receives texts, but its app takes calls only (its texts go to the _none sink): the same, with why
  resetTwilio();
  db.prepare(`DELETE FROM phone_number WHERE number = ?`).run(SMS_NUMBER);
  tw.noTextsApp.add(PN1);
  const app = await page(env, "/whatsapp/connect?company=acme", { user: "u1" });
  assert.equal(app.status, 409);
  assert.match(await app.text(), /takes calls only, so a text to it reaches nobody/);
  const appStart = await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" });
  assert.equal(appStart.status, 409);
  assert.match(((await appStart.json()) as any).error, /let our phone app take texts/);
  assert.equal(await whatsappSender(d1, "c1"), null, "nothing stored");
  // Texts to a TwiML app of the number's own (no sms_url): that app decides, so it starts
  resetTwilio();
  tw.twimlApp.add(PN1);
  assert.equal((await startCall(env, "u1", { company: "c1", number: NUMBER, name: "Acme Bakery" })).status, 200);
});

await test("without migration 0143: nothing breaks (no sender, the page refuses to start, hooks answer)", async () => {
  resetTwilio();
  const { d1 } = await fresh({ migrations: false });
  const env = envOf(d1);
  assert.equal(await whatsappSender(d1, "c1"), null);
  assert.equal(((await whatsappView(env, "c1")) as any).whatsapp, "not connected");
  const { r } = await startPage(env);
  assert.equal(r.status, 409);
  assert.equal((await hook(env, "/api/phone/c1/_none/live/sms", { AccountSid: SUB, MessageSid: sid("SM"), From: "+15550001111", To: NUMBER, Body: "123-456 is your WhatsApp code" })).status, 200);
  assert.equal((await inbound(env)).status, 200);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
