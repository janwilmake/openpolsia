// Who is on the waiting list, and what they see (src/platform/waitlist.ts,
// sign-in.ts firstStop, start-flow.ts, pages/landing.ts waitlistBlock):
// node scripts/check.mjs start. The real worker with every migration on
// Node's SQLite; Google, Microsoft and Resend faked. Covered: the first
// sign-in of a new account lands on the interview (first-run.ts), every later one
// where it was going; places of their own aren't touched; /dashboard shows
// who waits the interview, /start sends them there; with a company, a
// team or an AI both as before; the links (add, several at once, remove, the
// limit, duplicates, escaping, two tabs); the welcome and the notes, once.
// (The home page's form, the phone number and the old flow: start-test.ts.)
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setClock } from "./test-clock";
import worker from "../src/worker";
import { MICROSOFT_CONSUMER_TENANT } from "../src/platform/auth";
import { LINKS_MAX } from "../src/platform/founder-intro";
import { SETTLE_MS, WELCOME_FROM, janWelcome, linkKey, parseLinks, waitlistForAdmin, waitlistTick, waitlistUrl } from "../src/platform/waitlist";
import { entryOf } from "../src/platform/sign-in";
import { ENTRY, entryCounts, firstTouchHeader, readFirstTouch, signupSources } from "../src/platform/signup-source";
import { waitlistBlock } from "../src/platform/pages/landing";
import { interviewCard } from "../src/platform/pages/interview-card";
import { BRANDS } from "../src/platform/brand";
import { LANGS, LANG_CODES, fill } from "../src/platform/strings";
import { en } from "../src/platform/strings/en";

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

// ---------- D1 on Node's SQLite (as in confirm-in-chat-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
/** Set: runs before a statement with this text (another tab's write in between) */
let between: { sql: RegExp; run: () => void } | null = null;
function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: any[] = []): any => {
    const exec = () => {
      if (between?.sql.test(sql)) {
        const b = between;
        between = null;
        b.run();
      }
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

const ORIGIN = "https://firmkit.ai";
const env: any = {
  DB,
  COMPANY_DO: { idFromName: (id: string) => id, get: () => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => Response.json({})) }) },
  BETTER_AUTH_URL: "https://openpolsia.com",
  BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: "admin@example.com",
  SIGNIN_RATE: { limit: async () => ({ success: true }) }
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const mails: { to: string; subject: string; text: string; html?: string }[] = [];
let resendDown = false;
let idToken = "";
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    if (resendDown) return Response.json({ message: "down" }, { status: 500 });
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text, html: b.html });
    return Response.json({ id: "em_" + mails.length });
  }
  if (url === "https://oauth2.googleapis.com/token" || url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "t", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  // Nothing a stranger typed is ever fetched
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

let browsers = 0;
class Browser {
  ip = `203.0.113.${++browsers}`;
  jar = new Map<string, string>();
  constructor(public lang = "") {}
  async req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const url = new URL(path, ORIGIN);
    const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html", "sec-fetch-mode": "navigate", "cf-connecting-ip": this.ip, ...(this.lang ? { "accept-language": this.lang } : {}), ...init.headers };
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
}
const at = (res: Response) => {
  const to = res.headers.get("location");
  if (!to) return null;
  const u = new URL(to, ORIGIN);
  assert.equal(u.origin, ORIGIN);
  return u.pathname + u.search;
};
const plain = (html: string) => html.replaceAll("&#39;", "'").replaceAll("&amp;", "&");

type Way = "google" | "microsoft" | "email" | "email elsewhere";
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** Sign in as this address: where the browser is sent, and the browser that is signed in */
async function signIn(email: string, way: Way, next = "/dashboard", b = new Browser(), extra: Record<string, string> = {}): Promise<{ to: string | null; b: Browser }> {
  if (way === "google" || way === "microsoft") {
    const start = await b.post("/sign-in", { via: way, next, agreed: "1", ...extra });
    const u = new URL(start.headers.get("location")!);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    idToken = `${b64({ alg: "none" })}.${b64(
      way === "google"
        ? { iss: "https://accounts.google.com", aud: "google-client", sub: "g-" + email, email, email_verified: true, name: "Kim Doe", exp }
        : { iss: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`, aud: "ms-client", tid: MICROSOFT_CONSUMER_TENANT, oid: "oid-" + email, email, name: "Kim Doe", exp, nonce: u.searchParams.get("nonce") }
    )}.sig`;
    return { to: at(await b.get(`/api/auth/callback/${way}?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`)), b };
  }
  assert.equal((await b.post("/sign-in", { via: "email", email, next, ...extra })).status, 200);
  const link = new URL(mails.filter((m) => m.to === email).at(-1)!.text.match(/https:\/\/\S+\/sign-in\/link\S+/)![0]);
  const other = way === "email" ? b : new Browser();
  const page = await (await other.get(link.pathname + link.search)).text();
  const fields = Object.fromEntries([...page.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], plain(m[2])]));
  return { to: at(await other.post("/sign-in/link", fields)), b: other };
}
const idOf = (email: string) => q(`SELECT id FROM "user" WHERE email = ?`, email)[0]?.id as string;
/** The field before the interview (first-run.ts askLink): this one given */
const giveLink = (b: Browser, url = "shop.example") => b.post("/start/interview", { lang: "en", was: "", op_hp: "", url });
const linksOf = (email: string): string[] => JSON.parse(q(`SELECT links FROM founder_intro WHERE user_id = ?`, idOf(email))[0]?.links ?? "[]");
const contact = (email: string) => q(`SELECT * FROM waitlist_contact WHERE user_id = ?`, idOf(email))[0];
const to = (email: string, from = 0) => mails.slice(from).filter((m) => m.to === email && !/sign in/i.test(m.subject));
/** The admins' notes about this address (admin-notes.ts: the card names it) */
const about = (email: string, from = 0) => to("admin@example.com", from).filter((m) => m.text.includes(email));
const oldUser = (id: string, email: string) => run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Old', ?, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`, id, email);
const later = (ms: number) => Date.now() + ms;
const LIST = "You're on the waiting list.";
/** The dashboard of who has nothing yet: the interview (first-run.ts, 18 Dec 2026) */
const DASH = en.interview.title.replace("{brand}", "Firmkit");

// ---------- Where a sign-in goes ----------

await test("the first sign-in of a new account goes to the interview (first-run.ts); every later one to the dashboard: Google, Microsoft, an emailed link, also in another browser", async () => {
  for (const way of ["google", "microsoft", "email", "email elsewhere"] as Way[]) {
    const email = `first-${way.replace(" ", "-")}@example.com`;
    const first = await signIn(email, way);
    assert.equal(first.to, "/start/interview", way);
    // (no website or social yet: the field first, then the interview)
    assert.ok(!plain(await (await first.b.get("/start/interview")).text()).includes(DASH), way);
    await giveLink(first.b);
    assert.ok(plain(await (await first.b.get("/start/interview")).text()).includes(DASH), way);
    assert.equal((await signIn(email, way)).to, "/dashboard", way + ", again");
  }
  // Another way in for the same account isn't a first one
  assert.equal((await signIn("first-email@example.com", "google")).to, "/dashboard");
  // Signed in already and to /sign-in: on to where it was going
  const { b } = await signIn("first-google@example.com", "google");
  assert.equal(at(await b.get("/sign-in?next=%2Fdashboard")), "/dashboard");
});

await test("a place of their own to go stays theirs, also for a new account: an OAuth consent, an invite, a takeover, a payer's and a domain's page; an emailed link on the way to a consent goes to the dashboard, as before", async () => {
  let n = 0;
  for (const next of ["/oauth/authorize?client_id=c&state=s", "/invite/opiv_" + "a".repeat(43), "/transfer/opxf_" + "b".repeat(43), "/pay/c1", "/dashboard/c1/domain", "/domains/buy?name=x.com", "/connect/x/opsc_y", "/account"])
    for (const way of ["google", "microsoft"] as Way[]) assert.equal((await signIn(`own-${++n}@example.com`, way, next)).to, next, `${way} ${next}`);
  assert.equal((await signIn("own-mail@example.com", "email", "/invite/opiv_" + "a".repeat(43))).to, "/invite/opiv_" + "a".repeat(43));
  assert.equal((await signIn("own-oauth@example.com", "email", "/oauth/authorize?client_id=c&state=s")).to, "/dashboard?own=1");
  // Nobody of them was welcomed to a waiting list by that
  assert.equal(q(`SELECT COUNT(*) AS n FROM waitlist_contact w JOIN "user" u ON u.id = w.user_id WHERE u.email LIKE 'own-%'`)[0].n, 0);
});

await test("connecting an AI by an emailed link: the dashboard says to go back to the AI app, without the waiting list, a note or a welcome; also a page of their own, and for who signed in before", async () => {
  for (const [next, own, line] of [["/oauth/authorize?client_id=c&state=s", "1", "You're signed in. Go back to your AI app."], ["/billing", "page", "You're signed in. Go back to the page you came from."]]) {
    for (const way of ["email", "email elsewhere"] as Way[]) {
      const email = `via-${own}-${way.replace(" ", "-")}@example.com`;
      const m = mails.length;
      const { to: where, b } = await signIn(email, way, next);
      assert.equal(where, "/dashboard?own=" + own);
      const html = plain(await (await b.get(where!)).text());
      assert.ok(html.includes(`<p class="notice">${line}</p>`) && !html.includes(LIST) && !html.includes("Get started") && html.includes("Use another account"), next);
      await waitlistTick(env, later(SETTLE_MS + 1000));
      assert.equal(contact(email), undefined);
      assert.equal(to(email, m).length + about(email, m).length, 0);
      // Back in the AI app, signed in: on to the consent
      if (own === "1") assert.equal(at(await b.get("/sign-in?next=" + encodeURIComponent(next))), next);
      assert.equal((await signIn(email, way, next)).to, "/dashboard?own=" + own, "the second time too");
    }
  }
  // Nothing from the address is shown
  const { b } = await signIn("via-1-email@example.com", "email", "/oauth/authorize?client_id=c&state=s");
  assert.ok(!(await (await b.get("/dashboard?own=%3Cb%3E")).text()).includes("<b>"));
  // An emailed link opened with another own: only the two there are
  const dead = "/sign-in/link?token=" + "a".repeat(32) + "&next=%2Fdashboard";
  assert.equal(at(await b.get(dead + "&own=//evil.example")), "/dashboard");
  // A used link opened again, signed in: what it was for stays (else they'd be on the waiting list)
  assert.equal(at(await b.get(dead + "&own=1")), "/dashboard?own=1");
  assert.equal(contact("via-1-email@example.com"), undefined);
});

await test("an open invite (member, admin, or to take a company over) to their verified address: the dashboard shows it, a member's page works from there; not on the list, no note, no welcome; withdrawn or run out: they wait", async () => {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-inviter', 'Ina', 'ina@example.com', 1, ?, ?)`, new Date().toISOString(), new Date().toISOString());
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c-inv', 'u-inviter', 'Lamps & Co', 'lamps', 'describe', ?, 1)`, new Date().toISOString());
  const invite = (id: string, email: string, role: string) => run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, 'c-inv', ?, ?, 'u-inviter', ?, ?)`, id, "h-" + id, email, role, new Date().toISOString(), Date.now() + 86400_000);
  for (const role of ["member", "admin", "owner"]) {
    const email = `inv-${role}@example.com`, id = `inv_${role}`;
    invite(id, email, role);
    const m = mails.length;
    // From the home page's form, and by way of /billing
    const b = new Browser();
    await b.post("/waitlist", { lang: "en", op_hp: "", url: "inv.example" });
    await signIn(email, "google", role === "admin" ? "/billing" : "/dashboard", b);
    assert.equal(at(await b.get("/waitlist/thanks")), "/dashboard");
    assert.equal(at(await b.get("/start")), "/dashboard");
    const html = plain(await (await b.get("/dashboard")).text());
    assert.ok(html.includes(`ina@example.com invites you to ${role === "owner" ? "take over" : "join"} <strong>Lamps & Co</strong>${role === "admin" ? " as an admin" : ""}.`) && !html.includes(LIST) && !html.includes("Get started"), role);
    assert.equal(html.includes(`<a class="cta big" href="/invite/${id}">Open the invite</a>`), role === "member");
    assert.equal(html.includes(`Open the link in our email to <strong>${email}</strong>.`), role !== "member");
    await waitlistTick(env, later(SETTLE_MS + 1000));
    assert.equal(to(email, m).length + about(email, m).length, 0, role);
    assert.ok(!(await waitlistForAdmin(DB)).some((r) => r.email === email));
    // The page behind it: theirs only
    if (role === "member") assert.ok(plain(await (await b.get("/invite/" + id)).text()).includes("Join Lamps & Co?"));
    assert.equal((await (await signIn("stranger@example.com", "google")).b.get("/invite/" + id)).status, 404, "an id is no key");
    assert.equal(at(await new Browser().get("/invite/" + id)), "/sign-in?next=%2Finvite%2F" + id);
    assert.equal((await b.post("/invite/" + id, {}, { "sec-fetch-site": "cross-site" })).status, 403);
    if (role === "member") {
      assert.equal(at(await b.post("/invite/" + id, {})), "/start/socials");
      assert.equal(q(`SELECT role FROM company_member WHERE user_id = ?`, idOf(email))[0].role, "member");
      assert.ok(plain(await (await b.get("/dashboard")).text()).includes("Lamps & Co"), "in the team");
    }
    // Not any more: on the list like anyone
    if (role === "admin") {
      run(`UPDATE company_invite SET revoked_at = ? WHERE id = ?`, Date.now(), id);
      assert.ok(plain(await (await b.get("/dashboard")).text()).includes(DASH), "withdrawn");
    }
    if (role === "owner") {
      run(`UPDATE company_invite SET expires_at = ? WHERE id = ?`, Date.now() - 2000, id);
      assert.ok(plain(await (await b.get("/dashboard")).text()).includes(DASH), "run out");
    }
  }
  // An invite to an address they haven't proved is not theirs
  oldUser("u-unproved", "unproved@example.com");
  invite("inv_unproved", "unproved@example.com", "member");
  const { b } = await signIn("unproved@example.com", "email");
  run(`UPDATE "user" SET emailVerified = 0 WHERE id = 'u-unproved'`);
  assert.ok(plain(await (await b.get("/dashboard")).text()).includes(DASH), "not proved");
  assert.equal((await b.get("/invite/inv_unproved")).status, 404);
});

await test("an admin's or the owner's invite is never accepted from the dashboard, with a session from months ago: whatever is posted; only the link in the mailbox does, which can be sent there again", async () => {
  for (const role of ["admin", "owner"]) {
    const email = `old-${role}@example.com`, id = `inv_old${role}`, uid = `u-old-${role}`, company = `c-old-${role}`;
    oldUser(uid, email);
    const { b } = await signIn(email, "email");
    run(`UPDATE session SET createdAt = '2026-09-01T00:00:00.000Z', updatedAt = '2026-09-01T00:00:00.000Z' WHERE userId = ?`, uid);
    run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, 'u-inviter', 'Old Lamps', ?, 'describe', ?, 1)`, company, company, new Date().toISOString());
    const expires = Date.now() + 5 * 86400_000 + 60_000;
    run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, 'h-old', ?, ?, ?, 'u-inviter', ?, ?)`, id, company, email, role, new Date().toISOString(), expires);
    const row = () => q(`SELECT token_hash, accepted_at, expires_at FROM company_invite WHERE id = ?`, id)[0];
    const untouched = (why: string) => {
      assert.deepEqual(row(), { token_hash: "h-old", accepted_at: null, expires_at: expires }, why);
      assert.equal(q(`SELECT user_id FROM "company" WHERE id = ?`, company)[0].user_id, "u-inviter", why);
      assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = ?`, company)[0].n, 0, why);
    };
    const page = await b.get("/invite/" + id);
    const html = plain(await page.text());
    assert.ok(html.includes(`Open the link in our email to ${email}.`) && html.includes(">Send it again<") && !html.includes('name="agreed"') && !html.includes('name="stays"'), role);
    for (const body of [{}, { agreed: "1" }, { agreed: "1", stays: "1" }, { intent: "" }, { intent: "google" }, { intent: "switch" }, { intent: "email-link" }, { intent: "email-signin", link: "a".repeat(32) }] as Record<string, string>[]) {
      const res = await b.post("/invite/" + id, body);
      assert.equal(res.status, 403, `${role} ${JSON.stringify(body)}`);
      untouched(`${role} ${JSON.stringify(body)}`);
    }
    assert.equal(q(`SELECT COUNT(*) AS n FROM user_terms WHERE user_id = ? AND how = 'takeover'`, uid)[0].n, 0);
    // The mail can't go out: the link there is keeps working
    resendDown = true;
    assert.equal((await b.post("/invite/" + id, { intent: "send-again" })).status, 503);
    resendDown = false;
    untouched("not sent");
    // Another site, someone else
    assert.equal((await b.post("/invite/" + id, { intent: "send-again" }, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await (await signIn("stranger@example.com", "google")).b.post("/invite/" + id, { intent: "send-again" })).status, 404);
    // Sent again: to the invited address only, a new link in place of the old one, until the same time; never on the page
    const m = mails.length;
    const again = await b.post("/invite/" + id, { intent: "send-again", email: "thief@example.com", to: "thief@example.com" });
    assert.equal(again.status, 200);
    const said = await again.text();
    assert.deepEqual(mails.slice(m).map((x) => x.to), [email]);
    const mail = mails[m].text;
    const path = mail.match(/https:\/\/firmkit\.ai(\/invite\/opiv_[A-Za-z0-9_-]{43})/)![1];
    assert.ok(!said.includes("opiv_"));
    assert.match(mail, /The link works 5 days\./);
    assert.match(mail, role === "owner" ? /wants to hand Old Lamps over to you/ : /Old Lamps/);
    assert.notEqual(row().token_hash, "h-old");
    assert.equal(row().expires_at, expires);
    // That link, from the mailbox, works as ever
    const real = plain(await (await b.get(path)).text());
    assert.ok(real.includes(role === "owner" ? "Take over Old Lamps?" : "Join Old Lamps?"));
    // A few a day: two more tries of its five (one didn't go out)
    for (let i = 0; i < 3; i++) assert.equal((await b.post("/invite/" + id, { intent: "send-again" })).status, 200);
    assert.equal((await b.post("/invite/" + id, { intent: "send-again" })).status, 429);
    assert.equal(mails.slice(m).length, 4);
    // Its inviter isn't the owner any more; withdrawn
    run(`DELETE FROM daily_cap WHERE kind LIKE 'invite_again%'`);
    run(`UPDATE "company" SET user_id = ? WHERE id = ?`, idOf("stranger@example.com"), company);
    assert.equal((await b.post("/invite/" + id, { intent: "send-again" })).status, 410);
    run(`UPDATE company_invite SET revoked_at = ? WHERE id = ?`, Date.now(), id);
    assert.equal((await b.post("/invite/" + id, { intent: "send-again" })).status, 410);
    assert.equal(mails.slice(m).length, 4);
  }
});

// ---------- The dashboard and /start ----------

await test("who waits: /dashboard has the interview (first-run.ts) with a person under it, Use another account and no Get started; /start goes to the interview, its steps work (the connector after it)", async () => {
  const { b } = await signIn("back@example.com", "google");
  await b.get("/waitlist/thanks");
  await b.post("/waitlist/links", { links: "rose.example" });
  const dash = plain(await (await b.get("/dashboard")).text());
  assert.ok(dash.includes(plain(interviewCard("en", "Firmkit"))), "the component as it is");
  assert.ok(dash.includes('<a class="cta big" href="/start/interview">Start</a>') && dash.includes('<a href="/call">Book a call</a> · <a href="/waitlist/call">Leave your number</a>'));
  assert.ok(plain(await (await b.get("/waitlist/thanks")).text()).includes(plain(waitlistBlock("en", { links: ["https://rose.example/"], phone: null }))), "the door pages' thank-you page as it was");
  assert.ok(dash.includes("Use another account") && dash.includes("back@example.com") && !dash.includes("Get started") && !dash.includes('href="/start"'));
  assert.equal(at(await b.get("/start")), "/start/interview");
  for (const p of ["/start/ai", "/start/connect/claude"]) assert.equal((await b.get(p)).status, 200, p);
  assert.equal(at(await b.get("/start/done")), "/start");
  // The questions' old addresses: /start, and so the interview
  for (const p of ["/start/new", "/start/grow"]) assert.equal(at(await b.get(p)), "/start", p);
  assert.equal(at(await b.post("/start/ai", { ai: "claude" })), "/start/connect/claude");
  // The waiting list's forms still come back to the page they are on
  assert.equal(at(await b.post("/waitlist/links", { links: "shop.example", from: "dashboard" })), "/dashboard");
  assert.equal(at(await b.post("/waitlist/phone", { phone: "0612345678", record: "1", from: "dashboard" })), "/dashboard");
  assert.equal(at(await b.post("/waitlist/links", { links: "x.example", from: "https://evil.example" })), "/waitlist/thanks", "a name, never an address");
  // In their language; the rest of the dashboard is English
  const nl = await (await b.req("/dashboard", { headers: { "accept-language": "nl" } })).text();
  assert.ok(nl.includes('<div class="empty" lang="nl">') && plain(nl).includes(LANGS.nl.interview.title.replace("{brand}", "Firmkit")));
});

await test("an old page's line, sent before they signed in (until 16 December 2026): nothing kept; they land on the interview", async () => {
  const b = new Browser();
  assert.equal(at(await b.post("/start/new", { onboarding: "idea", onboarding_text: "Zebra yoga" })), "/start");
  assert.equal((await signIn("typed@example.com", "google", "/start", b)).to, "/start");
  assert.equal(at(await b.get("/start")), "/start/interview");
  assert.equal(q(`SELECT onboarding FROM "user" WHERE email = 'typed@example.com'`)[0].onboarding, null);
  assert.ok(plain(await (await b.get("/dashboard")).text()).includes(DASH));
});

await test("with a company (from Jan, say), a team or a connected AI: /dashboard and /start as they were", async () => {
  // Someone who waited and got a company
  const got = (await signIn("back@example.com", "google")).b;
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c-got', ?, 'Rose Bakery', 'rose', 'describe', ?, 1)`, idOf("back@example.com"), new Date().toISOString());
  const dash = plain(await (await got.get("/dashboard")).text());
  assert.ok(dash.includes("Rose Bakery") && !dash.includes(LIST));
  assert.notEqual(at(await got.get("/start")), "/dashboard");
  assert.equal(at(await got.get("/waitlist/thanks")), "/dashboard");
  assert.ok(!(await waitlistForAdmin(DB)).some((r) => r.email === "back@example.com"));
  // A member of a team
  const m = (await signIn("member@example.com", "google")).b;
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c-got', ?, 'member', ?)`, idOf("member@example.com"), new Date().toISOString());
  assert.ok(!plain(await (await m.get("/dashboard")).text()).includes(LIST));
  // An AI connected, no company: their one next step, in that AI (founder-step.ts)
  const ai = (await signIn("ai@example.com", "google")).b;
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g-ai', ?, NULL, 'full', 'cl', 'Claude', ?)`, idOf("ai@example.com"), new Date().toISOString());
  const page = plain(await (await ai.get("/dashboard")).text());
  assert.ok(page.includes("Your AI is ready: send it your first message.") && !page.includes("Get started") && page.includes("No companies for") && !page.includes(LIST));
  assert.equal(at(await ai.get("/start")), "/start/done");
});

await test("who came in by a company's Claude organisation (auto-connect) is in its team: their first sign-in here goes to the dashboard with that company; never the list, a note or a welcome", async () => {
  for (const way of ["google", "microsoft", "email"] as Way[]) {
    // As auto-connect.ts makes them, without a sign-in: the account, the team, the one connection
    const email = `auto-${way}@example.com`, id = "u-auto-" + way, made = new Date().toISOString();
    run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, 'firmkit')`, id, "auto-" + way, email, made, made);
    run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c-inv', ?, 'member', 'u-inviter', ?)`, id, made);
    const m = mails.length;
    const { to: where, b } = await signIn(email, way);
    assert.equal(where, "/dashboard", way);
    const dash = plain(await (await b.get("/dashboard")).text());
    assert.ok(dash.includes("Lamps & Co") && !dash.includes(LIST), way);
    assert.equal(at(await b.get("/waitlist/thanks")), "/dashboard");
    await waitlistTick(env, later(SETTLE_MS + 1000));
    assert.equal(contact(email), undefined);
    assert.equal(to(email, m).length + about(email, m).length, 0);
    assert.ok(!(await waitlistForAdmin(DB)).some((r) => r.email === email));
  }
});

await test("the marketing pages offer to do it yourself only without a waiting list", async () => {
  const page = async () => (await new Browser().get("/for/seo")).text();
  const on = await page();
  env.WAITLIST = "off";
  const off = await page();
  delete env.WAITLIST;
  assert.ok(on.includes('class="pr-small"') && !on.includes("Prefer to do it yourself") && !on.includes('href="/start"'));
  assert.ok(off.includes('Prefer to do it yourself with your own AI? <a href="/start">'));
  for (const html of [on, off]) assert.ok(!html.includes("<!--if:") && !html.includes("<!--/if:"));
});

await test("WAITLIST off: new accounts go to the dashboard with Get started, and /start is the flow again", async () => {
  env.WAITLIST = "off";
  const { to: where, b } = await signIn("off@example.com", "google");
  const dash = plain(await (await b.get("/dashboard")).text());
  const start = await b.get("/start");
  delete env.WAITLIST;
  assert.equal(where, "/dashboard");
  assert.ok(dash.includes("Get started") && !dash.includes(LIST));
  assert.equal(at(start), "/start/ai");
});

// ---------- The welcome and the notes ----------

await test("a new account: the admins' note and the welcome by the cron after ten minutes (the welcome asking for a link when there is none); once each, whichever page came first; in the admins' list", async () => {
  for (const [email, first, then] of [["dash-first@example.com", "/dashboard", "/waitlist/thanks"], ["list-first@example.com", "/waitlist/thanks", "/dashboard"]]) {
    const { b } = await signIn(email, "google");
    const m = mails.length;
    await b.get(first);
    assert.equal(about(email, m).length + to(email, m).length, 0, "not yet");
    await b.get(then);
    await b.get(first);
    assert.deepEqual(await waitlistTick(env, later(SETTLE_MS - 60_000)), { welcomes: 0, notes: 0 });
    await waitlistTick(env, later(SETTLE_MS + 1000));
    assert.deepEqual(about(email, m).map((x) => x.subject), ["New sign-up: Kim Doe"]);
    assert.ok(about(email, m)[0].text.includes(`New sign-up: Kim Doe (${email})`) && /\nLinks: none\n/.test(about(email, m)[0].text));
    await waitlistTick(env, later(SETTLE_MS + 2000));
    await b.get(then);
    assert.deepEqual(to(email, m).map((x) => x.subject), ["hey from jan"], "once");
    assert.equal(about(email, m).length, 1, "one note");
    assert.equal(
      to(email, m)[0].text,
      "Hey Kim,\n\nJan here, the guy behind Firmkit. Saw you signed up, cool!\n\nCurious what you're working on. Got a website or socials? Drop them here: https://firmkit.ai/waitlist/call\n\nEasiest is a quick call: grab a time here https://firmkit.ai/call, or leave your number here https://firmkit.ai/waitlist/call and I'll ring you.\n\nRather start right away? Let your own AI build your business with you: https://firmkit.ai/start/interview\n\nCheers,\nJan\n"
    );
    const row = (await waitlistForAdmin(DB)).find((r) => r.email === email)!;
    assert.deepEqual(row.links, []);
    assert.ok(row.terms_at, "signing in accepted the terms");
  }
});

await test("links added within those ten minutes: the welcome names the first, and the admins get one more note with all of them", async () => {
  const { b } = await signIn("adds@example.com", "email");
  const m = mails.length;
  await b.get("/waitlist/thanks");
  await b.post("/waitlist/links", { links: "www.adds.example" });
  await b.post("/waitlist/links", { links: "instagram.com/adds, https://shop.adds.example/" });
  assert.equal(about("adds@example.com", m).length, 0, "not one per link, nor at once");
  assert.deepEqual(await waitlistTick(env, later(SETTLE_MS + 1000)), { welcomes: 1, notes: 1 });
  await b.post("/waitlist/links", { links: "more.example" });
  assert.deepEqual(await waitlistTick(env, later(3 * SETTLE_MS)), { welcomes: 0, notes: 0 });
  const notes = about("adds@example.com", m);
  assert.equal(notes.length, 1, "one note, with all of them");
  assert.ok(notes[0].text.includes("adds@example.com"));
  for (const [l, words] of [["https://www.adds.example/", "adds.example"], ["https://instagram.com/adds", "instagram.com/adds"], ["https://shop.adds.example/", "shop.adds.example"]]) {
    assert.ok(notes[0].html!.includes(`<a href="${l}" rel="noopener nofollow ugc">${words}</a>`), l);
    assert.ok(notes[0].text.includes(l), l);
  }
  assert.match(to("adds@example.com", m)[0].text, /Saw you signed up and left www\.adds\.example, thanks!/);
  assert.deepEqual((await waitlistForAdmin(DB)).find((r) => r.email === "adds@example.com")!.links.length, 4);
});

await test("a link with the first note, or with a phone number's note: no extra note later; links that are gone again: none either", async () => {
  // From the home page's form
  const b = new Browser();
  await b.post("/waitlist", { lang: "en", op_hp: "", url: "form.example" });
  await signIn("form@example.com", "google", "/waitlist/thanks", b);
  const m = mails.length;
  await b.get("/waitlist/thanks");
  assert.equal(to("form@example.com", m).length, 0, "with a link too: not at once");
  assert.equal((await waitlistTick(env, later(SETTLE_MS - 60_000))).welcomes, 0);
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 1000))).welcomes, 1);
  assert.match(to("form@example.com", m)[0].text, /Saw you signed up and left form\.example, thanks!/);
  await b.post("/waitlist/links", { remove: "https://form.example/" });
  await b.post("/waitlist/links", { links: "other.example" });
  const p = (await signIn("phone@example.com", "google")).b;
  await p.get("/waitlist/thanks");
  await p.post("/waitlist/links", { links: "phone.example" });
  await p.post("/waitlist/phone", { phone: "0612345678", record: "1" });
  const g = (await signIn("gone@example.com", "google")).b;
  await g.get("/waitlist/thanks");
  await g.post("/waitlist/links", { links: "gone.example" });
  await g.post("/waitlist/links", { remove: "https://gone.example/" });
  const n = mails.length;
  assert.equal(to("admin@example.com").filter((x) => /^(Added links|Left a phone number):/.test(x.subject)).length, 0, "the number came before the note: in it");
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 1000))).notes, 2, "the two sign-up notes, nothing else");
  const notes = to("admin@example.com", n);
  assert.deepEqual(notes.map((x) => x.subject), ["New sign-up: Kim Doe", "New sign-up: Kim Doe"]);
  const of = (email: string) => notes.find((x) => x.text.includes(`(${email})`))!.text;
  assert.ok(of("phone@example.com").includes("Links: https://phone.example/") && of("phone@example.com").includes("Phone: 0612345678 (recording OK)"));
  assert.ok(of("gone@example.com").includes("Links: none"));
  assert.equal((await waitlistTick(env, later(3 * SETTLE_MS))).notes, 0);
  assert.equal(contact("gone@example.com").links_at, null, "a next first one counts");
});

await test("an account from before: the block on the dashboard and a place in the list, never a welcome or a note, also when they add links", async () => {
  oldUser("u-old", "old@example.com");
  const m = mails.length;
  const { to: where, b } = await signIn("old@example.com", "email");
  assert.equal(where, "/dashboard");
  assert.ok(plain(await (await b.get("/dashboard")).text()).includes(DASH));
  await b.get("/waitlist/thanks");
  await b.post("/waitlist/links", { links: "old.example" });
  await waitlistTick(env, later(SETTLE_MS + 1000));
  assert.equal(to("old@example.com", m).length + to("admin@example.com", m).length, 0);
  assert.deepEqual((await waitlistForAdmin(DB)).find((r) => r.email === "old@example.com")!.links, ["https://old.example/"]);
});

const welcomesToday = () => Number(q(`SELECT COALESCE(SUM(n), 0) AS n FROM daily_cap WHERE kind = 'waitlist_welcome_email'`)[0].n);
const MIN = 60_000;

await test("no account from before WELCOME_FROM is ever welcomed or noted: one a minute older whose earlier welcome failed, and one under a day old that opens the dashboard; one made right then is", async () => {
  const made = (id: string, email: string, ms: number) => run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Kim', ?, 1, ?, ?)`, id, email, new Date(ms).toISOString(), new Date(ms).toISOString());
  const from = Date.parse(WELCOME_FROM), before = new Date(from - 30_000).toISOString();
  assert.ok(Date.now() - (from - MIN) < 86400_000, "under a day old");
  made("u-floor-failed", "floor-failed@example.com", from - MIN);
  run(`INSERT INTO waitlist_contact (user_id, notified_at) VALUES ('u-floor-failed', ?)`, before);
  made("u-floor-tried", "floor-tried@example.com", from - MIN);
  run(`INSERT INTO waitlist_contact (user_id, notified_at, welcome_claim_at, welcome_tries, welcome_link) VALUES ('u-floor-tried', ?, ?, 1, '')`, before, before);
  made("u-floor-opens", "floor-opens@example.com", from - MIN);
  made("u-floor-new", "floor-new@example.com", from);
  const m = mails.length;
  for (const email of ["floor-opens@example.com", "floor-new@example.com"]) {
    const { b } = await signIn(email, "email");
    for (const [p, has] of [["/dashboard", DASH], ["/waitlist/thanks", LIST]]) assert.ok(plain(await (await b.get(p)).text()).includes(has), p);
    await b.post("/waitlist/links", { links: "floor.example" });
  }
  for (const min of [11, 60, 300, 900, 1300]) await waitlistTick(env, later(min * MIN));
  for (const who of ["failed", "tried", "opens"]) assert.equal(to(`floor-${who}@example.com`, m).length, 0, who);
  assert.equal(to("floor-new@example.com", m).length, 1);
  const notes = mails.slice(m).filter((x) => x.to === "admin@example.com");
  assert.equal(notes.length, 1, "one note, with the link they added");
  assert.ok(notes[0].text.includes("floor-new@example.com") && notes[0].text.includes("Links: https://floor.example/"));
});

await test("a welcome that fails: tried again after half an hour, two hours and eight, never more; the day's cap counts only what went out; then the owner hears it, once", async () => {
  const { b } = await signIn("down@example.com", "google");
  await b.get("/waitlist/thanks");
  const n = welcomesToday(), m = mails.length;
  const tries = () => contact("down@example.com").welcome_tries;
  resendDown = true;
  const t0 = SETTLE_MS + 1000;
  const seen: [number, number][] = [];
  for (const min of [0, 15, 29, 31, 45, 120, 155, 300, 500, 640, 700, 900, 1400]) {
    await waitlistTick(env, later(t0 + min * MIN));
    seen.push([min, tries()]);
  }
  resendDown = false;
  assert.deepEqual(seen, [[0, 1], [15, 1], [29, 1], [31, 2], [45, 2], [120, 2], [155, 3], [300, 3], [500, 3], [640, 4], [700, 4], [900, 4], [1400, 4]]);
  assert.equal(welcomesToday(), n, "nothing went out, nothing counted");
  assert.equal(q(`SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'waitlist-welcome:' || ?`, idOf("down@example.com"))[0].n, 1);
  run(`DELETE FROM alert_log WHERE kind LIKE 'waitlist-welcome:%'`);
  for (let i = 0; i < 2; i++) await waitlistTick(env, later(t0 + 1500 * MIN));
  assert.deepEqual(mails.slice(m).filter((x) => /didn't go out/.test(x.subject)).map((x) => [x.to, x.subject]), [["admin@example.com", "Waiting list: Jan's welcome to down@example.com didn't go out"]]);
  assert.equal(to("down@example.com", m).length, 0, "not tried again");
});

await test("a welcome that failed once goes out the next time, as it was; one whose try was cut off isn't lost; not once they have an AI or an invite", async () => {
  const add = async (email: string, url: string) => {
    const b = new Browser();
    await b.post("/waitlist", { lang: "en", op_hp: "", url });
    await signIn(email, "google", "/waitlist/thanks", b);
    await b.get("/waitlist/thanks");
    return b;
  };
  const b = await add("retry@example.com", "retry.example");
  resendDown = true;
  await waitlistTick(env, later(SETTLE_MS + 1000));
  resendDown = false;
  await b.post("/waitlist/links", { remove: "https://retry.example/" });
  run(`UPDATE plan_mail_code SET lang = 'nl' WHERE user_id = ?`, idOf("retry@example.com"));
  // Cut off between the claim and the mail
  await add("cut@example.com", "cut.example");
  run(`UPDATE waitlist_contact SET welcome_claim_at = ?, welcome_tries = 1, welcome_link = 'https://cut.example/' WHERE user_id = ?`, new Date(later(SETTLE_MS)).toISOString(), idOf("cut@example.com"));
  await add("soon@example.com", "soon.example");
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g-soon', ?, NULL, 'full', 'cl', 'Claude', ?)`, idOf("soon@example.com"), new Date().toISOString());
  await add("asked@example.com", "asked.example");
  run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_asked', 'h-asked', 'c-inv', 'asked@example.com', 'member', 'u-inviter', ?, ?)`, new Date().toISOString(), Date.now() + 86400_000);
  const m = mails.length, n = welcomesToday();
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 5 * MIN))).welcomes, 0);
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 32 * MIN))).welcomes, 2);
  assert.match(to("retry@example.com", m)[0].text, /left retry\.example, thanks!/, "the same mail as the first try: its key counts for one");
  assert.match(to("cut@example.com", m)[0].text, /left cut\.example, thanks!/);
  assert.equal(welcomesToday(), n + 2);
  assert.equal(to("soon@example.com", m).length + to("asked@example.com", m).length, 0);
  assert.equal((await waitlistTick(env, later(SETTLE_MS + 900 * MIN))).welcomes, 0, "once");
});

await test("the day's cap reached: nobody's try is used up; two crons at once send one", async () => {
  const { b } = await signIn("capped@example.com", "google");
  await b.get("/waitlist/thanks");
  const day = new Date().toISOString().slice(0, 10);
  const was = welcomesToday();
  run(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'waitlist_welcome_email', 300) ON CONFLICT(day, kind) DO UPDATE SET n = 300`, day);
  await waitlistTick(env, later(SETTLE_MS + 1000));
  assert.deepEqual([contact("capped@example.com").welcome_tries, contact("capped@example.com").welcome_at], [0, null]);
  run(`UPDATE daily_cap SET n = ? WHERE kind = 'waitlist_welcome_email'`, was);
  const m = mails.length;
  await Promise.all([waitlistTick(env, later(SETTLE_MS + 1000)), waitlistTick(env, later(SETTLE_MS + 1000))]);
  assert.equal(to("capped@example.com", m).length, 1);
  assert.equal(welcomesToday(), was + 1);
});

// ---------- The links ----------

await test("the links on the page: the field first without one, else the list with a remove on each; several pasted at once, each once; what isn't an address stays in the field; in order", async () => {
  const { b } = await signIn("lots@example.com", "google");
  const none = plain(await (await b.get("/waitlist/thanks")).text());
  assert.ok(none.indexOf(en.landing.linksFirst) > 0 && none.indexOf(en.landing.linksFirst) < none.indexOf(en.landing.thanks), "the field before the rest");
  const res = await b.post("/waitlist/links", { links: "a.example, www.b.example;c.example/x/\r\nhttp://d.example https://www.A.example/ instagram.com/lots" });
  assert.equal(at(res), "/waitlist/thanks");
  assert.deepEqual(linksOf("lots@example.com"), ["https://a.example/", "https://www.b.example/", "https://c.example/x/", "https://d.example/", "https://instagram.com/lots"]);
  for (const again of ["http://a.example", "www.a.example/", "https://b.example", "c.example/x"]) await b.post("/waitlist/links", { links: again });
  assert.equal(linksOf("lots@example.com").length, 5, "with or without www, https or a last slash: one");
  const page = plain(await (await b.get("/waitlist/thanks")).text());
  assert.ok(page.includes('<a href="https://www.b.example/" target="_blank" rel="noopener nofollow ugc">b.example</a><button type="submit" name="remove" value="https://www.b.example/" aria-label="Remove b.example">×</button>'));
  assert.ok(page.includes(en.landing.linksAsk) && !page.includes(en.landing.linksFirst));
  // Some good, some not
  const mixed = await b.post("/waitlist/links", { links: "e.example nonsense javascript:alert(1)" });
  assert.equal(mixed.status, 400);
  const html = plain(await mixed.text());
  assert.ok(html.includes(en.landing.badUrl) && html.includes(">nonsense javascript:alert(1)</textarea>") && html.includes(">e.example</a>"));
  // Empty, removed, another site's form, signed out, someone already in
  assert.equal((await b.post("/waitlist/links", { links: "  " })).status, 400);
  assert.equal(at(await b.post("/waitlist/links", { remove: "https://a.example/" })), "/waitlist/thanks");
  assert.equal(at(await b.post("/waitlist/links", { remove: "https://never.example/" })), "/waitlist/thanks");
  assert.deepEqual(linksOf("lots@example.com"), ["https://www.b.example/", "https://c.example/x/", "https://d.example/", "https://instagram.com/lots", "https://e.example/"]);
  assert.equal((await b.post("/waitlist/links", { links: "z.example" }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(at(await new Browser().post("/waitlist/links", { links: "z.example" })), "/sign-in?next=%2Fwaitlist%2Fcall");
  assert.equal(at(await (await signIn("ai@example.com", "google")).b.post("/waitlist/links", { links: "z.example" })), "/dashboard");
  assert.deepEqual(linksOf("ai@example.com"), []);
});

await test("an address that names our other site stays what they typed, on the page and for its remove (firmkit.ai, openpolsia.com)", async () => {
  const { b } = await signIn("names@example.com", "google");
  const typed = ["https://openpolsia.com/", "https://rose.openpolsia.app/", "https://github.com/me/OpenPolsia"];
  await b.post("/waitlist/links", { links: typed.join(" ") });
  // (the dashboard shows the interview now, not the links: first-run.ts)
  for (const path of ["/waitlist/thanks"]) {
    const html = plain(await (await b.get(path)).text());
    for (const l of typed) assert.ok(html.includes(`<a href="${l}"`) && html.includes(`name="remove" value="${l}"`), `${path} ${l}`);
  }
  const html = await (await b.get("/waitlist/thanks")).text();
  assert.match(html, /<title>[^<]* · Firmkit<\/title>/);
  for (const l of [...html.matchAll(/name="remove" value="([^"]*)"/g)].map((x) => x[1])) await b.post("/waitlist/links", { remove: l });
  assert.deepEqual(linksOf("names@example.com"), []);
});

await test(`at most ${LINKS_MAX} links of 300 characters: past it they hear so, and the field is gone; a removed one makes room`, async () => {
  const { b } = await signIn("many@example.com", "google");
  const all = Array.from({ length: LINKS_MAX + 3 }, (_, i) => `n${i}.example`);
  const res = await b.post("/waitlist/links", { links: all.join("\n") });
  assert.equal(res.status, 400);
  const html = plain(await res.text());
  assert.ok(html.includes(`At most ${LINKS_MAX}.`) && !html.includes("<textarea"));
  assert.equal(linksOf("many@example.com").length, LINKS_MAX);
  await b.post("/waitlist/links", { remove: "https://n0.example/" });
  assert.equal(at(await b.post("/waitlist/links", { links: "room.example" })), "/waitlist/thanks");
  assert.equal(linksOf("many@example.com").at(-1), "https://room.example/");
  assert.equal((await b.post("/waitlist/links", { remove: "https://n1.example/" })).status, 303);
  assert.equal((await b.post("/waitlist/links", { links: "long.example/" + "x".repeat(300) })).status, 400);
  // /account saves as many (the founder intro's own limit)
  const save = await b.req("/api/account/intro", { method: "POST", body: JSON.stringify({ intro: "Me.", links: linksOf("many@example.com") }), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" } });
  assert.equal(save.status, 200);
  assert.equal(linksOf("many@example.com").length, LINKS_MAX - 1);
});

await test("two tabs at once lose nothing of each other; an intro's own text stays", async () => {
  const { b } = await signIn("tabs@example.com", "google");
  await b.post("/waitlist/links", { links: "one.example" });
  run(`UPDATE founder_intro SET intro = 'I bake.' WHERE user_id = ?`, idOf("tabs@example.com"));
  between = { sql: /^INSERT INTO founder_intro/, run: () => void run(`UPDATE founder_intro SET links = '["https://one.example/","https://two.example/"]' WHERE user_id = ?`, idOf("tabs@example.com")) };
  await b.post("/waitlist/links", { links: "three.example" });
  assert.deepEqual(linksOf("tabs@example.com"), ["https://one.example/", "https://two.example/", "https://three.example/"]);
  assert.equal(q(`SELECT intro FROM founder_intro WHERE user_id = ?`, idOf("tabs@example.com"))[0].intro, "I bake.");
});

await test("the home page's field again adds behind the ones there are; an address someone else put in an emailed link or a code only fills an empty list", async () => {
  const { b } = await signIn("home@example.com", "google");
  await b.post("/waitlist/links", { links: "mine.example" });
  await b.post("/waitlist", { lang: "en", op_hp: "", url: "also-mine.example" });
  await b.get("/waitlist/thanks");
  assert.deepEqual(linksOf("home@example.com"), ["https://mine.example/", "https://also-mine.example/"]);
  // Asked for by someone else, with their address
  oldUser("u-mail", "mail@example.com");
  run(`INSERT INTO founder_intro (user_id, links) VALUES ('u-mail', '["https://kept.example/"]')`);
  const other = new Browser();
  await other.post("/waitlist", { lang: "en", op_hp: "", url: "spam.example" });
  await signIn("mail@example.com", "email elsewhere", "/waitlist/thanks", other);
  assert.deepEqual(linksOf("mail@example.com"), ["https://kept.example/"]);
  // From an app's browser by a code anyone can make (start-flow.ts)
  b.jar.set("__Host-op_waitlist", encodeURIComponent("~https://spam.example/"));
  await b.get("/waitlist/thanks");
  assert.equal(linksOf("home@example.com").length, 2);
  assert.ok(!b.jar.has("__Host-op_waitlist"));
});

// ---------- The way in (signup-source.ts entry, sign-in.ts entryOf) ----------

const entryOfEmail = (email: string) => q(`SELECT s.entry FROM signup_source s JOIN "user" u ON u.id = s.user_id WHERE u.email = ?`, email)[0]?.entry ?? null;
const opSrc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

await test("the way in: the home page's field with a link; GO with nothing typed goes nowhere (no account that way)", async () => {
  const b = new Browser();
  await b.post("/waitlist", { lang: "en", op_hp: "", url: "https://home-way.example", to: "interview" });
  assert.equal((await signIn("way-home@example.com", "google", "/start/interview", b)).to, "/start/interview");
  assert.equal(entryOfEmail("way-home@example.com"), "home-field-link");
  // Empty GO: refused, no link kept, so no way in from it; signing in after
  // that to the interview is only "interview"
  const e = new Browser();
  const empty = await e.post("/waitlist", { lang: "en", op_hp: "", url: "", to: "interview" }, { accept: "application/json" });
  assert.equal(empty.status, 400);
  assert.ok(![...e.jar.keys()].some((k) => k.includes("op_waitlist")), "nothing kept");
  await signIn("way-empty@example.com", "google", "/start/interview", e);
  assert.equal(entryOfEmail("way-empty@example.com"), "interview");
});

await test("the way in: the nav's Sign in (the home page's window, the pricing page's link to /sign-in?way=nav-signin), and /sign-in reached by itself", async () => {
  // The window: its script fills the field (join.ts)
  await signIn("way-nav@example.com", "google", "/dashboard", new Browser(), { way: "nav-signin" });
  assert.equal(entryOfEmail("way-nav@example.com"), "nav-signin");
  // The pricing page's link: the sign-in page carries it in its form
  assert.ok(readFileSync(join(ROOT, "public/pricing.html"), "utf8").includes('<a href="/sign-in?way=nav-signin">Sign in</a>'));
  const page = await (await new Browser().get("/sign-in?way=nav-signin")).text();
  assert.ok(page.includes('<input type="hidden" name="way" value="nav-signin">'));
  assert.ok(!(await (await new Browser().get("/sign-in?way=%3Cb%3E")).text()).includes('name="way"'), "a word that isn't one: not carried");
  await signIn("way-page@example.com", "microsoft");
  assert.equal(entryOfEmail("way-page@example.com"), "signin-page");
  // Its emailed link, opened in the same browser and in another one
  await signIn("way-nav-mail@example.com", "email", "/dashboard", new Browser(), { way: "nav-signin" });
  assert.equal(entryOfEmail("way-nav-mail@example.com"), "nav-signin");
  await signIn("way-elsewhere@example.com", "email elsewhere", "/dashboard", new Browser(), { way: "nav-signin" });
  assert.equal(entryOfEmail("way-elsewhere@example.com"), "email-link-other-browser");
  // ... a row with only that: no source known
  const r = await signupSources(DB, 1);
  assert.ok(r.byEntry?.some((x) => x.entry === "email-link-other-browser"));
});

await test("the way in: a door page's form (its page in the word), and the door without the script", async () => {
  const b = new Browser();
  await b.post("/waitlist", { lang: "en", op_hp: "", url: "door-way.example" });
  await signIn("way-door@example.com", "google", "/waitlist/thanks", b, { way: "door-smb" });
  assert.equal(entryOfEmail("way-door@example.com"), "door-smb");
  const m = mails.length;
  await b.get("/waitlist/thanks");
  await waitlistTick(env, later(SETTLE_MS + 1000));
  assert.match(to("admin@example.com", m).find((x) => x.text.includes("(way-door@example.com)"))!.text, /\nWay in: door-smb\n/, "in the admins' note");
  assert.equal((await waitlistForAdmin(DB)).find((r) => r.email === "way-door@example.com")!.entry, "door-smb", "in the admins' list");
  const plainDoor = new Browser();
  await plainDoor.post("/waitlist", { lang: "en", op_hp: "", url: "door-plain.example" });
  await signIn("way-door-plain@example.com", "google", "/waitlist/thanks", plainDoor, { way: "door-<b>" });
  assert.equal(entryOfEmail("way-door-plain@example.com"), "door");
});

await test("the way in: an AI app's consent (by its name), an invite, a takeover, a page of their own; an old account gets none", async () => {
  const ai = new Browser();
  ai.jar.set("op_src", opSrc({ p: "/oauth/authorize", h: "firmkit.ai", c: "Claude Desktop", ch: "claude.ai", t: new Date().toISOString() }));
  await signIn("way-ai@example.com", "google", "/oauth/authorize?client_id=c&state=s", ai);
  assert.equal(entryOfEmail("way-ai@example.com"), "ai-consent:claude-desktop");
  const land = q(`SELECT s.landing_path, s.mcp_client FROM signup_source s JOIN "user" u ON u.id = s.user_id WHERE u.email = 'way-ai@example.com'`)[0];
  assert.deepEqual({ ...land }, { landing_path: "/oauth/authorize", mcp_client: "Claude Desktop" }, "the first visit stays as it was");
  await signIn("way-invite@example.com", "google", "/invite/opiv_" + "c".repeat(43));
  await signIn("way-takeover@example.com", "microsoft", "/transfer/opxf_" + "d".repeat(43));
  await signIn("way-pay@example.com", "google", "/pay/c1");
  assert.deepEqual(["way-invite", "way-takeover", "way-pay"].map((e) => entryOfEmail(e + "@example.com")), ["invite", "takeover", "page-pay"]);
  oldUser("u-way-old", "way-old@example.com");
  await signIn("way-old@example.com", "email", "/dashboard", new Browser(), { way: "nav-signin" });
  await signIn("way-old@example.com", "email elsewhere");
  assert.equal(q(`SELECT COUNT(*) AS n FROM signup_source WHERE user_id = 'u-way-old'`)[0].n, 0, "untouched");
  // A second account's sign-in later doesn't change the first one's
  await signIn("way-nav@example.com", "google", "/invite/opiv_" + "c".repeat(43));
  assert.equal(entryOfEmail("way-nav@example.com"), "nav-signin");
});

await test("the way in (unit) and the admins' 7-day count", async () => {
  assert.equal(entryOf("/start"), "start");
  assert.equal(entryOf("/start/ai"), "start");
  assert.equal(entryOf("/start/interview", { givenLink: true, way: "nav-signin" }), "home-field-link");
  assert.equal(entryOf("/dashboard", { fromField: true }), "home-field-email");
  assert.equal(entryOf("/oauth/authorize?x=1"), "ai-consent");
  assert.equal(entryOf("/oauth/authorize", { client: "ChatGPT (web)" }), "ai-consent:chatgpt-web");
  assert.equal(entryOf("/dashboard/c1/domain"), "page-dashboard");
  assert.equal(entryOf("/dashboard", { way: "door-x".repeat(20) }), "signin-page", "too long: not a word");
  const counts = (await entryCounts(DB, 7))!;
  assert.ok(counts.find((c) => c.entry === "nav-signin")!.signups >= 1 && counts.some((c) => c.entry === "unknown"), "old accounts: unknown");
  // Only entryOf's words, whatever a cookie says
  for (const ok of ["home-field-link", "nav-signin", "signin-page", "door", "door-smb", "interview", "start", "in-app", "ai-consent", "ai-consent:claude.ai", "invite", "takeover", "page-pay", "email-link-other-browser", "door-smb+asked-after-signin"]) assert.ok(ENTRY.test(ok), ok);
  for (const bad of ["made-up", "home-field-x", "nav-signin-2", "ai-consent:", "page-", "unknown", "invite+asked", "start+asked-after-signin+asked-after-signin"]) assert.ok(!ENTRY.test(bad), bad);
  assert.equal(readFirstTouch(firstTouchHeader({ p: "/", w: "made-up" } as any))!.w, undefined);
  assert.equal(readFirstTouch(firstTouchHeader({ p: "/", w: "door-smb" }))!.w, "door-smb");
  // The field, as meant: no dot at the end, no zero-width characters, a full-width ＠
  assert.equal(waitlistUrl("example.com."), "https://example.com/");
  assert.equal(waitlistUrl("\u200Bexample.com\uFEFF"), "https://example.com/");
  assert.equal(waitlistUrl("\uFF20rose.bakery"), "https://instagram.com/rose.bakery");
});

// ---------- Their website or social before the interview (first-run.ts askLink) ----------

await test("a new account without a link (the nav's Sign in): the home page's field first, in every language; empty or an email address refused; its buttons wait; the link saved, then the interview, and the way in says so", async () => {
  const { to, b } = await signIn("ask-nav@example.com", "google", "/dashboard", new Browser(), { way: "nav-signin" });
  assert.equal(to, "/start/interview");
  for (const lang of LANG_CODES) {
    const html = plain(await (await b.req("/start/interview", { headers: { "accept-language": lang } })).text());
    const s = LANGS[lang].landing;
    assert.ok(html.includes('<form class="join" method="post" action="/start/interview" novalidate>') && html.includes(`<label for="w-url">${plain(s.url)}</label>`) && html.includes(`placeholder="instagram.com/${s.phName}"`), lang);
    assert.ok(!html.includes(plain(fill(LANGS[lang].interview.title, { brand: "Firmkit" }))) && !html.includes("/start/interview/go/") && !html.includes('class="snote"'), lang + ": one field, nothing else");
    // Small, under it: who, and a way out
    const i = LANGS[lang].interview;
    assert.ok(html.includes(`<form class="out" method="post" action="/sign-out"><input type="hidden" name="then" value="sign-in">ask-nav@example.com · ${plain(i.notYou)} <button type="submit">${plain(i.signOut)}</button></form>`), lang + ": not you");
  }
  // Sign out: on to the sign-in page (another account)
  const gone = new Browser();
  gone.jar = new Map(b.jar);
  assert.match(at(await gone.post("/sign-out", { then: "sign-in" }))!, /^\/sign-in/);
  assert.equal(at(await gone.get("/start/interview")), "/sign-in?next=%2Fstart%2Finterview", "signed out");
  assert.equal(at(await b.get("/start/interview/go/claude")), "/start/interview", "the AI's button waits");
  assert.equal(at(await b.get("/dashboard")) ?? "/dashboard", "/dashboard");
  const empty = await giveLink(b, "  ");
  assert.equal(empty.status, 400);
  assert.ok(plain(await empty.text()).includes(en.landing.badUrl));
  const mail = await giveLink(b, "me@example.com");
  assert.equal(mail.status, 400);
  assert.ok(plain(await mail.text()).includes(en.landing.isEmail));
  // A full-width ＠ is an @: an email address all the same
  assert.ok(plain(await (await giveLink(b, "me\uFF20example.com")).text()).includes(en.landing.isEmail));
  assert.deepEqual(linksOf("ask-nav@example.com"), [], "nothing kept");
  assert.ok(!plain(await (await b.get("/start/interview")).text()).includes(DASH), "still the field");
  // Signed in: the honeypot (autofill) doesn't send them round; a pasted zero-width space and a full-width ＠ are what they meant
  assert.equal(at(await b.post("/start/interview", { lang: "en", was: "", op_hp: "filled by autofill", url: "\u200B\uFF20ask.nav" })), "/start/interview");
  assert.deepEqual(linksOf("ask-nav@example.com"), ["https://instagram.com/ask.nav"]);
  assert.ok(plain(await (await b.get("/start/interview")).text()).includes(DASH), "then the interview");
  assert.equal(entryOfEmail("ask-nav@example.com"), "nav-signin+asked-after-signin");
  // Another link later: the way in stays
  await giveLink(b, "ask-nav.example");
  assert.equal(entryOfEmail("ask-nav@example.com"), "nav-signin+asked-after-signin");
  assert.ok((await entryCounts(DB, 7))!.some((c) => c.entry === "nav-signin+asked-after-signin"));
  // The emailed link opened in another browser: asked there too
  const other = await signIn("ask-mail@example.com", "email elsewhere");
  assert.ok(!plain(await (await other.b.get("/start/interview")).text()).includes(DASH));
  await giveLink(other.b, "ask-mail.example");
  assert.equal(entryOfEmail("ask-mail@example.com"), "email-link-other-browser+asked-after-signin");
});

await test("never asked: the home page's link carried by its cookie, an old account, who has an AI connected; an AI app's consent, an invite and a takeover go where they went", async () => {
  const home = new Browser();
  await home.post("/waitlist", { lang: "en", op_hp: "", url: "ask-home.example", to: "interview" });
  await signIn("ask-home@example.com", "google", "/start/interview", home);
  assert.ok(plain(await (await home.get("/start/interview")).text()).includes(DASH), "the field was on the home page");
  assert.equal(entryOfEmail("ask-home@example.com"), "home-field-link");
  oldUser("u-ask-old", "ask-old@example.com");
  const old = await signIn("ask-old@example.com", "email");
  assert.ok(plain(await (await old.b.get("/start/interview")).text()).includes(DASH), "an account from before");
  const ai = await signIn("ask-ai@example.com", "google");
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g-ask', ?, NULL, 'full', 'cl', 'Claude', ?)`, idOf("ask-ai@example.com"), new Date().toISOString());
  assert.ok(plain(await (await ai.b.get("/start/interview")).text()).includes(DASH), "an AI connected: it onboards them");
  assert.ok((await ai.b.get("/start/interview/go/claude")).headers.get("location")!.startsWith("https://claude.ai/"));
  for (const next of ["/oauth/authorize?client_id=c&state=s", "/invite/opiv_" + "e".repeat(43), "/transfer/opxf_" + "f".repeat(43), "/pay/c1", "/dashboard/c1/domain"]) {
    const email = `ask-own-${next.split("/")[1]}-${next.length}@example.com`;
    assert.equal((await signIn(email, "google", next)).to, next, next);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM signup_source WHERE entry LIKE '%asked%' AND user_id IN (SELECT id FROM "user" WHERE email LIKE 'ask-own-%' OR email IN ('ask-home@example.com', 'ask-ai@example.com'))`)[0].n, 0);
});

await test("parsing and the block (unit): separators, a comma inside an address, one key per address, escaped in every language", () => {
  assert.deepEqual(parseLinks("a.example,b.example;c.example , https://d.example,\n"), { links: ["https://a.example/", "https://b.example/", "https://c.example/", "https://d.example/"], bad: [] });
  assert.deepEqual(parseLinks("https://maps.google.com/@52.37,4.89,15z").links, ["https://maps.google.com/@52.37,4.89,15z"]);
  assert.deepEqual(parseLinks("x.com/a x.com/A").links.length, 2, "paths keep their case");
  assert.equal(linkKey("https://www.x.example/a/"), linkKey("https://x.example/a"));
  assert.notEqual(linkKey("https://x.example/?a=1"), linkKey("https://x.example/?a=2"));
  for (const lang of LANG_CODES) {
    const s = LANGS[lang].landing;
    const html = waitlistBlock(lang, { links: [`https://x.example/?a="><script>`], error: "link", value: "</textarea><script>alert(1)</script>" });
    assert.ok(!html.includes("<script") && !/\{\w+\}/.test(html), lang);
    assert.ok(plain(waitlistBlock(lang)).includes(s.linksFirst) && s.linksRemove.includes("{link}") && s.linksMany.includes("{max}"), lang);
    // Works without a script: plain forms
    assert.ok(html.includes(`<form method="post" action="/waitlist/links"><input type="hidden" name="lang" value="${lang}">`), lang);
  }
  assert.ok(janWelcome(BRANDS.firmkit, null, "https://x.example/").text.includes("or leave your number here https://firmkit.ai/waitlist/call and I'll ring you."), "with a link: the approved text");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
