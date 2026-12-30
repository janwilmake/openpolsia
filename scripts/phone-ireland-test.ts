// Tests for phones in Twilio's Ireland region (phone-region.ts,
// phone-ireland.ts, research/phone.md "Ireland"): off without its secret and
// for companies outside the EU (not one request to it); a new phone and
// number of an EU company; one number's move, its check, its way back and
// what fails half-way; the spending limits seeing and ending calls in both
// regions, and saying so when they can't; both signatures; the phone apps'
// own requests through AppGateway (calls, texts, +1, recordings, deletes,
// what never gets there); the browser's key and token; and what the security
// review found (from "After the security review"). Twilio is faked, as
// two regions that don't know each other's calls, tokens and keys.
// Run: node scripts/check.mjs phone
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { PHONE, assignNumber, buyNumber, enablePhone, phoneTick, phoneView, resumePhone, setDailyCap, suspendPhone, type PhoneEnv } from "../src/capabilities/phone/phone";
import { browserToken } from "../src/capabilities/phone/phone-browser";
import { handlePhoneHook } from "../src/capabilities/phone/phone-hook";
import { checkNumberRegion, finishNumberRegions, setNumberRegion } from "../src/capabilities/phone/phone-ireland";
import { loadPhoneKey } from "../src/capabilities/phone/phone-keys";
import { regionUrl, twilioSignature } from "../src/capabilities/phone/twilio";
import { resetCompanyRegions } from "../src/platform/company-region";
import { forgetOutsideEu } from "../src/platform/outside-eu";
import { forgetSwitch } from "../src/platform/subprocessors";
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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 14).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const AUTH = "test-auth-secret";
const id = (p: string, c: string) => p + c.repeat(32);
const MAIN = { sid: id("AC", "0"), key: id("SK", "1"), secret: "main-secret", token: "main-us-token", ie: "main-ireland-token" };
const SUB = id("AC", "a");
const US = "sub-us-token";
const IE = "sub-ireland-token";
const APP = { sid: id("SK", "c"), secret: "restricted-key-secret" };
const DE = "+4915100000001"; // the company's own, not +1
const PLUS1 = "+15005550006";
const CUSTOMER = "+31600000001";

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    if (dbFails?.test(sql)) throw new Error("D1_ERROR: database is down");
    return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      if (dbFails?.test(sql)) throw new Error("D1_ERROR: database is down");
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => {
      if (dbFails?.test(sql)) throw new Error("D1_ERROR: database is down");
      return { results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) };
    },
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}
let dbFails: RegExp | null = null;

// ---------- Twilio: two regions, and what they share ----------

type Region = "us1" | "ie1";
interface Side {
  numbers: Map<string, Record<string, string>>;
  running: any[];
  recordings: Set<string>;
  keys: Map<string, string>;
  dialing: number;
  sent: URLSearchParams[];
  /** Texts by id */
  messages: Map<string, any>;
}
const side = (): Side => ({ numbers: new Map(), running: [], recordings: new Set(), keys: new Map(), dialing: 0, sent: [], messages: new Map() });
let tw: { us1: Side; ie1: Side; routes: Map<string, { voiceRegion: string; messagingRegion: string }>; owned: Map<string, string>; status: string; fail: (region: Region, method: string, path: string) => number | null; log: string[]; texts: { from: string; to: string }[]; onStatus: (status: string) => void; today: number; follows: boolean; name: string; redirected: (string | null)[] };
const emails: any[] = [];
function reset() {
  tw = { us1: side(), ie1: side(), routes: new Map(), owned: new Map(), status: "active", fail: () => null, log: [], texts: [], onStatus: () => {}, today: 0, follows: true, name: "", redirected: [] };
  emails.length = 0;
  dbFails = null;
  resetCompanyRegions();
  forgetOutsideEu();
  forgetSwitch();
}
const no = (status: number, code = 20001, message = "refused") => Response.json({ code, message, status }, { status });
const camel = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(), v]));
const irish = () => tw.log.filter((l) => l.startsWith("ie1 "));

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname === "api.resend.com") {
    emails.push(await req.json());
    return Response.json({ id: "em" });
  }
  if (url.hostname === "media.twiliocdn.test") {
    tw.redirected.push(req.headers.get("authorization"));
    return new Response(new Uint8Array(10));
  }
  const host = /^(\w+)(\.dublin\.ie1)?\.twilio\.com$/.exec(url.hostname);
  if (!host) throw new Error("no internet in tests: " + url.hostname);
  const region: Region = host[2] ? "ie1" : "us1";
  const s = tw[region];
  const [user, pass] = atob((req.headers.get("authorization") || "").replace(/^Basic /, "")).split(":");
  const f = req.method === "POST" ? new URLSearchParams(await req.text()) : url.searchParams;
  const p = url.pathname;
  tw.log.push(`${region} ${req.method} ${host[1]}${p}`);
  const down = tw.fail(region, req.method, p);
  if (down) return no(down);
  const owner = user === MAIN.sid && pass === (region === "ie1" ? MAIN.ie : MAIN.token);
  const main = owner || (region === "us1" && user === MAIN.key && pass === MAIN.secret);
  const sub = user === SUB && pass === (region === "ie1" ? IE : US) && tw.status === "active";
  const app = region === "us1" && user === APP.sid && pass === APP.secret && tw.status === "active";
  if (!main && !sub && !app) return no(401, 20003, "Authenticate");
  if (host[1] === "voice") {
    if (p === "/v1/Settings") return s.dialing++, Response.json({ dialing_permissions_inheritance: false });
    if (p === "/v1/DialingPermissions/Countries") return Response.json({ content: [], meta: { key: "content", next_page_url: null } });
    return Response.json({ update_count: 1 });
  }
  if (host[1] === "iam") {
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(f.get("KeyType") === "restricted" ? { sid: APP.sid, secret: APP.secret } : { sid: id("SK", "d"), secret: "us-browser-secret" });
  }
  if (host[1] === "lookups") return Response.json({ country_code: p.includes("1500") ? "US" : "DE" });
  if (host[1] === "pricing") return Response.json({ price_unit: "USD", phone_number_prices: [{ number_type: "local", base_price: "1.15", current_price: "1.15" }] });
  if (host[1] === "routes") {
    const n = decodeURIComponent(p.split("/").pop()!);
    const was = tw.routes.get(n);
    if (req.method === "POST") {
      if (f.get("messagingRegion") === "ie1" && n.startsWith("+1")) return no(400, 20001, "+1 not supported");
      tw.routes.set(n, { voiceRegion: f.get("voiceRegion") || was?.voiceRegion || "us1", messagingRegion: f.get("messagingRegion") || was?.messagingRegion || "us1" });
    }
    return tw.routes.has(n) ? Response.json({ phoneNumber: n, ...tw.routes.get(n) }) : no(404, 20404);
  }
  if (host[1] !== "api") return no(404);
  const account = (token: string) => Response.json({ sid: SUB, friendly_name: tw.name, status: tw.status, auth_token: owner ? token : "" });
  if (p === "/2010-04-01/Accounts.json") {
    if (req.method === "GET") return Response.json({ accounts: [] });
    tw.name = f.get("FriendlyName")!;
    return account(US);
  }
  if (p === `/2010-04-01/Accounts/${SUB}.json`) {
    if (!main) return no(401);
    if (f.get("Status")) (tw.status = f.get("Status")!), tw.onStatus(tw.status);
    return account(region === "ie1" ? IE : US);
  }
  if (!p.startsWith(`/2010-04-01/Accounts/${SUB}/`)) return no(404, 20404);
  const rest = p.slice(`/2010-04-01/Accounts/${SUB}`.length);
  // (what the account can do, its restricted key can't)
  if (app && !/^\/(Calls|Messages|Recordings)/.test(rest)) return no(403);
  if (/^\/Usage\/Triggers/.test(rest)) return Response.json({ sid: id("UT", "1") });
  if (/^\/Usage\/Records/.test(rest)) return Response.json({ usage_records: [{ category: "totalprice", price: String(tw.today), price_unit: "usd" }] });
  if (/^\/AvailablePhoneNumbers/.test(rest)) return Response.json({ available_phone_numbers: [{ phone_number: f.get("Contains") || DE, iso_country: "DE", address_requirements: "none", capabilities: { voice: true, SMS: true } }] });
  if (rest === "/IncomingPhoneNumbers.json") {
    if (req.method !== "POST") return Response.json({ incoming_phone_numbers: [] });
    const sid = id("PN", String(tw.owned.size + 1));
    tw.owned.set(sid, f.get("PhoneNumber")!);
    s.numbers.set(sid, camel(Object.fromEntries(f)));
    return Response.json({ sid, phone_number: f.get("PhoneNumber") });
  }
  const pn = /^\/IncomingPhoneNumbers\/(PN\w+)\.json$/.exec(rest);
  if (pn) {
    if (req.method === "POST") s.numbers.set(pn[1], { ...s.numbers.get(pn[1]), ...camel(Object.fromEntries(f)) });
    return Response.json({ sid: pn[1], ...s.numbers.get(pn[1]) });
  }
  if (rest === "/Calls.json") {
    if (req.method === "POST") return s.sent.push(f), Response.json({ sid: id("CA", "8"), region });
    return Response.json({ calls: s.running.filter((c) => !f.get("Status") || c.status === f.get("Status")), region });
  }
  const call = /^\/Calls\/(CA\w+)\.json$/.exec(rest);
  if (call) {
    const c = s.running.find((x) => x.sid === call[1]);
    if (!c) return no(404, 20404);
    if (f.get("Status")) c.status = f.get("Status");
    return Response.json({ ...c, region });
  }
  if (rest === "/Messages.json" && req.method === "GET") return Response.json({ messages: tw.texts.filter((t) => (!f.get("From") || t.from === f.get("From")) && (!f.get("To") || t.to === f.get("To"))) });
  if (rest === "/Messages.json" && req.method === "POST") {
    // Refused from a region the sender isn't in (tw.follows: Twilio did move it)
    const at = tw.follows ? tw.routes.get(f.get("From") || "")?.messagingRegion || "us1" : "us1";
    if (f.get("From") && at !== region) return no(400, 21663, "wrong region");
    return s.sent.push(f), Response.json({ sid: id("SM", "8"), region });
  }
  const msg = /^\/Messages\/(\w+)(\.json|\/Media\/\w+)$/.exec(rest);
  if (msg) return !s.messages.has(msg[1]) ? no(404, 20404) : msg[2] === ".json" ? Response.json(s.messages.get(msg[1])) : new Response("the file");
  const re = /^\/Recordings\/(RE\w+)\.(mp3|json)$/.exec(rest);
  if (re) {
    if (!s.recordings.has(re[1])) return no(404, 20404);
    if (req.method === "DELETE") return s.recordings.delete(re[1]), new Response(null, { status: 204 });
    return new Response(null, { status: 302, headers: { location: "https://media.twiliocdn.test/" + re[1] } });
  }
  if (rest === "/Applications.json") return Response.json({ sid: id("AP", region === "ie1" ? "2" : "1") });
  if (rest === "/Keys.json" && region === "ie1") return Response.json({ sid: id("SK", "e"), secret: "ie-browser-secret" });
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  return no(404, 20404, "fake: " + rest);
}) as typeof fetch;

// ---------- A company, in the EU or not ----------

let forwarded: any[] = [];
async function world(o: { eu?: boolean; secret?: boolean; numbers?: string[] } = {}) {
  reset();
  forwarded = [];
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, region) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1, ${o.eu === false ? "NULL" : "'eu'"});
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');`);
  setPaid(db, "u1");
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:test', ?)`).run(now);
  const env = {
    DB: fakeD1(db),
    COMPANY_DO: {
      jurisdiction: () => env.COMPANY_DO,
      idFromName: (n: string) => n,
      get: () => ({
        appEdgeReport: async () => {},
        fetch: async (r: Request) => (forwarded.push(new URL(r.url).pathname), Response.json({ status: 200, contentType: "text/xml", body: "<Response/>" }))
      })
    },
    BETTER_AUTH_SECRET: AUTH,
    BETTER_AUTH_URL: "https://openpolsia.com",
    RESEND_API_KEY: "re_test",
    ADMIN_EMAILS: "ops@example.com",
    TWILIO_ACCOUNT_SID: MAIN.sid,
    TWILIO_API_KEY_SID: MAIN.key,
    TWILIO_API_KEY_SECRET: MAIN.secret,
    TWILIO_AUTH_TOKEN: MAIN.token
  } as any;
  const on = () => (env.TWILIO_IE1_AUTH_TOKEN = MAIN.ie);
  if (o.secret !== false) on();
  const e = await enablePhone(env as PhoneEnv, "c1");
  assert.ok(e.ok, JSON.stringify(e));
  for (const number of o.numbers ?? []) await buy(env, number);
  const n = (number = DE) => q(db, `SELECT * FROM phone_number WHERE number = ?`, number)[0];
  const gate = (props: any = {}) => Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c1", app: "phone", tier: "paid", env: "production", ...props }, waitUntil() {} } }) as AppGateway;
  const app = (method: string, path: string, form?: Record<string, string>, more: { auth?: string; host?: string; sid?: string; props?: any } = {}) =>
    gate(more.props).fetch(new Request(`https://${more.host ?? "api.twilio.com"}/2010-04-01/Accounts/${more.sid ?? SUB}${path}`, { method, headers: { authorization: "Basic " + btoa(more.auth ?? `${APP.sid}:${APP.secret}`), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body: form && new URLSearchParams(form).toString() }));
  const hook = async (token: string, more: Record<string, string> = {}) => {
    const url = "https://openpolsia.com/api/phone/c1/phone/live/voice";
    const body = { AccountSid: SUB, From: CUSTOMER, To: DE, ...(more.MessageSid ? {} : { CallSid: id("CA", "5") }), ...more };
    return handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": await twilioSignature(token, url, Object.entries(body)) }, body: new URLSearchParams(body).toString() }), env, () => {});
  };
  return { db, env, on, n, app, hook, gate };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
async function buy(env: any, number: string) {
  const b = await buyNumber(env, "c1", { number, type: "local", app: "phone", routes: { voice: "/phone/voice", sms: "/phone/sms" } });
  assert.ok(b.ok, JSON.stringify(b));
}
const region = async (r: Response) => ((await r.json()) as any).region;
const running = (sid: string, minutes = 1, more = {}) => ({ sid: id("CA", sid), status: "in-progress", direction: "outbound-api", start_time: new Date(Date.now() - minutes * 60_000).toUTCString(), ...more });

const ROUTE_IE = { voiceRegion: "ie1", messagingRegion: "ie1" };
/** A company from before this change: its phone and numbers in the US, then
 *  the platform's secret is set */
const before = async (numbers = [DE]) => {
  const w = await world({ secret: false, numbers });
  assert.deepEqual(irish(), [], "nothing asks Ireland without the secret");
  assert.equal(tw.routes.size, 0);
  w.on();
  tw.log.length = 0;
  return w;
};

// =====================================================================

await test("addresses: every product's, with the edge (without it Twilio uses the US), and a paging link; other hosts stay", () => {
  assert.equal(regionUrl("https://api.twilio.com/2010-04-01/x.json?Page=1", "ie1"), "https://api.dublin.ie1.twilio.com/2010-04-01/x.json?Page=1");
  assert.equal(regionUrl("https://voice.twilio.com/v1/Settings", "ie1"), "https://voice.dublin.ie1.twilio.com/v1/Settings");
  assert.equal(regionUrl("https://api.dublin.ie1.twilio.com/x", "ie1"), "https://api.dublin.ie1.twilio.com/x");
  assert.equal(regionUrl("https://evil.example/api.twilio.com/x", "ie1"), "https://evil.example/api.twilio.com/x");
  assert.equal(regionUrl("https://api.twilio.com/x", undefined), "https://api.twilio.com/x");
});

await test("a company outside the EU: with the secret set, nothing of its phone asks Ireland (turning on, buying, the limits, an app's calls, stopping)", async () => {
  const w = await world({ eu: false, numbers: [DE] });
  tw.us1.running = [running("1", PHONE.maxCallMinutes + 5)];
  await phoneTick(w.env);
  assert.equal(tw.us1.running[0].status, "completed");
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })), "us1");
  await suspendPhone(w.env, "c1", "admin");
  assert.deepEqual(irish(), []);
  assert.equal(tw.routes.size, 0);
  assert.equal(w.n().voice_region, null);
});

await test("a new phone of an EU company: its own token there, kept sealed, the dialing permissions set there too; a new number goes there at once, its addresses in both regions", async () => {
  const w = await world({ numbers: [DE, PLUS1] });
  assert.equal(tw.ie1.dialing, 1);
  const kept = q(w.db, "SELECT * FROM phone_region")[0];
  assert.equal(kept.account_sid, SUB);
  assert.ok(!JSON.stringify(kept).includes(IE), "sealed");
  assert.deepEqual(tw.routes.get(DE), ROUTE_IE);
  assert.deepEqual([w.n().voice_region, w.n().text_region, w.n().region_due], ["ie1", "ie1", null]);
  // +1: calls in Ireland, texts stay (Twilio has none for it there)
  assert.deepEqual(tw.routes.get(PLUS1), { voiceRegion: "ie1", messagingRegion: "us1" });
  assert.deepEqual([w.n(PLUS1).voice_region, w.n(PLUS1).text_region], ["ie1", null]);
  for (const n of [w.n(), w.n(PLUS1)]) assert.equal(tw.ie1.numbers.get(n.sid)!.voice_url, tw.us1.numbers.get(n.sid)!.voice_url);
  // Another app answers it: in both
  assert.ok((await assignNumber(w.env, "c1", { number: DE, app: "sales", routes: { voice: "/v", sms: null } } as any)).ok);
  for (const s of [tw.us1, tw.ie1]) assert.match(s.numbers.get(w.n().sid)!.voice_url, /\/c1\/sales\/live\/v$/);
});

await test("Ireland doesn't work at the purchase: the number is bought, works in the US, we hear it, and the next rounds finish the move", async () => {
  const w = await world();
  tw.fail = (r, _m, p) => (r === "ie1" && p.includes("IncomingPhoneNumbers") ? 503 : null);
  await buy(w.env, DE);
  assert.deepEqual([w.n().voice_region, w.n().region_due, tw.routes.size], [null, "ie1", 0]);
  await phoneTick(w.env);
  assert.ok(emails.some((e) => /isn't in its region yet/.test(e.subject)));
  assert.ok(!JSON.stringify(emails.filter((e) => /isn't in its region yet/.test(e.subject))).includes(DE), "no number in it");
  tw.fail = () => null;
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, w.n().region_due], ["ie1", null]);
  assert.deepEqual(tw.routes.get(DE), ROUTE_IE);
});

await test("the dialing permissions can't be set there, or the US answers for Ireland: the account isn't used there", async () => {
  const w = await before();
  tw.fail = (r, _m, p) => (r === "ie1" && p.startsWith("/v1/") ? 404 : null);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false);
  assert.equal(q(w.db, "SELECT * FROM phone_region").length, 0);
  tw.fail = () => null;
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => {
    const r = new Request(i, init);
    return r.url === `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${SUB}.json` ? Response.json({ sid: SUB, auth_token: US }) : real(r);
  }) as typeof fetch;
  try {
    assert.match(((await setNumberRegion(w.env, "c1", DE, "ie1")) as any).error, /no token/);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(tw.routes.size, 0);
  assert.deepEqual([w.n().voice_region, w.n().region_due], [null, null]);
});

await test("an existing number never moves by itself; the check changes nothing; the move, and the way back", async () => {
  const w = await before();
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, tw.routes.size], [null, 0]);
  const wrote = () => tw.log.filter((l) => / (POST|DELETE) /.test(l));
  tw.log.length = 0;
  const c = (await checkNumberRegion(w.env, "c1", DE, "ie1")) as any;
  assert.deepEqual([c.ok, c.now, c.would, c.prepared], [true, { voice: "us1", text: "us1" }, { voice: "ie1", text: "ie1", textsWhy: "never texted with a US or Canadian number" }, false], JSON.stringify(c));
  assert.deepEqual(wrote(), []);
  assert.ok(!JSON.stringify(c).includes(IE));
  const urls = { ...tw.us1.numbers.get(w.n().sid)! };
  assert.deepEqual(await setNumberRegion(w.env, "c1", DE, "ie1"), { ok: true, number: DE, voice: "ie1", text: "ie1" });
  assert.equal(tw.ie1.numbers.get(w.n().sid)!.voice_url, urls.voice_url);
  assert.equal(tw.ie1.numbers.get(w.n().sid)!.sms_url, urls.sms_url);
  assert.deepEqual(tw.us1.numbers.get(w.n().sid), urls, "the US ones stay: calls in the minutes between");
  const log = tw.log.join("\n");
  assert.ok(log.indexOf("ie1 POST api/2010-04-01/Accounts/" + SUB + "/IncomingPhoneNumbers") < log.indexOf("us1 POST routes"), "its addresses there before Twilio is told");
  // Again: nothing to do, still fine
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, true);
  tw.ie1.running = [running("1", 0, { to: DE, date_created: new Date(Date.now() + 1000).toUTCString() })];
  const after = (await checkNumberRegion(w.env, "c1", DE, "ie1")) as any;
  assert.deepEqual([after.ok, after.callsSince], [true, { us1: 0, ie1: 1 }], JSON.stringify(after));
  // Back, also with the platform's secret gone
  delete w.env.TWILIO_IE1_AUTH_TOKEN;
  assert.deepEqual(await setNumberRegion(w.env, "c1", DE, "us1"), { ok: true, number: DE, voice: "us1", text: "us1" });
  assert.deepEqual(tw.routes.get(DE), { voiceRegion: "us1", messagingRegion: "us1" });
  assert.deepEqual([w.n().voice_region, w.n().text_region], [null, null]);
  assert.equal(q(w.db, "SELECT * FROM phone_region").length, 1, "kept: calls there are still seen and ended");
});

await test("a move that fails leaves the number where it was: another company's number, a number that goes elsewhere, addresses not taken, Twilio's no", async () => {
  const w = await before();
  const still = (what: string) => assert.deepEqual([w.n().voice_region, w.n().text_region, w.n().region_due, tw.routes.get(DE)?.voiceRegion ?? "us1"], [null, null, null, "us1"], what);
  assert.equal((await setNumberRegion(w.env, "c1", "+4915100000099", "ie1")).ok, false);
  const row = tw.us1.numbers.get(w.n().sid)!;
  tw.us1.numbers.set(w.n().sid, { ...row, trunk_sid: id("TK", "1") });
  assert.match(((await setNumberRegion(w.env, "c1", DE, "ie1")) as any).error, /trunk/);
  still("trunk");
  tw.us1.numbers.set(w.n().sid, row);
  tw.fail = (_r, m, p) => (m === "POST" && p.includes("/PhoneNumbers/") ? 500 : null);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false);
  still("routes");
  // Twilio's answer is lost and it can't be asked: finished later, not guessed
  let posted = false;
  tw.fail = (_r, m, p) => (p.includes("/v3/PhoneNumbers/") ? (m === "POST" ? ((posted = true), 500) : posted ? 500 : null) : null);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false);
  assert.equal(w.n().region_due, "ie1");
  tw.fail = () => null;
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, w.n().region_due], ["ie1", null]);
});

await test("WhatsApp's number: its calls move, its texts stay", async () => {
  const w = await before();
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO whatsapp_sender (company_id, account_sid, number, status, created_at, updated_at) VALUES ('c1', ?, ?, 'online', ?, ?)`).run(SUB, DE, now, now);
  assert.deepEqual(await setNumberRegion(w.env, "c1", DE, "ie1"), { ok: true, number: DE, voice: "ie1", text: "us1" });
  assert.deepEqual(tw.routes.get(DE), { voiceRegion: "ie1", messagingRegion: "us1" });
});

await test("the limits see calls in both regions: too long ones end, both regions together count for the cap, and the newest past it ends", async () => {
  const w = await world({ numbers: [DE] });
  tw.us1.running = [running("1", PHONE.maxCallMinutes + 5)];
  tw.ie1.running = [running("2", PHONE.maxCallMinutes + 5), running("3", 2)];
  await phoneTick(w.env);
  assert.deepEqual([tw.us1.running[0].status, tw.ie1.running.map((c) => c.status)], ["completed", ["completed", "in-progress"]]);
  // More legs than may run at once, the oldest in the US: the newest, in Ireland, end
  tw.us1.running = Array.from({ length: PHONE.maxConcurrentCalls }, (_, i) => running(String(i % 10), 3, { sid: "CA" + String(i).padStart(32, "0") }));
  tw.ie1.running = [running("f", 1)];
  assert.ok((await setDailyCap(w.env, "c1", 3000)).ok);
  await phoneTick(w.env);
  assert.equal(tw.ie1.running[0].status, "completed", "the one too many, in the other region");
  assert.ok(tw.us1.running.every((c) => c.status === "in-progress"));
});

await test("the spend cap reached: the phone stops, and every call ends in both regions, before Twilio refuses the account's own token and after", async () => {
  const w = await world({ numbers: [DE] });
  tw.us1.running = [running("1")];
  tw.ie1.running = [running("2"), running("3", 1, { status: "ringing" }), running("4", 0, { status: "queued" })];
  tw.today = 1000;
  await phoneTick(w.env);
  assert.equal(tw.status, "suspended");
  assert.ok([...tw.us1.running, ...tw.ie1.running].every((c) => c.status === "completed"), JSON.stringify(tw.ie1.running));
  // A call that came through in between: only our main account can end it now
  tw.ie1.running = [running("5")];
  await suspendPhone(w.env, "c1", "admin");
  tw.status = "suspended";
  assert.equal(tw.ie1.running[0].status, "completed");
});

await test("Ireland's calls can't be read: the US ones still end, and we are told (never in silence); its own token unreadable: our main account's reads them", async () => {
  const w = await world({ numbers: [DE] });
  tw.us1.running = [running("1", PHONE.maxCallMinutes + 5)];
  tw.fail = (r, _m, p) => (r === "ie1" && p.endsWith("/Calls.json") ? 503 : null);
  await phoneTick(w.env);
  assert.equal(tw.us1.running[0].status, "completed");
  assert.ok(emails.some((e) => /running calls in Ireland can't be read/.test(e.subject)));
  tw.fail = () => null;
  w.db.exec(`UPDATE phone_region SET auth_token_sealed = 'broken'`);
  tw.ie1.running = [running("2", PHONE.maxCallMinutes + 5)];
  await phoneTick(w.env);
  assert.equal(tw.ie1.running[0].status, "completed");
});

await test("a request signed by either region is the account's; another token's isn't; Ireland's not readable: Twilio is asked to try again, not told no", async () => {
  const w = await world({ numbers: [DE] });
  assert.equal((await w.hook(US)).status, 200);
  assert.equal((await w.hook(IE)).status, 200);
  assert.equal((await w.hook(MAIN.ie)).status, 403);
  dbFails = /FROM phone_region/;
  assert.equal((await w.hook(IE)).status, 503);
  assert.equal((await w.hook(US)).status, 200, "the US's needs nothing of Ireland");
  dbFails = null;
  const old = await world({ secret: false, numbers: [DE] });
  assert.equal((await old.hook(IE)).status, 403, "an account that isn't there");
});

await test("a phone app as it is live (api.twilio.com in its own code): its calls and texts go where its number is", async () => {
  const w = await before([DE, PLUS1]);
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER, Url: "https://x" })), "us1");
  await setNumberRegion(w.env, "c1", DE, "ie1");
  await setNumberRegion(w.env, "c1", PLUS1, "ie1");
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER, Url: "https://x" })), "ie1");
  assert.deepEqual(Object.fromEntries(tw.ie1.sent[0]), { From: DE, To: CUSTOMER, Url: "https://x" }, "the form as it was");
  assert.equal(await region(await w.app("POST", "/Messages.json", { From: DE, To: CUSTOMER, Body: "hi" })), "ie1");
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: PLUS1, To: CUSTOMER })), "ie1");
  assert.equal(await region(await w.app("POST", "/Messages.json", { From: PLUS1, To: CUSTOMER, Body: "hi" })), "us1", "+1 texts have no Ireland");
  assert.equal(await region(await w.app("POST", "/Messages.json", { MessagingServiceSid: id("MG", "1"), To: "+14155550100", Body: "hi" })), "us1");
  assert.equal(await region(await w.app("GET", "/Calls.json")), "ie1");
  await setNumberRegion(w.env, "c1", DE, "us1");
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })), "us1");
});

await test("a text while Twilio is still moving the number: refused in the one region, sent once in the other; any other refusal isn't tried again", async () => {
  const w = await before();
  await setNumberRegion(w.env, "c1", DE, "ie1");
  tw.follows = false; // Twilio's side still has it in the US
  assert.equal(await region(await w.app("POST", "/Messages.json", { From: DE, To: CUSTOMER, Body: "hi" })), "us1");
  assert.equal(tw.us1.sent.length + tw.ie1.sent.length, 1);
  tw.log.length = 0;
  tw.fail = (r, _m, p) => (r === "ie1" && p.endsWith("/Messages.json") ? 400 : null);
  assert.equal((await w.app("POST", "/Messages.json", { From: DE, To: CUSTOMER, Body: "hi" })).status, 400);
  assert.equal(tw.log.length, 1);
  tw.fail = () => null;
  w.db.exec(`UPDATE phone_number SET region_at = '2026-01-01T00:00:00.000Z'`);
  assert.equal((await w.app("POST", "/Messages.json", { From: DE, To: CUSTOMER, Body: "hi" })).status, 400, "long after a move it is a real refusal");
});

await test("recordings: read and deleted in the region that has them, also ones from before the move; Ireland not answering never reads as \"already gone\"; the account's token goes to Twilio only", async () => {
  const w = await before();
  await setNumberRegion(w.env, "c1", DE, "ie1");
  const [old, fresh, none] = [id("RE", "1"), id("RE", "2"), id("RE", "3")];
  tw.us1.recordings.add(old);
  tw.ie1.recordings.add(fresh);
  for (const re of [old, fresh]) assert.equal((await w.app("GET", `/Recordings/${re}.mp3?RequestedChannels=2`)).status, re === fresh ? 200 : (await w.app("GET", `/Recordings/${re}.mp3`)).status);
  assert.ok(tw.redirected.every((a) => a === null || !a.includes(btoa(`${SUB}:${IE}`))), "no token at the file's host");
  // The address Twilio itself gives for a recording in Ireland, with the app's own key
  assert.equal((await w.app("GET", `/Recordings/${fresh}.mp3`, undefined, { host: "api.dublin.ie1.twilio.com" })).status, 200);
  assert.equal((await w.app("GET", `/Recordings/${fresh}.mp3`, undefined, { host: "api.ie1.twilio.com" })).status, 200, "the address without the edge, which Twilio has stopped");
  tw.fail = (r) => (r === "ie1" ? 503 : null);
  assert.equal((await w.app("DELETE", `/Recordings/${fresh}.json`)).status, 503);
  assert.equal((await w.app("DELETE", `/Recordings/${old}.json`)).status, 204, "the US has it: Ireland isn't needed");
  tw.us1.recordings.add(old);
  tw.fail = () => null;
  assert.equal((await w.app("DELETE", `/Recordings/${fresh}.json`)).status, 204);
  assert.equal((await w.app("DELETE", `/Recordings/${old}.json`)).status, 204);
  assert.equal((await w.app("DELETE", `/Recordings/${none}.json`)).status, 404);
  assert.equal(tw.us1.recordings.size + tw.ie1.recordings.size, 0);
});

await test("the account's token in Ireland does no more for an app than its own key: other paths, keys, accounts and companies go to the US as they came", async () => {
  const w = await world({ numbers: [DE] });
  const usOnly = async (what: string, go: Promise<Response>) => {
    tw.log.length = 0;
    const r = await go;
    assert.ok(r.status >= 400, `${what}: ${r.status}`);
    assert.deepEqual(irish(), [], what);
  };
  const call = { From: DE, To: CUSTOMER };
  await usOnly("numbers", w.app("GET", "/IncomingPhoneNumbers.json"));
  await usOnly("keys", w.app("POST", "/Keys.json", { FriendlyName: "x" }));
  await usOnly("the account", w.app("GET", ".json"));
  await usOnly("a way around", w.app("GET", "/Calls/%2e%2e/Keys.json"));
  await usOnly("another key", w.app("POST", "/Calls.json", call, { auth: `${APP.sid}:guess` }));
  await usOnly("another account", w.app("POST", "/Calls.json", call, { sid: id("AC", "b") }));
  tw.log.length = 0;
  await w.app("GET", "/Calls.json", undefined, { props: { companyId: "c2" } });
  assert.deepEqual(irish(), [], "another company's app");
  // Stopped by us, and Twilio's Ireland doesn't know it yet: no call from there
  w.db.exec(`UPDATE phone_account SET status = 'suspended'`);
  tw.log.length = 0;
  for (const [path, more] of [["/Calls.json", {}], ["/Calls.json", { host: "api.ashburn.us1.twilio.com" }], ["/Messages.json", {}], ["/Anything.json", { sid: id("AC", "b") }]] as const) assert.equal((await w.app("POST", path, call, more)).status, 403, path);
  assert.deepEqual(tw.log, [], "a stopped phone: nothing reaches Twilio, also while Twilio has it active");
  // Every address of Twilio's that takes the key
  const get = (url: string) => w.gate().fetch(new Request(url, { headers: { authorization: "Basic " + btoa(`${APP.sid}:${APP.secret}`) } }));
  const others = [`https://api.twilio.com./2010-04-01/Accounts/${SUB}/Calls.json`, "https://lookups.twilio.com/v2/PhoneNumbers/x", "https://LOOKUPS.twilio.com./v2/PhoneNumbers/x", "https://intelligence.twilio.com/v2/Transcripts"];
  for (const url of others) assert.equal((await get(url)).status, 403, url);
  assert.deepEqual(tw.log, []);
  // (with another Twilio account of its own an app goes on)
  await w.app("POST", "/Calls.json", call, { sid: id("AC", "b"), auth: "own:key" });
  assert.equal(tw.log.length, 1);
  w.db.exec(`UPDATE phone_account SET status = 'active'`);
  tw.status = "active";
  assert.equal((await get("https://lookups.twilio.com/v2/PhoneNumbers/x")).status, 200, "active: as before");
  tw.log.length = 0;
  const r = await w.app("GET", "/Calls.json");
  assert.ok(![...r.headers.values(), await r.text()].join().includes(IE));
});

await test("the region can't be read: an EU company's call waits (503), and doesn't go to the US on a guess", async () => {
  const w = await world({ numbers: [DE] });
  dbFails = /phone_account a JOIN phone_region/;
  tw.log.length = 0;
  assert.equal((await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })).status, 503);
  assert.deepEqual(tw.log, []);
  const other = await world({ eu: false, numbers: [DE] });
  dbFails = /phone_account a JOIN phone_region/;
  assert.equal(await region(await other.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })), "us1", "others go on");
});

await test("calls in the browser: the key and token of the number's region, and both keys end", async () => {
  const w = await world({ numbers: [DE] });
  const key = (await loadPhoneKey(w.env, "c1"))!;
  const token = async () => {
    const res = await browserToken(new Request("https://openpolsia.com/api/phone/c1/phone/live/_browser", { method: "POST", headers: { "content-type": "application/json", authorization: "Basic " + btoa(`${key.keySid}:${key.keySecret}`) }, body: JSON.stringify({ number: DE, person: "abcdef0123456789", incoming: true }) }), w.env, { companyId: "c1", app: "phone", env: "production" } as any);
    const j = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(j));
    const [h, b] = j.token.split(".").slice(0, 2).map((x: string) => JSON.parse(Buffer.from(x, "base64url").toString()));
    return { twr: h.twr, key: b.iss, app: b.grants.voice.outgoing.application_sid };
  };
  assert.deepEqual(await token(), { twr: "ie1", key: id("SK", "e"), app: id("AP", "2") });
  await setNumberRegion(w.env, "c1", DE, "us1");
  assert.deepEqual(await token(), { twr: undefined, key: id("SK", "d"), app: id("AP", "1") });
  assert.deepEqual(q(w.db, "SELECT account_sid FROM phone_browser ORDER BY 1").map((r) => r.account_sid), [SUB, SUB + ":ie1"]);
});

await test("before the migration: phones work as they did", async () => {
  const w = await world({ secret: false, numbers: [DE] });
  w.db.exec(`DROP TABLE phone_region; ALTER TABLE phone_number DROP COLUMN voice_region; ALTER TABLE phone_number DROP COLUMN text_region; ALTER TABLE phone_number DROP COLUMN region_at; ALTER TABLE phone_number DROP COLUMN region_due;`);
  tw.us1.running = [running("1", PHONE.maxCallMinutes + 5)];
  await phoneTick(w.env);
  assert.equal(tw.us1.running[0].status, "completed");
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })), "us1");
  assert.equal((await w.hook(US)).status, 200);
  assert.equal((await w.hook(IE)).status, 403);
  assert.ok((await assignNumber(w.env, "c1", { number: DE, app: "sales", routes: { voice: "/v", sms: null } } as any)).ok);
  assert.deepEqual(irish(), []);
});

// ---------- After the security review ----------

await test("unfinished moves come after the limits: neither our database nor Ireland hanging holds up the brake, and they stop after a while", async () => {
  const w = await world({ numbers: [DE] });
  dbFails = /n\.region_due = 'us1' OR/;
  tw.us1.running = [running("1", PHONE.maxCallMinutes + 5)];
  tw.ie1.running = [running("2", PHONE.maxCallMinutes + 5)];
  await phoneTick(w.env);
  assert.deepEqual([tw.us1.running[0].status, tw.ie1.running[0].status], ["completed", "completed"]);
  dbFails = null;
  w.db.exec(`UPDATE phone_number SET region_due = 'ie1'`);
  tw.log.length = 0;
  tw.ie1.running = [running("3", PHONE.maxCallMinutes + 5)];
  await phoneTick(w.env);
  const log = tw.log.join("\n");
  assert.ok(log.lastIndexOf("/Calls/") > 0 && log.lastIndexOf("/Calls/") < log.indexOf("routes/"), "the brake first");
  w.db.exec(`UPDATE phone_number SET region_due = 'ie1'`);
  tw.log.length = 0;
  await finishNumberRegions(w.env, Date.now(), -1);
  assert.deepEqual(tw.log, [], "no time left: the next round");
});

const paused = (w: any) => q(w.db, "SELECT status FROM phone_account")[0].status;
const ACCOUNT = `/Accounts/${SUB}.json`;
/** The 15-minute checks of the next hour or so */
const ticks = async (w: any, n = 1) => {
  for (let i = 1; i <= n; i++) await phoneTick(w.env, Date.now() + (w.at = (w.at || 0) + 15) * 60_000);
};
const statusSet = () => tw.log.filter((l) => l === `us1 POST api/2010-04-01${ACCOUNT}`).length;

await test("a stop, also with our secret missing or wrong: never made active for it; an app's request is refused from the first moment; calls that start meanwhile end before the pause", async () => {
  for (const secret of [MAIN.ie, undefined, "wrong"]) {
    const w = await world({ numbers: [DE] });
    w.env.TWILIO_IE1_AUTH_TOKEN = secret;
    tw.ie1.running = [running("1")];
    const set: string[] = [];
    tw.onStatus = (s) => void set.push(s);
    let app: Promise<Response> | null = null;
    tw.fail = (r, m, p) => {
      if (!app && r === "ie1" && m === "POST" && p.includes("/Calls/")) {
        app = w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER });
        tw.ie1.running.push(running("7")); // asked for just before
      }
      return null;
    };
    assert.equal(await suspendPhone(w.env, "c1", "admin"), true);
    assert.equal((await app!).status, 403);
    assert.deepEqual([tw.ie1.sent.length, tw.us1.sent.length], [0, 0]);
    assert.ok(tw.ie1.running.every((c) => c.status === "completed"), String(secret));
    assert.deepEqual([set, tw.status, paused(w)], [["suspended"], "suspended", "suspended"]);
  }
  // One that starts at the pause itself: ended after it, by our main account
  const w = await world({ numbers: [DE] });
  tw.onStatus = () => tw.ie1.running.push(running("8"));
  await suspendPhone(w.env, "c1", "admin");
  assert.equal(tw.ie1.running[0].status, "completed");
});

await test("Twilio doesn't pause: the apps are refused all the same, each check tries again, and we hear it when that fails too", async () => {
  const w = await world({ numbers: [DE] });
  tw.fail = (r, m, p) => (r === "us1" && m === "POST" && p.endsWith(ACCOUNT) ? 500 : null);
  assert.equal(await suspendPhone(w.env, "c1", "admin"), true);
  assert.deepEqual([tw.status, paused(w)], ["active", "suspended"]);
  assert.equal((await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })).status, 403);
  const told = () => emails.filter((e) => /isn't paused at Twilio/.test(e.subject)).length;
  assert.equal(told(), 0);
  await ticks(w);
  assert.deepEqual([tw.status, told()], ["active", 1]);
  tw.fail = () => null;
  await ticks(w);
  assert.equal(tw.status, "suspended");
  // Agreed: not looked at as changed anymore after one more check, and only read then
  await ticks(w, 2);
  const before = statusSet();
  await ticks(w);
  assert.deepEqual([statusSet(), q(w.db, "SELECT status_at FROM phone_region")[0].status_at], [before, null]);
});

/** A paused phone whose number goes back to the US, with something done when
 *  Twilio has it active */
const pausedMove = async (numbers: string[], during: (w: any) => unknown = () => {}) => {
  const w = await world({ numbers });
  await suspendPhone(w.env, "c1", "admin");
  let once = true;
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => {
    const r = new Request(i, init);
    const route = r.method === "POST" && r.url.includes("routes.twilio.com");
    const res = await real(r);
    if (route && once) (once = false), await during(w);
    return res;
  }) as typeof fetch;
  const back = () => void (globalThis.fetch = real);
  return { w, back };
};

await test("a move of a paused phone's number: Twilio's answer to \"active\" lost, or the process stopped half-way: paused again, at the latest by the next check", async () => {
  // The answer lost: Twilio did it
  const w = await world({ numbers: [DE] });
  await suspendPhone(w.env, "c1", "admin");
  const real = globalThis.fetch;
  let lost = 0;
  globalThis.fetch = (async (i: any, init?: any) => {
    const r = new Request(i, init);
    const active = r.method === "POST" && r.url.endsWith(ACCOUNT) && (await r.clone().text()).includes("active");
    const res = await real(r);
    if (active && !lost++) throw new TypeError("network lost");
    return res;
  }) as typeof fetch;
  try {
    assert.equal((await setNumberRegion(w.env, "c1", DE, "us1")).ok, false);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual([lost, tw.status], [1, "suspended"]);
  // Stopped half-way: Twilio has it active, nothing of ours runs anymore
  tw.status = "active";
  tw.ie1.running = [running("1")];
  await ticks(w);
  assert.deepEqual([tw.status, tw.ie1.running[0].status, paused(w)], ["suspended", "completed", "suspended"]);
});

await test("the phone resumed during such a move stays active; Twilio and we apart after it: the check makes it active; a phone that someone paused at Twilio stays so", async () => {
  const m = await pausedMove([DE], (w) => resumePhone(w.env, "c1"));
  try {
    assert.equal((await setNumberRegion(m.w.env, "c1", DE, "us1")).ok, true);
  } finally {
    m.back();
  }
  assert.deepEqual([tw.status, paused(m.w)], ["active", "active"]);
  // Resumed at the very moment of the pause, and the process gone
  const x = await pausedMove([DE]);
  try {
    tw.onStatus = (s) => s === "suspended" && x.w.db.exec(`UPDATE phone_account SET status = 'active', suspend_reason = NULL`);
    tw.fail = (r, meth, p) => (meth !== "POST" && p.endsWith(ACCOUNT) && paused(x.w) === "active" ? 500 : null);
    await setNumberRegion(x.w.env, "c1", DE, "us1");
  } finally {
    x.back();
  }
  tw.onStatus = () => {};
  tw.fail = () => null;
  tw.status = "suspended";
  await ticks(x.w);
  assert.deepEqual([tw.status, paused(x.w)], ["active", "active"]);
  await ticks(x.w, 2);
  tw.status = "suspended"; // in the console
  await ticks(x.w);
  assert.equal(tw.status, "suspended");
});

await test("paused in Twilio's console right after a change of ours: made active once at most, then left paused, and we hear it once", async () => {
  const w = await world({ numbers: [DE] });
  await suspendPhone(w.env, "c1", "admin");
  await resumePhone(w.env, "c1");
  emails.length = 0;
  const seen: string[] = [];
  for (let i = 0; i < 20; i++) {
    tw.status = "suspended";
    await ticks(w);
    seen.push(tw.status);
  }
  assert.deepEqual(seen, ["active", ...Array(19).fill("suspended")]);
  assert.deepEqual(emails.map((e) => /paused at Twilio, active here/.test(e.subject)), [true]);
  // Twilio doesn't answer that once: not asked again
  const x = await world({ numbers: [DE] });
  await suspendPhone(x.env, "c1", "admin");
  await resumePhone(x.env, "c1");
  tw.status = "suspended";
  emails.length = 0;
  tw.log.length = 0;
  tw.fail = (_r, m, p) => (m === "POST" && p.endsWith(ACCOUNT) ? 503 : null);
  await ticks(x, 6);
  assert.deepEqual([statusSet(), tw.status, emails.length], [1, "suspended", 1]);
});

await test("while a paused phone's number moves: its apps' calls and texts are refused in both regions, a call that comes in is hung up, and a call that starts late is ended", async () => {
  const got: any[] = [];
  const m = await pausedMove([DE, PLUS1], async (w) => {
    assert.equal(tw.status, "active");
    for (const [path, From] of [["/Calls.json", DE], ["/Messages.json", DE], ["/Messages.json", PLUS1]]) got.push((await w.app("POST", path, { From, To: CUSTOMER, Body: "x" })).status);
    for (const more of [{ CallStatus: "ringing" }, { CallStatus: "in-progress" }, { MessageSid: id("SM", "1") }]) got.push((await (await w.hook(IE, more)).text()).replace(/^<\?xml[^>]*>\s*/, ""));
  });
  tw.onStatus = (s) => s === "suspended" && tw.ie1.running.push(running("9"));
  try {
    assert.equal((await setNumberRegion(m.w.env, "c1", DE, "us1")).ok, true);
  } finally {
    m.back();
  }
  assert.deepEqual(got, [403, 403, 403, "<Response><Reject/></Response>", "<Response><Hangup/></Response>", "<Response></Response>"]);
  assert.deepEqual([tw.us1.sent.length, tw.ie1.sent.length, tw.status, tw.ie1.running[0].status], [0, 0, "suspended", "completed"]);
});

await test("a paused phone that was never in Ireland isn't made active", async () => {
  const w = await world({ eu: false, numbers: [DE] });
  await suspendPhone(w.env, "c1", "admin");
  tw.log.length = 0;
  assert.match(((await setNumberRegion(w.env, "c1", DE, "us1")) as any).error, /ever in Ireland/);
  assert.deepEqual([tw.status, tw.log], ["suspended", []]);
});

await test("setupPhone on for a paused phone from before: no error over Ireland, and it stays paused", async () => {
  const w = await before();
  await suspendPhone(w.env, "c1", "admin");
  const r = await enablePhone(w.env, "c1");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([tw.status, paused(w), irish()], ["suspended", "suspended", []]);
});

await test("two numbers of one paused phone at once: both move, and the phone is paused after the last", async () => {
  const w = await world({ numbers: [DE, PLUS1] });
  await suspendPhone(w.env, "c1", "admin");
  const r = await Promise.all([setNumberRegion(w.env, "c1", DE, "us1"), setNumberRegion(w.env, "c1", PLUS1, "us1")]);
  assert.deepEqual(r.map((x) => x.ok), [true, true], JSON.stringify(r));
  assert.deepEqual([w.n().voice_region, w.n(PLUS1).voice_region, tw.status], [null, null, "suspended"]);
});

await test("Ireland hangs: a stop asks it for its calls once before the pause and once after, 8 seconds each, not once per credential and list", async () => {
  const w = await world({ numbers: [DE] });
  tw.us1.running = [running("1")];
  const [real, timeout] = [globalThis.fetch, AbortSignal.timeout];
  let asked = 0;
  const waits: number[] = [];
  AbortSignal.timeout = ((ms: number) => (waits.push(ms), timeout.call(AbortSignal, ms))) as typeof timeout;
  globalThis.fetch = (async (i: any, init?: any) => {
    if (!String(i?.url ?? i).includes("dublin.ie1")) return real(i, init);
    asked++;
    assert.equal(waits.at(-1), 8000);
    throw new DOMException("timed out", "TimeoutError");
  }) as typeof fetch;
  try {
    assert.equal(await suspendPhone(w.env, "c1", "admin"), true);
  } finally {
    [globalThis.fetch, AbortSignal.timeout] = [real, timeout];
  }
  assert.deepEqual([asked, tw.status, tw.us1.running[0].status], [2, "suspended", "completed"]);
});

await test("our secret missing or wrong: nothing goes to Ireland, also not what was on its way; the way back goes on", async () => {
  const w = await world({ numbers: [DE] });
  await setNumberRegion(w.env, "c1", DE, "us1");
  for (const secret of [undefined, "wrong"]) {
    w.env.TWILIO_IE1_AUTH_TOKEN = secret;
    w.db.exec(`UPDATE phone_number SET region_due = 'ie1'`);
    await phoneTick(w.env);
    assert.deepEqual([w.n().voice_region, tw.routes.get(DE)!.voiceRegion], [null, "us1"], String(secret));
    assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false);
  }
  w.on();
  await phoneTick(w.env);
  assert.equal(w.n().voice_region, "ie1");
  delete w.env.TWILIO_IE1_AUTH_TOKEN;
  w.db.exec(`UPDATE phone_number SET region_due = 'us1'`);
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, w.n().region_due, tw.routes.get(DE)!.voiceRegion], [null, null, "us1"]);
});

await test("opposite moves at once: one at a time, and our record is what Twilio does; a new app for the number waits too; a lock left behind ends by itself", async () => {
  const w = await before();
  const same = () => assert.deepEqual([w.n().voice_region ?? "us1", w.n().text_region ?? "us1", w.n().region_lock], [tw.routes.get(DE)?.voiceRegion ?? "us1", tw.routes.get(DE)?.messagingRegion ?? "us1", null]);
  let busy = 0;
  for (let i = 0; i < 6; i++) {
    const r = await Promise.all([setNumberRegion(w.env, "c1", DE, i % 2 ? "us1" : "ie1"), setNumberRegion(w.env, "c1", DE, i % 2 ? "ie1" : "us1"), assignNumber(w.env, "c1", { number: DE, app: "app" + i, routes: { voice: "/v", sms: null } } as any)]);
    assert.ok(r.some((x) => x.ok));
    busy += r.filter((x) => /being changed just now/.test((x as any).error || "")).length;
    same();
    if (tw.ie1.numbers.size && w.n().voice_region) assert.equal(tw.ie1.numbers.get(w.n().sid)!.voice_url, tw.us1.numbers.get(w.n().sid)!.voice_url);
  }
  assert.ok(busy > 0, "some met the lock");
  w.db.exec(`UPDATE phone_number SET region_lock = '2026-01-01T00:00:00.000Z|gone'`);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, true);
  same();
  // Another change took the lock over: the slow one writes nothing anymore
  const stop = tw.fail;
  tw.fail = (_r, m, p) => (m === "GET" && p.includes("/v3/PhoneNumbers/") && w.db.exec(`UPDATE phone_number SET region_lock = '2099|other'`), null);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "us1")).ok, false);
  tw.fail = stop;
  assert.deepEqual([w.n().voice_region, tw.routes.get(DE)!.voiceRegion], ["ie1", "ie1"]);
});

await test("Twilio does half of a move and doesn't undo it: our record says what Twilio says, we hear it, and it is brought back by itself", async () => {
  const w = await before();
  let posts = 0;
  tw.fail = (_r, m, p) => {
    if (m !== "POST" || !p.includes("/v3/PhoneNumbers/")) return null;
    if (!posts++) tw.routes.set(DE, { voiceRegion: "ie1", messagingRegion: "us1" });
    return 500;
  };
  assert.match(((await setNumberRegion(w.env, "c1", DE, "ie1")) as any).error, /half/);
  assert.deepEqual([w.n().voice_region, w.n().text_region, w.n().region_due], ["ie1", null, "us1"]);
  assert.ok(emails.some((e) => /isn't in its region yet/.test(e.subject)));
  tw.fail = () => null;
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, w.n().region_due, tw.routes.get(DE)], [null, null, { voiceRegion: "us1", messagingRegion: "us1" }]);
});

await test("texts with the US: a number that ever had one keeps its texts in the US, by itself or by choice; the check says why; a choice lasts", async () => {
  for (const t of [{ from: DE, to: "+14155550100" }, { from: "+14155550100", to: DE }]) {
    const w = await before();
    tw.texts = [{ from: DE, to: CUSTOMER }, t];
    const c = (await checkNumberRegion(w.env, "c1", DE, "ie1")) as any;
    assert.deepEqual([c.ok, c.would.text], [true, "us1"]);
    assert.match(c.would.textsWhy, /US or Canadian/);
    assert.deepEqual(await setNumberRegion(w.env, "c1", DE, "ie1"), { ok: true, number: DE, voice: "ie1", text: "us1" });
    assert.equal(await region(await w.app("POST", "/Messages.json", { From: DE, To: "+14155550100", Body: "hi" })), "us1");
    tw.texts = [];
    assert.equal(((await setNumberRegion(w.env, "c1", DE, "ie1")) as any).text, "us1", "kept");
    assert.equal(((await setNumberRegion(w.env, "c1", DE, "ie1", { texts: "ie1" })) as any).text, "ie1");
    assert.equal(((await setNumberRegion(w.env, "c1", DE, "ie1", { texts: "us1" })) as any).text, "us1");
  }
  const w = await before();
  tw.fail = (_r, m, p) => (m === "GET" && p.endsWith("/Messages.json") ? 503 : null);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false, "not known: not moved");
  assert.equal(w.n().voice_region, null);
});

await test("a text to a US number from Ireland: refused with what to do, nothing sent; phoneStatus says it too", async () => {
  const w = await world({ numbers: [DE] });
  tw.log.length = 0;
  const r = await w.app("POST", "/Messages.json", { From: DE, To: "+14155550100", Body: "hi" });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).message, /can't text US or Canadian numbers.*support@firmkit\.ai/);
  assert.deepEqual(tw.log, []);
  assert.match(JSON.stringify(await phoneView(w.env, "c1")), /can't text US or Canadian numbers/);
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: "+14155550100" })), "ie1", "calls do");
  await setNumberRegion(w.env, "c1", DE, "ie1", { texts: "us1" });
  assert.ok(!JSON.stringify(await phoneView(w.env, "c1")).includes("can't text US"));
});

await test("WhatsApp put on a number after its move: the check says so, its texts go back to the US, its calls stay", async () => {
  const w = await world({ numbers: [DE] });
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO whatsapp_sender (company_id, account_sid, number, status, created_at, updated_at) VALUES ('c1', ?, ?, 'online', ?, ?)`).run(SUB, DE, now, now);
  assert.match(((await checkNumberRegion(w.env, "c1", DE, "ie1")) as any).problems.join(), /WhatsApp/);
  await phoneTick(w.env);
  assert.deepEqual([w.n().voice_region, w.n().text_region, tw.routes.get(DE)], ["ie1", null, { voiceRegion: "ie1", messagingRegion: "us1" }]);
  tw.log.length = 0;
  await phoneTick(w.env);
  assert.ok(!tw.log.join().includes("routes"), "done once");
});

await test("Ireland shows a call and doesn't end it: we hear it", async () => {
  const w = await world({ numbers: [DE] });
  tw.ie1.running = [running("1", PHONE.maxCallMinutes + 5)];
  tw.fail = (r, m, p) => (r === "ie1" && m === "POST" && p.includes("/Calls/") ? 500 : null);
  await phoneTick(w.env);
  assert.ok(emails.some((e) => /running call in Ireland doesn't end/.test(e.subject)));
});

await test("hanging up a call in the US works while Ireland is down (the account is ready there, its number isn't there)", async () => {
  const w = await before();
  await setNumberRegion(w.env, "c1", DE, "ie1");
  await setNumberRegion(w.env, "c1", DE, "us1");
  tw.us1.running = [running("1")];
  tw.fail = (r) => (r === "ie1" ? 503 : null);
  assert.equal((await w.app("POST", `/Calls/${id("CA", "1")}.json`, { Status: "completed" })).status, 200);
  assert.equal(tw.us1.running[0].status, "completed");
  assert.equal((await w.app("GET", `/Calls/${id("CA", "2")}.json`)).status, 503, "not in the US, Ireland silent: not \"not found\"");
});

await test("a purchase: noted with the number itself; the columns missing: refused before anything is paid", async () => {
  const w = await world();
  dbFails = /UPDATE phone_number SET region/;
  await buy(w.env, DE);
  assert.equal(w.n().region_due, "ie1");
  dbFails = null;
  await phoneTick(w.env);
  assert.equal(w.n().voice_region, "ie1");
  const old = await world();
  old.db.exec(`ALTER TABLE phone_number DROP COLUMN region_due`);
  const paid = () => q(old.db, "SELECT COUNT(*) AS n FROM wallet_ledger")[0].n;
  const was = paid();
  assert.equal((await buyNumber(old.env, "c1", { number: DE, type: "local" })).ok, false);
  assert.deepEqual([paid(), tw.owned.size], [was, 0]);
});

await test("a paused phone's number comes back to the US, and the phone is paused again; it doesn't go to Ireland", async () => {
  const w = await world({ numbers: [DE] });
  await suspendPhone(w.env, "c1", "admin");
  assert.match(((await setNumberRegion(w.env, "c1", DE, "ie1")) as any).error, /paused/);
  assert.equal(((await checkNumberRegion(w.env, "c1", DE, "us1")) as any).ok, true);
  tw.onStatus = (s) => s === "active" && tw.ie1.running.push(running("1"));
  assert.equal((await setNumberRegion(w.env, "c1", DE, "us1")).ok, true);
  assert.deepEqual([tw.status, w.n().voice_region, tw.routes.get(DE)!.voiceRegion, tw.ie1.running[0].status], ["suspended", null, "us1", "completed"]);
});

await test("a company outside the EU: the check says so and the move is refused; the way back works with Ireland down", async () => {
  const w = await world({ eu: false, numbers: [DE] });
  const c = (await checkNumberRegion(w.env, "c1", DE, "ie1")) as any;
  assert.equal(c.ok, false);
  assert.match(c.problems.join(), /Not an EU company/);
  assert.equal((await setNumberRegion(w.env, "c1", DE, "ie1")).ok, false);
  assert.equal(tw.routes.size, 0);
  const eu = await world({ numbers: [DE] });
  tw.fail = (r) => (r === "ie1" ? 503 : null);
  assert.equal((await setNumberRegion(eu.env, "c1", DE, "us1")).ok, true);
});

await test("no phone number in our emails and logs about a move, also when Twilio's words have it", async () => {
  const w = await world();
  const said: string[] = [];
  const real = [console.error, globalThis.fetch] as const;
  console.error = (...a: unknown[]) => void said.push(a.join(" "));
  globalThis.fetch = (async (i: any, init?: any) => {
    const r = new Request(i, init);
    return r.method === "POST" && r.url.includes("dublin.ie1") && r.url.includes("IncomingPhoneNumbers") ? no(400, 21452, `No number ${DE} (${DE.slice(1)}) here`) : real[1](r);
  }) as typeof fetch;
  try {
    await buy(w.env, DE);
    await phoneTick(w.env);
  } finally {
    [console.error, globalThis.fetch] = real;
  }
  const mail = emails.filter((e) => /region/.test(e.subject));
  assert.equal(mail.length, 1);
  assert.match(said.join(), /21452/);
  assert.ok(!(JSON.stringify(mail) + said.join()).includes(DE.slice(1)), said.join("\n"));
});

// ---------- With the owner's switches (#1065) ----------

await test("only providers with a DPA, a number in Ireland: WhatsApp is refused before a region is asked, and Ireland's answers leave it out: calls, texts, a text's file (its own question goes to both regions)", async () => {
  const w = await world({ numbers: [DE] });
  w.db.exec(`UPDATE "company" SET customer_data_at = '2026-12-01T00:00:00.000Z' WHERE id = 'c1'`);
  forgetSwitch();
  const wa = "whatsapp:" + CUSTOMER;
  tw.log.length = 0;
  assert.equal((await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER, Twiml: `<Response><Dial><WhatsApp>${CUSTOMER}</WhatsApp></Dial></Response>` })).status, 403);
  assert.equal((await w.app("POST", "/Messages.json", { From: DE, To: wa, Body: "x" })).status, 403);
  assert.deepEqual(tw.log, []);
  // The rest goes to Ireland as ever
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER, Twiml: "<Response><Say>whatsapp: hi</Say></Response>" })), "ie1");
  assert.equal(await region(await w.app("POST", "/Messages.json", { From: DE, To: CUSTOMER, Body: "whatsapp: x" })), "ie1");
  // Its lists
  tw.ie1.running = [running("1", 1, { from: DE, to: CUSTOMER }), running("2", 1, { from: wa, to: DE })];
  const calls = (await (await w.app("GET", "/Calls.json")).json()) as any;
  assert.deepEqual([calls.region, calls.calls.map((c: any) => c.sid)], ["ie1", [id("CA", "1")]]);
  assert.equal((await w.app("GET", `/Calls/${id("CA", "2")}.json`)).status, 403);
  tw.texts = [{ from: DE, to: CUSTOMER }, { from: wa, to: DE }];
  tw.log.length = 0;
  assert.deepEqual(((await (await w.app("GET", "/Messages.json")).json()) as any).messages, [{ from: DE, to: CUSTOMER }]);
  assert.deepEqual(tw.log.map((l) => l.slice(0, 7)), ["ie1 GET"]);
  // A file: whose text it is, asked where the text is. WhatsApp's are in the US
  const [text, whats] = [id("SM", "1"), id("SM", "2")];
  tw.ie1.messages.set(text, { from: CUSTOMER, to: DE });
  tw.us1.messages.set(whats, { from: wa, to: "whatsapp:" + DE });
  tw.log.length = 0;
  assert.equal((await w.app("GET", `/Messages/${whats}/Media/ME1`)).status, 403);
  assert.deepEqual(tw.log.map((l) => [l.slice(0, 7), l.endsWith(".json")]), [["ie1 GET", true], ["us1 GET", true]], "the file itself isn't asked for");
  tw.log.length = 0;
  assert.equal(await (await w.app("GET", `/Messages/${text}/Media/ME1`)).text(), "the file");
  assert.ok(tw.log.every((l) => l.startsWith("ie1 ")));
  // Paused: refused with it too
  await suspendPhone(w.env, "c1", "cap");
  tw.log.length = 0;
  assert.equal((await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })).status, 403);
  assert.deepEqual(tw.log, []);
});

await test("the owner blocks phone outside the EU: also one in Ireland is paused, its calls ended; lifted: it runs again; paused by the earlier rule: kept next to another reason, and only turning phone on ends it", async () => {
  const w = await world({ numbers: [DE] });
  const row = () => q(w.db, "SELECT status, suspend_reason, eu_paused_at IS NOT NULL AS old FROM phone_account")[0];
  const block = (at: string | null) => (w.db.prepare(`UPDATE "company" SET outside_eu_blocked_at = ? WHERE id = 'c1'`).run(at), forgetOutsideEu());
  block("2026-12-28T00:00:00.000Z");
  tw.ie1.running = [running("1")];
  await ticks(w);
  assert.deepEqual([row(), tw.status, tw.ie1.running[0].status], [{ status: "suspended", suspend_reason: "block", old: 0 }, "suspended", "completed"]);
  block(null);
  await ticks(w, 3);
  assert.deepEqual([row().status, tw.status], ["active", "active"]);
  // The earlier rule's pause, then no card: both on record, Twilio stays paused
  tw.status = "suspended";
  w.db.exec(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'eu', suspended_at = '2026-12-25T00:00:00.000Z'`);
  assert.equal(await suspendPhone(w.env, "c1", "plan"), true);
  assert.deepEqual([row(), tw.status], [{ status: "suspended", suspend_reason: "plan", old: 1 }, "suspended"]);
  await ticks(w, 2);
  assert.deepEqual([row().status, tw.status], ["suspended", "suspended"], "no phone starts by itself");
  assert.ok((await enablePhone(w.env, "c1")).ok);
  assert.deepEqual([row(), tw.status], [{ status: "active", suspend_reason: null, old: 0 }, "active"]);
  await ticks(w, 3);
  assert.deepEqual([row().status, tw.status], ["active", "active"]);
  assert.equal(await region(await w.app("POST", "/Calls.json", { From: DE, To: CUSTOMER })), "ie1");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
