// Tests for calls in the browser (src/capabilities/phone/phone-browser.ts
// and skills/add-phone/template-browser.md): who gets a token and what is in
// it, what it can't do (another company, app, number or environment, a
// member's version, a paused phone, more calls than allowed), and the phone
// app with the template's own edits applied: signing in, calling out,
// incoming calls together with or before the founder's mobile, hours,
// voicemail, recordings with the right speaker, deleting. The page's script
// runs against a fake page and a fake Voice SDK.
// The app runs as deployed (app-fakes.ts), its requests go through the real
// AppGateway and Twilio's through the real hook. Twilio, Resend and the AI
// are faked; any other request fails.
// Run: node scripts/check.mjs phone
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { phoneAccount, rotateAppKey } from "../src/capabilities/phone/phone";
import { BROWSER, browserToken, identityOf, whoIs } from "../src/capabilities/phone/phone-browser";
import { KEY_TRIES_PER_MINUTE } from "../src/capabilities/phone/phone-browser-key";
import { handlePhoneHook } from "../src/capabilities/phone/phone-hook";
import { PHONE_AUTH_NAME, PHONE_KEY_NAME } from "../src/capabilities/phone/phone-keys";
import { twilioSignature } from "../src/capabilities/phone/twilio";
import { seal } from "../src/platform/secrets";
import { fakeCompany, hostControlOf } from "./app-fakes";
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
const read = (f: string) => readFileSync(join(ROOT, "skills/add-phone", f), "utf8");
const T: Record<string, string> = {};
for (const m of ["template.md", "template-recordings.md", "template-log.md", "template-texts.md", "template-browser.md", "template-browser-page.md"].map(read).join("\n").matchAll(/^## apps\/phone\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) T[m[1]] = m[2] + "\n";
// What an AI adds by template-browser.md's steps 3 and 4
const [CONFIG_PART, IMPORT_PART, FETCH_PART, WITH_AI] = [...read("template-browser.md").split("## apps/phone/browser.js")[0].matchAll(/```js\n([\s\S]*?)\n```/g)].map((m) => m[1]);
const once = (text: string, from: string, to: string) => {
  assert.equal(text.split(from).length, 2, "once in the template: " + from);
  return text.replace(from, () => to);
};
/** The files of an AI that answers (ai.md, template-ai.md): only in an app that has one */
const AI_FILES: Record<string, string> = {};
for (const m of ["template-ai.md", "ai.md"].map(read).join("\n").matchAll(/^## apps\/phone\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) AI_FILES[m[1]] = m[2] + "\n";
function appFiles(o: { ai?: "always" | "missed" | "never"; ring?: string; people?: string; record?: boolean; hours?: string; config?: (s: string) => string } = {}) {
  let config = once(T["config.js"], "  keepAudioDays: 30,", CONFIG_PART + "\n  keepAudioDays: 30,");
  config = config.replace(/hours: \{[\s\S]*?\n  \},/, `hours: { ${["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => `${d}: [${o.hours ?? '"00:00-24:00"'}]`).join(", ")} },`);
  // (never the recipe's own default: that may change without these tests)
  config = config.replace(/ring: "\w+"/, `ring: "${o.ring ?? "together"}"`);
  if (o.people) config = once(config, "people: []", `people: ${o.people}`);
  if (o.record) config = once(config, "record: false", "record: true");
  let index = once(T["index.js"], 'import { sendText, textStatus } from "./texts.js";\n', 'import { sendText, textStatus } from "./texts.js";\n' + IMPORT_PART + "\n");
  index = once(index, "  async fetch(request) {\n", "  async fetch(request) {\n" + FETCH_PART + "\n");
  if (o.ai) index = once(index, "export class App extends Recordings {", 'import { Ai } from "./ai.js";\nclass Phone extends Recordings {') + "\n" + WITH_AI + "\n";
  return { ...T, ...(o.ai ? { ...AI_FILES, "ai-config.js": once(AI_FILES["ai-config.js"], 'answer: "never"', `answer: "${o.ai}"`) } : {}), "config.js": (o.config || ((s) => s))(config), "index.js": index, "openpolsia.json": JSON.stringify({ ...JSON.parse(T["openpolsia.json"]), auth: true }) };
}

// The clock, moved by the tests
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;

const AUTH = "test-auth-secret";
const SUB = "AC" + "a".repeat(32);
const SUB_TOKEN = "subaccount-auth-token-0123456789";
const APP_KEY = { sid: "SK" + "c".repeat(32), secret: "restricted-key-secret-xyz" };
const NUMBER = "+15005550006";
const FROM = "+31600000001";
const hexId = (p: string, n: number) => p + String(n).padStart(32, "0");
const RE = "RE" + "7".repeat(32);

function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => {
      const out = [];
      for (const s of list) out.push(await s.run());
      return out;
    }
  } as unknown as D1Database;
}

// ---------- Twilio, faked: what a subaccount has ----------

const tw = {
  keys: new Map<string, string>(),
  apps: new Map<string, URLSearchParams>(),
  running: [] as { sid: string; from: string; status: string }[],
  made: 0,
  noKeys: false,
  noList: false,
  noDelete: false,
  recordings: new Set<string>(),
  other: [] as string[]
};
const reset = () => Object.assign(tw, { keys: new Map([[APP_KEY.sid, APP_KEY.secret]]), apps: new Map(), running: [], noKeys: false, noList: false, noDelete: false, recordings: new Set(), other: [] });
const emails: any[] = [];
let gateway: AppGateway | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  // The app's own requests to the platform: through its gateway, as deployed
  if (url.hostname === "openpolsia.com" || url.hostname === "auth.openpolsia.internal") return gateway!.fetch(req);
  if (url.hostname === "api.resend.com") {
    emails.push(await req.json());
    return Response.json({ id: "em" });
  }
  if (!url.hostname.endsWith("twilio.com")) return realFetch(input, init);
  const [user, pass] = atob((req.headers.get("authorization") || "").replace("Basic ", "")).split(":");
  const own = user === SUB && pass === SUB_TOKEN;
  const p = url.pathname.replace(`/2010-04-01/Accounts/${SUB}`, "");
  const no = (status: number) => Response.json({ code: 20003, message: "refused", status }, { status });
  if (p.startsWith("/Recordings/") && user === APP_KEY.sid) {
    const sid = p.slice(12, 46);
    if (req.method === "DELETE") return new Response(null, { status: tw.recordings.delete(sid) ? 204 : 404 });
    return tw.recordings.has(sid) ? new Response(new Uint8Array(1000), { headers: { "content-length": "1000" } }) : no(404);
  }
  if (url.hostname === "iam.twilio.com" && url.pathname === "/v1/Keys" && req.method === "POST") {
    const form = new URLSearchParams(await req.text());
    if (!own || form.get("AccountSid") !== SUB) return no(401);
    if (tw.noKeys) return no(500);
    // The kind of key that may sign tokens: a restricted one can't
    if (form.get("KeyType") === null) {
      const sid = "SK" + String(++tw.made).padStart(32, "0");
      tw.keys.set(sid, "standard-secret-" + tw.made);
      return Response.json({ sid, secret: tw.keys.get(sid) }, { status: 201 });
    }
    tw.keys.set("SK" + "d".repeat(32), "new-restricted");
    return Response.json({ sid: "SK" + "d".repeat(32), secret: "new-restricted" }, { status: 201 });
  }
  const key = /^\/v1\/Keys\/(SK\w+)$/.exec(url.pathname);
  if (key && req.method === "DELETE" && tw.noDelete) return no(500);
  if (key && req.method === "DELETE") return own && tw.keys.delete(key[1]) ? new Response(null, { status: 204 }) : no(404);
  if (p === "/Applications.json" && req.method === "POST") {
    if (!own) return no(401);
    const sid = "AP" + String(++tw.made).padStart(32, "0");
    tw.apps.set(sid, new URLSearchParams(await req.text()));
    return Response.json({ sid }, { status: 201 });
  }
  const app = /^\/Applications\/(AP\w+)\.json$/.exec(p);
  if (app && req.method === "DELETE") return own && tw.apps.delete(app[1]) ? new Response(null, { status: 204 }) : no(404);
  if (p === "/Calls.json" && req.method === "GET") {
    if (tw.noList) return no(500);
    return Response.json({ calls: tw.running.filter((c) => c.from === url.searchParams.get("From") && c.status === url.searchParams.get("Status")) });
  }
  tw.other.push(req.method + " " + url.pathname);
  return no(404);
}) as typeof fetch;

/** Twilio's side of a token: its signature, account, time and key, as documented */
function claims(token: string, at = Date.now()): any {
  const [h, b, s] = token.split(".");
  const payload = JSON.parse(Buffer.from(b, "base64url").toString());
  const secret = tw.keys.get(payload.iss);
  if (!secret) throw new Error("no such key");
  if (createHmac("sha256", secret).update(`${h}.${b}`).digest("base64url") !== s) throw new Error("bad signature");
  if (payload.exp * 1000 <= at) throw new Error("expired");
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), ...payload };
}

// ---------- A company with the phone app, and one more ----------

async function world(o: Parameters<typeof appFiles>[0] = {}) {
  reset();
  emails.length = 0;
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  const user = (id: string, email: string) => db.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('${id}', '${id}', '${email}', 1, '${now}', '${now}')`);
  for (const id of ["owner", "admin", "member"]) user(id, id + "@acme.example");
  user("boss", "boss@other.example");
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'owner', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'boss', 'Other', 'other', 'manual', '${now}', 1);
    INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'admin', 'admin', '${now}'), ('c1', 'member', 'member', '${now}');`);
  setPaid(db, "owner");
  const phone = async (co: string, sid: string, token: string, k: { sid: string; secret: string }) =>
    db.prepare(`INSERT INTO phone_account (company_id, user_id, account_sid, auth_token_sealed, key_sid, key_secret_sealed, status, created_at, updated_at) VALUES (?, 'owner', ?, ?, ?, ?, 'active', ?, ?)`)
      .run(co, sid, await seal(AUTH, co, PHONE_AUTH_NAME, token), k.sid, await seal(AUTH, co, PHONE_KEY_NAME, k.secret), now, now);
  await phone("c1", SUB, SUB_TOKEN, APP_KEY);
  await phone("c2", "AC" + "b".repeat(32), "other-token", { sid: "SK" + "e".repeat(32), secret: "other-secret" });
  const number = (n: number, co: string, num: string, app: string) => db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES (?, ?, ?, 'US', 'local', ?, 1, ?, ?, ?)`).run(hexId("PN", n), co, num, app, now, now, now);
  number(1, "c1", NUMBER, "phone");
  number(2, "c1", "+15005550007", "sales-line");
  number(3, "c2", "+15005550008", "phone");
  const c = fakeCompany();
  const files = new Map<string, Uint8Array>();
  (c.hosts.exports as any).AppFiles = () => ({
    put: async (path: string, body: any) => (files.set(path, new Uint8Array(await new Response(body).arrayBuffer())), { path }),
    get: async (path: string) => (files.has(path) ? { path, size: files.get(path)!.length, body: new Response(files.get(path) as any).body } : null),
    head: async (path: string) => (files.has(path) ? { path, size: files.get(path)!.length } : null),
    delete: async (path: string) => files.delete(path)
  });
  const side = (text: string, start: number) => ({ alternatives: [{ paragraphs: { paragraphs: [{ start, sentences: [{ text }] }] } }] });
  (c.hosts.exports as any).AppAI = () => ({
    run: async (model: string) =>
      model.includes("whisper") ? { text: "hello", segments: [], transcription_info: { language: "en" } }
      : model.includes("nova") ? { results: { channels: [side("First side speaks.", 0), side("Second side speaks.", 2)] } }
      : { choices: [{ message: { content: "Summary." } }] }
  });
  c.workerEnv.FILES = { list: async () => ({ objects: [], truncated: false }), head: async () => null, get: async () => null };
  c.workerEnv.BETTER_AUTH_SECRET = AUTH;
  for (const [f, text] of Object.entries(appFiles(o))) c.write(`apps/phone/${f}`, text);
  const out = await c.apps.deploy({ name: "phone" }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  const setKey = (on = true) => ((c.apps as any).phoneKeyCache = { key: on ? { accountSid: SUB, keySid: APP_KEY.sid, keySecret: APP_KEY.secret, origin: "https://openpolsia.com", version: "v" + on } : null, at: Date.now() + 1e12 });
  setKey();
  const door = {
    ...hostControlOf(c.apps),
    appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))),
    appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp),
    fetch: async (r: Request) => {
      const path = new URL(r.url).pathname;
      if (path !== "/phone/deliver") return Response.json({ ok: true });
      const b = (await r.json()) as any;
      delivered.push(b);
      return Response.json(await c.apps.deliverPhone(b.app, b.env, b, "acme"));
    }
  };
  const delivered: any[] = [];
  const env: any = { ...c.workerEnv, DB: fakeD1(db), BETTER_AUTH_SECRET: AUTH, BETTER_AUTH_URL: "https://openpolsia.com", COMPANY_DO: { idFromName: (n: string) => n, get: () => door } };
  const gate = (props: Record<string, unknown> = {}) => Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c1", app: "phone", tier: "paid", env: "preview", ...props }, waitUntil() {} } }) as AppGateway;
  gateway = gate();
  const origin = "https://phone--acme.openpolsia.app";
  const serve = async (path: string, init: RequestInit = {}) => (await c.apps.serve("phone", "preview", new Request(origin + path, { redirect: "manual", ...init }))).response;
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => serve(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers }, body: new URLSearchParams(fields).toString() });
  /** Signed in with a link by email, as handleAuth does it */
  const signIn = async (email: string): Promise<string | null> => {
    emails.length = 0;
    await post("/auth/email", { email }, { "cf-connecting-ip": "198.51.100." + (1 + Math.floor(Math.random() * 250)) });
    for (let i = 0; i < 50 && !emails.length; i++) await new Promise((r) => setTimeout(r, 2));
    if (!emails.length) return null;
    const t = new URL(emails[0].text.match(/https:\S+/)[0]).searchParams.get("t")!;
    const res = await post("/auth/email", { t });
    return res.headers.getSetCookie().map((x) => x.split(";")[0]).find((x) => x.startsWith("__Host-op_session=")) || null;
  };
  const token = (cookie: string, headers: Record<string, string> = {}) => post("/call/token", {}, { cookie, ...headers });
  /** Twilio asks the platform, signed */
  const hook = async (path: string, params: Record<string, string>, sign = SUB_TOKEN, more: [string, string][] = []) => {
    const url = "https://openpolsia.com/api/phone/c1/" + path;
    const all = [...Object.entries({ AccountSid: SUB, ...params }), ...more];
    return handlePhoneHook(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": await twilioSignature(sign, url, all) }, body: new URLSearchParams(all).toString() }), env, () => {});
  };
  const call = async (path: string, params: Record<string, string>) => (await hook("phone/preview" + path, params)).text();
  const rows = async (sql = "SELECT * FROM event ORDER BY at_ms") => ((await c.apps.queryDb({ name: "phone", env: "preview", sql })) as any).rows as any[];
  const page = async () => (await rows("SELECT value FROM meta WHERE key = 'page_token'"))[0].value as string;
  const alarm = async () => {
    const [, host] = [...c.hosts.hosts.entries()].find(([k]: any) => /:phone:preview:App:main$/.test(k)) as any;
    for (let i = 0; i < 6; i++) {
      skew += 60_000;
      await host.alarm();
    }
  };
  /** A page of this person that is open: its token, and who Twilio says calls */
  const open = async (email: string) => {
    const cookie = (await signIn(email))!;
    const res = await token(cookie);
    const j = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(j));
    return { cookie, token: j.token as string, identity: claims(j.token).grants.identity as string };
  };
  return { db, c, write: c.write, env, gate, serve, post, signIn, token, hook, call, rows, page, alarm, open, files, delivered, setKey };
}
type World = Awaited<ReturnType<typeof world>>;
const ask = (w: World, o: { props?: any; path?: string; auth?: string; body?: any } = {}) =>
  w.gate(o.props).fetch(new Request("https://openpolsia.com" + (o.path ?? "/api/phone/c1/phone/preview/_browser"), { method: "POST", headers: { "content-type": "application/json", authorization: "Basic " + btoa(o.auth ?? `${APP_KEY.sid}:${APP_KEY.secret}`) }, body: JSON.stringify({ person: "abcdef0123456789", number: NUMBER, incoming: true, ...o.body }) }));

// ---------- The token ----------

await test("a token: Twilio's format, 15 minutes, one person of one app and environment, only calls; its key is made once and never leaves the platform", async () => {
  const w = await world();
  const res = await ask(w);
  const j = (await res.json()) as any;
  assert.equal(res.status, 200, JSON.stringify(j));
  const t = claims(j.token);
  assert.deepEqual(t.header, { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" });
  assert.equal(t.sub, SUB);
  assert.equal(t.exp - t.iat, 900);
  assert.equal(j.expires, t.exp * 1000);
  assert.notEqual(t.iss, APP_KEY.sid, "not the apps' key");
  assert.deepEqual(t.grants, { identity: "preview_abcdef0123456789_phone", voice: { incoming: { allow: true }, outgoing: { application_sid: [...tw.apps.keys()][0] } } });
  assert.equal([...tw.apps.values()][0].get("VoiceUrl"), "https://openpolsia.com/api/phone/c1/_browser/live/voice");
  assert.throws(() => claims(j.token, Date.now() + 901_000), /expired/);
  const secret = tw.keys.get(t.iss)!;
  assert.ok(!JSON.stringify(j).includes(secret));
  const row = w.db.prepare("SELECT * FROM phone_browser").get() as any;
  assert.ok(row.key_secret_sealed && !row.key_secret_sealed.includes(secret), "kept sealed");
  await ask(w, { body: { person: "zzzzzzzzzz" } });
  assert.equal(tw.apps.size, 1);
  assert.equal(tw.keys.size, 2, "the apps' key and this one");
  const quiet = claims(((await (await ask(w, { body: { incoming: false } })).json()) as any).token);
  assert.equal(quiet.grants.voice.incoming, undefined, "ring off: it can't be rung");
});

await test("no token for another company, app, environment or number, nor without the company's phone key", async () => {
  const w = await world();
  const no = async (o: Parameters<typeof ask>[1], status: number, why: RegExp) => {
    const res = await ask(w, o);
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.match(text, why);
    assert.ok(!text.includes("eyJ"), "no token in it");
  };
  // c2's app asks for c1 (whatever it writes in the address)
  await no({ props: { companyId: "c2" } }, 403, /Not this app's address/);
  await no({ props: { companyId: "c2" }, path: "/api/phone/c2/phone/preview/_browser" }, 403, /doesn't have the company's phone key/);
  await no({ props: { app: "site" } }, 403, /Not this app's address/);
  await no({ props: { env: "production" } }, 403, /Not this app's address/);
  await no({ props: { app: "site" }, path: "/api/phone/c1/site/preview/_browser" }, 403, /isn't a number of this company that this app answers/);
  await no({ body: { number: "+15005550007" } }, 403, /isn't a number of this company that this app answers/);
  await no({ body: { number: "+15005550008" } }, 403, /isn't a number of this company/);
  await no({ body: { number: "" } }, 403, /isn't a number/);
  await no({ auth: "" }, 403, /doesn't have the company's phone key/);
  await no({ auth: `${APP_KEY.sid}:guess` }, 403, /doesn't have the company's phone key/);
  await no({ body: { person: "a_live_x" } }, 400, /person/);
  await no({ props: { tier: "free" } }, 429, /./);
  assert.equal(tw.apps.size + tw.keys.size, 1, "nothing made at Twilio for them");
  // Not from outside: this address is no page of the platform's
  const outside = await w.hook("phone/preview/_browser", { person: "abcdef0123456789" }, "wrong");
  assert.equal(outside.status, 403);
});

await test("a member's own version of the app has no phone key: the page says so, no token", async () => {
  const w = await world();
  w.setKey(false);
  const cookie = (await w.signIn("owner@acme.example"))!;
  const res = await w.token(cookie);
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as any).error, /the owner or an admin deploys it/);
});

await test("a paused phone (the daily cap, the wallet) gives no token and takes no call; a number released or a closed phone neither", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  const suspend = (why: string) => w.db.prepare(`UPDATE phone_account SET status = 'suspended', suspend_reason = ? WHERE company_id = 'c1'`).run(why);
  suspend("cap");
  const res = await w.token(p.cookie);
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as any).error, /today's spend cap is reached/);
  const heard = await (await w.hook("_browser/live/voice", { CallSid: "CA1", From: "client:" + p.identity, To: "+14155550123" })).text();
  assert.doesNotMatch(heard, /<Dial/, "an older token calls nobody either");
  suspend("wallet");
  assert.match(((await (await w.token(p.cookie)).json()) as any).error, /wallet is empty/);
  w.db.exec(`UPDATE phone_account SET status = 'active', suspend_reason = NULL WHERE company_id = 'c1'; UPDATE phone_number SET released_at = '2026-01-01' WHERE number = '${NUMBER}'`);
  assert.equal((await w.token(p.cookie)).status, 403);
  assert.match(await (await w.hook("_browser/live/voice", { CallSid: "CA2", From: "client:" + p.identity, To: "+14155550123" })).text(), /no phone number any more/);
});

await test("a company with customer data, or one in the EU whose owner blocks phone: no token", async () => {
  const w = await world();
  w.db.exec(`UPDATE "company" SET region = 'eu', outside_eu_blocked_at = '2026-12-29T00:00:00.000Z' WHERE id = 'c1'`);
  const { resetCompanyRegions } = await import("../src/platform/company-region");
  const { forgetOutsideEu } = await import("../src/platform/outside-eu");
  resetCompanyRegions();
  forgetOutsideEu();
  const res = await ask(w);
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(tw.apps.size, 0);
  w.db.exec(`UPDATE "company" SET region = NULL, outside_eu_blocked_at = NULL WHERE id = 'c1'`);
  resetCompanyRegions();
  forgetOutsideEu();
});

await test("at most so many tokens an hour; Twilio failing, or the migration not run: a plain answer, nothing left behind", async () => {
  const w = await world();
  tw.noKeys = true;
  const down = await ask(w);
  assert.equal(down.status, 503);
  assert.equal(tw.apps.size, 0, "the TwiML app is taken away again");
  tw.noKeys = false;
  assert.equal((await ask(w)).status, 200);
  w.db.prepare("UPDATE daily_cap SET n = ? WHERE kind LIKE 'phone_browser_token:c1:%'").run(BROWSER.tokensPerHour);
  assert.equal((await ask(w)).status, 429);
  w.db.exec("DELETE FROM daily_cap; DROP TABLE phone_browser");
  const had = tw.apps.size + tw.keys.size;
  const res = await ask(w);
  assert.equal(res.status, 503);
  assert.equal(tw.apps.size + tw.keys.size, had);
});

await test("at most 30 tokens an hour for one person; the others go on", async () => {
  const w = await world();
  for (let i = 0; i < BROWSER.personTokensPerHour; i++) assert.equal((await ask(w)).status, 200);
  const res = await ask(w);
  assert.equal(res.status, 429);
  assert.match(((await res.json()) as any).error, /opened this page too often/);
  assert.equal((await ask(w, { body: { person: "second0000" } })).status, 200);
});

await test("the key was saved and reading it back failed: its row goes with it, so the next token has a key that works", async () => {
  const w = await world();
  const db = w.env.DB;
  let reads = 0;
  let deletes = true;
  const failing = {
    ...db,
    prepare: (sql: string) => {
      if ((/^SELECT key_sid/.test(sql) && ++reads === 2) || (!deletes && /^DELETE FROM phone_browser/.test(sql))) return { bind: () => ({ first: async () => { throw new Error("D1 is away"); }, run: async () => { throw new Error("D1 is away"); } }) };
      return db.prepare(sql);
    }
  };
  w.env.DB = failing;
  assert.equal((await ask(w)).status, 503);
  assert.equal(reads, 2);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM phone_browser").get()!.n, 0);
  assert.deepEqual([tw.apps.size, tw.keys.size], [0, 1]);
  claims(((await (await ask(w)).json()) as any).token);
  // The row can't be deleted either: then its key stays too
  w.db.exec("DELETE FROM phone_browser");
  reads = 0;
  deletes = false;
  assert.equal((await ask(w)).status, 503);
  claims(((await (await ask(w)).json()) as any).token);
});

await test("Twilio doesn't delete the key at a rotate: its secret is gone here, its SID is kept, and the next token deletes it first", async () => {
  const w = await world();
  const old = claims(((await (await ask(w)).json()) as any).token).iss;
  tw.noDelete = true;
  const r = await rotateAppKey(w.env, "c1");
  assert.match((r as any).error, /new phone key, but the key for calls in the browser couldn't be ended[\s\S]*Rotate again/);
  const kept = w.db.prepare("SELECT key_sid, key_secret_sealed FROM phone_browser").get() as any;
  assert.deepEqual([kept.key_sid, kept.key_secret_sealed], [old, ""]);
  const row = (await phoneAccount(w.env.DB, "c1"))!;
  const next = () => ask(w, { auth: `${row.key_sid}:new-restricted` });
  const made = tw.made;
  assert.equal((await next()).status, 503);
  assert.equal(tw.made, made, "no new one while the old one is there");
  tw.noDelete = false;
  const t = claims(((await (await next()).json()) as any).token);
  assert.notEqual(t.iss, old);
  assert.ok(!tw.keys.has(old));
  assert.equal(tw.apps.size, 1);
});

await test("trouble at Twilio uses up nobody's tokens, and Twilio is asked at most 5 times a minute; it works again within a minute after", async () => {
  const w = await world();
  tw.noKeys = true;
  const made = tw.made;
  for (let i = 0; i < BROWSER.personTokensPerHour + 10; i++) assert.equal((await ask(w)).status, 503);
  // (a minute may pass meanwhile)
  assert.ok(tw.made - made <= 2 * KEY_TRIES_PER_MINUTE, `${tw.made - made} tries`);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM daily_cap WHERE kind LIKE 'phone_browser_person:%' OR kind LIKE 'phone_browser_token:%'").get()!.n, 0);
  tw.noKeys = false;
  skew += 60_000;
  for (let i = 0; i < BROWSER.personTokensPerHour; i++) assert.equal((await ask(w)).status, 200, "a key that is there isn't limited by the tries");
  assert.equal((await ask(w)).status, 429);
});

await test("our database fails at a rotate: it says that the browser key still works; before migration 0212 there is none, so that is fine", async () => {
  const w = await world();
  const token = ((await (await ask(w)).json()) as any).token;
  const db = w.env.DB;
  w.env.DB = { ...db, prepare: (sql: string) => (/^UPDATE phone_browser/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("D1 is away"); } }) } : db.prepare(sql)) };
  assert.match(((await rotateAppKey(w.env, "c1")) as any).error, /couldn't be ended: pages that are open on \/call may still call/);
  claims(token);
  w.env.DB = db;
  assert.equal((await rotateAppKey(w.env, "c1")).ok, true, "again: ended");
  assert.throws(() => claims(token), /no such key/);
  w.db.exec("DROP TABLE phone_browser");
  assert.equal((await rotateAppKey(w.env, "c1")).ok, true);
});

await test("two pages at once make one key; a new apps' key ends every token (a closed phone too: phone-test)", async () => {
  const w = await world();
  const both = await Promise.all([ask(w), ask(w, { body: { person: "second0000" } })]);
  const tokens = await Promise.all(both.map(async (r) => ((await r.json()) as any).token));
  for (const t of tokens) claims(t);
  assert.deepEqual([tw.apps.size, tw.keys.size], [1, 2]);
  const old = tokens[0];
  assert.equal((await rotateAppKey(w.env, "c1")).ok, true);
  assert.throws(() => claims(old), /no such key/);
  assert.equal(tw.apps.size, 0);
  const row = (await phoneAccount(w.env.DB, "c1"))!;
  const next = await browserToken(new Request("https://x.invalid/api/phone/c1/phone/preview/_browser", { method: "POST", headers: { authorization: "Basic " + btoa(`${row.key_sid}:new-restricted`) }, body: JSON.stringify({ person: "abcdef0123", number: NUMBER }) }), w.env, { companyId: "c1", app: "phone", env: "preview" });
  assert.equal(next.status, 200, await next.clone().text());
  assert.ok(w.db.prepare("SELECT 1 FROM phone_browser WHERE account_sid = ?").get(SUB), "by the account, so it goes along when the phone moves to another company");
});

await test("who is on the line is only read as Twilio wrote it", () => {
  assert.deepEqual(whoIs("client:" + identityOf("sales-line", "production", "abcdefgh")), { app: "sales-line", env: "production" });
  for (const bad of [null, "", "+14155550123", "client:x", "client:live_abcdefgh_", "client:live_abcdefgh_ZZ", "client:test_abcdefgh_phone", "client:live_abcdefgh_phone/../x"]) assert.equal(whoIs(bad), null, String(bad));
});

// ---------- Who may open the page ----------

await test("the page: the owner and admins; not a member, another company's founder, the secret link, another site's page or an AI", async () => {
  const w = await world();
  const out = await w.serve("/call");
  assert.equal(out.status, 302);
  assert.equal(new URL(out.headers.get("location")!).pathname, "/auth/login");
  for (const who of ["owner", "admin"]) {
    const cookie = (await w.signIn(who + "@acme.example"))!;
    const res = await w.serve("/call", { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /integrity="sha384-/);
    assert.equal(html.includes("/calls/"), who === "owner", "the call log's link, which keeps working: the owner only");
    assert.equal(html.includes(await w.page()), who === "owner");
    assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    assert.equal((await w.token(cookie)).status, 200);
  }
  for (const who of ["member@acme.example", "boss@other.example"]) assert.equal(await w.signIn(who), null, who + " gets no link");
  assert.equal((await w.token("")).status, 401);
  assert.equal((await w.post("/call/token", { token: await w.page() })).status, 401, "the log's secret link is no sign-in");
  const cookie = (await w.signIn("owner@acme.example"))!;
  assert.equal((await w.token(cookie, { "sec-fetch-site": "same-site" })).status, 401, "another app's page");
  assert.equal((await w.token(cookie, { "sec-fetch-site": "cross-site" })).status, 401);
  assert.equal((await w.serve("/call/token", { headers: { cookie } })).status, 404, "not by a link");
  assert.equal((await w.serve("/call/recent")).status, 401);
  // The other pages are as they were
  assert.equal((await w.serve("/calls/" + (await w.page()))).status, 200);
  assert.equal((await w.serve("/")).status, 404);
});

await test("config.js people: an email, or the whole team; they don't get the call log's link when they aren't an admin", async () => {
  const w = await world({ people: '["Member@acme.example"]' });
  const m = await w.open("member@acme.example");
  const html = await (await w.serve("/call", { headers: { cookie: m.cookie } })).text();
  assert.ok(!html.includes(await w.page()));
  const t = await world({ people: '"team"' });
  await t.open("member@acme.example");
  assert.equal(await t.signIn("boss@other.example"), null);
});

await test("someone taken off the team: no token, no calls and no ringing at once, though their token still runs", async () => {
  const w = await world();
  const a = await w.open("admin@acme.example");
  assert.match(await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER }), new RegExp(`<Client>${a.identity}</Client>`));
  w.db.exec("DELETE FROM company_member WHERE user_id = 'admin'");
  assert.equal((await w.token(a.cookie)).status, 401);
  assert.equal((await w.serve("/call", { headers: { cookie: a.cookie } })).status, 403);
  assert.doesNotMatch(await w.call("/phone/voice", { CallSid: "CA2", From: FROM, To: NUMBER }), /<Client>/);
  const said = await (await w.hook("_browser/live/voice", { CallSid: "CA3", From: "client:" + a.identity, To: "+14155550123" })).text();
  assert.match(said, /can&apos;t call|can't call/);
  assert.doesNotMatch(said, /<Dial/);
});

// ---------- Calling out ----------

/** Some seconds after the one before */
const out = async (w: World, identity: string, To: string, CallSid = "CA100") => ((skew += BROWSER.startMs + 1000), (await w.hook("_browser/live/voice", { CallSid, From: "client:" + identity, To })).text());

await test("calling out: the customer sees the company's number, only they hear the notice, both sides are recorded", async () => {
  const w = await world({ record: true });
  const p = await w.open("owner@acme.example");
  const twiml = await out(w, p.identity, "+14155550123");
  assert.match(twiml, new RegExp(`<Dial answerOnBridge="true" callerId="\\${NUMBER}"`));
  assert.match(twiml, /<Number statusCallback="[^"]*\/phone\/browser-done" url="[^"]*\/phone\/notice">\+14155550123<\/Number>/);
  assert.doesNotMatch(twiml, /<Say|<Gather/, "the founder hears nothing but the ringing");
  assert.match(await w.call("/phone/notice", { CallSid: "CA101" }), /may be recorded and written out by AI/);
  await w.call("/phone/browser-done", { CallSid: "CA100", DialCallStatus: "completed" });
  tw.recordings.add(RE);
  await w.call("/phone/recorded", { CallSid: "CA100", RecordingSid: RE, RecordingDuration: "30", RecordingStatus: "completed" });
  await w.alarm();
  const [r] = await w.rows();
  assert.deepEqual([r.kind, r.from_number, r.to_number, r.status, r.recording_sid], ["outbound", NUMBER, "+14155550123", "completed", null]);
  assert.match(r.transcript, /\[0:00\] Acme Studio: First side speaks\.\n\[0:02\] Customer: Second side speaks\./, "the page is the company's side");
  assert.equal(w.files.size, 2);
  const log = await (await w.serve("/calls/" + (await w.page()))).text();
  assert.match(log, /to \+14155550123 · completed/);
  assert.equal((await w.post(`/calls/${await w.page()}/delete/${r.id}`, {})).status, 303);
  await w.alarm();
  assert.deepEqual([(await w.rows()).length, w.files.size], [0, 0], "deleted as any other call");
});

await test("calling out without recording, or with an empty notice: no notice, no recording asked", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  assert.doesNotMatch(await out(w, p.identity, "+14155550123"), /record=|phone\/notice/);
  const v = await world({ record: true, config: (s) => s.replace('recordNotice: "This call may be recorded and written out by AI."', 'recordNotice: ""') });
  const q = await v.open("owner@acme.example");
  const twiml = await out(v, q.identity, "+14155550123");
  assert.match(twiml, /record="record-from-answer-dual"/);
  assert.doesNotMatch(twiml, /phone\/notice/);
});

await test("not dialled: a local or emergency number, a SIP address, TwiML, the company's own number; a blocked country and no answer are shown", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  let n = 200;
  for (const to of ["112", "911", "0612345678", "", "sip:a@b.c", "client:someone", "+1", '+14155550123"><Number>+882', NUMBER]) assert.doesNotMatch(await out(w, p.identity, to, "CA" + n++), /<Dial/, to);
  assert.equal((await w.rows()).length, 0);
  // Twilio refuses the country itself (dialing permissions): no call is made, the Dial says failed
  await out(w, p.identity, "+5355550123", "CA300");
  await w.call("/phone/browser-done", { CallSid: "CA300", DialCallStatus: "failed" });
  // The page was closed while it rang: only the customer's side tells
  await out(w, p.identity, "+14155550123", "CA301");
  await w.call("/phone/browser-done", { CallSid: "CA999", ParentCallSid: "CA301", CallStatus: "canceled" });
  const recent = ((await (await w.serve("/call/recent", { headers: { cookie: p.cookie } })).json()) as any).calls;
  assert.deepEqual(recent.map((r: any) => [r.sid, r.status]).sort(), [["CA300", "failed"], ["CA301", "canceled"]]);
});

await test("a call that isn't as Twilio sent it, from another account's page or by a made-up name goes nowhere", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  assert.equal((await w.hook("_browser/live/voice", { CallSid: "CA1", From: "client:" + p.identity, To: "+14155550123" }, "wrong")).status, 403);
  // The app itself refuses what doesn't come through the platform
  assert.equal((await w.post("/phone/browser", { From: "client:" + p.identity, To: "+14155550123" })).status, 403);
  assert.doesNotMatch(await out(w, "preview_nobody00000_phone", "+14155550123"), /<Dial/);
  assert.doesNotMatch(await out(w, p.identity.replace(/_phone$/, "_salesZline"), "+14155550123"), /<Dial callerId/);
  assert.doesNotMatch(await out(w, "x", "+14155550123"), /<Dial/);
  assert.equal((await w.hook("_browser/live/other", { CallSid: "CA1" })).status, 404);
});

await test("one call at a time per person, also from two pages; at most 60 an hour for the company; Twilio's list down: still limited", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  const again = await w.open("owner@acme.example");
  assert.equal(again.identity, p.identity, "two pages are one person");
  tw.running = [{ sid: "CA1", from: "client:" + p.identity, status: "in-progress" }];
  assert.match(await out(w, p.identity, "+14155550123", "CA2"), /already have a call in another window/);
  assert.match(await out(w, p.identity, "+14155550123", "CA1"), /<Dial/, "not its own line");
  const a = await w.open("admin@acme.example");
  assert.match(await out(w, a.identity, "+14155550123", "CA3"), /<Dial/, "someone else may");
  tw.noList = true;
  tw.running = [];
  assert.match(await out(w, p.identity, "+14155550123", "CA4"), /<Dial/);
  w.db.prepare("UPDATE daily_cap SET n = ? WHERE kind LIKE 'phone_browser_call:c1:%'").run(BROWSER.callsPerHour);
  assert.match(await out(w, p.identity, "+14155550123", "CA5"), /more than 60 calls this hour/);
});

await test("two calls started at the same moment: one goes through; the page can't add a second CallSid, To or From", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  const start = (CallSid: string, more: [string, string][] = []) => w.hook("_browser/live/voice", { CallSid, From: "client:" + p.identity, To: "+14155550123" }, SUB_TOKEN, more);
  const both = await Promise.all(["CA1", "CA2"].map(async (sid) => (await start(sid)).text()));
  assert.equal(both.filter((t) => t.includes("<Dial")).length, 1);
  assert.equal(both.filter((t) => /started another call just now/.test(t)).length, 1);
  // It runs: its own SID added by the page doesn't make the next one pass
  tw.running = [{ sid: "CA1", from: "client:" + p.identity, status: "in-progress" }];
  for (const more of [["CallSid", "CA1"], ["To", "+14155550124"], ["From", "client:" + p.identity]] as [string, string][]) {
    skew += 60_000;
    const res = await start("CA3", [more]);
    assert.equal(res.status, 200, "signed by Twilio");
    assert.match(await res.text(), /this call can(&apos;|')t be made/, more[0]);
  }
  tw.running = [];
  assert.match(await (await start("CA4")).text(), /<Dial/, "without it, it goes through");
});

// ---------- Incoming calls ----------

await test("an incoming call rings the open pages together with the mobile; nobody there: the mobile alone, as before", async () => {
  const w = await world();
  const before = await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER });
  assert.doesNotMatch(before, /<Client>/);
  const p = await w.open("owner@acme.example");
  const a = await w.open("admin@acme.example");
  const rung = await w.call("/phone/voice", { CallSid: "CA2", From: FROM, To: NUMBER });
  for (const who of [p, a]) assert.ok(rung.includes(`<Client>${who.identity}</Client>`));
  assert.equal(rung.replace(/<Client>\w+<\/Client>/g, ""), before, "the rest is the same");
  assert.match(rung, new RegExp(`callerId="\\${FROM}"`), "the page sees who calls");
  await w.call("/phone/after-dial", { CallSid: "CA2", DialCallStatus: "completed", DialBridged: "true" });
  assert.equal((await w.rows()).filter((r) => r.call_sid === "CA2").map((r) => r.status).join(), "answered", "logged once");
  // Its token is over: the page is gone
  skew += 901_000;
  assert.equal(await w.call("/phone/voice", { CallSid: "CA3", From: FROM, To: NUMBER }), before);
});

await test("closed: no ringing, voicemail; no answer: voicemail, emailed", async () => {
  const w = await world({ hours: "" });
  await w.open("owner@acme.example");
  const shut = await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER });
  assert.doesNotMatch(shut, /<Client>|<Dial/);
  assert.match(shut, /closed right now[\s\S]*<Record/);
  const o = await world();
  await o.open("owner@acme.example");
  await o.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER });
  assert.match(await o.call("/phone/after-dial", { CallSid: "CA1", DialCallStatus: "no-answer" }), /<Record/);
  assert.equal((await o.rows())[0].status, "missed");
});

await test('ring "first": the pages first, recorded; answered there it ends; otherwise the mobile, then voicemail', async () => {
  const w = await world({ ring: "first", record: true });
  const p = await w.open("owner@acme.example");
  const first = await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER });
  assert.match(first, /<Say[^>]*>This call may be recorded[\s\S]*Thanks for calling/);
  assert.match(first, new RegExp(`<Dial callerId="\\${FROM}" record="record-from-answer-dual" recordingStatusCallback="[^"]*" timeout="15" action="[^"]*/phone/browser-first"><Client>${p.identity}</Client></Dial></Response>$`));
  assert.doesNotMatch(first, /<Number/);
  assert.match(await w.call("/phone/browser-first", { CallSid: "CA1", DialCallStatus: "completed", DialBridged: "true", CallStatus: "in-progress" }), /<Hangup\/>/);
  assert.equal((await w.rows())[0].status, "answered");
  tw.recordings.add(RE);
  await w.call("/phone/recorded", { CallSid: "CA1", RecordingSid: RE, RecordingDuration: "30" });
  await w.alarm();
  assert.match((await w.rows())[0].transcript, /Caller: First side speaks\.\n\[0:02\] Acme Studio: Second/);
  // Not answered: the mobile rings as index.js wants it, without the greeting again
  await w.call("/phone/voice", { CallSid: "CA2", From: FROM, To: NUMBER });
  const then = await w.call("/phone/browser-first", { CallSid: "CA2", DialCallStatus: "no-answer", CallStatus: "in-progress" });
  assert.match(then, /<Response><Dial timeout="20"[^>]*phone\/after-dial[^>]*><Number url="[^"]*whisper">/);
  assert.doesNotMatch(then, /<Say|<Client/);
  assert.match(await w.call("/phone/after-dial", { CallSid: "CA2", DialCallStatus: "no-answer" }), /<Record/);
  // The caller gave up meanwhile
  await w.call("/phone/voice", { CallSid: "CA3", From: FROM, To: NUMBER });
  await w.call("/phone/browser-first", { CallSid: "CA3", DialCallStatus: "canceled", CallStatus: "completed" });
  assert.deepEqual((await w.rows()).map((r) => [r.call_sid, r.status]), [["CA1", "answered"], ["CA2", "missed"], ["CA3", "missed"]]);
});

await test("which one is the default stands in one place: the recipe's config.js block", () => {
  assert.equal(CONFIG_PART.match(/ring: "(together|first|off)"/g)!.length, 1);
  assert.equal(read("template-browser.md").split('ring: "').length, 2);
});

// ---------- With an AI that answers: the real ai.js behind the real browser.js, and the platform between them and Twilio ----------

const CA = "CA" + "1".repeat(32);
const AI_CALL = { CallSid: CA, From: FROM, To: NUMBER };
/** The app with an AI, for a company that may have one. OpenAI's side isn't
 *  here (phone-ai-test): `done` is what the platform tells the app after it */
async function withAi(o: Parameters<typeof world>[0]) {
  const w = await world(o);
  Object.assign(w.env, { PHONE_AI_COMPANIES: "c1", OPENAI_VOICE_KEY: "sk-test" });
  w.db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('owner', 'topup', 50000000, 'pi:test', ?)`).run(new Date().toISOString());
  const app = async (body: Record<string, unknown>) => JSON.parse((await (w.c.apps as any).deliverPhone("phone", "preview", { method: "POST", path: "/phone/ai", query: "", contentType: "application/json", body: JSON.stringify({ AccountSid: SUB, CallSid: CA, ...body }) }, "acme")).body);
  const done = async (twiml: string, outcome: string, tool?: [string, Record<string, unknown>]) => {
    const after = /<Connect action="https:\/\/openpolsia\.com\/api\/phone\/c1\/([^"]+)"/.exec(twiml)![1];
    if (tool) assert.equal((await app({ event: "tool", name: tool[0], args: tool[1] })).close, true);
    w.db.prepare("UPDATE phone_ai_session SET state = 'charged', outcome = ? WHERE call_sid = ?").run(outcome, CA);
    await app({ event: "ended", outcome, seconds: 20, transcript: [{ at: 0, who: "ai", text: "Hello, the AI." }, { at: 2000, who: "caller", text: "Only to the AI." }] });
    return (await w.hook(after, { ...AI_CALL, CallStatus: "in-progress" })).text();
  };
  return { ...w, done, p: await w.open("owner@acme.example") };
}
const THROUGH: [string, Record<string, unknown>] = ["put_through", { who: "the owner", why: "an order" }];
const TALKS = /^<\?xml[^>]*><Response>(<Say[^>]*>This call may be recorded[^<]*<\/Say><Start><Recording [^>]*\/><\/Start>)?<Connect action="[^"]+"><Stream url="wss:[^"]+"\/><\/Connect><Redirect[^>]*>[^<]+<\/Redirect><\/Response>$/;
const count = (text: string, what: RegExp) => (text.match(new RegExp(what, "g")) || []).length;

for (const ring of ["together", "first"]) {
  const both = ring === "together";
  await test(`with an AI, ring "${ring}": while it talks no page rings; it puts the caller through to the page, and the text is of the whole call`, async () => {
    const w = await withAi({ ai: "always", ring, record: true });
    const client = `<Client>${w.p.identity}</Client>`;
    const says = await w.call("/phone/voice", AI_CALL);
    assert.match(says, TALKS, "only the AI: no page to pick up on while it greets " + says);
    assert.deepEqual((await w.rows()).map((r) => r.status), ["AI"], "logged once");
    // Its page still calls out, meanwhile
    assert.match(await out(w, w.p.identity, "+14155550123"), /<Dial/);
    const rings = await w.done(says, "app", THROUGH);
    assert.deepEqual([rings.includes(client), rings.includes("<Number"), rings.includes("record=")], [true, both, false], rings);
    assert.match(rings, new RegExp(`callerId="\\${FROM}"`), "the page sees who calls");
    // They talk for an hour and a half: nothing is written out before
    for (let i = 0; i < 15; i++) await w.alarm();
    assert.equal((await w.rows()).find((r) => r.call_sid === CA).written, 0);
    // Picked up on the page
    assert.match(await w.call(both ? "/phone/after-dial" : "/phone/browser-first", { ...AI_CALL, DialCallStatus: "completed", DialBridged: "true", CallStatus: "in-progress" }), /<Hangup\/>/);
    tw.recordings.add(RE);
    await w.hook("phone/preview/phone/recorded?ai=1", { CallSid: CA, RecordingSid: RE, RecordingDuration: "5400" });
    await w.alarm();
    const [r] = (await w.rows()).filter((e) => e.call_sid === CA);
    assert.deepEqual([r.status, r.written, r.audio], ["answered", 1, 1]);
    assert.match(r.transcript, /Caller: First side speaks\.\n\[0:02\] Acme Studio: Second/);
    assert.equal(tw.recordings.size, 0, "nothing stays at Twilio");
  });

  await test(`with an AI, ring "${ring}": put through and nobody picks up: page and mobile rang, then voicemail, no AI again; a page that closed: the mobile alone`, async () => {
    const w = await withAi({ ai: "always", ring, record: true });
    const rings = await w.done(await w.call("/phone/voice", AI_CALL), "app", THROUGH);
    if (!both) {
      const mobile = await w.call("/phone/browser-first", { ...AI_CALL, DialCallStatus: "no-answer", CallStatus: "in-progress" });
      assert.match(mobile, /<Response><Dial timeout="20"[^>]*after-dial[^>]*><Number url="[^"]*whisper">/);
      assert.doesNotMatch(mobile, /<Client/);
    } else assert.match(rings, /<Number/);
    const voicemail = await w.call("/phone/after-dial", { ...AI_CALL, DialCallStatus: "no-answer", CallStatus: "in-progress" });
    assert.match(voicemail, /<Record /);
    assert.doesNotMatch(voicemail, /<Connect|<Client/);
    tw.recordings.add(RE);
    await w.hook("phone/preview/phone/recorded?ai=1", { CallSid: CA, RecordingSid: RE, RecordingDuration: "40" });
    await w.alarm();
    assert.match((await w.rows()).find((e) => e.kind === "call").transcript, /Acme Studio \(AI\): Hello, the AI\.\n\[0:02\] Caller: Only to the AI/, "the AI's own text: nobody else spoke");
    const c = await withAi({ ai: "always", ring });
    const says = await c.call("/phone/voice", AI_CALL);
    skew += 901_000; // (its token is over)
    const alone = await c.done(says, "app", THROUGH);
    assert.match(alone, /<Dial[^>]*after-dial[^>]*><Number/);
    assert.doesNotMatch(alone, /<Client/);
  });

  await test(`with an AI, ring "${ring}": the caller gives up while the page rings after the AI: missed, no voicemail, the AI's own text`, async () => {
    const w = await withAi({ ai: "always", ring, record: true });
    await w.done(await w.call("/phone/voice", AI_CALL), "app", THROUGH);
    await w.call(both ? "/phone/after-dial" : "/phone/browser-first", { ...AI_CALL, DialCallStatus: "canceled", CallStatus: "completed" });
    tw.recordings.add(RE);
    await w.hook("phone/preview/phone/recorded?ai=1", { CallSid: CA, RecordingSid: RE, RecordingDuration: "40" });
    await w.alarm();
    const [r] = await w.rows();
    assert.deepEqual([r.status, r.written], ["missed", 1]);
    assert.match(r.transcript, /Only to the AI/);
  });

  await test(`with an AI, ring "${ring}": it breaks off or its time is up: page and mobile ring; it ends the call itself: nobody rings`, async () => {
    for (const how of ["failed", "limit", "goodbye"]) {
      const w = await withAi({ ai: "always", ring, record: true });
      const next = await w.done(await w.call("/phone/voice", AI_CALL), how);
      assert.deepEqual([next.includes(`<Client>${w.p.identity}</Client>`), next.includes("<Hangup/>")], [how !== "goodbye", how === "goodbye"], how);
      assert.equal(count(next, /may be recorded/), 0, "heard already");
    }
  });

  await test(`with an AI, ring "${ring}": the AI is switched off (by us, or in ai-config.js): notice, greeting, page and mobile, as without an AI, recorded once`, async () => {
    const plain = await world({ ring, record: true });
    const id = (await plain.open("owner@acme.example")).identity;
    const usual = (await plain.call("/phone/voice", AI_CALL)).replace(id, "ID");
    const never = await withAi({ ai: "never", ring, record: true });
    assert.equal((await never.call("/phone/voice", AI_CALL)).replace(never.p.identity, "ID"), usual, "never: word for word");
    const w = await withAi({ ai: "always", ring, record: true });
    w.env.PHONE_AI_COMPANIES = "";
    const off = await w.call("/phone/voice", AI_CALL);
    const parts = (t: string) => ({ says: [...t.matchAll(/<Say[^>]*>([^<]*)/g)].map((m) => m[1]), client: count(t, /<Client>/), mobile: count(t, /<Number /), records: count(t, /record="/), action: /action="([^"]*)"/.exec(t)?.[1] });
    assert.deepEqual(parts(off.replace(w.p.identity, "ID")), parts(usual));
    assert.equal(parts(off).client, 1);
    if (!both) assert.match(await w.call("/phone/browser-first", { ...AI_CALL, DialCallStatus: "no-answer", CallStatus: "in-progress" }), /<Number url="[^"]*whisper">/);
    assert.match(await w.call("/phone/after-dial", { ...AI_CALL, DialCallStatus: "completed", DialBridged: "true", CallStatus: "completed" }), /<Hangup/);
    tw.recordings.add(RE);
    await w.call("/phone/recorded", { CallSid: CA, RecordingSid: RE, RecordingDuration: "40" });
    await w.alarm();
    const rows = await w.rows();
    assert.deepEqual(rows.map((r) => [r.status, r.written, r.audio]), [["answered", 1, 1]]);
    assert.match(rows[0].transcript, /Caller: First side speaks/);
  });

  await test(`with an AI for missed calls, ring "${ring}": page and mobile ring first; picked up on the page there is no AI; nobody: the AI; the caller gave up: missed`, async () => {
    const start = async () => {
      const w = await withAi({ ai: "missed", ring, record: true });
      const rings = await w.call("/phone/voice", AI_CALL);
      assert.deepEqual([rings.includes(`<Client>${w.p.identity}</Client>`), rings.includes("<Number"), rings.includes("<Connect")], [true, both, false]);
      return w;
    };
    const first = both ? "/phone/after-dial" : "/phone/browser-first";
    const taken = await start();
    // (Twilio's word on the recording before the one on the call)
    tw.recordings.add(RE);
    await taken.call("/phone/recorded", { CallSid: CA, RecordingSid: RE, RecordingDuration: "40" });
    assert.match(await taken.call(first, { ...AI_CALL, DialCallStatus: "completed", DialBridged: "true", CallStatus: "in-progress" }), /<Hangup/);
    await taken.alarm();
    assert.deepEqual((await taken.rows()).map((r) => [r.status, r.written, r.audio]), [["answered", 1, 1]]);
    assert.deepEqual(await taken.rows("SELECT * FROM ai"), []);
    const nobody = await start();
    if (!both) assert.match(await nobody.call(first, { ...AI_CALL, DialCallStatus: "no-answer", CallStatus: "in-progress" }), /<Number/);
    const says = await nobody.call("/phone/after-dial", { ...AI_CALL, DialCallStatus: "no-answer", CallStatus: "in-progress" });
    assert.match(says.replace(/<Start>/, '<Say>This call may be recorded.</Say><Start>'), TALKS, "the AI, and no page rings; the notice was heard");
    assert.ok((await nobody.done(says, "app", THROUGH)).includes("<Client>"), "who asks for a person gets the page again");
    const gone = await start();
    assert.doesNotMatch(await gone.call(first, { ...AI_CALL, DialCallStatus: "canceled", CallStatus: "completed" }), /<Connect/);
    assert.deepEqual((await gone.rows()).map((r) => r.status), ["missed"]);
    assert.deepEqual(await gone.rows("SELECT * FROM ai"), []);
  });
}

await test("with an AI: the page, the call log and the AI's own page are each still there", async () => {
  const w = await withAi({ ai: "always" });
  const log = "/calls/" + (await w.page());
  assert.equal((await w.serve(log)).status, 200);
  assert.match(await (await w.serve(log + "/ai")).text(), /let the AI call/);
  assert.equal((await w.serve("/call", { headers: { cookie: w.p.cookie } })).status, 200);
});

await test("a new link to the call log, as the recipe says: the old one stops, the owner's page has the new one; who hasn't opened the page for 30 days is forgotten", async () => {
  const w = await world();
  const p = await w.open("owner@acme.example");
  await w.open("admin@acme.example");
  const old = await w.page();
  const sql = /new-log-link\.sql with `([^`]+)`/.exec(read("template-browser.md"))![1];
  w.write("apps/phone/scripts/new-log-link.sql", sql);
  const ran = await w.c.apps.runScript({ app: "phone", env: "preview", script: "scripts/new-log-link.sql" }, "test", "acme");
  assert.equal((ran as any).error, undefined, JSON.stringify(ran));
  assert.equal((await w.serve("/calls/" + old)).status, 404);
  const html = await (await w.serve("/call", { headers: { cookie: p.cookie } })).text();
  assert.notEqual(await w.page(), old);
  assert.ok(html.includes("/calls/" + (await w.page())));
  assert.equal((await w.rows("SELECT email FROM person")).length, 2);
  skew += 29 * 86400_000;
  await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER });
  assert.equal((await w.rows("SELECT email FROM person")).length, 2);
  skew += 2 * 86400_000;
  await w.call("/phone/voice", { CallSid: "CA2", From: FROM, To: NUMBER });
  assert.equal((await w.rows("SELECT email FROM person")).length, 0);
});

await test('ring "off": only calling out', async () => {
  const w = await world({ ring: "off" });
  const p = await w.open("owner@acme.example");
  assert.equal(claims(p.token).grants.voice.incoming, undefined);
  assert.doesNotMatch(await w.call("/phone/voice", { CallSid: "CA1", From: FROM, To: NUMBER }), /<Client>/);
  assert.match(await out(w, p.identity, "+14155550123"), /<Dial/);
});

// ---------- The page's own script, with a fake page and a fake Voice SDK ----------

/** The script as served, run once: what a person sees and presses */
async function openPage(o: { mic?: Error; token?: () => Response; recent?: any[] } = {}) {
  const w = await world();
  const cookie = (await w.signIn("owner@acme.example"))!;
  const html = await (await w.serve("/call", { headers: { cookie } })).text();
  const code = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1];
  class Emitter {
    on_: Record<string, ((...a: any[]) => void)[]> = {};
    on(name: string, f: (...a: any[]) => void) { (this.on_[name] ||= []).push(f); }
    emit(name: string, ...a: any[]) { for (const f of this.on_[name] || []) f(...a); }
  }
  class Call extends Emitter {
    did: string[] = [];
    muted = false;
    constructor(public parameters: any, public s = "pending") { super(); }
    status() { return this.s; }
    accept() { this.did.push("accept"); this.s = "open"; this.emit("accept"); }
    ignore() { this.did.push("ignore"); this.s = "closed"; }
    disconnect() { this.did.push("disconnect"); this.s = "closed"; this.emit("disconnect"); }
    mute(b: boolean) { this.muted = b; }
    isMuted() { return this.muted; }
    sendDigits(d: string) { this.did.push("digit " + d); }
  }
  const devices: any[] = [];
  class Device extends Emitter {
    state = "unregistered";
    calls: Call[] = [];
    tokens: string[];
    constructor(token: string, public options: any) { super(); this.tokens = [token]; devices.push(this); }
    async register() { this.state = "registered"; }
    updateToken(t: string) { this.tokens.push(t); }
    destroy() { this.state = "destroyed"; }
    async connect(c: any) { const call = new Call({ CallSid: "CA1", To: c.params.To }, "connecting"); this.calls.push(call); return call; }
  }
  const element = (): any => ({ textContent: "", value: "", hidden: false, disabled: false, dataset: {}, attrs: {} as any, setAttribute(k: string, v: string) { this.attrs[k] = v; }, append() {}, replaceChildren() {} });
  const ids: Record<string, any> = {};
  const keys = [..."123456789*0#"].map((k) => Object.assign(element(), { dataset: { key: k } }));
  let made = 0;
  const document = { title: "Call", hidden: false, seen: null as any, getElementById: (id: string) => (ids[id] ||= element()), querySelectorAll: () => keys, createElement: element, addEventListener(_: string, f: any) { this.seen = f; } };
  const fetch = async (path: string) => (path === "/call/token" ? (o.token ? o.token() : Response.json({ token: "t" + ++made, expires: Date.now() + 900_000 })) : Response.json({ calls: o.recent || [] }));
  const later: (() => void)[] = [];
  const waits: number[] = [];
  const navigator = { mediaDevices: { getUserMedia: async () => { if (o.mic) throw o.mic; return { getTracks: () => [] }; } } };
  new Function("document", "window", "navigator", "fetch", "Twilio", "setTimeout", "clearTimeout", "setInterval", "clearInterval", code)(document, { Twilio: {} }, navigator, fetch, { Device }, (f: () => void, ms: number) => (waits.push(ms), later.push(f)), () => {}, () => 1, () => {});
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const press = async (id: string) => { ids[id].onclick(); await settle(); };
  for (const id of ["to", "live", "call", "mute", "ring", "who", "known", "state", "on"]) document.getElementById(id);
  await settle();
  return { ids, keys, document, devices, press, settle, Call, later, waits, dial: async (to: string) => { ids.to.value = to; ids.dial.onsubmit({ preventDefault() {} }); await settle(); } };
}

await test("the page: microphone refused or missing says what to do, and no token is asked; a paused phone says why", async () => {
  let asked = 0;
  const a = await openPage({ mic: Object.assign(new Error("x"), { name: "NotAllowedError" }), token: () => (asked++, Response.json({})) });
  await a.press("on");
  assert.match(a.ids.state.textContent, /may not use the microphone\. Allow it/);
  assert.deepEqual([asked, a.devices.length, a.ids.on.disabled], [0, 0, false]);
  const b = await openPage({ mic: Object.assign(new Error("x"), { name: "NotFoundError" }) });
  await b.press("on");
  assert.equal(b.ids.state.textContent, "No microphone found.");
  const c = await openPage({ token: () => Response.json({ error: "Phone is paused: the wallet is empty." }, { status: 409 }) });
  await c.press("on");
  assert.equal(c.ids.state.textContent, "Phone is paused: the wallet is empty.");
});

await test("the page: calls out with a clean number, keypad, mute, hang up; says afterwards that they were busy", async () => {
  const a = await openPage({ recent: [{ sid: "CA1", kind: "outbound", number: "+442079460000", status: "busy", when: "now" }] });
  await a.press("on");
  const [d] = a.devices;
  assert.deepEqual([d.state, d.options.closeProtection], ["registered", true], "closing the page in a call asks first");
  await a.dial("0612345678");
  assert.equal(d.calls.length, 0);
  assert.match(a.ids.state.textContent, /country code/);
  await a.dial("0044 (20) 7946-0000");
  await a.dial("+14155550123");
  assert.equal(d.calls.length, 1, "one at a time");
  const [call] = d.calls;
  assert.equal(call.parameters.To, "+442079460000");
  call.accept();
  a.keys[4].onclick();
  await a.press("mute");
  assert.deepEqual([call.did.at(-1), call.muted, a.ids.mute.textContent], ["digit 5", true, "Muted"]);
  await a.press("hang");
  assert.equal(a.ids.state.textContent, "The call ended.");
  a.later.forEach((f) => f());
  await a.settle();
  assert.equal(a.ids.state.textContent, "They are in another call.");
});

await test("the page: an incoming call shows who; Ignore leaves the mobile ringing (never reject); a second one doesn't disturb a call; the caller gives up", async () => {
  const a = await openPage({ recent: [{ sid: "CA8", kind: "call", number: FROM, status: "answered", when: "yesterday" }] });
  await a.press("on");
  const [d] = a.devices;
  const ring = (From: string) => { const c = new a.Call({ From }); d.emit("incoming", c); return c; };
  const one = ring(FROM);
  assert.deepEqual([a.ids.ring.hidden, a.ids.who.textContent, a.ids.known.textContent, a.document.title], [false, FROM, "Last contact: yesterday", "☎ " + FROM]);
  await a.press("ignore");
  assert.deepEqual([one.did, a.ids.ring.hidden], [["ignore"], true]);
  const two = ring("anonymous");
  assert.equal(a.ids.who.textContent, "unknown number");
  two.emit("cancel");
  assert.equal(a.ids.ring.hidden, true);
  const three = ring(FROM);
  await a.press("answer");
  assert.deepEqual([three.did, a.ids.live.hidden], [["accept"], false]);
  assert.deepEqual(ring("+14155550123").did, ["ignore"]);
  assert.equal(three.status(), "open");
});

await test("the page: a new token in time and after sleep; no access any more: off, but a running call goes on to its end", async () => {
  let refuse = false;
  let n = 0;
  const a = await openPage({ token: () => (refuse ? Response.json({ error: "Please sign in again." }, { status: 401 }) : Response.json({ token: "t" + ++n, expires: Date.now() + 900_000 })) });
  await a.press("on");
  const [d] = a.devices;
  d.emit("tokenWillExpire");
  await a.settle();
  assert.deepEqual(d.tokens, ["t1", "t2"]);
  skew += 1_000_000;
  d.state = "unregistered";
  a.document.seen();
  await a.settle();
  assert.deepEqual([d.tokens.length, d.state], [3, "registered"], "the laptop woke up");
  const c = new a.Call({ From: FROM });
  d.emit("incoming", c);
  await a.press("answer");
  refuse = true;
  d.emit("tokenWillExpire");
  await a.settle();
  assert.deepEqual([c.status(), d.state], ["open", "registered"]);
  await a.press("hang");
  assert.deepEqual([d.state, a.ids.call.disabled, a.ids.on.hidden], ["destroyed", true, false]);
});

await test("the page: no answer for a new token: it waits longer each time, and starts again at 30 seconds after one that worked", async () => {
  let down = false;
  const a = await openPage({ token: () => (down ? Response.json({ error: "Try again in a minute." }, { status: 503 }) : Response.json({ token: "t", expires: Date.now() + 900_000 })) });
  await a.press("on");
  const again = async () => { a.later.pop()!(); await a.settle(); };
  down = true;
  a.devices[0].emit("tokenWillExpire");
  await a.settle();
  for (let i = 0; i < 3; i++) await again();
  assert.deepEqual(a.waits.slice(-4), [30_000, 60_000, 120_000, 120_000]);
  down = false;
  await again();
  assert.match(a.ids.state.textContent, /^Ready/);
  down = true;
  a.devices[0].emit("tokenWillExpire");
  await a.settle();
  assert.equal(a.waits.at(-1), 30_000);
});

await test("the documented steps need nothing else: without them the phone app is as before", () => {
  const files = appFiles();
  assert.ok(files["index.js"].includes("await browser(this, request)"));
  for (const f of ["log.js", "recordings.js", "texts.js"]) assert.equal((files as any)[f], T[f]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
