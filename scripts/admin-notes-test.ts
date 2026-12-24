// The admins' notes about one person (src/platform/admin-notes.ts, each an
// admin card: admin-card.ts): node scripts/check.mjs admin-notes (also in
// admin). The real worker with every migration on Node's SQLite; Google and
// Resend faked. Covered: a new sign-up's card by the cron ten minutes after
// the interview page (not at once), once, with the Google picture, the link
// they gave, where they came from, the way in, the AI buttons they tapped and
// whether an AI is connected; a first number after it gets a card of its
// own; an AI that connects: one card per new connection (the first, then
// another one; at most three a day about one person), never for our own
// accounts, names typed by others as one plain line; a founder researched: a card when
// the research is new or its finding or next step changed, none for the same
// again or other fields only; every card in our look with a text part, to
// the admins only, nobody else's data, nothing in a link but the id.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setClock } from "./test-clock";
import worker from "../src/worker";
import { handleAdmin } from "../src/platform/admin";
import { isLaidOut } from "../src/platform/email-layout";
import { SETTLE_MS, waitlistTick } from "../src/platform/waitlist";
import { firstTouchHeader } from "../src/platform/signup-source";

setClock(true);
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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite (as in waiting-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: any[] = []): any => {
    const exec = () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
        const r = db.prepare(sql).run(...args);
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      }
      return { success: true, results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0, last_row_id: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(sql, a.map(conv)), first: async (col?: string) => { const r = exec().results[0] as any; return r ? (col ? r[col] : r) : null; }, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
  return {
    prepare: (sql: string) => stmt(sql),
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
    exec: async (sql: string) => db.exec(sql)
  } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
run(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-01', '2026-12-01T00:00:00.000Z', 'x', 'y', '')`);

const ORIGIN = "https://openpolsia.com";
const MCP_URL = ORIGIN + "/mcp";
const ADMIN = "admin@example.com";
const env: any = {
  DB,
  COMPANY_DO: { idFromName: (id: string) => id, get: () => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => Response.json({})) }) },
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: ADMIN,
  SIGNIN_RATE: { limit: async () => ({ success: true }) }
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const mails: { to: string[]; from: string; subject: string; text: string; html: string }[] = [];
let idToken = "";
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to, from: b.from, subject: b.subject, text: b.text, html: b.html });
    return Response.json({ id: "em_" + mails.length });
  }
  if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "t", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

class Browser {
  jar = new Map<string, string>();
  async req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const url = new URL(path, ORIGIN);
    const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html", "sec-fetch-mode": "navigate", "cf-connecting-ip": "203.0.113.9", ...init.headers };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await worker.fetch(new Request(url, { redirect: "manual", ...init, headers }), env, ctx);
    await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (/Max-Age=0/i.test(c)) this.jar.delete(pair.slice(0, i));
      else this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  get = (path: string) => this.req(path);
  post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    this.req(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers } });
  get cookie() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
/** Signs in with Google (a new account goes to the interview); the browser that is signed in */
async function signIn(email: string, name: string, b = new Browser(), next = "/dashboard"): Promise<Browser> {
  const start = await b.post("/sign-in", { via: "google", next, agreed: "1" });
  const u = new URL(start.headers.get("location")!);
  idToken = `${b64({ alg: "none" })}.${b64({ iss: "https://accounts.google.com", aud: "google-client", sub: "g-" + email, email, email_verified: true, name, picture: `https://lh3.googleusercontent.com/a/${name.split(" ")[0].toLowerCase()}`, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  await b.get(`/api/auth/callback/google?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
  return b;
}
const idOf = (email: string) => q(`SELECT id FROM "user" WHERE email = ?`, email)[0]?.id as string;
const later = (ms: number) => Date.now() + ms;
const toAdmins = (from = 0) => mails.slice(from).filter((m) => m.to.includes(ADMIN));
const about = (email: string, from = 0) => toAdmins(from).filter((m) => m.text.includes(email));
/** Every card: our look, a text part, only to the admins, the link to them on /admin/onboarding with the id only */
function isCard(m: (typeof mails)[number], userId: string) {
  assert.deepEqual(m.to, [ADMIN], "to the admins only");
  assert.ok(isLaidOut(m.html), "our look");
  assert.ok(m.html.includes('alt="Firmkit"'), "Firmkit's");
  assert.ok(m.text && m.text.startsWith(m.subject.split(": ")[0] === "Left a phone number" ? "Left a phone number: " : ""), "a text part");
  const link = `https://firmkit.ai/admin/onboarding/${userId}`;
  assert.ok(m.html.includes(`href="${link}"`) && m.text.includes(link), "the link with the id only");
  assert.doesNotMatch(m.html + m.text, /re_test|test-better-auth-secret|undefined|\[object/, "no secrets");
}

// ---------- The OAuth client (as in mcp-test.ts) ----------

const REDIRECT = "http://localhost:33418/callback";
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** An AI app connects for the founder signed in in b: register, consent, exchange; the grant's id */
async function connect(b: Browser, clientName: string): Promise<string> {
  const reg = await worker.fetch(new Request(ORIGIN + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }) }), env, ctx);
  assert.equal(reg.status, 201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(40)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: MCP_URL })) u.searchParams.set(k, v);
  const page = await b.get(u.pathname + u.search);
  assert.equal(page.status, 200, "consent page");
  const fields: Record<string, string> = {};
  for (const m of (await page.text()).matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields[unescape(m[1])] = unescape(m[2]);
  const allowed = await b.post("/oauth/consent", { ...fields, decision: "allow" });
  assert.equal(allowed.status, 302);
  const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
  const tok = await worker.fetch(new Request(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource: MCP_URL }).toString() }), env, ctx);
  assert.equal(tok.status, 200, "token exchange");
  await Promise.all(pending.splice(0));
  return q(`SELECT id FROM mcp_grant ORDER BY created_at DESC, rowid DESC LIMIT 1`)[0].id as string;
}

// ---------- A new sign-up ----------

const ROSE = "rose@example.com";
await test("a new sign-up: no card at once; the cron's, ten minutes after the interview page: the picture, the link, where they came from, the way in, the AI they tapped, no AI yet; once", async () => {
  const b = new Browser();
  b.jar.set("op_src", firstTouchHeader({ r: "google.com", q: "bakery website", p: "/", h: "openpolsia.com", rf: "bio", us: "newsletter", um: "email", uc: "dec", t: new Date().toISOString() }).split("=")[1]);
  await b.post("/waitlist", { lang: "en", op_hp: "", to: "interview", url: "rose-bakery.example" });
  await signIn(ROSE, "Rose Baker", b, "/start/interview");
  const m = mails.length;
  assert.equal((await b.get("/start/interview")).status, 200);
  // The page's buttons: Claude twice, ChatGPT once (first-run.ts keeps each per person)
  await b.get("/start/interview/go/claude");
  await b.get("/start/interview/go/claude");
  await b.get("/start/interview/chatgpt");
  assert.equal(toAdmins(m).length, 0, "not at once: the taps come after the page");
  assert.equal((await waitlistTick(env, later(SETTLE_MS - 60_000))).notes, 0, "not before ten minutes");
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 1000))).notes, 1);
  assert.equal((await waitlistTick(env, later(3 * SETTLE_MS))).notes, 0, "once");
  const cards = about(ROSE, m);
  assert.equal(cards.length, 1);
  const c = cards[0];
  isCard(c, idOf(ROSE));
  assert.equal(c.subject, "New sign-up: Rose Baker");
  assert.equal(c.from, "Firmkit <monitor@openpolsia.com>");
  assert.ok(c.html.includes('<img src="https://lh3.googleusercontent.com/a/rose"'), "Google's picture");
  assert.ok(c.html.includes('<a href="https://rose-bakery.example/" rel="noopener nofollow ugc">rose-bakery.example</a>'), "their link, by its host");
  for (const line of [
    "Links: https://rose-bakery.example/",
    "Way in: home-field-link",
    'Came from: google.com (Google) · searched "bakery website"',
    "Landed on: openpolsia.com/",
    "Campaign: ref bio · utm newsletter / email / dec",
    "AI tapped: Claude ×2, ChatGPT (can't connect yet)",
    "AI connected: not yet"
  ])
    assert.ok(c.text.includes(`\n${line}`), `${line}\n---\n${c.text}`);
  assert.ok(!c.text.includes("Phone:"), "no number");
});

await test("a first number after the sign-up's card: a card of its own with it; a number before the card is in it (no card of its own)", async () => {
  const b = await signIn("phil@example.com", "Phil Early");
  await b.get("/waitlist/thanks");
  await b.post("/waitlist/phone", { lang: "en", phone: "0612345678", record: "1" });
  assert.equal(about("phil@example.com").length, 0, "the card still to come has it");
  await waitlistTick(env, later(SETTLE_MS + 1000));
  assert.deepEqual(about("phil@example.com").map((x) => x.subject), ["New sign-up: Phil Early"]);
  assert.ok(about("phil@example.com")[0].text.includes("\nPhone: 0612345678 (recording OK)"));
  const r = await signIn(ROSE, "Rose Baker");
  const m = mails.length;
  await r.post("/waitlist/phone", { lang: "en", phone: "0687654321", record: "1" });
  const cards = about(ROSE, m);
  assert.deepEqual(cards.map((x) => x.subject), ["Left a phone number: Rose Baker"]);
  isCard(cards[0], idOf(ROSE));
  assert.ok(cards[0].text.includes("\nPhone: 0687654321 (recording OK)"));
});

// ---------- An AI connected ----------

await test("an AI connects: one card per new connection, with which AI, the first one or another, their companies; at most three a day about one person; names as one plain line; never our own account's", async () => {
  const b = await signIn(ROSE, "Rose Baker");
  const m = mails.length;
  const g1 = await connect(b, "Claude");
  const first = about(ROSE, m);
  assert.deepEqual(first.map((x) => x.subject), ["Claude connected: Rose Baker"]);
  isCard(first[0], idOf(ROSE));
  assert.ok(first[0].text.startsWith("An AI connected: Rose Baker (rose@example.com)"));
  for (const line of ["AI: Claude", "Connection: their first", "Companies: none yet", "Links: https://rose-bakery.example/"]) assert.ok(first[0].text.includes(`\n${line}`), line);
  assert.ok(first[0].html.includes('<img src="https://lh3.googleusercontent.com/a/rose"'));
  // Used again (a refresh, a call): no card; a second app: one more
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c-rose', ?, 'Rose Bakery', 'rose', 'describe', ?, 1)`, idOf(ROSE), new Date().toISOString());
  const n = mails.length;
  await connect(b, "ChatGPT");
  const second = about(ROSE, n);
  assert.deepEqual(second.map((x) => x.subject), ["ChatGPT connected: Rose Baker"]);
  assert.ok(second[0].text.includes("\nConnection: another one (they had 1 before: Claude)") && second[0].text.includes("\nCompanies: Rose Bakery"));
  assert.notEqual(g1, q(`SELECT id FROM mcp_grant WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, idOf(ROSE))[0].id);
  assert.ok(toAdmins(m).every((x) => !x.text.includes("phil@example.com")), "nobody else's data");
  // At most three a day about one person (connect, revoke, connect again), before the kind's own limit
  const t = mails.length;
  for (const app of ["Cursor", "Grok", "Le Chat"]) await connect(b, app);
  assert.deepEqual(about(ROSE, t).map((x) => x.subject), ["Cursor connected: Rose Baker"], "the third of the day, then none");
  assert.equal(q(`SELECT n FROM daily_cap WHERE kind = ?`, `admin_note_ai:${idOf(ROSE)}`)[0].n, 3);
  // A name and an app's name typed by others: one plain line, cut, in the subject and both parts
  const odd = await signIn("odd@example.com", "Odd");
  run(`UPDATE "user" SET name = ? WHERE email = 'odd@example.com'`, "Eve\r\nBcc: x@evil.example\u202e\u0007 " + "y".repeat(200));
  const o = mails.length;
  await connect(odd, "Bad\tApp\u200b");
  const [card] = about("odd@example.com", o);
  assert.ok(card, "sent");
  const shown = card.subject.split(" connected: ")[1];
  assert.ok(shown.startsWith("Eve Bcc: x@evil.example ") && shown.endsWith("…") && shown.length <= 80, shown);
  for (const part of [card.subject, card.text.split("\n\n")[0], card.html]) assert.doesNotMatch(part, /[\r\u0007\u202e\u200b\t]/, "no control characters");
  assert.ok(!card.text.includes("\nBcc:"), "no line of its own");
  // An admin's own: none
  const a = await signIn(ADMIN, "Jan Admin");
  const k = mails.length;
  await connect(a, "Claude");
  assert.equal(toAdmins(k).filter((x) => / connected: /.test(x.subject)).length, 0, "not for our own accounts");
});

// ---------- A founder researched ----------

const TOKEN = "opa_admin_notes_test_token";
run(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('t-notes', ?, ?, '2026-01-01', '2999-01-01')`, createHash("sha256").update(TOKEN).digest("hex"), idOf(ADMIN));
async function research(userId: string, body: Record<string, unknown>) {
  const url = new URL(`${ORIGIN}/admin/api/onboarding/${userId}`);
  const res = (await handleAdmin(new Request(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, { api: { getSession: async () => null } } as any, url))!;
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as { ok: boolean; emailed: boolean };
}
const PHOTO = "data:image/jpeg;base64," + Buffer.from("fake jpeg bytes").toString("base64");

await test("a founder researched: a card when it is new, and when its finding or next step changes; the same again, or other fields only: none", async () => {
  const id = idOf(ROSE);
  const m = mails.length;
  const full = { headline: "Rose <b>Baker</b>, Utrecht", business: "Sourdough bakery, orders by phone", niche: "bakery", fit: "fit", finding: "No way to order online.", next: "Offer a pre-order page.", links: ["https://instagram.com/rosebakery"], photo: PHOTO };
  assert.equal((await research(id, full)).emailed, true);
  const cards = about(ROSE, m);
  assert.deepEqual(cards.map((x) => x.subject), ["Researched: Rose Baker"]);
  const c = cards[0];
  isCard(c, id);
  assert.ok(c.html.includes(`<img src="${PHOTO}"`), "the research's photo first");
  assert.ok(c.html.includes("Rose &lt;b&gt;Baker&lt;/b&gt;, Utrecht") && !c.html.includes("<b>Baker</b>"), "escaped");
  for (const line of ["Headline: Rose <b>Baker</b>, Utrecht", "Business: Sourdough bakery, orders by phone", "Niche: bakery", "Fit: fit", "Links: https://instagram.com/rosebakery https://rose-bakery.example/", "Found: No way to order online.", "Next: Offer a pre-order page."]) assert.ok(c.text.includes(line), line);
  // The same again, then only the niche and the photo: none
  assert.equal((await research(id, full)).emailed, false);
  assert.equal((await research(id, { niche: "bakeries", photo: null })).emailed, false);
  assert.equal(about(ROSE, m).length, 1);
  // What it found changed: one more
  assert.equal((await research(id, { finding: "Orders by phone only; a pre-order page fits." })).emailed, true);
  const again = about(ROSE, m);
  assert.deepEqual(again.map((x) => x.subject), ["Researched: Rose Baker", "Research updated: Rose Baker"]);
  assert.ok(again[1].text.includes("Found: Orders by phone only; a pre-order page fits.") && again[1].text.includes("Niche: bakeries"));
  assert.equal((await research(id, { next: "Call her about the pre-order page." })).emailed, true, "the next step changed");
});

await test("/admin/onboarding/<id>: that one person, admins only", async () => {
  const id = idOf(ROSE);
  const url = new URL(`${ORIGIN}/admin/onboarding/${id}`);
  const res = (await handleAdmin(new Request(url, { headers: { authorization: `Bearer ${TOKEN}` } }), env, { api: { getSession: async () => null } } as any, url))!;
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("Rose Baker") && html.includes("Orders by phone only") && !html.includes("Phil Early"), "only them\n" + html.slice(html.indexOf("<main>"), html.indexOf("<main>") + 1500));
  const none = (await handleAdmin(new Request(url), env, { api: { getSession: async () => null } } as any, url))!;
  assert.ok(none.status !== 200 || !(await none.text()).includes("Rose Baker"), "nothing without access");
  assert.ok(q(`SELECT COUNT(*) AS n FROM admin_audit WHERE path = ?`, `/admin/onboarding/${id}`)[0].n >= 1, "audited");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
