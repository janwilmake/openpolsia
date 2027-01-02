// Tests for phone (src/capabilities/phone/): "phone" in openpolsia.json,
// Twilio's webhook signature, turning phone on (subaccount, dialing
// permissions, the restricted key and its fallback, the cap's trigger, a
// setup that stopped half-way), numbers (search, buy charged to the
// wallet first and given back when Twilio refuses, assign, release),
// metering (charged once per day, differences later), the stops (cap,
// wallet, plan; resumed; closed after the grace), the hook (signature,
// account, forwarding, the trigger), compliance steps, the tools' roles,
// and the add-phone template app run through deliverPhone with
// phoneRequest. Twilio and Resend are faked; any other request fails.
// Node's SQLite stands in for D1, with every migration applied.
// Run: node scripts/check.mjs phone
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parsePhoneSetting } from "../src/capabilities/phone/phone-settings";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { twilioSignature, validTwilioRequest, appPhoneSecret, phoneHookSignature } from "../src/capabilities/phone/twilio";
import {
  enablePhone,
  buyNumber,
  searchNumbers,
  assignNumber,
  releaseNumber,
  meterPhoneUsage,
  phoneTick,
  phoneHandedOver,
  setDailyCap,
  phoneAccount,
  phoneView,
  activeAccount,
  suspendPhone,
  pausedByOldRule,
  resumeForEu,
  liveNumbers,
  addMonth,
  PHONE,
  PHONE_KEY_POLICY,
  PHONE_KEY_POLICY_CORE,
  PHONE_MARKUP_BPS,
  type PhoneEnv
} from "../src/capabilities/phone/phone";
import { loadPhoneKey, phoneAppEnv } from "../src/capabilities/phone/phone-keys";
import { handlePhoneHook } from "../src/capabilities/phone/phone-hook";
import { planPhoneMove } from "../src/capabilities/phone/phone-move";
import { resetCompanyRegions } from "../src/platform/company-region";
import { forgetOutsideEu, outsideEuState } from "../src/platform/outside-eu";
import { issueToken } from "../src/platform/one-time";
import { afterOutsideEuChange, setOutsideEuBlock } from "../src/platform/outside-eu-switch";
import { phoneCompliance } from "../src/capabilities/phone/phone-compliance";
import { toolRole } from "../src/platform/tool-roles";
import { fakeCompany } from "./app-fakes";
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
const DAY = 86_400_000;
const AUTH = "test-auth-secret";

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

function freshDb(walletUsd = 50) {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
  `);
  setPaid(db, "u1");
  if (walletUsd) db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 'pi:test', ?)`).run(walletUsd * 1_000_000, now);
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const balance = (db: DatabaseSync) => Number((db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS b FROM wallet_ledger WHERE user_id = 'u1'`).get() as any).b) / 1e6;

// ---------- Twilio and Resend, faked ----------

const MAIN = { sid: "AC" + "0".repeat(32), key: "SK" + "1".repeat(32), secret: "main-secret-value", token: "main-auth-token-value" };
const SUB0 = "AC" + "a".repeat(32);
/** The subaccount Twilio made last (a new one after a close) */
let SUB = SUB0;
const SUB_TOKEN = "subaccount-auth-token-0123456789";
interface Call {
  method: string;
  url: URL;
  form: URLSearchParams;
  user: string;
}
let tw: {
  calls: Call[];
  accountStatus: string;
  badPerms?: string[];
  keyPolicy?: string[];
  buyRefuse: boolean;
  dayUsage: Record<string, { total: number; numbers: number }>;
  today: number;
  numbers: Map<string, any>;
  countries: { iso_code: string; low_risk_numbers_enabled: boolean; high_risk_special_numbers_enabled: boolean; high_risk_tollfraud_numbers_enabled: boolean }[];
  failStep: string | null;
  running: { sid: string; status: string; start_time: string; direction?: string; parent_call_sid?: string }[];
  buyTimeout: boolean;
  lostAccount?: boolean;

  createdName?: string;
};
function resetTwilio() {
  SUB = SUB0;
  tw = {
    calls: [],
    accountStatus: "active",

    buyRefuse: false,
    dayUsage: {},
    today: 0,
    numbers: new Map(),
    countries: [
      { iso_code: "US", low_risk_numbers_enabled: true, high_risk_special_numbers_enabled: true, high_risk_tollfraud_numbers_enabled: false },
      { iso_code: "CU", low_risk_numbers_enabled: true, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: true },
      { iso_code: "DE", low_risk_numbers_enabled: false, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false },
      { iso_code: "FR", low_risk_numbers_enabled: true, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false },
      { iso_code: "BR", low_risk_numbers_enabled: false, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false }
    ],
    failStep: null,
    running: [],
    buyTimeout: false
  };
}
resetTwilio();
const emails: any[] = [];
const bad = (status: number, message: string, code = 20001) => Response.json({ code, message, status }, { status });

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname === "api.resend.com") {
    emails.push(await req.json());
    return Response.json({ id: `em_${emails.length}` });
  }
  if (!url.hostname.endsWith("twilio.com")) throw new Error("no internet in tests: " + url.hostname);
  const auth = atob((req.headers.get("authorization") || "").replace(/^Basic /, ""));
  const user = auth.split(":")[0];
  const pass = auth.slice(user.length + 1);
  const ct = req.headers.get("content-type") || "";
  const form = req.method === "POST" && !ct.includes("multipart") ? new URLSearchParams(await req.text()) : new URLSearchParams(url.search);
  tw.calls.push({ method: req.method, url, form, user });
  const p = url.pathname;
  const isMain = user === MAIN.key && pass === MAIN.secret;
  const isOwner = user === MAIN.sid && pass === MAIN.token;
  // Twilio blanks every auth_token for API keys; the main account's own token gets it
  const tok = isOwner ? SUB_TOKEN : "";
  const isSub = user === SUB && pass === SUB_TOKEN;
  const isKey = user === "SK" + "c".repeat(32) && pass === "restricted-key-secret-xyz";
  if (url.hostname === "api.twilio.com") {
    if (p === "/2010-04-01/Accounts.json" && req.method === "GET") {
      const name = tw.createdName || (tw.lostAccount ? form.get("FriendlyName") : null);
      return Response.json({ accounts: name && name === form.get("FriendlyName") ? [{ sid: SUB, friendly_name: name, status: tw.accountStatus, auth_token: tok }] : [] });
    }
    if (p === "/2010-04-01/Accounts.json" && req.method === "POST") {
      if (!isMain && !isOwner) return bad(401, "auth");
      if (tw.failStep === "account") return bad(500, "down");
      tw.createdName = form.get("FriendlyName")!;
      // The last one closed: a new subaccount, its own SID
      if (tw.accountStatus === "closed") {
        SUB = "AC" + "b".repeat(32);
        tw.accountStatus = "active";
      }
      return Response.json({ sid: SUB, auth_token: tok, status: "active", friendly_name: form.get("FriendlyName") });
    }
    if (p === `/2010-04-01/Accounts/${SUB}.json`) {
      if (!isMain && !isOwner) return bad(401, "only the main account manages accounts");
      if (req.method === "POST" && form.get("Status")) tw.accountStatus = form.get("Status")!;
      return Response.json({ sid: SUB, auth_token: tok, status: tw.accountStatus });
    }
    if (!p.startsWith(`/2010-04-01/Accounts/${SUB}/`)) return bad(404, "no such account");
    // A suspended or closed subaccount refuses its own credentials; the main
    // account's token reads it (a Main key gets 70004)
    if (tw.accountStatus !== "active" && (isSub || isKey)) return bad(401, "account is not active", 20003);
    if (isMain) return bad(403, "The provided key does not have the permissions to access this endpoint", 70004);
    if (!isSub && !isOwner && !(isKey && /\/(Calls|Recordings|Messages)/.test(p))) return bad(401, "subaccount credentials expected");
    const rest = p.slice(`/2010-04-01/Accounts/${SUB}`.length);
    if (isKey && /^\/(Calls|Recordings|Messages)/.test(rest)) {
      if (rest === "/Calls.json" && req.method === "POST") return Response.json({ sid: "CA" + "8".repeat(32), status: "queued" });
      if (rest === "/Messages.json" && req.method === "POST") return form.get("To") === "+14155550188" ? bad(400, "Attempt to send to unsubscribed recipient", 21610) : Response.json({ sid: "SM" + "8".repeat(32), status: "queued" });
      return bad(404, "fake: " + rest);
    }
    if (rest === "/Usage/Triggers.json") {
      if (tw.failStep === "trigger") return bad(500, "down");
      return Response.json({ sid: "UT" + "1".repeat(32), trigger_value: form.get("TriggerValue") });
    }
    if (/^\/Usage\/Triggers\/UT\w+\.json$/.test(rest)) return new Response(null, { status: 204 });
    if (rest === "/Usage/Records/Daily.json") {
      const d = tw.dayUsage[form.get("StartDate") || ""] || { total: 0, numbers: 0 };
      return Response.json({ usage_records: [{ category: "totalprice", price: String(d.total), price_unit: "usd" }, { category: "phonenumbers", price: String(d.numbers), price_unit: "usd" }, { category: "calls", price: String(d.total - d.numbers), price_unit: "usd" }] });
    }
    if (rest === "/Usage/Records/Today.json") return Response.json({ usage_records: [{ category: "totalprice", price: String(tw.today), price_unit: "usd" }] });
    // As Twilio live (8 Dec 2026): no NL local numbers in the API, mobile ones there
    if (rest === "/AvailablePhoneNumbers/NL/Local.json") return bad(404, `The requested resource /2010-04-01/Accounts/${SUB}${rest} was not found`, 20404);
    if (rest === "/AvailablePhoneNumbers/NL.json") return Response.json({ country_code: "NL", subresource_uris: { mobile: "/m.json", toll_free: "/t.json" } });
    if (rest.startsWith("/AvailablePhoneNumbers/XX")) return bad(404, `The requested resource /2010-04-01/Accounts/${SUB}${rest} was not found`, 20404);
    if (rest.startsWith("/AvailablePhoneNumbers/NL/Mobile.json")) return Response.json({ available_phone_numbers: [{ phone_number: "+3197010259755", iso_country: "NL", address_requirements: "any", capabilities: { voice: true, SMS: true } }] });
    if (rest.startsWith("/AvailablePhoneNumbers/US/Local.json") && form.get("AreaCode") === "999") return Response.json({ available_phone_numbers: [] });
    if (rest.startsWith("/AvailablePhoneNumbers/US/Local.json")) {
      return Response.json({ available_phone_numbers: [{ phone_number: "+14155550100", locality: "San Francisco", region: "CA", iso_country: "US", address_requirements: "none", capabilities: { voice: true, SMS: true } }] });
    }
    if (rest === "/IncomingPhoneNumbers.json" && req.method === "POST") {
      if (tw.buyRefuse) return bad(400, "This number requires an Address", 21631);
      if (tw.buyTimeout) {
        tw.numbers.set("PN" + "7".repeat(32), Object.fromEntries(form));
        return bad(504, "gateway timeout");
      }
      const sid = "PN" + String(tw.numbers.size + 1).padStart(32, "0");
      tw.numbers.set(sid, Object.fromEntries(form));
      return Response.json({ sid, phone_number: form.get("PhoneNumber") });
    }
    const pn = /^\/IncomingPhoneNumbers\/(PN\w+)\.json$/.exec(rest);
    if (pn) {
      if (req.method === "DELETE") {
        tw.numbers.delete(pn[1]);
        return new Response(null, { status: 204 });
      }
      tw.numbers.set(pn[1], { ...tw.numbers.get(pn[1]), ...Object.fromEntries(form) });
      return Response.json({ sid: pn[1] });
    }
    if (rest === "/Calls.json") return req.method === "POST" ? Response.json({ sid: "CA" + "8".repeat(32), status: "queued" }) : Response.json({ calls: tw.running.filter((c) => c.status === (form.get("Status") || c.status)) });
    if (rest === "/IncomingPhoneNumbers.json") return Response.json({ incoming_phone_numbers: [...tw.numbers].map(([sid, n]) => ({ sid, phone_number: n.PhoneNumber })).filter((n) => !form.get("PhoneNumber") || n.phone_number === form.get("PhoneNumber")) });
    if (/^\/Calls\/CA\w+\.json$/.test(rest)) return Response.json({ sid: "x", status: form.get("Status") });
    if (rest === "/Addresses.json") return Response.json({ sid: "AD" + "2".repeat(32), validated: true });
    return bad(404, "fake: " + rest);
  }
  if (!isSub) return bad(401, "subaccount credentials expected on " + url.hostname);
  if (url.hostname === "voice.twilio.com") {
    if (p === "/v1/Settings") return Response.json({ dialing_permissions_inheritance: form.get("DialingPermissionsInheritance") === "true" });
    if (p === "/v1/DialingPermissions/Countries") {
      const f = (k: string, field: string) => (form.get(k) === "true" ? (c: any) => c[field] : () => true);
      const list = tw.countries.filter(f("LowRiskNumbersEnabled", "low_risk_numbers_enabled")).filter(f("HighRiskSpecialNumbersEnabled", "high_risk_special_numbers_enabled")).filter(f("HighRiskTollfraudNumbersEnabled", "high_risk_tollfraud_numbers_enabled"));
      return Response.json({ content: list, meta: { key: "content", next_page_url: null } });
    }
    if (p === "/v1/DialingPermissions/BulkCountryUpdates") {
      const ups = JSON.parse(form.get("UpdateRequest") || "[]");
      return Response.json({ update_count: ups.length });
    }
  }
  if (url.hostname === "iam.twilio.com" && /^\/v1\/Keys\/SK\w+$/.test(p) && req.method === "DELETE") return (tw as any).keepsKeys ? bad(500, "try later") : new Response(null, { status: 204 });
  // A policy with a name Twilio doesn't take (tw.badPerms): refused, the key made anyway (as live)
  const badPolicy = () => (tw.badPerms || []).some((b) => (JSON.parse(form.get("Policy") || "{}").allow || []).some((x: string) => x.startsWith(b)));
  if (url.hostname === "iam.twilio.com" && /^\/v1\/Keys\/SK\w+$/.test(p) && req.method === "POST") {
    if (badPolicy()) return bad(400, `bad request when creating policy/assignment for key ${p.split("/").pop()}`, 70002);
    tw.keyPolicy = JSON.parse(form.get("Policy") || "{}").allow;
    return Response.json({ sid: p.split("/").pop() });
  }
  if (url.hostname === "iam.twilio.com" && p === "/v1/Keys") {
    if (form.get("AccountSid") !== SUB || form.get("KeyType") !== "restricted") return bad(400, "bad key request");
    if (badPolicy()) return bad(400, `bad request when creating policy/assignment for key SK${"e".repeat(32)}`, 70002);
    tw.keyPolicy = JSON.parse(form.get("Policy") || "{}").allow;
    return Response.json({ sid: "SK" + "c".repeat(32), secret: "restricted-key-secret-xyz" });
  }
  if (url.hostname === "pricing.twilio.com") return Response.json({ price_unit: "USD", phone_number_prices: [{ number_type: "local", base_price: "1.15", current_price: "1.15" }, { number_type: "mobile", base_price: "7.70", current_price: "7.70" }, { number_type: "toll free", base_price: "2.15", current_price: "2.15" }] });
  if (url.hostname === "lookups.twilio.com") return Response.json({ country_code: "US" });
  if (url.hostname === "numbers.twilio.com") {
    if (p === "/v2/RegulatoryCompliance/Regulations") return Response.json({ results: [{ friendly_name: "NL local business", requirements: { end_user: [{ type: "business", fields: ["business_name"] }], supporting_document: [[{ name: "Business registration", type: "document", accepted_documents: [{ type: "business_registration" }], fields: ["business_name"] }]] } }] });
    if (p === "/v2/RegulatoryCompliance/Bundles") return Response.json({ sid: "BU" + "3".repeat(32), status: "draft" });
    if (p === "/v2/RegulatoryCompliance/EndUsers") return Response.json({ sid: "IT" + "4".repeat(32) });
    if (/ItemAssignments$/.test(p)) return Response.json({ sid: "BV" + "5".repeat(32) });
    if (/Evaluations$/.test(p)) return Response.json({ status: "compliant", results: [] });
    if (/^\/v2\/RegulatoryCompliance\/Bundles\/BU\w+$/.test(p)) return Response.json({ sid: p.split("/").pop(), status: req.method === "POST" ? "pending-review" : "twilio-approved" });
  }
  return bad(404, "fake: " + url.hostname + p);
}) as typeof fetch;

// The company DO, as phone.ts and phone-hook.ts reach it
const doCalls: { path: string; body: any }[] = [];
let doAnswer: any = { status: 200, contentType: "text/xml", body: "<Response><Say>hi</Say></Response>" };
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: () => ({
    fetch: async (r: Request) => {
      const body = r.method === "POST" ? await r.text() : "";
      doCalls.push({ path: new URL(r.url).pathname, body: body ? JSON.parse(body || "{}") : null });
      return Response.json(new URL(r.url).pathname === "/phone/deliver" ? doAnswer : { ok: true });
    }
  })
};

function envOf(d1: D1Database, extra: Record<string, unknown> = {}): PhoneEnv {
  return {
    DB: d1,
    COMPANY_DO,
    BETTER_AUTH_SECRET: AUTH,
    BETTER_AUTH_URL: "https://openpolsia.com",
    RESEND_API_KEY: "re_test",
    ADMIN_EMAILS: "ops@example.com",
    TWILIO_ACCOUNT_SID: MAIN.sid,
    TWILIO_API_KEY_SID: MAIN.key,
    TWILIO_API_KEY_SECRET: MAIN.secret,
    TWILIO_AUTH_TOKEN: MAIN.token,
    ...extra
  } as unknown as PhoneEnv;
}
const callsTo = (re: RegExp, method?: string) => tw.calls.filter((c) => re.test(c.url.hostname + c.url.pathname) && (!method || c.method === method));

// =====================================================================

await test('"phone" in openpolsia.json: true or paths; refused with clashing secrets; only worker paths', () => {
  assert.deepEqual(parsePhoneSetting(true, "f"), { voice: "/phone/voice", sms: "/phone/sms" });
  assert.deepEqual(parsePhoneSetting({ voice: "/in", sms: null }, "f"), { voice: "/in", sms: null });
  for (const bad of [{ voice: "in" }, { voice: "/../x" }, { voice: "//evil" }, { other: 1 }, "yes", 1]) assert.ok("error" in (parsePhoneSetting(bad, "f") as any), JSON.stringify(bad));
  const ok = parseAppSettings(JSON.stringify({ phone: true, email: true }));
  assert.ok(!("error" in ok) && (ok as any).phone.voice === "/phone/voice");
  const clash = parseAppSettings(JSON.stringify({ phone: true, secrets: ["TWILIO_API_SECRET"] }));
  assert.match((clash as any).error, /sets TWILIO_ACCOUNT_SID/);
});

await test("Twilio's signature: Twilio's own example, the port variants, form params, JSON with bodySHA256; a wrong token or tampered body fails", async () => {
  const params: [string, string][] = [["CallSid", "CA1234567890ABCDE"], ["Caller", "+14158675309"], ["Digits", "1234"], ["From", "+14158675309"], ["To", "+18005551212"]];
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  assert.equal(await twilioSignature("12345", url, params), "RSOYDt4T1cUTdK1PDd93/VVr8B8=");
  const body = new URLSearchParams(params).toString();
  const ct = "application/x-www-form-urlencoded";
  assert.ok(await validTwilioRequest("12345", url, "RSOYDt4T1cUTdK1PDd93/VVr8B8=", ct, body));
  assert.ok(await validTwilioRequest("12345", "https://mycompany.com:443/myapp.php?foo=1&bar=2", "RSOYDt4T1cUTdK1PDd93/VVr8B8=", ct, body), "with :443");
  assert.ok(!(await validTwilioRequest("54321", url, "RSOYDt4T1cUTdK1PDd93/VVr8B8=", ct, body)), "another token");
  assert.ok(!(await validTwilioRequest("12345", url, "RSOYDt4T1cUTdK1PDd93/VVr8B8=", ct, body.replace("1234", "9999"))), "tampered");
  assert.ok(!(await validTwilioRequest("12345", url, null, ct, body)), "no header");
  const json = JSON.stringify({ a: 1 });
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const jurl = `https://x.example/hook?bodySHA256=${sha}`;
  const jsig = await twilioSignature("tok", jurl, []);
  assert.ok(await validTwilioRequest("tok", jurl, jsig, "application/json", json));
  assert.ok(!(await validTwilioRequest("tok", jurl, jsig, "application/json", json + " ")), "body changed");
});

await test("the restricted key's policy: what apps need, never numbers, accounts, keys, dialing, Trust Hub or SIP; at most 100", () => {
  assert.ok(PHONE_KEY_POLICY.length <= 100, String(PHONE_KEY_POLICY.length));
  assert.equal(new Set(PHONE_KEY_POLICY).size, PHONE_KEY_POLICY.length);
  for (const p of ["/twilio/voice/calls/create", "/twilio/voice/conferences.participants/create", "/twilio/voice/recordings/read", "/twilio/messaging/messages/create", "/twilio/lookup/phone-numbers/read"]) assert.ok(PHONE_KEY_POLICY.includes(p), p);
  for (const p of PHONE_KEY_POLICY) {
    assert.match(p, /^\/twilio\/[a-z-]+\/[a-z0-9.-]+\/[a-z]+$/, p);
    assert.doesNotMatch(p, /phone-numbers\/(?!read)|active-numbers|available-numbers|regulatory|iam\/|sip\.|byoc|trunk|messaging\/services|a2p|webhooks\/|outgoing-caller-ids\/(create|update|delete)|emergency/, p);
  }
  assert.ok(PHONE_KEY_POLICY_CORE.length >= 10 && PHONE_KEY_POLICY_CORE.every((p) => PHONE_KEY_POLICY.includes(p)));
  assert.equal(PHONE_MARKUP_BPS, 1000, "Twilio's price + 10%, as every resold service");
});

await test("phone on: the card gate and wallet needed; the subaccount (main key), dialing permissions, the restricted key and the cap's trigger (subaccount credentials); secrets sealed; the company DO told", async () => {
  resetTwilio();
  doCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.match(((await enablePhone(env, "c2")) as any).error, /saved card with a monthly top-up or auto-recharge/);
  assert.match(((await enablePhone(envOf(d1, { TWILIO_API_KEY_SECRET: "" }), "c1")) as any).error, /isn't available/);
  const r = await enablePhone(env, "c1");
  assert.ok(r.ok, JSON.stringify(r));
  const row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.status, "active");
  assert.equal(row.account_sid, SUB);
  assert.ok(row.auth_token_sealed && !row.auth_token_sealed.includes(SUB_TOKEN), "sealed");
  assert.ok(row.key_secret_sealed && !row.key_secret_sealed.includes("restricted-key-secret"), "sealed");
  assert.equal(row.dialing_set, 1);
  assert.ok(row.trigger_sid);
  // Who called what
  for (const c of callsTo(/api\.twilio\.com\/2010-04-01\/Accounts(\/AC\w+)?\.json$/)) assert.equal(c.user, MAIN.sid, "the Accounts resource with the main account's token");
  for (const c of tw.calls.filter((c) => !/Accounts\.json$/.test(c.url.pathname))) assert.equal(c.user, SUB, c.url.pathname);
  assert.equal(callsTo(/voice\.twilio\.com\/v1\/Settings/)[0].form.get("DialingPermissionsInheritance"), "false");
  const ups = callsTo(/BulkCountryUpdates/).flatMap((c) => JSON.parse(c.form.get("UpdateRequest")!));
  const us = ups.find((u: any) => u.iso_code === "US");
  assert.deepEqual(us, { iso_code: "US", low_risk_numbers_enabled: true, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false });
  assert.deepEqual(ups.find((u: any) => u.iso_code === "CU"), { iso_code: "CU", low_risk_numbers_enabled: false, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false }, "everything else off");
  assert.equal(ups.find((u: any) => u.iso_code === "DE")?.low_risk_numbers_enabled, true, "ours on");
  assert.deepEqual(ups.map((u: any) => u.iso_code).sort(), ["CU", "DE", "US"], "only what needs a change; no CA (Twilio lists none: US covers +1)");
  const key = callsTo(/iam\.twilio\.com\/v1\/Keys/)[0];
  assert.equal(key.form.get("AccountSid"), SUB);
  assert.deepEqual(JSON.parse(key.form.get("Policy")!), { allow: PHONE_KEY_POLICY });
  const trig = callsTo(/Usage\/Triggers\.json/)[0];
  assert.equal(trig.form.get("UsageCategory"), "totalprice");
  assert.equal(trig.form.get("Recurring"), "daily");
  assert.equal(trig.form.get("TriggerValue"), "9.10", "the $10 cap less the mark-up, at Twilio's price, rounded up");
  assert.equal(trig.form.get("CallbackUrl"), "https://openpolsia.com/api/phone/c1/_trigger");
  assert.ok(doCalls.some((c) => c.path === "/phone/changed"));
  // The apps' env, decrypted only for the company DO
  const k = await loadPhoneKey(env as any, "c1");
  assert.deepEqual({ ...k, origin: k!.origin }, { accountSid: SUB, keySid: "SK" + "c".repeat(32), keySecret: "restricted-key-secret-xyz", origin: "https://openpolsia.com", version: "SK" + "c".repeat(32) });
  const appEnv = await phoneAppEnv(env as any, "c1", "phone", "production", k);
  assert.equal(appEnv.PHONE_URL, "https://openpolsia.com/api/phone/c1/phone/live");
  assert.equal(appEnv.PHONE_SECRET, await appPhoneSecret(AUTH, "c1", "phone", "production"));
  assert.notEqual(appEnv.PHONE_SECRET, await appPhoneSecret(AUTH, "c1", "phone", "preview"));
  assert.ok(!Object.values(appEnv).includes(SUB_TOKEN), "never the auth token");
  // Again: nothing more made
  const n = tw.calls.length;
  assert.ok((await enablePhone(env, "c1")).ok);
  assert.equal(tw.calls.length, n);
  void db;
});

await test("phone on: a setup that stopped continues where it stopped; a key policy Twilio refuses falls back to the core; too little in the wallet stops it", async () => {
  resetTwilio();
  const { d1 } = freshDb();
  const env = envOf(d1);
  tw.failStep = "trigger";
  const r1 = await enablePhone(env, "c1");
  assert.ok(!r1.ok && /continues where it stopped/.test(r1.error));
  assert.equal((await phoneAccount(d1, "c1"))!.status, "setup");
  tw.failStep = null;
  const before = callsTo(/Accounts\.json$/, "POST").length;
  assert.ok((await enablePhone(env, "c1")).ok);
  assert.equal(callsTo(/Accounts\.json$/, "POST").length, before, "no second subaccount");
  assert.equal(callsTo(/iam\.twilio\.com/).length, 1, "no second key");
  // A policy Twilio refuses: the half-made key deleted, the core, then each group it takes
  resetTwilio();
  const f = freshDb();
  tw.badPerms = ["/twilio/voice/insights.", "/twilio/monitor/"];
  assert.ok((await enablePhone(envOf(f.d1), "c1")).ok);
  assert.equal(callsTo(/iam\.twilio\.com\/v1\/Keys\/SKe+$/, "DELETE").length, 1, "the half-made key deleted");
  assert.deepEqual(JSON.parse(callsTo(/iam\.twilio\.com\/v1\/Keys$/, "POST")[1].form.get("Policy")!), { allow: PHONE_KEY_POLICY_CORE });
  assert.deepEqual(
    [...tw.keyPolicy!].sort(),
    PHONE_KEY_POLICY.filter((p) => !p.startsWith("/twilio/voice/insights.") && !p.startsWith("/twilio/monitor/")).sort(),
    "every group Twilio takes, none it refuses"
  );
  // A subaccount made before whose answer was lost: found by its name, not made again
  resetTwilio();
  tw.lostAccount = true;
  const lost = freshDb();
  assert.ok((await enablePhone(envOf(lost.d1), "c1")).ok);
  assert.equal(callsTo(/Accounts\.json$/, "POST").length, 0);
  assert.equal((await phoneAccount(lost.d1, "c1"))!.account_sid, SUB);
  // Only the Main key (Twilio blanks the token for API keys): the SID kept,
  // a clear error; with the main account's token set, the same subaccount goes on
  resetTwilio();
  const nt = freshDb();
  const keyOnly = await enablePhone(envOf(nt.d1, { TWILIO_AUTH_TOKEN: "" }), "c1");
  assert.ok(!keyOnly.ok && /main account's auth token/.test(keyOnly.error), JSON.stringify(keyOnly));
  assert.equal((await phoneAccount(nt.d1, "c1"))!.account_sid, SUB);
  const ntr = await enablePhone(envOf(nt.d1), "c1");
  assert.ok(ntr.ok, JSON.stringify(ntr));
  assert.equal(callsTo(/Accounts\.json$/, "POST").length, 1, "one subaccount");
  assert.equal((await phoneAccount(nt.d1, "c1"))!.status, "active");
  // The main token only for the Accounts resource; the Main key for the rest
  for (const c of tw.calls) {
    if (c.user === MAIN.sid) assert.match(c.url.pathname, /^\/2010-04-01\/Accounts(\/AC\w+)?\.json$/, c.url.pathname);
  }
  // Twilio down at the first step: the claim is let go, so a retry may make it
  resetTwilio();
  tw.failStep = "account";
  const down = freshDb();
  assert.ok(!(await enablePhone(envOf(down.d1), "c1")).ok);
  assert.equal((await phoneAccount(down.d1, "c1"))!.account_sid, null);
  tw.failStep = null;
  assert.ok((await enablePhone(envOf(down.d1), "c1")).ok);
  // The wallet
  resetTwilio();
  const poor = freshDb(5);
  assert.match(((await enablePhone(envOf(poor.d1), "c1")) as any).error, /at least \$10\.00/);
  assert.equal(tw.calls.length, 0);
});

await test("numbers: search with our price; buy charges the first month first, then buys (URLs to the platform, the app's paths); Twilio refusing gives it back; short wallet buys nothing; assign and release", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(12);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  const s = (await searchNumbers(env, "c1", { country: "US", areaCode: "415" })) as any;
  assert.equal(s.monthly, "$1.27", "Twilio's $1.15 + 10%, to the cent");
  assert.equal(s.numbers[0].number, "+14155550100");
  assert.equal(s.numbers[0].needs, null);
  assert.equal(callsTo(/AvailablePhoneNumbers\/US\/Local/)[0].form.get("AreaCode"), "415");
  // Twilio refuses: the month given back
  tw.buyRefuse = true;
  const refused = await buyNumber(env, "c1", { number: "+14155550100" });
  assert.ok(!refused.ok && /Nothing was charged/.test(refused.error));
  assert.equal(balance(db), 12);
  assert.equal(q(db, `SELECT * FROM wallet_ledger WHERE kind = 'phone'`).length, 2, "the charge and its credit back");
  tw.buyRefuse = false;
  // With an app without "phone": refused before anything
  assert.match(((await buyNumber(env, "c1", { number: "+14155550100", app: "phone", routes: null })) as any).error, /doesn't ask for "phone"/);
  const r = await buyNumber(env, "c1", { number: "+14155550100", app: "phone", routes: { voice: "/phone/voice", sms: null } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(Math.round(balance(db) * 100), 1073);
  const bought = [...tw.numbers.values()][0];
  assert.equal(bought.VoiceUrl, "https://openpolsia.com/api/phone/c1/phone/live/phone/voice");
  assert.equal(bought.SmsUrl, "https://openpolsia.com/api/phone/c1/_none/live/sms", "no SMS path: the platform's");
  assert.equal(bought.VoiceFallbackUrl, "https://openpolsia.com/api/phone/c1/_none/live/fallback");
  assert.equal(r.ok && r.number.paid_until.slice(0, 7), new Date(addMonth(Date.now())).toISOString().slice(0, 7));
  assert.match(((await buyNumber(env, "c1", { number: "+14155550100" })) as any).error, /already the company's/);
  // Short: nothing bought
  const n = callsTo(/IncomingPhoneNumbers\.json/, "POST").length;
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'adjustment', -10000000, 'adj:x', ?)`).run(new Date().toISOString());
  assert.match(((await buyNumber(env, "c1", { number: "+14155550111" })) as any).error, /first month costs \$1\.27/);
  assert.equal(callsTo(/IncomingPhoneNumbers\.json/, "POST").length, n);
  // Assign and release
  const a = await assignNumber(env, "c1", { number: "+1 415 555 0100", app: "desk", routes: { voice: "/v", sms: "/s" } });
  assert.ok(a.ok, JSON.stringify(a));
  assert.equal([...tw.numbers.values()][0].SmsUrl, "https://openpolsia.com/api/phone/c1/desk/live/s");
  assert.ok((await releaseNumber(env, "c1", "+14155550100")).ok);
  assert.equal(tw.numbers.size, 0);
  assert.equal((await liveNumbers(d1, "c1")).length, 0);
  assert.match(((await releaseNumber(env, "c1", "+14155550100")) as any).error, /Not one of the company's/);
});

await test("metering: each day charged once (less the numbers' fees), later differences charged, an empty wallet stops phone with an email", async () => {
  resetTwilio();
  emails.length = 0;
  const { db, d1 } = freshDb(20);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  const now = Date.now();
  const d1s = new Date(now - DAY).toISOString().slice(0, 10);
  const d2s = new Date(now - 2 * DAY).toISOString().slice(0, 10);
  tw.dayUsage[d1s] = { total: 3.15, numbers: 1.15 };
  tw.dayUsage[d2s] = { total: 1, numbers: 0 };
  const r = await meterPhoneUsage(env, now);
  assert.equal(r.micros, 3_300_000, "Twilio's $3 + 10%");
  assert.equal(balance(db), 16.7);
  assert.equal((await meterPhoneUsage(env, now)).micros, 0, "a rerun charges nothing");
  tw.dayUsage[d1s] = { total: 3.65, numbers: 1.15 };
  assert.equal((await meterPhoneUsage(env, now)).micros, 550_000, "the difference, + 10%");
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'phone' AND day = ?`, d1s)[0].n, 2);
  // Usage beyond the wallet: booked anyway (it happened), then phone stops
  tw.dayUsage[d2s] = { total: 30, numbers: 0 };
  tw.running = [{ sid: "CA" + "9".repeat(32), status: "in-progress", start_time: new Date().toUTCString() }];
  await meterPhoneUsage(env, now);
  assert.ok(balance(db) < 0);
  const row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.status, "suspended");
  assert.equal(row.suspend_reason, "wallet");
  assert.equal(tw.accountStatus, "suspended");
  assert.ok(callsTo(/Calls\/CA\w+\.json/, "POST").some((c) => c.form.get("Status") === "completed"), "calls in progress ended");
  assert.match(emails.at(-1).subject, /phone is paused/);
  assert.match(emails.at(-1).text, /wallet is empty/);
});

await test("the 15-minute tick: the cap stops for the day and lifts the next; months renewed or the account stopped; credit resumes it; after the grace it is closed; a deleted company at once", async () => {
  resetTwilio();
  emails.length = 0;
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  assert.ok((await buyNumber(env, "c1", { number: "+14155550100" })).ok);
  // Noon UTC today: a minute later is still the same UTC day, whenever the test runs
  const t0 = Math.floor(Date.now() / DAY) * DAY + DAY / 2;
  // The cap
  tw.today = 9.5; // Twilio's $9.50 is $10.45 with the mark-up: the $10 cap counts our price
  await phoneTick(env, t0);
  assert.equal((await phoneAccount(d1, "c1"))!.suspend_reason, "cap");
  assert.match(emails.at(-1).text, /daily spend cap/);
  await phoneTick(env, t0 + 60_000);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "suspended", "not the same day");
  tw.today = 0;
  await phoneTick(env, t0 + DAY);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
  assert.equal(tw.accountStatus, "active");
  // A month up, paid
  const n = (await liveNumbers(d1, "c1"))[0];
  const due = Date.parse(n.paid_until) + 1000;
  const before = balance(db);
  await phoneTick(env, due);
  assert.equal(Math.round((before - balance(db)) * 100), 127, "the month as bought");
  assert.equal((await liveNumbers(d1, "c1"))[0].paid_until, new Date(addMonth(Date.parse(n.paid_until))).toISOString());
  await phoneTick(env, due + 1000);
  assert.equal(Math.round((before - balance(db)) * 100), 127, "once");
  // A month up, unpaid: stopped, numbers up for release
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'adjustment', ?, 'adj:y', ?)`).run(-Math.round(balance(db) * 1e6), new Date().toISOString());
  const n2 = (await liveNumbers(d1, "c1"))[0];
  const due2 = Date.parse(n2.paid_until) + 1000;
  await phoneTick(env, due2);
  let row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.suspend_reason, "wallet");
  assert.ok((await liveNumbers(d1, "c1"))[0].release_after);
  // Credit: the month charged, then resumed
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 20000000, 'pi:more', ?)`).run(new Date().toISOString());
  await phoneTick(env, due2 + 60_000);
  row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.status, "active");
  assert.equal((await liveNumbers(d1, "c1"))[0].release_after, null);
  // Empty again and past the grace: closed, numbers released
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'adjustment', ?, 'adj:z', ?)`).run(-Math.round(balance(db) * 1e6) - 1, new Date().toISOString());
  const t3 = Date.parse((await liveNumbers(d1, "c1"))[0].paid_until) + 1000;
  await phoneTick(env, t3);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "suspended");
  await phoneTick(env, t3 + (PHONE.graceDays - 1) * DAY);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "suspended", "within the grace");
  await phoneTick(env, t3 + PHONE.graceDays * DAY + 1000);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "closed");
  assert.equal(tw.accountStatus, "closed");
  assert.equal((await liveNumbers(d1, "c1")).length, 0);
  assert.match(emails.at(-1).subject, /released/);
  // A deleted company: closed at once
  resetTwilio();
  const g = freshDb(30);
  assert.ok((await enablePhone(envOf(g.d1), "c1")).ok);
  g.db.exec(`DELETE FROM "company" WHERE id = 'c1'`);
  await phoneTick(envOf(g.d1));
  assert.equal((await phoneAccount(g.d1, "c1"))!.status, "closed");
});

await test("a handover: an owner without a card has the phone stopped at once, with all the days to add one; one with a card keeps it running", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  assert.ok((await buyNumber(env, "c1", { number: "+14155550100" })).ok);
  await phoneHandedOver(env, "c1");
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active", "the new owner has a card");
  setPaid(db, "u1", false);
  const t0 = Date.now();
  await phoneHandedOver(env, "c1", t0);
  let row = (await phoneAccount(d1, "c1"))!;
  assert.deepEqual([row.status, row.suspend_reason, tw.accountStatus], ["suspended", "plan", "suspended"]);
  // Stopped for 13 days under the old owner: the new one's 14 days start now
  const later = t0 + (PHONE.graceDays - 1) * DAY;
  await phoneHandedOver(env, "c1", later);
  row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.suspended_at, new Date(later).toISOString());
  assert.equal((await liveNumbers(d1, "c1"))[0].release_after, new Date(later + PHONE.graceDays * DAY).toISOString());
  await phoneTick(env, later + 2 * DAY);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "suspended", "not released on the old owner's day");
  // Stopped at the month's cap long ago: for the card from now on, its days from now too
  db.exec(`UPDATE phone_account SET suspend_reason = 'month', suspended_at = '2026-01-01T00:00:00.000Z'; UPDATE phone_number SET release_after = NULL`);
  const last = later + 3 * DAY;
  await phoneHandedOver(env, "c1", last);
  await phoneTick(env, last + DAY);
  row = (await phoneAccount(d1, "c1"))!;
  assert.deepEqual([row.status, row.suspend_reason, row.suspended_at], ["suspended", "plan", new Date(last).toISOString()]);
  assert.equal((await liveNumbers(d1, "c1")).length, 1, "its number is kept");
});

await test("the gate: an owner without auto-charge is stopped (grace), back when past the gate again; the cap can be set within bounds and remakes the trigger", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  setPaid(db, "u1", false);
  await phoneTick(env);
  assert.equal((await phoneAccount(d1, "c1"))!.suspend_reason, "plan");
  setPaid(db, "u1");
  await phoneTick(env);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
  assert.ok(!(await setDailyCap(env, "c1", 50)).ok);
  assert.ok(!(await setDailyCap(env, "c1", 50_000)).ok);
  assert.ok((await setDailyCap(env, "c1", 2500)).ok);
  assert.equal(callsTo(/Usage\/Triggers\/UT/, "DELETE").length, 1);
  assert.equal(callsTo(/Usage\/Triggers\.json/, "POST").at(-1)!.form.get("TriggerValue"), "22.73");
  assert.equal((await phoneAccount(d1, "c1"))!.daily_cap_cents, 2500);
  // The month: at the company's monthly wallet cap ($50), stopped until next month (not tomorrow)
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at) VALUES ('u1', 'phone', -50000000, 'c1', 'phone:test-month', 'test', ?)`).run(new Date().toISOString());
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 60000000, 'pi:month', ?)`).run(new Date().toISOString());
  await phoneTick(env);
  assert.equal((await phoneAccount(d1, "c1"))!.suspend_reason, "month");
  const stoppedAt = Date.now();
  await phoneTick(env, stoppedAt + DAY);
  const r = (await phoneAccount(d1, "c1"))!;
  assert.equal(r.status, new Date(stoppedAt + DAY).getUTCMonth() === new Date(stoppedAt).getUTCMonth() ? "suspended" : "active", "back only in a new month");
});

await test("the hook: Twilio's signature with the subaccount's token, the account checked, forwarded to the company DO, the app's TwiML back; the trigger only checks; numbers without an app", async () => {
  resetTwilio();
  doCalls.length = 0;
  const { d1 } = freshDb(30);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  const hook = async (path: string, params: Record<string, string>, token = SUB_TOKEN, sig?: string) => {
    const url = "https://openpolsia.com" + path;
    const s = sig ?? (await twilioSignature(token, url, Object.entries(params)));
    return handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": s }, body: new URLSearchParams(params).toString() }), { ...env, COMPANY_DO } as any, () => {});
  };
  const params = { AccountSid: SUB, CallSid: "CA1", From: "+31600000000", To: "+14155550100" };
  const ok = await hook("/api/phone/c1/phone/live/phone/voice?x=1", params);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /<Say>hi<\/Say>/);
  const sent = doCalls.find((c) => c.path === "/phone/deliver")!.body;
  assert.deepEqual({ app: sent.app, env: sent.env, path: sent.path, query: sent.query }, { app: "phone", env: "production", path: "/phone/voice", query: "x=1" });
  assert.equal(new URLSearchParams(sent.body).get("CallSid"), "CA1");
  assert.equal((await hook("/api/phone/c1/phone/live/phone/voice", params, "wrong-token")).status, 403);
  assert.equal((await hook("/api/phone/c1/phone/live/phone/voice", params, SUB_TOKEN, "")).status, 403);
  assert.equal((await hook("/api/phone/c1/phone/live/phone/voice", { ...params, AccountSid: "AC" + "f".repeat(32) })).status, 403, "another account");
  assert.equal((await hook("/api/phone/c9/phone/live/phone/voice", { ...params, AccountSid: "AC" + "f".repeat(32) })).status, 404, "nobody's");
  // Another address with this account (it moved here): its own company answers, and only with its own token
  assert.equal((await hook("/api/phone/c9/phone/live/phone/voice", params)).status, 200);
  assert.equal((await hook("/api/phone/c9/phone/live/phone/voice", params, "wrong-token")).status, 403);
  assert.equal((await hook("/api/phone/c1/phone/test/phone/voice", params)).status, 404);
  assert.match(await (await hook("/api/phone/c1/_none/live/voice", params)).text(), /not taking calls/);
  // The trigger: no signature needed, but it only reads Twilio's own number
  tw.today = 3;
  const t = await handlePhoneHook(new Request("https://openpolsia.com/api/phone/c1/_trigger", { method: "POST", body: "CurrentValue=999" }), { ...env, COMPANY_DO } as any, (p) => p);
  assert.equal(t.status, 204);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active", "3 < 10: not stopped");
});

await test("compliance: requirements, address, a bundle made, filled and submitted; status reads Twilio again; Trust Hub waits for the primary profile and an approved profile", async () => {
  resetTwilio();
  const { d1 } = freshDb(30);
  const env = envOf(d1);
  assert.match(((await phoneCompliance(env, "c1", "status", {})) as any).error, /isn't on/);
  assert.ok((await enablePhone(env, "c1")).ok);
  const req = (await phoneCompliance(env, "c1", "requirements", { country: "NL", type: "local" })) as any;
  assert.equal(req.regulations[0].documents[0][0].accepted[0], "business_registration");
  assert.match(((await phoneCompliance(env, "c1", "address", { fields: { city: "Amsterdam" } })) as any).error, /customerName/);
  const ad = (await phoneCompliance(env, "c1", "address", { fields: { customerName: "Acme BV", street: "Kade 1", city: "Amsterdam", region: "NH", postalCode: "1011AA", country: "nl" } })) as any;
  assert.match(ad.addressSid, /^AD/);
  assert.equal(callsTo(/Addresses\.json/)[0].form.get("IsoCountry"), "NL");
  const b = (await phoneCompliance(env, "c1", "bundle", { country: "NL", type: "local", fields: { business_name: "Acme BV" }, documents: ["RD" + "6".repeat(32)] })) as any;
  assert.equal(b.submitted, true);
  assert.equal(callsTo(/Bundles$/)[0].form.get("EndUserType"), "business");
  assert.equal(callsTo(/ItemAssignments/).length, 2);
  assert.equal(callsTo(/Bundles\/BU\w+$/, "POST").at(-1)!.form.get("Status"), "pending-review");
  const st = (await phoneCompliance(env, "c1", "status", {})) as any;
  assert.equal(st.records.find((r: any) => r.kind === "bundle").status, "twilio-approved");
  // A draft: made and checked, not sent; then sent, or removed
  d1.prepare(`DELETE FROM phone_compliance`).run();
  const posts = () => callsTo(/Bundles\/BU\w+$/, "POST").length;
  const p0 = posts();
  const draft = (await phoneCompliance(env, "c1", "bundle", { country: "NL", type: "local", fields: { business_name: "Acme BV" }, documents: ["RD" + "6".repeat(32)], draft: true })) as any;
  assert.equal(draft.draft, true);
  assert.equal(posts(), p0, "not sent for review");
  assert.match(((await phoneCompliance(env, "c1", "submit", { sid: "BU" + "0".repeat(32) })) as any).error, /draft bundle/);
  const sub = (await phoneCompliance(env, "c1", "submit", { sid: draft.bundleSid })) as any;
  assert.equal(sub.submitted, true);
  assert.equal(callsTo(/Bundles\/BU\w+$/, "POST").at(-1)!.form.get("Status"), "pending-review");
  const rm = (await phoneCompliance(env, "c1", "remove", { sid: draft.bundleSid })) as any;
  assert.equal(rm.removed, draft.bundleSid);
  assert.equal(callsTo(/Bundles\/BU\w+$/, "DELETE").length, 1);
  assert.equal(((await phoneCompliance(env, "c1", "status", {})) as any).records.filter((r: any) => r.kind === "bundle").length, 0);
  assert.match(((await phoneCompliance(env, "c1", "profile", { fields: {} })) as any).error, /isn't set up on the platform/);
  const env2 = envOf(d1, { TWILIO_PRIMARY_PROFILE_SID: "BU" + "9".repeat(32) });
  assert.match(((await phoneCompliance(env2, "c1", "profile", { fields: {} })) as any).error, /fields needs business_name/);
  assert.match(((await phoneCompliance(env2, "c1", "shaken", {})) as any).error, /profile approved first/);
  // Texting US numbers: the founder's page, nothing done by hand (texting-test.ts)
  for (const step of ["a2p", "campaign"] as const) assert.match(((await phoneCompliance(env2, "c1", step, {})) as any).page, /\/texting\/register\?company=c1$/);
});

await test("the tools' roles: looking is for members, everything that buys, turns on or files paperwork is the owner's", () => {
  assert.equal(toolRole("phone", {}), "member");
  assert.equal(toolRole("phone", { action: "on" }), "owner");
  assert.equal(toolRole("phone", { action: "cap" }), "owner");
  assert.equal(toolRole("phoneNumber", { action: "search" }), "member");
  assert.equal(toolRole("phoneNumber", { action: "buy" }), "owner");
  assert.equal(toolRole("phoneCompliance", { action: "requirements" }), "member");
  assert.equal(toolRole("phoneCompliance", { action: "status" }), "owner", "Twilio's answers may hold the representative's details");
  assert.equal(toolRole("phoneCompliance", { action: "profile" }), "owner");
});

await test("money guards: the owner now pays (after a transfer); calls still running count and too long ones end; the daily cap within the monthly wallet cap; closing charges the last days; a buy that timed out but went through is kept; the key rotates", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  // A transfer: the new owner's wallet pays from then on
  setPaid(db, "u2");
  db.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u2', 'cus_bob'); UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u2', 'topup', 20000000, 'pi:bob', ?)`).run(new Date().toISOString());
  const now = Date.now();
  const day = new Date(now - DAY).toISOString().slice(0, 10);
  tw.dayUsage[day] = { total: 2, numbers: 0 };
  await meterPhoneUsage(env, now);
  assert.equal(q(db, `SELECT user_id FROM wallet_ledger WHERE kind = 'phone'`)[0].user_id, "u2");
  assert.equal(balance(db), 30, "the old owner's wallet untouched");
  // Legs still running: 30 minutes each at the in-flight rate; the second would pass the $10 cap, so it is ended (no stop)
  const start = new Date(Date.now() - 30 * 60_000).toUTCString();
  tw.running = [
    { sid: "CA" + "1".repeat(32), status: "in-progress", start_time: start, direction: "outbound-api" },
    { sid: "CA" + "2".repeat(32), status: "in-progress", start_time: start, direction: "outbound-api" }
  ];
  await phoneTick(env);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active", "estimates never stop the line");
  assert.equal(q(db, `SELECT user_id FROM phone_account`)[0].user_id, "u2", "the owner written back (a deleted company's last charge)");
  const endedNow = callsTo(/Calls\/CA\w+\.json/, "POST").map((c) => c.url.pathname);
  assert.equal(endedNow.length, 1);
  assert.match(endedNow[0], /CA2+\.json/);
  // Too long a call is ended, without a stop
  resetTwilio();
  const g = freshDb(30);
  const genv = envOf(g.d1);
  assert.ok((await enablePhone(genv, "c1")).ok);
  tw.running = [{ sid: "CA" + "3".repeat(32), status: "in-progress", start_time: new Date(Date.now() - (PHONE.maxCallMinutes + 5) * 60_000).toUTCString() }];
  await setDailyCap(genv, "c1", 5000);
  await phoneTick(genv);
  assert.ok(callsTo(/Calls\/CA3+\.json/, "POST").some((c) => c.form.get("Status") === "completed"));
  // Strangers calling in never stop the line; outbound legs (the apps' own
  // and forwarded ones) past the limit: the newest ended, no stop
  const old = new Date(Date.now() - 90_000).toUTCString();
  const fresh = new Date(Date.now() - 10_000).toUTCString();
  tw.running = [
    ...Array.from({ length: 30 }, (_, i) => ({ sid: "CA" + String(i).padStart(32, "a"), status: "in-progress", start_time: old, direction: "inbound" })),
    ...Array.from({ length: 30 }, (_, i) => ({ sid: "CA" + String(i).padStart(32, "b"), status: "in-progress", start_time: old, direction: "outbound-dial", parent_call_sid: "CA" + String(i).padStart(32, "a") })),
    ...Array.from({ length: PHONE.maxConcurrentCalls + 2 }, (_, i) => ({ sid: "CA" + String(i).padStart(32, "c"), status: "in-progress", start_time: i < PHONE.maxConcurrentCalls ? old : fresh, direction: "outbound-api" }))
  ];
  tw.calls.length = 0;
  await setDailyCap(genv, "c1", 5000);
  await phoneTick(genv, Date.now() + 1000);
  const ended = callsTo(/Calls\/CA\w+\.json/, "POST").map((c) => c.url.pathname.split("/").pop()!.slice(0, -5));
  assert.equal(ended.length, 30 + PHONE.maxConcurrentCalls + 2 - PHONE.maxConcurrentCalls, "every outbound leg past the limit (forwarded ones too)");
  assert.ok(!ended.some((s) => s.endsWith("a") || /^CAa+\d+$/.test(s)), "inbound calls are left alone");
  for (const i of [PHONE.maxConcurrentCalls, PHONE.maxConcurrentCalls + 1]) assert.ok(ended.includes("CA" + String(i).padStart(32, "c")), "the newest app calls among them");
  assert.equal((await phoneAccount(g.d1, "c1"))!.status, "active");
  tw.running = [];
  // The daily cap: not above the company's monthly wallet cap ($50 by default)
  assert.match(((await setDailyCap(genv, "c1", 6000)) as any).error, /monthly wallet cap/);
  g.db.exec(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'u1', 2000, '${new Date().toISOString()}')`);
  assert.match(((await setDailyCap(genv, "c1", 2500)) as any).error, /\$20\.00/);
  // Closing charges today and the last days first
  tw.running = [];
  const closeAt = Date.now();
  const today = new Date(closeAt).toISOString().slice(0, 10);
  tw.dayUsage[today] = { total: 1.5, numbers: 0 };
  const before = balance(g.db);
  assert.ok((await (await import("../src/capabilities/phone/phone")).closePhone(genv, "c1", "test", closeAt)));
  assert.equal(Math.round((before - balance(g.db)) * 100), 165);
  // A suspended account refuses its own credentials (and a Main key): its usage
  // is read with the main account's token, today too when asked (admin)
  resetTwilio();
  const s = freshDb(30);
  const senv = envOf(s.d1);
  assert.ok((await enablePhone(senv, "c1")).ok);
  tw.accountStatus = "suspended";
  const meterAt = Date.now();
  tw.dayUsage[new Date(meterAt).toISOString().slice(0, 10)] = { total: 0.25, numbers: 0 };
  const m = await meterPhoneUsage(senv, meterAt, { companyId: "c1", today: true });
  assert.equal(m.micros, 275_000);
  assert.ok(callsTo(/Usage\/Records\/Daily\.json/).some((c) => c.user === MAIN.sid), "read with the main account's token");
  // Closing a suspended account: made active for the last charge, then closed
  s.db.exec(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'wallet'`);
  tw.dayUsage[new Date().toISOString().slice(0, 10)] = { total: 0.75, numbers: 0 };
  const { closePhone: close2 } = await import("../src/capabilities/phone/phone");
  assert.ok(await close2(senv, "c1", "test"));
  const statuses = callsTo(/2010-04-01\/Accounts\/AC\w+\.json$/, "POST").map((c) => c.form.get("Status"));
  assert.deepEqual(statuses.slice(-2), ["active", "closed"]);
  assert.equal(Number(q(s.db, `SELECT charged_micros FROM phone_usage_day`)[0].charged_micros), 825_000, "today charged before the close");
  // A buy whose answer timed out, though Twilio bought it: kept and charged
  resetTwilio();
  const h = freshDb(30);
  const henv = envOf(h.d1);
  assert.ok((await enablePhone(henv, "c1")).ok);
  tw.buyTimeout = true;
  const r = await buyNumber(henv, "c1", { number: "+14155550100" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.ok && r.number.sid, "PN" + "7".repeat(32));
  assert.equal(Math.round(balance(h.db) * 100), 2873, "the first month, $1.27");
  // A new key for the apps, the old one deleted
  const { rotateAppKey } = await import("../src/capabilities/phone/phone");
  assert.ok((await rotateAppKey(henv, "c1")).ok);
  assert.equal(callsTo(/iam\.twilio\.com\/v1\/Keys\/SK/, "DELETE").length, 1);
});

// ---------- The add-phone template, run ----------

function templateFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const md = ["template.md", "template-recordings.md", "template-log.md", "template-texts.md"].map((f) => readFileSync(join(ROOT, "skills/add-phone", f), "utf8")).join("\n");
  for (const m of md.matchAll(/^## apps\/phone\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) out[m[1]] = m[2] + "\n";
  return out;
}

await test("the add-phone template: deployed with \"phone\", only signed requests answered; calls ring the founder in hours with the whisper, voicemail outside, texts emailed; call me first starts a call with the key", async () => {
  const T = templateFiles();
  assert.deepEqual(Object.keys(T).sort(), ["config.js", "index.js", "log.js", "openpolsia.json", "recordings.js", "texts.js"]);
  const settings = parseAppSettings(T["openpolsia.json"]);
  assert.ok(!("error" in settings) && (settings as any).phone && (settings as any).email);
  const c = fakeCompany();
  const always = '{ sun: ["00:00-24:00"], mon: ["00:00-24:00"], tue: ["00:00-24:00"], wed: ["00:00-24:00"], thu: ["00:00-24:00"], fri: ["00:00-24:00"], sat: ["00:00-24:00"] }';
  const cfg = (hours: string) => T["config.js"].replace(/hours: \{[\s\S]*?\n  \},/, `hours: ${hours},`).replace('ownerEmail: ""', 'ownerEmail: "ada@acme.example"').replace("textsPerDay: 50", "textsPerDay: 9");
  for (const [p, content] of Object.entries({ ...T, "config.js": cfg(always) })) c.write(`apps/phone/${p}`, content);
  // The company's key, as phone-keys.ts gives it
  const giveKey = () => ((c.apps as any).phoneKeyCache = { key: { accountSid: SUB, keySid: "SK" + "c".repeat(32), keySecret: "restricted-key-secret-xyz", origin: "https://openpolsia.com", version: "v1" }, at: Date.now() + 1e12 });
  const out = await c.apps.deploy({ name: "phone" }, "acme");
  giveKey();
  assert.equal(out.error, undefined, String(out.error));
  assert.ok((out as any).phone?.check, "deployApp's phone note");
  const send = (path: string, params: Record<string, string>) =>
    c.apps.deliverPhone("phone", "preview", { method: "POST", path, query: "", contentType: "application/x-www-form-urlencoded", body: new URLSearchParams(params).toString() }, "acme");
  // Unsigned straight to the app: refused
  const direct = await c.apps.serve("phone", "preview", new Request("https://phone--acme.openpolsia.app/phone/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "From=%2B1" }));
  assert.equal(direct.response.status, 403);
  const forged = await c.apps.serve("phone", "preview", new Request("https://phone--acme.openpolsia.app/phone/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-phone-signature": await phoneHookSignature("guess", "POST", "/phone/voice", "From=%2B1") }, body: "From=%2B1" }));
  assert.equal(forged.response.status, 403);
  // In hours: the founder's phone, with the whisper, the caller's number shown
  const v = await send("/phone/voice", { CallSid: "CA1", From: "+31600000001", To: "+15005550006" });
  assert.equal(v.status, 200, v.error);
  assert.match(v.body, /<Dial timeout="20" callerId="\+31600000001" action="https:\/\/openpolsia\.com\/api\/phone\/c1\/phone\/preview\/phone\/after-dial"><Number url="https:\/\/openpolsia\.com\/api\/phone\/c1\/phone\/preview\/phone\/whisper">\+31612345678<\/Number><\/Dial>/);
  assert.doesNotMatch(v.body, /record/i, "recording off");
  assert.match((await send("/phone/whisper", { CallSid: "CA2" })).body, /Call for Acme Studio\. Press 1/);
  assert.equal((await send("/phone/whisper-ok", { Digits: "1" })).body.includes("<Hangup/>"), false);
  assert.match((await send("/phone/whisper-ok", { Digits: "" })).body, /<Hangup\/>/);
  // Not answered: voicemail (written out and emailed: phone-recordings-test)
  const vm = await send("/phone/after-dial", { CallSid: "CA1", DialCallStatus: "no-answer" });
  assert.match(vm.body, /<Record [^>]*recordingStatusCallback="https:\/\/openpolsia\.com\/api\/phone\/c1\/phone\/preview\/phone\/voicemail-recorded"/);
  emails.length = 0;
  await send("/phone/sms", { MessageSid: "SM1", From: "+31600000002", Body: "Are you open today?" });
  // (the app's alarm sends what waits: at once)
  const alarm = () => [...c.hosts.hosts.entries()].find(([k]: any) => /:phone:preview:App:main$/.test(k))![1].alarm();
  await alarm();
  assert.match(emails[0].text, /Are you open today\?/);
  // The call log and call me first
  const rows = (await c.apps.queryDb({ name: "phone", env: "preview", sql: "SELECT value FROM meta WHERE key = 'page_token'" })) as any;
  const token = rows.rows[0].value;
  const page = await c.apps.serve("phone", "preview", new Request(`https://phone--acme.openpolsia.app/calls/${token}`));
  const html = await page.response.text();
  assert.match(html, /Are you open today/);
  assert.equal((await c.apps.serve("phone", "preview", new Request(`https://phone--acme.openpolsia.app/calls/${"x".repeat(32)}`))).response.status, 404);
  tw.calls.length = 0;
  const dial = await c.apps.serve("phone", "preview", new Request(`https://phone--acme.openpolsia.app/calls/${token}/dial`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "to=%2B14155550199", redirect: "manual" }));
  assert.equal(dial.response.status, 303, dial.error);
  const made = tw.calls.find((x) => x.url.pathname.endsWith("/Calls.json"))!;
  assert.equal(made.user, "SK" + "c".repeat(32), "the app's restricted key");
  assert.equal(made.form.get("To"), "+31612345678");
  assert.equal(made.form.get("Url"), "https://openpolsia.com/api/phone/c1/phone/preview/phone/bridge?to=%2B14155550199");
  const bridge = await c.apps.deliverPhone("phone", "preview", { method: "POST", path: "/phone/bridge", query: "to=%2B14155550199", contentType: "application/x-www-form-urlencoded", body: "CallSid=CA9" }, "acme");
  assert.match(bridge.body, /<Gather numDigits="1" timeout="8" action="https:\/\/openpolsia\.com\/api\/phone\/c1\/phone\/preview\/phone\/bridge-ok\?to=%2B14155550199">/);
  assert.doesNotMatch(bridge.body, /<Dial/, "only after the founder pressed 1");
  const ok = await c.apps.deliverPhone("phone", "preview", { method: "POST", path: "/phone/bridge-ok", query: "to=%2B14155550199", contentType: "application/x-www-form-urlencoded", body: "CallSid=CA9&Digits=1" }, "acme");
  assert.match(ok.body, /<Dial callerId="\+15005550006"><Number>\+14155550199<\/Number><\/Dial>/);
  const vmail = await c.apps.deliverPhone("phone", "preview", { method: "POST", path: "/phone/bridge-ok", query: "to=%2B14155550199", contentType: "application/x-www-form-urlencoded", body: "CallSid=CA9" }, "acme");
  assert.match(vmail.body, /<Hangup\/>/);
  assert.match(token, /[A-Z]/);
  assert.doesNotMatch(emails[0].text, new RegExp(token), "no token in emails");
  // Send a text: only with the tick; what became of it is in the log, and a failure says why, by email once
  const text = (body: string) => c.apps.serve("phone", "preview", new Request(`https://phone--acme.openpolsia.app/calls/${token}/text`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual" }));
  tw.calls.length = 0;
  assert.equal((await text("to=%2B14155550199&body=Hi")).response.status, 400, "without the tick");
  assert.equal(tw.calls.length, 0);
  assert.match(await (await text("to=%2B14155550199&body=Hi&agreed=yes")).response.text(), /pick how they agreed/);
  assert.equal(tw.calls.length, 0);
  assert.equal((await text("to=%2B14155550199&body=Your+bike+is+ready&agreed=yes&how=verbal")).response.status, 303);
  const sent = () => tw.calls.filter((k) => k.url.pathname.endsWith("/Messages.json"));
  assert.equal(sent().length, 2);
  assert.match(sent()[0].form.get("Body")!, /you will get text messages from us.*STOP to opt out/, "a US number: the text that confirms it first");
  const sms = sent()[1];
  assert.equal((await text("to=%2B14155550199&body=And+the+helmet&agreed=yes")).response.status, 303);
  assert.equal(sent().length, 3, "confirmed once");
  assert.equal((await text("to=%2B31612345679&body=Hoi&agreed=yes&how=web")).response.status, 303);
  assert.equal(sent().length, 4, "only US numbers");
  assert.deepEqual([sms.form.get("From"), sms.form.get("Body")], ["+15005550006", "Your bike is ready"]);
  const line = ((await c.apps.queryDb({ name: "phone", env: "preview", sql: "SELECT id FROM event WHERE body = 'Your bike is ready'" })) as any).rows[0].id;
  assert.equal(sms.form.get("StatusCallback"), "https://openpolsia.com/api/phone/c1/phone/preview/phone/text-status?id=" + line, "with the line's own id");
  const confirmed = async (n: string) => ((await c.apps.queryDb({ name: "phone", env: "preview", sql: `SELECT confirmed_ms FROM agreed WHERE number = '${n}'` })) as any).rows[0]?.confirmed_ms ?? null;
  assert.ok((await confirmed("+14155550199")) > 0);
  emails.length = 0;
  for (let i = 0; i < 2; i++) assert.equal((await send("/phone/text-status", { MessageSid: "SM" + "8".repeat(32), MessageStatus: "undelivered", ErrorCode: "30034", To: "+14155550199" })).status, 204);
  await alarm();
  await alarm();
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /must be registered first/);
  assert.match(await (await c.apps.serve("phone", "preview", new Request(`https://phone--acme.openpolsia.app/calls/${token}`))).response.text(), /text out<\/b> to \+14155550199 · not delivered: US carriers/);
  assert.match(await (await text("to=%2B14155550188&body=Hi&agreed=yes&how=web")).response.text(), /replied STOP/);
  assert.equal(await confirmed("+14155550188"), null, "the confirming text didn't go: not confirmed");
  // Two quick submits: confirmed once
  await Promise.all([1, 2].map((i) => text(`to=%2B14155550177&body=Twice${i}&agreed=yes&how=web`)));
  assert.equal(sent().filter((k) => k.form.get("To") === "+14155550177" && /you will get text messages/.test(k.form.get("Body")!)).length, 1);
  assert.ok((await confirmed("+14155550177")) > 0);
  const today = async () => ((await c.apps.queryDb({ name: "phone", env: "preview", sql: "SELECT COUNT(*) AS n FROM event WHERE kind = 'text out' AND status NOT LIKE 'not sent:%'" })) as any).rows[0].n;
  while ((await today()) < 8) assert.equal((await text("to=%2B31612345679&body=Hoi&agreed=yes")).response.status, 303);
  // The carriers refused it later (30034): the next text confirms again. That makes two, and one is left today
  assert.equal(await confirmed("+14155550199"), null);
  const had = sent().length;
  assert.equal((await text("to=%2B14155550199&body=Five&agreed=yes")).response.status, 429, "two texts, one left");
  assert.equal(sent().length, had);
  assert.equal((await text("to=%2B31612345679&body=Vijf&agreed=yes")).response.status, 303);
  assert.equal((await text("to=%2B31612345679&body=Zes&agreed=yes")).response.status, 429, "the day's most");
  // Closed: voicemail at once
  for (const [p, content] of Object.entries({ ...T, "config.js": cfg("{}").replace("record: false", "record: true") })) c.write(`apps/phone/${p}`, content);
  assert.equal((await c.apps.deploy({ name: "phone" }, "acme")).error, undefined);
  giveKey();
  const closed = await send("/phone/voice", { CallSid: "CA3", From: "+31600000003" });
  assert.match(closed.body, /We are closed right now/);
  assert.match(closed.body, /<Record /);
  const rec = await send("/phone/bridge", { CallSid: "CA4" });
  assert.match(rec.body, /can't be called/);
  c.cleanup?.();
});

await test("a close while Twilio doesn't delete the key for calls in the browser: its row goes all the same, the closed account ends the key", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(50);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  db.prepare(`INSERT INTO phone_browser VALUES (?, ?, 'v1.x.y', ?, '2026-12-27')`).run(SUB, "SK" + "9".repeat(32), "AP" + "9".repeat(32));
  db.prepare(`INSERT INTO phone_browser VALUES (?, ?, 'v1.x.y', ?, '2026-12-27')`).run("AC" + "8".repeat(32), "SK" + "8".repeat(32), "AP" + "8".repeat(32));
  (tw as any).keepsKeys = true;
  const { closePhone } = await import("../src/capabilities/phone/phone");
  assert.ok(await closePhone(env, "c1", "closed by the founder"));
  assert.equal(callsTo(/v1\/Keys\/SK9{32}$/, "DELETE").length, 2, "asked twice");
  assert.equal(tw.accountStatus, "closed");
  assert.deepEqual(q(db, "SELECT account_sid FROM phone_browser").map((r: any) => r.account_sid), ["AC" + "8".repeat(32)], "only its own");
});

await test("phone on again after a close: a new subaccount from the start (the wallet checked again), its day charged from zero, not against the old one's", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(50);
  const env = envOf(d1);
  const mod = await import("../src/capabilities/phone/phone");
  assert.ok((await enablePhone(env, "c1")).ok);
  const today = new Date().toISOString().slice(0, 10);
  tw.dayUsage[today] = { total: 2, numbers: 0 };
  assert.equal((await meterPhoneUsage(env, Date.now(), { companyId: "c1", today: true })).micros, 2_200_000);
  // Calls in the browser were used: what signs their tokens goes too (phone-browser-key.ts)
  db.prepare(`INSERT INTO phone_browser VALUES (?, ?, 'v1.x.y', ?, '2026-12-27')`).run(SUB, "SK" + "9".repeat(32), "AP" + "9".repeat(32));
  assert.ok(await mod.closePhone(env, "c1", "closed by the founder"));
  assert.equal(tw.accountStatus, "closed");
  assert.equal(q(db, "SELECT 1 FROM phone_browser").length, 0);
  assert.equal(callsTo(/v1\/Keys\/SK9{32}$/, "DELETE").length, 1);
  assert.match(String((await mod.phoneView(env, "c1")).how), /setupPhone on starts phone afresh/);
  // Too little in the wallet: refused, still closed
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'adjustment', ?, 'adj:drain', ?)`).run(-40_000_000, new Date().toISOString());
  const short = await enablePhone(env, "c1");
  assert.ok(!short.ok && /phone needs at least \$10\.00/.test(short.error), JSON.stringify(short));
  assert.equal((await phoneAccount(d1, "c1"))!.status, "closed");
  db.prepare(`DELETE FROM wallet_ledger WHERE ref = 'adj:drain'`).run();
  // On again: a new subaccount, key and trigger
  const made = callsTo(/2010-04-01\/Accounts\.json$/, "POST").length;
  const r = await enablePhone(env, "c1");
  assert.ok(r.ok, JSON.stringify(r));
  const row = (await phoneAccount(d1, "c1"))!;
  assert.equal(row.status, "active");
  assert.equal(row.account_sid, "AC" + "b".repeat(32), "a new subaccount");
  assert.notEqual(row.account_sid, SUB0);
  assert.equal(callsTo(/2010-04-01\/Accounts\.json$/, "POST").length, made + 1);
  assert.ok(row.key_sid && row.trigger_sid && row.dialing_set === 1);
  assert.equal(row.suspend_reason, null);
  assert.deepEqual(q(db, `SELECT * FROM phone_usage_day`), [], "the old subaccount's days gone");
  // Its own usage today: charged in full (not less the old one's $2.20)
  tw.dayUsage[today] = { total: 0.5, numbers: 0 };
  const before = balance(db);
  assert.equal((await meterPhoneUsage(env, Date.now(), { companyId: "c1", today: true })).micros, 550_000);
  assert.equal(Math.round((before - balance(db)) * 100), 55);
  // Run again: nothing more
  assert.equal((await meterPhoneUsage(env, Date.now(), { companyId: "c1", today: true })).micros, 0);
  assert.equal(Math.round((before - balance(db)) * 100), 55);
  // On once more: nothing new made
  const n = tw.calls.length;
  assert.ok((await enablePhone(env, "c1")).ok);
  assert.equal(tw.calls.length, n);
  // A stale tick row (the old subaccount, past its grace) closes nothing new
  const stale = { ...row, account_sid: SUB0 };
  assert.equal(await mod.closePhone(env, "c1", "unpaid (wallet)", Date.now(), stale.account_sid), false);
  assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
  // A support stop, closed by the founder: stays closed until support opens it
  db.exec(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'admin'`);
  assert.ok(await mod.closePhone(env, "c1", "closed by the founder"));
  assert.equal((await phoneAccount(d1, "c1"))!.suspend_reason, "admin");
  const again = await enablePhone(env, "c1");
  assert.ok(!again.ok && /stopped by OpenPolsia support/.test(again.error), JSON.stringify(again));
  assert.equal((await phoneAccount(d1, "c1"))!.status, "closed");
});

await test("number search answers: a type Twilio doesn't offer names the ones it has; none free says what to change; outside the US the paperwork first", async () => {
  resetTwilio();
  const { d1 } = freshDb(50);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  const nl = (await searchNumbers(env, "c1", { country: "NL", type: "local" })) as any;
  assert.equal(nl.error, "Twilio offers no local numbers in NL to buy through the API. It has: mobile, tollfree; search with that type.");
  const xx = (await searchNumbers(env, "c1", { country: "XX", type: "mobile" })) as any;
  assert.equal(xx.error, "Twilio offers no numbers in XX to buy through the API right now. Check the country code (two letters), or try another country.");
  assert.doesNotMatch(JSON.stringify([nl, xx]), /AC[0-9a-f]{32}/, "no subaccount SID");
  const mob = (await searchNumbers(env, "c1", { country: "NL", type: "mobile" })) as any;
  assert.equal(mob.numbers.length, 1);
  assert.equal(mob.monthly, "$8.47");
  assert.match(mob.note, /phoneStatus requirements \(country NL, type mobile\)/);
  const none = (await searchNumbers(env, "c1", { country: "US", type: "local", areaCode: "999" })) as any;
  assert.deepEqual(none.numbers, []);
  assert.match(none.note, /^None free right now: try without areaCode or contains/);
  const us = (await searchNumbers(env, "c1", { country: "US", type: "local" })) as any;
  assert.equal(us.numbers.length, 1);
  assert.match(us.note, /^US local numbers for calls need no paperwork/);
});

await test("a number above the limit for one purchase: refused for the AI, bought with the founder's yes to that price (confirm-in-chat.ts); a higher price, the month's limit and an empty card still stop it", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(12);
  const env = envOf(d1);
  assert.ok((await enablePhone(env, "c1")).ok);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_1', 'visa 4242', 100, ?, ?) ON CONFLICT(user_id) DO UPDATE SET auto_on = 1, payment_method_id = 'pm_1', purchase_limit_cents = 100`).run(at, at);
  const buy = (yes?: number) => (db.exec(`DELETE FROM daily_cap`), buyNumber(env, "c1", { number: "+14155550100", yes }) as Promise<any>);
  const bought = () => callsTo(/IncomingPhoneNumbers\.json/, "POST").length;
  assert.match((await buy()).error, /^\$1\.27 is above the founder's limit for one purchase/);
  assert.match((await buy(100)).error, /The price changed: now \$1\.27/);
  db.prepare(`UPDATE wallet SET month_limit_cents = 50`).run();
  assert.ok((await buy(127)).error, "the month's limit");
  db.prepare(`UPDATE wallet SET month_limit_cents = NULL`).run();
  assert.equal(bought(), 0);
  const r = await buy(127);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(bought(), 1);
});

await test("\"Text us\" (text-us.ts): a live text to our own company's phone names the linked account, a WhatsApp message links too; not another company, not preview, not with a bad signature", async () => {
  resetTwilio();
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  const hookEnv = { ...env, COMPANY_DO } as any;
  assert.ok((await enablePhone(env, "c1")).ok);
  const from = "+12025550123";
  const hook = async (path: string, params: Record<string, string>, token = SUB_TOKEN) => {
    const url = "https://openpolsia.com/api/phone/c1/" + path;
    const all = { AccountSid: SUB, MessageSid: "SM1", From: from, To: "+14155550100", ...params };
    const sig = await twilioSignature(token, url, Object.entries(all));
    doCalls.length = 0;
    const res = await handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig }, body: new URLSearchParams(all).toString() }), hookEnv, () => {});
    const got = doCalls.find((c) => c.path === "/phone/deliver")?.body;
    return { status: res.status, form: got ? new URLSearchParams(got.body) : null };
  };
  const code = async (c: string) => (await issueToken(d1, "text-us", { user: "u2" }, 60_000, "", Date.now(), c), `Hi! (fk-${c}) help`);
  const linked = () => Number((db.prepare("SELECT COUNT(*) AS n FROM text_us_number").get() as any).n);
  const body = await code("abcdefghjk");
  // Another company's phone: nothing read, nothing added
  const other = await hook("phone/live/phone/sms", { Body: body });
  assert.deepEqual([other.form!.get("Body"), other.form!.has("FirmkitAccount"), linked()], [body, false, 0]);
  db.exec(`UPDATE "company" SET slug = 'firmkit' WHERE id = 'c1'`);
  assert.equal((await hook("phone/live/phone/sms", { Body: body }, "wrong")).status, 403);
  assert.ok(!(await hook("phone/preview/phone/sms", { Body: body })).form?.has("FirmkitAccount"));
  assert.equal(linked(), 0);
  const ours = await hook("phone/live/phone/sms", { Body: body });
  assert.deepEqual([ours.form!.get("Body"), ours.form!.get("FirmkitAccount"), ours.form!.get("From")], [body, "bob@free.example", from]);
  assert.equal((await hook("phone/live/phone/sms", { From: "+12025550124", Body: "I am bob@free.example" })).form!.has("FirmkitAccount"), false);
  await hook("_whatsapp/live/inbound", { From: "whatsapp:+31600000009", Body: await code("bcdefghjkm") });
  assert.equal(linked(), 2);
});

await test("an EU company (outside-eu.ts): its phone runs; blocked by its owner, its live number refuses calls and texts, the check suspends it (numbers kept), lifting the block resumes it, and no phone moves in", async () => {
  resetTwilio();
  resetCompanyRegions();
  forgetOutsideEu();
  doCalls.length = 0;
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  const hookEnv = { ...env, COMPANY_DO } as any;
  try {
    db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c1'`);
    resetCompanyRegions();
    assert.ok((await enablePhone(env, "c1")).ok, "no yes needed");
    const hook = async (path: string, params: Record<string, string>) => {
      const url = "https://openpolsia.com" + path;
      const sig = await twilioSignature(SUB_TOKEN, url, Object.entries(params));
      return handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig }, body: new URLSearchParams(params).toString() }), hookEnv, () => {});
    };
    const call = { AccountSid: SUB, CallSid: "CA1", From: "+31600000000", To: "+14155550100" };
    assert.match(await (await hook("/api/phone/c1/phone/live/phone/voice", call)).text(), /<Say>hi<\/Say>/);
    await phoneTick(env);
    assert.equal((await phoneAccount(d1, "c1"))!.status, "active", "the check leaves it on");
    // Blocked, and suspending it at once failed (nothing but the row says so yet)
    db.exec(`UPDATE "company" SET outside_eu_blocked_at = '2026-12-29T00:00:00.000Z', outside_eu_blocked_by = 'u1' WHERE id = 'c1'`);
    forgetOutsideEu();
    doCalls.length = 0;
    const voice = await hook("/api/phone/c1/phone/live/phone/voice", call);
    assert.equal(voice.status, 200);
    assert.match(await voice.text(), /not taking calls right now/);
    const sms = await hook("/api/phone/c1/phone/live/phone/sms", { AccountSid: SUB, MessageSid: "SM1", From: "+31600000000", To: "+14155550100", Body: "hi" });
    assert.equal(await sms.text(), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    const wa = await hook("/api/phone/c1/_whatsapp/live/inbound", { AccountSid: SUB, MessageSid: "SM3", From: "whatsapp:+31600000000", Body: "hi" });
    assert.doesNotMatch(await wa.text(), /Say>hi/);
    assert.equal(doCalls.filter((c) => c.path === "/phone/deliver").length, 0, "nothing reaches the apps");
    // Not known (the switch unread): Twilio tries again, never a guess
    const down = { ...hookEnv, DB: { prepare: (q: string) => (/outside_eu/.test(q) ? { bind: () => ({ first: async () => { throw new Error("D1_ERROR: down"); } }) } : d1.prepare(q)) } };
    forgetOutsideEu();
    const url = "https://openpolsia.com/api/phone/c1/phone/live/phone/voice";
    const unread = await handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": await twilioSignature(SUB_TOKEN, url, Object.entries(call)) }, body: new URLSearchParams(call).toString() }), down, () => {});
    assert.equal(unread.status, 503);
    // The 15-minute check: suspended for it, numbers kept, the founder told why
    await phoneTick(env);
    const row = (await phoneAccount(d1, "c1"))!;
    assert.deepEqual([row.status, row.suspend_reason], ["suspended", "block"]);
    assert.equal(tw.accountStatus, "suspended");
    assert.match(JSON.stringify(emails.at(-1)), /outside the EU are blocked for it[\s\S]*once you turn the block off on the company's page/);
    await phoneTick(env);
    assert.equal((await phoneAccount(d1, "c1"))!.suspend_reason, "block", "stays while blocked");
    // A phone moving in: refused
    db.exec(`INSERT INTO phone_account (company_id, user_id, status, account_sid, created_at, updated_at) VALUES ('c2', 'u1', 'active', 'AC${"e".repeat(32)}', 'x', 'x')`);
    const plan = await planPhoneMove(env, { id: "c2", slug: "free", name: "Free" } as any, { id: "c1", slug: "acme", name: "Acme" } as any, "phone");
    assert.match((plan as any).error, /blocks AI and phone/);
    // ... also when this worker read it a moment ago, before the owner blocked it
    const blockedAt = db.prepare(`SELECT outside_eu_blocked_at AS at FROM "company" WHERE id = 'c1'`).get() as any;
    db.exec(`UPDATE "company" SET outside_eu_blocked_at = NULL WHERE id = 'c1'`);
    forgetOutsideEu();
    assert.equal((await outsideEuState(d1, "c1")).blocked, false);
    db.prepare(`UPDATE "company" SET outside_eu_blocked_at = ? WHERE id = 'c1'`).run(blockedAt.at);
    assert.equal((await outsideEuState(d1, "c1")).blocked, false, "the copy");
    assert.match(((await planPhoneMove(env, { id: "c2", slug: "free", name: "Free" } as any, { id: "c1", slug: "acme", name: "Acme" } as any, "phone")) as any).error, /blocks AI and phone/);
    db.exec(`DELETE FROM phone_account WHERE company_id = 'c2'`);
    // The block lifted: running again at once
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as unknown as ExecutionContext;
    const off = await setOutsideEuBlock(d1, "c1", false, { kind: "user", userId: "u1", via: "page", signedIn: "website" });
    assert.ok(!("error" in off) && !off.blocked && off.changed);
    await afterOutsideEuChange(env as any, ctx, "c1", false);
    await Promise.all(waits);
    assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
    assert.ok(doCalls.some((c) => c.path === "/phone/changed"), "the company's object forgets its copy");
    assert.match(await (await hook("/api/phone/c1/phone/live/phone/voice", call)).text(), /<Say>hi<\/Say>/);
    // Blocked again: suspended at once, calls running ended
    const flip = async (works: boolean) => {
      await setOutsideEuBlock(d1, "c1", !works, { kind: "user", userId: "u1", via: "page", signedIn: "website" });
      await afterOutsideEuChange(env as any, ctx, "c1", !works);
      await Promise.all(waits.splice(0));
      return (await phoneAccount(d1, "c1"))!;
    };
    assert.equal((await flip(false)).suspend_reason, "block");
    // Lifting it runs the checks it skipped while stopped: today's cap reached, stopped for that (not resumed)
    tw.today = 12; // $13.20 with the mark-up: past the $10 cap, within the wallet
    let r = await flip(true);
    assert.deepEqual([r.status, r.suspend_reason], ["suspended", "cap"]);
    assert.equal(tw.accountStatus, "suspended");
    assert.match(emails.at(-1).subject, /paused/);
    // Blocked again: eu replaces the cap; lifted with no card: stopped for the plan, its grace from now
    tw.today = 0;
    assert.equal((await flip(false)).suspend_reason, "block");
    setPaid(db, "u1", false);
    const before = Date.now();
    r = await flip(true);
    assert.deepEqual([r.status, r.suspend_reason], ["suspended", "plan"]);
    assert.ok(Date.parse(r.suspended_at!) >= before - 1000, "the grace starts now, not at the EU stop");
    // The card back: the 15-minute check resumes it (no block)
    setPaid(db, "u1");
    await phoneTick(env);
    assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
    // An empty wallet: the same
    assert.equal((await flip(false)).suspend_reason, "block");
    db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'usage', -45000000, 'test:empty', ?)`).run(new Date().toISOString());
    assert.equal((await flip(true)).suspend_reason, "wallet");
    db.prepare(`DELETE FROM wallet_ledger WHERE ref = 'test:empty'`).run();
    await phoneTick(env);
    assert.equal((await phoneAccount(d1, "c1"))!.status, "active");
    // A setup not finished: the block doesn't mark it suspended, so lifting it can't make it active
    db.prepare(`UPDATE phone_account SET status = 'setup' WHERE company_id = 'c1'`).run();
    assert.equal((await flip(false)).status, "setup");
    assert.equal((await flip(true)).status, "setup");
  } finally {
    resetCompanyRegions();
    forgetOutsideEu();
  }
});

await test("a phone the rule before the block had paused (reason \"eu\"): the release starts nothing (no call, charge, email or countdown), nor does a block turned on and off; setupPhone on starts it, or with an empty wallet or no card says so and changes nothing", async () => {
  resetTwilio();
  resetCompanyRegions();
  forgetOutsideEu();
  const { db, d1 } = freshDb(30);
  const env = envOf(d1);
  try {
    db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c1'`);
    resetCompanyRegions();
    assert.ok((await enablePhone(env, "c1")).ok);
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, created_at, paid_until, updated_at) VALUES ('PNold', 'c1', '+14155550100', 'US', 'local', 1150000, ?, '2099-01-01T00:00:00.000Z', ?)`).run(at, at);
    db.prepare(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'eu', suspended_at = '2026-12-25T00:00:00.000Z' WHERE company_id = 'c1'`).run();
    tw.accountStatus = "suspended";
    const state = async () => {
      const r = (await phoneAccount(d1, "c1"))!;
      const n = db.prepare(`SELECT release_after AS gone, paid_until AS paid FROM phone_number WHERE sid = 'PNold'`).get() as any;
      return [r.status, r.suspend_reason, tw.accountStatus, n.gone, n.paid];
    };
    const paid = () => (db.prepare(`SELECT COUNT(*) AS n FROM wallet_ledger WHERE company_id = 'c1'`).get() as any).n;
    const was = await state();
    const [mails, charges] = [emails.length, paid()];
    await phoneTick(env);
    await phoneTick(env, Date.now() + 60_000);
    assert.deepEqual(await state(), was, "it stays as it was");
    assert.deepEqual([emails.length, paid()], [mails, charges], "no email, no charge");
    // The block turned on and lifted doesn't start it either
    assert.equal(await suspendPhone(env, "c1", "block"), false);
    assert.equal(await resumeForEu(env, "c1"), false);
    assert.deepEqual(await state(), was);
    assert.match(String(((await activeAccount(env, "c1")) as any).error), /by an earlier setting; setupPhone on starts it again/);
    assert.match(String(((await phoneView(env, "c1")) as any).how), /setupPhone on starts it again/);
    // On again with an empty wallet, or no card: said, nothing changed, no countdown
    db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'usage', -30000000, 'test:empty', ?)`).run(at);
    assert.equal((await enablePhone(env, "c1")).ok, false);
    assert.deepEqual(await state(), was);
    db.prepare(`DELETE FROM wallet_ledger WHERE ref = 'test:empty'`).run();
    setPaid(db, "u1", false);
    assert.equal((await enablePhone(env, "c1")).ok, false);
    assert.deepEqual(await state(), was);
    setPaid(db, "u1");
    assert.equal(emails.length, mails);
    // On again: it runs, nothing charged for the time it was paused
    const on = await enablePhone(env, "c1");
    assert.ok(on.ok, JSON.stringify(on));
    assert.deepEqual(await state(), ["active", null, "active", null, "2099-01-01T00:00:00.000Z"]);
    assert.equal(paid(), charges);
  } finally {
    resetCompanyRegions();
    forgetOutsideEu();
  }
});

await test("... whose card goes or whose number's month goes unpaid since: a card or top-up stops the countdown and doesn't start it (a block turned on and off neither), the email says so; setupPhone on does, also in between", async () => {
  for (const how of ["card", "fee", "on between"] as const) {
    resetTwilio();
    resetCompanyRegions();
    forgetOutsideEu();
    const { db, d1 } = freshDb(30);
    const env = envOf(d1);
    try {
      db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c1'`);
      resetCompanyRegions();
      assert.ok((await enablePhone(env, "c1")).ok);
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, created_at, paid_until, updated_at) VALUES ('PNold', 'c1', '+14155550100', 'US', 'local', 1150000, ?, ?, ?)`).run(at, how === "card" ? "2099-01-01T00:00:00.000Z" : at, at);
      db.prepare(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'eu', suspended_at = '2026-12-25T00:00:00.000Z' WHERE company_id = 'c1'`).run();
      tw.accountStatus = "suspended";
      const state = async () => {
        const r = (await phoneAccount(d1, "c1"))!;
        return [r.suspend_reason, !!r.eu_paused_at, tw.accountStatus, !!(db.prepare(`SELECT release_after AS gone FROM phone_number WHERE sid = 'PNold'`).get() as any).gone, pausedByOldRule(r)];
      };
      const short = () => db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'usage', -30000000, 'test:empty', ?)`).run(at);
      const topUp = () => db.prepare(`DELETE FROM wallet_ledger WHERE ref = 'test:empty'`).run();
      if (how === "card") setPaid(db, "u1", false);
      else short();
      const mails = emails.length;
      await phoneTick(env, Date.now() + 1000);
      assert.deepEqual(await state(), [how === "card" ? "plan" : "wallet", true, "suspended", true, true], how);
      const mail = JSON.stringify(emails.slice(mails));
      assert.match(mail, /This doesn't start the phone/);
      assert.doesNotMatch(mail, /start again within 15 minutes/);
      assert.match(String(((await activeAccount(env, "c1")) as any).error), /by an earlier setting; setupPhone on starts it again/);
      if (how === "card") setPaid(db, "u1");
      else topUp();
      if (how === "on between") {
        const on = await enablePhone(env, "c1");
        assert.ok(on.ok, JSON.stringify(on));
        assert.deepEqual(await state(), [null, false, "active", false, false]);
        // Its owner turned it on: from now on a top-up starts it, as any phone
        await suspendPhone(env, "c1", "wallet");
        await phoneTick(env, Date.now() + 2000);
        assert.deepEqual(await state(), [null, false, "active", false, false]);
        continue;
      }
      await phoneTick(env, Date.now() + 2000);
      assert.deepEqual(await state(), ["eu", false, "suspended", false, true], how);
      for (const blocked of [at, null]) {
        db.prepare(`UPDATE "company" SET outside_eu_blocked_at = ? WHERE id = 'c1'`).run(blocked);
        forgetOutsideEu();
        await phoneTick(env, Date.now() + 3000);
        assert.equal((await state())[2], "suspended");
      }
      assert.ok((await enablePhone(env, "c1")).ok);
      assert.deepEqual(await state(), [null, false, "active", false, false]);
    } finally {
      resetCompanyRegions();
      forgetOutsideEu();
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
