// Checks for team accounts in social posting (src/capabilities/social/
// social-team.ts, migration 0060, the account channels of cards.ts):
// node scripts/check.mjs social (also part of mcp). The real worker with D1
// on Node's SQLite, the company tools on a fake company (app-fakes.ts), the
// networks and Resend mocked at fetch.
// - The migration keeps the old rows (the founder's, each with a key) and
//   lets a network have several accounts.
// - Two accounts on one network: the founder's own (a bare network on a
//   card) and another one added (connectSocial add), each its own key;
//   connecting again without add replaces the founder's own in place.
// - The invite: the page says what the company may do before the
//   colleague signs in; the connect link, the sign-in state and the
//   callback are bound to the colleague's browser (a cookie); each network
//   once; expiry; another company's invite stores at that company; a
//   revoked connection's invite is refused; an account connected by
//   someone else already is refused (its tokens revoked).
// - A post card for a colleague's account emails them a signed approval
//   link: it shows the post, approves only their accounts on that card
//   (the rest waits for the founder), refuses other cards, expired or
//   tampered links; reject takes their account off the card.
// - The founder approves a colleague-account card with decideCard.
// - A scheduled post with mixed accounts freezes each account and posts
//   from each at its time.
// - Disconnecting one account leaves the other; the revoke rules per
//   account (X, Mastodon's client ids, YouTube's shared grant, Pinterest
//   none); the colleague's own leave link; a deleted company's accounts
//   and invites go; the daily limits per account and per company.
import { X_CHARGED } from "../src/capabilities/social/x-price";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { whose } from "../src/capabilities/social/personal";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { founderCard, type FounderCardDeps } from "../src/platform/founder-cards";
import { appDataInDo, runAppTool } from "../src/mcp/mcp-apps";
import { postDueScheduled } from "../src/platform/cards";
import { forgetSocialAccounts, saveAccount as storeAccount, socialPublisher } from "../src/capabilities/social/social";
import { claimInviteNetwork, colleagueCards, colleagueDecide, colleaguePost, personHash, releaseInviteNetwork, signLink, APPROVE_PATH } from "../src/capabilities/social/social-team";
import { seal } from "../src/platform/secrets";

// What X costs is x-costs-test's; here it stays free, whatever today is
X_CHARGED.from = "2999-01-01T00:00:00Z";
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

// ---------- D1 on Node's SQLite ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  });
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (q: string) => db.exec(q) } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
const migrate = (m: string) => main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
migrate("0001_auth");
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, brand TEXT);`);
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon"]) migrate(m);
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
for (const [id, email] of [["u1", "founder@example.com"], ["u2", "other@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, now, now);
}
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?)`).run(now);
// The founder's posting rule (post-rule.ts): the agent's decideCard approve posts here, as the founder's own
// approval would (TikTok and a colleague's own account aside: their confirm link, founderApproves)
main.exec(readFileSync(join(ROOT, "migrations/0045_stripe_approval_link.sql"), "utf8"));
/** An account stored without its sign-in page: the founder's own were connected by u1 (post-rule.ts ruleChannels) */
const saveAccount: typeof storeAccount = (e, c, n, a) => storeAccount(e, c, n, { ...(a.owner ? {} : { connectedBy: "u1" }), ...a });
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u2', 'Beta', 'beta', 'describe', ?)`).run(now);
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl1', 'Claude', ?)`).run(now);
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g2', 'u2', 'c2', 'full', 'cl2', 'Claude', ?)`).run(now);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

// ---------- The migration: the old rows stay, as the founder's ----------

const oldToken = await seal(SECRET, "c1", "social:x:token", "xat-founder");
const oldRefresh = await seal(SECRET, "c1", "social:x:refresh", "xrt-founder");
main
  .prepare(`INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, refresh_enc, expires_at, grant_id, connected_at, updated_at) VALUES ('c1', 'x', '111', 'acme_co', 'Acme', ?, ?, ?, 'g1', ?, ?)`)
  .run(oldToken, oldRefresh, Date.now() + 3600_000, now, now);
main.prepare(`INSERT INTO social_connect_link (token_hash, grant_id, company_id, network, created_at, expires_at) VALUES ('h-old', 'g1', 'c1', 'x', ?, ?)`).run(now, Date.now() + 60_000);
migrate("0060_social_team");
migrate("0072_members");
main.exec(`ALTER TABLE company_member ADD COLUMN socials_wait_at TEXT`); // (0221_auto_join_socials)
migrate("0184_personal_socials");
// The posting rule (post-rule.ts) after it, as in production; the old account was the founder's own sign-in
main.exec(readFileSync(join(ROOT, "migrations/0160_post_rule.sql"), "utf8"));
main.prepare(`INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES ('c1', '[]', 'u1', ?)`).run(now);
main.prepare(`UPDATE social_account SET connected_by = 'u1' WHERE account_id = '111'`).run();

await test("migration 0060: the old rows stay (the founder's, a key each), a network may have several accounts, the same account once", async () => {
  const rows = q("SELECT * FROM social_account");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account_id, "111");
  assert.equal(rows[0].token_enc, oldToken, "the sealed tokens copied as they were");
  assert.equal(rows[0].owner_kind, "founder");
  assert.match(rows[0].account_key, /^[a-f0-9]{10}$/);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_connect_link")[0].n, 1, "links kept");
  // The old table is kept (renamed), as it was
  const v1 = q("SELECT * FROM social_account_v1");
  assert.equal(v1.length, 1);
  assert.equal(v1[0].token_enc, oldToken);
  const ins = (id: string) => main.prepare(`INSERT INTO social_account (company_id, network, account_id, token_enc, connected_at, updated_at) VALUES ('c9', 'x', ?, 't', ?, ?)`).run(id, now, now);
  ins("1");
  ins("2");
  assert.throws(() => ins("2"), /UNIQUE|PRIMARY/);
  main.prepare("DELETE FROM social_account WHERE company_id = 'c9'").run();
});

await test("migration 0135: the old copy dropped, the new table as it was", async () => {
  const before = q("SELECT COUNT(*) AS n FROM social_account")[0].n;
  migrate("0135_drop_v1_tables");
  assert.equal(q("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('social_account_v1', 'social_account_owner')")[0].n, 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account")[0].n, before);
});

// ---------- The company, its DO's side, the worker ----------

const co = fakeCompany({ companyId: "c1" });
co.sql.exec("CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT, run_id TEXT)");
co.sql.exec("CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT)");
const notes: string[] = [];
const site = { slug: "acme", sitesDomain: "openpolsia.app" };
const publisher = () => socialPublisher(env, async () => "c1");
const doStub = (id: string) =>
  id === "c1"
    ? {
        mcpAccountNote: async (what: string) => void notes.push(what),
        socialColleaguePost: async (_c: unknown, cardId: string, channels: string[]) => colleaguePost(co.sql, site, cardId, channels),
        socialColleagueCards: async (_c: unknown, channels: string[]) => colleagueCards(co.sql, channels),
        socialColleagueDecide: async (_c: unknown, cardId: string, channels: string[], action: "approve" | "reject", who: string, seen?: string) =>
          colleagueDecide(co.sql, site, cardId, channels, action, who, { publisher: publisher(), site: async () => site }, seen)
      }
    : { mcpAccountNote: async () => {}, socialColleaguePost: async () => null, socialColleagueDecide: async () => ({ error: "none" }) };
const env: any = {
  DB,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test",
  LINKEDIN_CLIENT_ID: "li-client",
  LINKEDIN_CLIENT_SECRET: "li-secret",
  X_CLIENT_ID: "x-client",
  X_CLIENT_SECRET: "x-secret",
  YOUTUBE_CLIENT_ID: "yt-client",
  YOUTUBE_CLIENT_SECRET: "yt-secret",
  PINTEREST_CLIENT_ID: "pin-client",
  PINTEREST_CLIENT_SECRET: "pin-secret",
  TIKTOK_CLIENT_KEY: "tt-client",
  TIKTOK_CLIENT_SECRET: "tt-secret",
  COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => doStub(id) }
};
const deps = () => ({ sql: co.sql, db: DB, env, apps: co.apps, companyId: "c1", companySlug: "acme", companyName: "Acme", paid: true, mailDryRun: false });
const caller: McpCaller = { userId: "u1", grantId: "g1", client: "Claude", origin: ORIGIN };
async function tool(name: string, args: Record<string, unknown> = {}, who: McpCaller = caller, d = deps()) {
  // The company's own account, as these are about (a person's own: personal-socials-test.ts): its link asks nothing
  if (name === "connectSocial" && args.personal === undefined && args.inbox === undefined && whose(String(args.network)) === "either") args = { ...args, personal: false };
  const r: any = await mcpRunTool(mcpContext(d, who), name, args);
  const text = r.content[0].text as string;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { isError: r.isError as boolean, text, json };
}
const founderDeps = (): FounderCardDeps => ({
  sender: { sql: co.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme", mailDryRun: true, db: DB, companyId: "c1" } as any,
  site: async () => site,
  actions: () => ({}),
  publisher: publisher()
});
const company = { id: "c1", slug: "acme", name: "Acme", active: 1, role: "owner" as const };
const stub: any = {
  mcpAppData: async (_c: unknown, what: "cards" | "overview") => appDataInDo({ sql: co.sql, apps: co.apps, slug: "acme", site }, what),
  mcpFounderCard: (_c: unknown, id: string, op: "decide" | "edit", input: any) => founderCard(founderDeps(), id, op, input),
  mcpAccountNote: async (what: string) => void notes.push(what)
};
const pending: Promise<unknown>[] = [];
async function app(name: string, a: Record<string, unknown> = {}) {
  const r: any = await runAppTool({ env, waitUntil: (p) => pending.push(p), userId: "u1", grantId: "g1", origin: ORIGIN, company, stub }, name, a);
  await Promise.all(pending.splice(0));
  return { isError: r.isError as boolean, text: r.content[0].text as string, data: r.structuredContent as any };
}

/** The founder's own yes to a post the posting rule never covers (TikTok, a
 *  colleague's own account): the agent's decideCard saves its changes and
 *  only gets the post's confirm link; the founder's click there runs the
 *  founder's path (company-do.ts mcpLinkCardDecision: founderCard). */
async function founderApproves(a: Record<string, unknown>) {
  const asked = await app("decideCard", { ...a, decision: "approve" });
  if (asked.isError) return asked;
  assert.match(asked.text, /^Not posted: /, "the agent's approval is only a confirm link");
  assert.match(String(asked.data.approvalUrl), /\/mcp\/approve\/opap_/);
  const out = await founderCard(founderDeps(), String(a.id), "decide", { action: "approve" });
  await Promise.all(pending.splice(0));
  return out.status === 200 && out.body.card
    ? { isError: false, text: `Result: ${out.body.card.result || ""}`, data: { card: out.body.card } as any }
    : { isError: true, text: JSON.stringify({ error: out.body.error }), data: {} as any };
}
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
const formPost = (body: string, cookie?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
  body
});
const card = (id: string) => [...co.sql.exec("SELECT * FROM card WHERE id = ?", id)][0] as any;
const payload = (id: string) => JSON.parse(card(id).payload);
const keyOf = (network: string, accountId: string) => q("SELECT account_key FROM social_account WHERE network = ? AND account_id = ?", network, accountId)[0]?.account_key as string;

// ---------- The networks and Resend, mocked ----------

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
const routes: Record<string, (s: Seen) => Response> = {};
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = new Request(input, init);
  const s: Seen = { url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body: req.method === "GET" ? "" : await req.text() };
  seen.push(s);
  const key = Object.keys(routes)
    .sort((a, b) => b.length - a.length)
    .find((k) => s.url.startsWith(k));
  if (!key) return new Response("not mocked: " + s.url, { status: 599 });
  return routes[key](s);
}) as typeof fetch;
const sent = (prefix: string) => seen.filter((s) => s.url.startsWith(prefix));
const form = (s: Seen) => Object.fromEntries(new URLSearchParams(s.body));

const mails: any[] = [];
routes["https://api.resend.com/emails"] = (s) => {
  mails.push(JSON.parse(s.body));
  return Response.json({ id: "re_" + mails.length });
};
let liSub = "";
routes["https://www.linkedin.com/oauth/v2/accessToken"] = () => Response.json({ access_token: `li-access-${liSub}`, expires_in: 5184000, scope: "openid,profile,w_member_social" });
routes["https://api.linkedin.com/v2/userinfo"] = () => Response.json({ sub: liSub, name: "Someone" });
routes["https://www.linkedin.com/oauth/v2/revoke"] = () => new Response(null, { status: 200 });
const liPosts: { author: string; text: string; auth: string }[] = [];
routes["https://api.linkedin.com/rest/posts"] = (s) => {
  const b = JSON.parse(s.body);
  liPosts.push({ author: b.author, text: b.commentary, auth: s.headers.authorization });
  return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:7000" + liPosts.length } });
};
const tweets: { text: string; auth: string }[] = [];
routes["https://api.x.com/2/tweets"] = (s) => {
  tweets.push({ text: JSON.parse(s.body).text, auth: s.headers.authorization });
  return Response.json({ data: { id: String(9000 + tweets.length) } }, { status: 201 });
};
let xMe = { id: "222", username: "acme_two" };
routes["https://api.x.com/2/oauth2/token"] = () => Response.json({ access_token: `xat-${xMe.id}`, refresh_token: `xrt-${xMe.id}`, expires_in: 7200, scope: "tweet.read tweet.write users.read offline.access" });
routes["https://api.x.com/2/users/me"] = () => Response.json({ data: xMe });
routes["https://api.x.com/2/oauth2/revoke"] = () => Response.json({ revoked: true });
routes["https://oauth2.googleapis.com/revoke"] = () => new Response("", { status: 200 });

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, now, now, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
const founder = await sessionCookie("u1");

/** The founder connects X through connectSocial's link (add: another account next to theirs) */
async function founderConnectsX(add: boolean) {
  const r = await tool("connectSocial", { network: "x", ...(add ? { add: true } : {}) });
  assert.equal(r.isError, false, r.text);
  const go = await call(r.json.url, { headers: { cookie: founder } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  // The company's own: who liked its posts can be read (x-engagement.ts)
  assert.match(new URL(go.headers.get("location")!).searchParams.get("scope")!, /(^| )like\.read( |$)/);
  const cb = await call(`${ORIGIN}/connect/x/callback?state=${st}&code=c`, { headers: { cookie: founder } });
  return { r, cb };
}

// ---------- Two accounts on one network (the founder's) ----------

await test("two X accounts: connectSocial add keeps the founder's own (the default) and adds another with its own key; without add the own one is replaced in place", async () => {
  const before = keyOf("x", "111");
  xMe = { id: "222", username: "acme_two" };
  const { r, cb } = await founderConnectsX(true);
  assert.equal(r.json.adds, true);
  assert.equal(r.json.replaces, false);
  assert.equal(cb.status, 200, await cb.clone().text());
  const rows = q("SELECT account_id, account_key, owner_kind FROM social_account WHERE company_id = 'c1' AND network = 'x' ORDER BY rowid");
  assert.deepEqual(
    rows.map((r) => r.account_id),
    ["111", "222"]
  );
  assert.equal(keyOf("x", "111"), before, "the first keeps its key");
  assert.notEqual(keyOf("x", "222"), before);
  assert.equal(sent("https://api.x.com/2/oauth2/revoke").length, 0, "nothing replaced: nothing revoked");
  const list = (await tool("listSocialAccounts")).json;
  const xs = list.accounts.filter((a: any) => a.network === "x");
  assert.deepEqual(
    xs.map((a: any) => [a.account, a.owner, !!a.default, a.handle]),
    [
      [`x:${before}`, "founder", true, "acme_co"],
      [`x:${keyOf("x", "222")}`, "founder", false, "acme_two"]
    ]
  );
  // Without add: the founder's own (the first) is replaced, in place (its key stays), the old token revoked
  xMe = { id: "333", username: "acme_three" };
  const again = await founderConnectsX(false);
  assert.equal(again.cb.status, 200);
  assert.equal(keyOf("x", "333"), before);
  assert.equal(keyOf("x", "111"), undefined);
  assert.deepEqual(sent("https://api.x.com/2/oauth2/revoke").map((s) => form(s).token).sort(), ["xat-founder", "xrt-founder"]);
});

await test("a bare network posts from the founder's own account; an account's id from that account; the same account named twice posts once", async () => {
  const second = `x:${keyOf("x", "222")}`;
  const own = `x:${keyOf("x", "333")}`;
  const id = (await tool("proposeCard", { kind: "post", title: "Two X", payload: { text: "Hello both", channels: ["x", second, own] } })).json.card.id;
  assert.deepEqual(payload(id).channels, ["x", second, own]);
  const r = await app("decideCard", { id, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    tweets.map((t) => t.auth),
    ["Bearer xat-333", "Bearer xat-222"],
    "the own account once (x and its id), the second once"
  );
  const p = payload(id);
  assert.deepEqual(Object.keys(p._posted).sort(), ["x", second].sort());
  assert.match(card(id).result, /Posted on X: https:\/\/x\.com\/acme_three\/status\/9001\nPosted on X \(@acme_two\): https:\/\/x\.com\/acme_two\/status\/9002/);
  const bad = await tool("proposeCard", { kind: "post", title: "Bad", payload: { text: "x", channels: ["x:nothex!"] } });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /neither a network nor an account/);
});

// ---------- The invite ----------

let inviteUrl = "";
await test("inviteSocial: a link for the colleague (MCP only, a name or an email), 7 days, the networks offered; the page says what the company may do before anyone signs in", async () => {
  assert.equal((await tool("inviteSocial", { email: "not an email" })).isError, true);
  assert.equal((await tool("inviteSocial", {})).isError, true);
  const r = await tool("inviteSocial", { name: "Anna <b>", email: "anna@example.com", networks: ["linkedin", "x"] });
  assert.equal(r.isError, false, r.text);
  inviteUrl = r.json.url;
  assert.match(inviteUrl, /^https:\/\/openpolsia\.com\/connect\/invite\/opsi_[A-Za-z0-9_-]{43}$/);
  assert.equal(r.json.name, "Anna b");
  assert.deepEqual(r.json.networks, ["linkedin", "x"]);
  // The invite goes to that email from us too: our words, the link with the code that proves the email
  assert.equal(r.json.emailed, true);
  const im = mails.at(-1);
  assert.deepEqual(im.to, ["anna@example.com"]);
  // A letter from the founder whose AI asked (their name is "u1" here), answers to them
  assert.equal(im.subject, "u1 (Acme) invites you to connect your social accounts");
  assert.equal(im.from, '"u1 via OpenPolsia" <noreply@openpolsia.com>');
  assert.equal(im.reply_to, "founder@example.com");
  assert.match(im.text, /^Hi Anna b,\n\nu1 \(founder@example\.com\), for Acme, invites you to connect your own social accounts/);
  assert.doesNotMatch(im.html, /<img|<table/, "a plain letter");
  assert.ok(im.text.includes(`Open it: ${inviteUrl}?v=`));
  assert.ok(!/connect\/approve\//.test(im.text), "no post in it");
  const row = q("SELECT * FROM social_invite")[0];
  assert.notEqual(row.id, inviteUrl.split("/").pop(), "only the token's hash is stored");
  assert.ok(Number(row.expires_at) - Date.now() > 6.9 * 86400_000);
  const page = await call(inviteUrl);
  assert.equal(page.status, 200);
  // The button's answer redirects on to the network: the browser checks form-action on that too
  assert.match(page.headers.get("content-security-policy") || "", /form-action 'self' https:;/);
  const html = await page.text();
  assert.match(html, /Acme invites you, Anna b, to connect your own social accounts/);
  assert.match(
    html,
    /The company owner and their AI can draft posts for this account\. A post goes out only after you or the company owner approve it; the owner's AI approves only on the owner's word, and can delete the posts it made\. You get an email to approve each one \(anna@example\.com, once you confirm it from the email we sent you\)\./
  );
  assert.ok(!html.includes("Posts waiting for you") && !html.includes('name="confirm"'), "without the email's code: no confirm, no posts");
  assert.ok(!/<script/i.test(html));
  assert.match(html, /name="network" value="linkedin"/);
  assert.ok(!html.includes('value="bluesky"'), "only the networks offered");
  assert.equal(page.headers.get("set-cookie"), null, "opening it sets nothing");
  assert.equal(q("SELECT COUNT(*) AS n FROM social_connect_link WHERE invite_id IS NOT NULL")[0].n, 0, "opening it makes no link");
  const listed = (await tool("listSocialAccounts")).json.invites[0];
  assert.equal(listed.networksLeft.join(","), "linkedin,x");
  assert.equal(listed.invite, r.json.invite);
  assert.equal(listed.emailConfirmed, false);
});

await test("inviteSocial: TikTok isn't offered; one email is one colleague; revoke withdraws an invite (its page and a sign-in started from it); the per-company identity", async () => {
  const tt = await tool("inviteSocial", { name: "Tia", networks: ["tiktok"] });
  assert.equal(tt.isError, true);
  assert.match(tt.text, /TikTok isn't offered to colleagues/);
  const all = await tool("inviteSocial", { name: "Zed" });
  assert.equal(all.isError, false, all.text);
  assert.ok(all.json.networks.includes("linkedin") && !all.json.networks.includes("tiktok"));
  const same = await tool("inviteSocial", { name: "Other", email: "ANNA@example.com" });
  assert.equal(same.isError, true);
  assert.match(same.text, /is Anna b's here already: one email is one colleague/);
  // A sign-in started from it, then the invite withdrawn
  const post = await call(all.json.url, formPost("network=x"));
  const cookie = (post.headers.get("set-cookie") || "").split(";")[0];
  const go = await call(ORIGIN + post.headers.get("location")!, { headers: { cookie } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  // An invited colleague's X is never read for likes: not asked
  assert.doesNotMatch(new URL(go.headers.get("location")!).searchParams.get("scope")!, /like\.read/);
  assert.match(new URL(go.headers.get("location")!).searchParams.get("scope")!, /^tweet\.read /);
  const rv = await tool("inviteSocial", { revoke: all.json.invite });
  assert.equal(rv.isError, false, rv.text);
  assert.equal((await tool("inviteSocial", { revoke: all.json.invite })).isError, true, "once");
  const page = await call(all.json.url);
  assert.equal(page.status, 410);
  assert.match(await page.text(), /This invite was withdrawn/);
  xMe = { id: "777", username: "zed" };
  const tok0 = sent("https://api.x.com/2/oauth2/token").length;
  const cb = await call(`${ORIGIN}/connect/x/callback?state=${st}&code=c`, { headers: { cookie } });
  assert.equal(cb.status, 410);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE account_id = '777'")[0].n, 0, "not stored");
  assert.equal(sent("https://api.x.com/2/oauth2/token").length, tok0, "no code exchanged");
  assert.ok(!(await tool("listSocialAccounts")).json.invites.some((i: any) => i.invite === all.json.invite));
  // Who a colleague is in a link: keyed per company
  assert.notEqual(await personHash(SECRET, "c1", "anna@example.com"), await personHash(SECRET, "c2", "anna@example.com"));
});

let anna = "";
let annaCookie = "";
await test("the colleague connects LinkedIn: a connect link bound to their browser (a cookie), straight to LinkedIn, the callback only in that browser; stored as theirs; each network once", async () => {
  const post = await call(inviteUrl, formPost("network=linkedin"));
  assert.equal(post.status, 303);
  const to = post.headers.get("location")!;
  assert.match(to, /^\/connect\/linkedin\/opsc_/);
  const setCookie = post.headers.get("set-cookie") || "";
  assert.match(setCookie, /^op_invite=[A-Za-z0-9_-]{43}; Path=\/connect\/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax$/);
  annaCookie = setCookie.split(";")[0];
  // Another browser (no cookie, or another one) can't use the link
  assert.equal((await call(ORIGIN + to)).status, 403);
  assert.equal((await call(ORIGIN + to, { headers: { cookie: "op_invite=" + "A".repeat(43) } })).status, 403);
  const go = await call(ORIGIN + to, { headers: { cookie: annaCookie } });
  assert.equal(go.status, 302);
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  assert.match(q("SELECT user_id FROM social_oauth_state")[0].user_id, /^inv:[a-f0-9]{64}$/);
  // The callback in another browser (or the founder's session) doesn't match the state
  liSub = "anna-li";
  assert.equal((await call(`${ORIGIN}/connect/linkedin/callback?state=${st}&code=c`, { headers: { cookie: founder } })).status, 400);
  const cb = await call(`${ORIGIN}/connect/linkedin/callback?state=${st}&code=c`, { headers: { cookie: annaCookie } });
  const text = await cb.text();
  assert.equal(cb.status, 200, text);
  assert.match(text, /Connected <b>Someone<\/b> \(LinkedIn\) to <b>Acme<\/b>\. A post goes out from it only after you or the company owner approve it; you get an email for each once you used the link in the invite email we sent you\./);
  const row = q("SELECT * FROM social_account WHERE network = 'linkedin' AND account_id = 'anna-li'")[0];
  assert.equal(row.company_id, "c1");
  assert.equal(row.owner_kind, "colleague");
  assert.equal(row.label, "Anna b");
  assert.equal(row.owner_email, "anna@example.com");
  assert.equal(row.email_verified_at, null, "the founder's link proves nothing about the email");
  anna = `linkedin:${row.account_key}`;
  assert.match(notes.at(-1)!, /^`Anna b` connected their own LinkedIn account `Someone` through your invite \(linkedin:[a-f0-9]{10}\)$/);
  assert.deepEqual(JSON.parse(q("SELECT used_networks FROM social_invite")[0].used_networks), ["linkedin"]);
  // Each network once
  const again = await call(inviteUrl, formPost("network=linkedin", annaCookie));
  assert.equal(again.status, 410);
  assert.match(await again.text(), /LinkedIn was connected through this invite already/);
  assert.match(await (await call(inviteUrl)).text(), /LinkedIn: connected\./);
  // A network not offered
  assert.equal((await call(inviteUrl, formPost("network=bluesky", annaCookie))).status, 400);
  // Giving a network back is one statement
  const inv = q("SELECT id FROM social_invite WHERE name = 'Anna b'")[0].id;
  assert.equal(await claimInviteNetwork(DB, inv, "x"), true);
  assert.equal(await claimInviteNetwork(DB, inv, "x"), false, "once");
  await releaseInviteNetwork(DB, inv, "x");
  assert.deepEqual(JSON.parse(q("SELECT used_networks FROM social_invite WHERE id = ?", inv)[0].used_networks), ["linkedin"]);
});

await test("the founder connects their own LinkedIn too: two LinkedIn accounts, listed with their owners; a colleague's account the founder signs in to stays the colleague's here, once", async () => {
  const own = async (sub: string, add = false) => {
    liSub = sub;
    const r = await tool("connectSocial", { network: "linkedin", ...(add ? { add: true } : {}) });
    const go = await call(r.json.url, formPost("whose=mine", founder));
    const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
    return call(`${ORIGIN}/connect/linkedin/callback?state=${st}&code=c`, { headers: { cookie: founder } });
  };
  const listed = async () => (await tool("listSocialAccounts")).json.accounts.filter((a: any) => a.network === "linkedin").map((a: any) => [a.owner, a.approvedBy]);
  assert.equal((await own("founder-li")).status, 200);
  const annas = ["Anna b", "the founder; Anna b once they confirm their email (the invite email we sent)"];
  assert.deepEqual(await listed(), [annas, ["u1", "the founder"]]);
  // The founder signs in with Anna's LinkedIn: theirs too from now on, but here it stays Anna's, listed once
  assert.equal((await own("anna-li", true)).status, 200);
  assert.deepEqual(await listed(), [annas, ["u1", "the founder"]]);
  assert.deepEqual(q("SELECT company_id, owner_kind FROM social_account WHERE account_id = 'anna-li' ORDER BY company_id"), [{ company_id: "c1", owner_kind: "colleague" }, { company_id: "user:u1", owner_kind: "user" }]);
  // As the company's own it is refused, not taken over
  const r = await saveAccount(env, "c1", "linkedin", { profile: { id: "anna-li", handle: null, name: "Someone" }, tokens: { access: "x" }, grantId: "g1", connectedBy: "u1" });
  assert.match((r as { error: string }).error, /connected to the company already, by Anna b/);
  // From here on the founder's is Acme's, as the profiles connected before 19 December 2026 still are (personal ones: personal-socials-test.ts)
  main.exec("DELETE FROM social_account WHERE company_id = 'user:u1'");
  await saveAccount(env, "c1", "linkedin", { profile: { id: "founder-li", handle: null, name: "Someone" }, tokens: { access: "li-access-founder-li", expiresAt: Date.now() + 5184000_000 }, grantId: "g1", connectedBy: "u1" });
});

await test("the invite: expired, withdrawn connection, another company's invite (stored there); a link's browser must match", async () => {
  // Another company's invite stores at that company
  const b = await tool("inviteSocial", { name: "Ben", networks: ["linkedin"] }, { userId: "u2", grantId: "g2", client: "Claude", origin: ORIGIN }, { ...deps(), companyId: "c2", companySlug: "beta", companyName: "Beta" });
  assert.equal(b.isError, false, b.text);
  const post = await call(b.json.url, formPost("network=linkedin"));
  const cookie = (post.headers.get("set-cookie") || "").split(";")[0];
  const go = await call(ORIGIN + post.headers.get("location")!, { headers: { cookie } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  liSub = "ben-li";
  assert.equal((await call(`${ORIGIN}/connect/linkedin/callback?state=${st}&code=c`, { headers: { cookie } })).status, 200);
  assert.equal(q("SELECT company_id FROM social_account WHERE account_id = 'ben-li'")[0].company_id, "c2");
  // Withdrawn: the connection that made it is revoked
  main.prepare("UPDATE mcp_grant SET revoked_at = ? WHERE id = 'g2'").run(now);
  const gone = await call(b.json.url);
  assert.equal(gone.status, 403);
  assert.match(await gone.text(), /withdrew this invite/);
  main.prepare("UPDATE mcp_grant SET revoked_at = NULL WHERE id = 'g2'").run();
  // Expired
  main.prepare("UPDATE social_invite SET expires_at = ? WHERE company_id = 'c2'").run(Date.now() - 1);
  const late = await call(b.json.url);
  assert.equal(late.status, 410);
  assert.match(await late.text(), /This invite expired/);
  assert.equal((await call(`${ORIGIN}/connect/invite/opsi_${"A".repeat(43)}`)).status, 404);
});

// ---------- Approving: the colleague by email, the founder by decideCard ----------

const approveLink = (to: string) => {
  const m = mails.filter((x) => x.to[0] === to && String(x.text).includes("/connect/approve/")).at(-1);
  return String(m?.text || "").match(/https:\/\/openpolsia\.com\/connect\/approve\/[A-Za-z0-9_.-]+/)?.[0] || "";
};
/** The approval page read, then its form posted (with the hash of what it showed) */
async function decideBy(link: string, action: "approve" | "reject") {
  const h = (await (await call(link)).text()).match(/name="h" value="([0-9a-f]{32})"/)?.[1] || "";
  return call(link, formPost(`action=${action}&h=${h}`));
}

await test("an email not confirmed gets nothing of a post; the invite email's link lists the post; only its posted Confirm form (not a GET) confirms the email", async () => {
  const before = mails.length;
  const r = await tool("proposeCard", { kind: "post", title: "Before confirm", payload: { text: "Early", channels: [anna] } });
  assert.deepEqual(r.json.emailNotConfirmed, ["Anna b"]);
  assert.equal(r.json.approvalEmailed, undefined);
  assert.equal(mails.length, before, "nothing emailed");
  const emailLink = String(mails.find((m) => m.to[0] === "anna@example.com" && String(m.text).includes("?v=")).text).match(/https:\/\/\S+\?v=[A-Za-z0-9_-]{43}/)![0];
  const page = await call(emailLink);
  const html = await page.text();
  assert.match(html, /Posts waiting for you:[\s\S]*href="https:\/\/openpolsia\.com\/connect\/approve\/[^"]+">Before confirm</);
  assert.match(html, /name="confirm"/);
  assert.equal(q("SELECT email_verified_at FROM social_invite WHERE name = 'Anna b'")[0].email_verified_at, null, "a GET (a mail scanner) confirms nothing");
  const code = new URL(emailLink).searchParams.get("v")!;
  assert.equal((await call(inviteUrl, formPost(`confirm=1&v=${"A".repeat(43)}`))).status, 400);
  const ok = await call(inviteUrl, formPost(`confirm=1&v=${code}`));
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Confirmed: posts for your accounts are emailed to anna@example\.com from now on\./);
  assert.ok(q("SELECT email_verified_at FROM social_invite WHERE name = 'Anna b'")[0].email_verified_at > 0);
  assert.ok(q("SELECT email_verified_at FROM social_account WHERE account_id = 'anna-li'")[0].email_verified_at > 0);
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", r.json.card.id);
});

await test("the email says which post theirs quotes, and that it waits for it", async () => {
  const row: any = { ...q("SELECT * FROM social_account WHERE account_id = 'anna-li'")[0], network: "x", account_id: "77", handle: "annab", account_key: "abcabcabca" };
  const cols = Object.keys(row);
  main.prepare(`INSERT INTO social_account (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  const first = await tool("proposeCard", { kind: "post", title: "First", payload: { text: "The launch", channels: ["x"] } });
  assert.equal(first.isError, false, first.text);
  for (const [scheduledAt, waits] of [[undefined, /\nIt goes out right after the post it quotes is out\.\n/], [new Date(Date.now() + 86400_000).toISOString(), /\nIt waits for that post: it never goes out before it\.\n/]] as const) {
    const r = await tool("proposeCard", { kind: "post", title: "Second", payload: { text: "Proud", quote: first.json.card.id, channels: ["x:abcabcabca"], ...(scheduledAt ? { scheduledAt } : {}) } });
    assert.deepEqual(r.json.approvalEmailed, ["Anna b"], r.text);
    assert.match(mails.at(-1).text, /\nQuotes: @\w+ · not approved yet: "The launch"\n/);
    assert.match(mails.at(-1).text, waits);
    co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", r.json.card.id);
  }
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", first.json.card.id);
  main.exec("DELETE FROM social_account WHERE account_key = 'abcabcabca'");
});

let mixed = "";
await test("a post card for the colleague's account emails them the post and a signed approval link (one email, from the platform, the brand's name)", async () => {
  const before = mails.length;
  const r = await tool("proposeCard", { kind: "post", title: "Team launch", payload: { text: "We launched acme.openpolsia.app", channels: ["x", anna] } });
  assert.equal(r.isError, false, r.text);
  mixed = r.json.card.id;
  assert.deepEqual(r.json.approvalEmailed, ["Anna b"]);
  assert.equal(mails.length, before + 1);
  const m = mails.at(-1);
  assert.deepEqual(m.to, ["anna@example.com"]);
  assert.equal(m.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(m.subject, "Acme: a post for your LinkedIn to approve");
  assert.match(m.text, /^Hi Anna b,\n\nAcme drafted a post for your LinkedIn\. It goes out only once you or the company owner approve it\./);
  assert.match(m.text, /We launched acme\.openpolsia\.app/);
  assert.match(m.text, /Read it with its images and settings, and approve or reject it: https:\/\/openpolsia\.com\/connect\/approve\//);
  assert.match(m.text, /Disconnect your account from Acme: https:\/\/openpolsia\.com\/connect\/leave\//);
  assert.ok(!m.text.includes("anna@example.com") && !approveLink("anna@example.com").includes("anna"), "no email in the link");
  // The founder's view names the account with its owner
  const v = (await app("pendingApprovals")).data.cards.find((c: any) => c.id === mixed);
  assert.deepEqual(
    v.post.networks.map((n: any) => [n.label, n.state]),
    [
      ["X", "posts"],
      ["LinkedIn (Anna b)", "posts"]
    ]
  );
});

await test("the approval page: the post, then Approve posts only on the colleague's account (the rest waits for the founder); a GET changes nothing", async () => {
  const link = approveLink("anna@example.com");
  const page = await call(link);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Team launch/);
  assert.match(html, /We launched https:\/\/acme\.openpolsia\.app\/\?ref=linkedin/);
  assert.match(html, /for LinkedIn \(Anna b\)/);
  assert.match(html, /value="approve"/);
  assert.match(html, /Disconnect your account from Acme/);
  assert.equal(liPosts.length, 0);
  // What they approve is what they read: a post edited since is read again
  const h = html.match(/name="h" value="([0-9a-f]{32})"/)![1];
  assert.equal((await app("decideCard", { id: mixed, decision: "edit", text: "We launched acme.openpolsia.app today" })).isError, false);
  const stale = await call(link, formPost(`action=approve&h=${h}`));
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /The post changed since you opened it: read it again\./);
  assert.equal(liPosts.length, 0);
  assert.equal((await call(link, formPost("action=approve"))).status, 409, "no hash, no approval");
  const tweetsBefore = tweets.length;
  const post = await decideBy(link, "approve");
  const after = await post.text();
  assert.equal(post.status, 200, after);
  assert.match(after, /Posted on LinkedIn \(Anna b\): https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:share:70001\//);
  assert.deepEqual(liPosts.map((p) => [p.author, p.auth]), [["urn:li:person:anna-li", "Bearer li-access-anna-li"]]);
  assert.equal(tweets.length, tweetsBefore, "not the founder's X");
  const c = card(mixed);
  assert.equal(c.status, "pending");
  assert.match(c.result, /^Approved by Anna b:\nPosted on LinkedIn \(Anna b\): .*\nThe rest waits for you: X\.$/);
  assert.match(notes.at(-1)!, /^Anna b approved the post "Team launch" for their LinkedIn$/);
  // Again: nothing left for them
  const twice = await decideBy(link, "approve");
  assert.equal(twice.status, 409);
  assert.equal(liPosts.length, 1);
  // The founder approves the rest: X only (LinkedIn is done)
  const r = await app("decideCard", { id: mixed, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.equal(tweets.length, tweetsBefore + 1);
  assert.equal(liPosts.length, 1);
  assert.equal(card(mixed).status, "done");
});

await test("the approval link: only its card and the colleague's accounts; expired, tampered or another company's are refused; reject takes their account off the card", async () => {
  // A card not for Anna
  const other = (await tool("proposeCard", { kind: "post", title: "Founder only", payload: { text: "Mine", channels: ["x"] } })).json.card.id;
  const person = await personHash(SECRET, "c1", "anna@example.com");
  const forOther = `${ORIGIN}${APPROVE_PATH}${await signLink(SECRET, "approve", { c: "c1", k: other, p: person }, 3600_000)}`;
  assert.equal((await call(forOther)).status, 404);
  assert.equal((await call(forOther, formPost("action=approve"))).status, 404);
  assert.equal(card(other).status, "pending", "the founder's card untouched");
  // Expired, tampered, another company
  const old = `${ORIGIN}${APPROVE_PATH}${await signLink(SECRET, "approve", { c: "c1", k: other, p: person }, 3600_000, Date.now() - 2 * 3600_000)}`;
  assert.equal((await call(old)).status, 410);
  const good = await signLink(SECRET, "approve", { c: "c1", k: other, p: person }, 3600_000);
  const [body, sig] = good.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), c: "c2" })).toString("base64url");
  assert.equal((await call(`${ORIGIN}${APPROVE_PATH}${forged}.${sig}`)).status, 404, "a changed field breaks the signature");
  const leaveSigned = await signLink(SECRET, "leave", { c: "c1", k: other, p: person }, 3600_000);
  assert.equal((await call(`${ORIGIN}${APPROVE_PATH}${leaveSigned}`)).status, 404, "a leave link isn't an approval link");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", other);
  // Bob (another colleague, no email): Anna's link never posts on Bob's account
  await saveAccount(env, "c1", "x", { profile: { id: "444", handle: "bob_x" }, tokens: { access: "xat-bob", refresh: "xrt-bob", expiresAt: Date.now() + 3600_000 }, grantId: "g1", owner: { kind: "colleague", label: "Bob", email: null, inviteId: "inv-b" } });
  const bob = `x:${keyOf("x", "444")}`;
  const both = await tool("proposeCard", { kind: "post", title: "Both colleagues", payload: { text: "Together", channels: [anna, bob] } });
  assert.deepEqual(both.json.approvalEmailed, ["Anna b"]);
  assert.deepEqual(both.json.notEmailed, ["Bob"]);
  const id = both.json.card.id;
  const rej = await decideBy(approveLink("anna@example.com"), "reject");
  assert.equal(rej.status, 200);
  assert.match(await rej.text(), /Rejected: it won't go out on your account\./);
  const p = payload(id);
  assert.deepEqual(p.channels, [bob], "Anna's account taken off");
  assert.ok(p._declined[anna]);
  assert.equal(card(id).status, "pending", "Bob's waits for the founder");
  // The founder approves the card for Bob's account (a colleague's: never under the posting rule)
  const before = tweets.length;
  const r = await founderApproves({ id });
  assert.equal(r.isError, false, r.text);
  assert.equal(tweets.at(-1)!.auth, "Bearer xat-bob");
  assert.equal(tweets.length, before + 1);
  assert.match(card(id).result, /^Posted on X \(Bob\): https:\/\/x\.com\/bob_x\/status\//);
  // A card only for Anna, rejected by her: closed
  const solo = (await tool("proposeCard", { kind: "post", title: "Solo", payload: { text: "Just Anna", channels: [anna] } })).json.card.id;
  assert.equal((await decideBy(approveLink("anna@example.com"), "reject")).status, 200);
  assert.equal(card(solo).status, "rejected");
});

await test("the approval page shows what goes out: the images and videos (our own signed links, this site), the YouTube settings", async () => {
  await saveAccount(env, "c1", "youtube", {
    profile: { id: "UC" + "c".repeat(22), handle: "annatube", ownerId: "UC" + "c".repeat(22) },
    tokens: { access: "yt-anna", refresh: "yt-anna-r" },
    grantId: "g1",
    owner: { kind: "colleague", label: "Anna b", email: "anna@example.com", inviteId: "x", emailVerifiedAt: Date.now() }
  });
  const yt = `youtube:${keyOf("youtube", "UC" + "c".repeat(22))}`;
  const r = await tool("proposeCard", {
    kind: "post",
    title: "Video",
    payload: { text: "Watch", channels: [yt], video: "videos/launch.mp4", media: ["images/cover.jpg"], youtube: { privacyStatus: "unlisted", title: "Launch" } }
  });
  assert.deepEqual(r.json.approvalEmailed, ["Anna b"]);
  const page = await call(approveLink("anna@example.com"));
  assert.match(page.headers.get("content-security-policy") || "", /media-src 'self'/);
  const html = await page.text();
  assert.match(html, /<video src="https:\/\/openpolsia\.com\/connect\/meta\/media\/[^"]+" controls/);
  assert.match(html, /<img src="https:\/\/openpolsia\.com\/connect\/meta\/media\/[^"]+" alt="cover\.jpg"/);
  assert.match(html, /YouTube: who can see it: Unlisted \(only people with the link\); title: Launch/);
  assert.equal((await decideBy(approveLink("anna@example.com"), "reject")).status, 200);
  assert.equal(card(r.json.card.id).status, "rejected");
  main.prepare("DELETE FROM social_account WHERE network = 'youtube'").run();
});

await test("stale writes: a founder's approval racing a colleague's decision loses (nothing posted, the declined account not put back)", async () => {
  const id = (await tool("proposeCard", { kind: "post", title: "Race", payload: { text: "Race", channels: ["x", anna] } })).json.card.id;
  const real = publisher();
  // While the approval reads the accounts, Anna turns it down for hers
  const racing = {
    ...real,
    for: undefined,
    connected: async (chs: string[]) => {
      co.sql.exec("UPDATE card SET payload = json_set(payload, '$.channels', json('[\"x\"]'), '$._declined', json(?)) WHERE id = ?", JSON.stringify({ [anna]: new Date().toISOString() }), id);
      return real.connected(chs);
    }
  };
  const before = [tweets.length, liPosts.length];
  const out = await founderCard({ ...founderDeps(), publisher: racing }, id, "decide", { action: "approve" });
  assert.equal(out.status, 400);
  assert.match(String(out.body.error), /just handled by someone else/);
  assert.deepEqual([tweets.length, liPosts.length], before, "nothing posted");
  assert.deepEqual(payload(id).channels, ["x"], "Anna's account not put back");
  assert.equal(card(id).status, "pending");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

await test("a post a colleague approved for its time, moved by reschedulePost, waits for approval again (theirs, emailed again, or the founder's)", async () => {
  const at = new Date(Date.now() + 2 * 3600_000).toISOString();
  const id = (await tool("proposeCard", { kind: "post", title: "Anna later", payload: { text: "Mine later", channels: [anna], scheduledAt: at } })).json.card.id;
  assert.equal((await decideBy(approveLink("anna@example.com"), "approve")).status, 200);
  assert.equal(card(id).status, "scheduled");
  assert.match(card(id).result, /^Scheduled by Anna b: posts /);
  const before = mails.length;
  const r = await tool("reschedulePost", { card: id, scheduledAt: new Date(Date.now() + 5 * 3600_000).toISOString() });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.waitsForApproval, true);
  assert.match(r.json.note, /Anna b approved it for the old time, so the new time .* waits for approval again: theirs \(emailed now\) or the founder's/);
  assert.equal(card(id).status, "pending");
  assert.match(card(id).result, /^Moved to .*: Anna b approved the old time, so it waits for approval again/);
  assert.equal(payload(id)._targets, undefined, "nothing frozen kept");
  assert.equal(mails.length, before + 1);
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

await test("a scheduled post with mixed accounts: the founder's approval freezes each account; at its time each posts from its own; a colleague can't schedule a mixed card", async () => {
  const at = new Date(Date.now() + 2 * 3600_000).toISOString();
  const id = (await tool("proposeCard", { kind: "post", title: "Later", payload: { text: "Later on", channels: ["x", anna], scheduledAt: at } })).json.card.id;
  // Anna's link: mixed and scheduled, so the founder decides
  const r0 = await decideBy(approveLink("anna@example.com"), "approve");
  assert.equal(r0.status, 400);
  assert.match(await r0.text(), /goes out at a set time, also on other accounts: the company owner approves it/);
  const r = await founderApproves({ id });
  assert.equal(r.isError, false, r.text);
  const p = payload(id);
  assert.equal(card(id).status, "scheduled");
  assert.deepEqual(p._targets, { x: "333", [anna]: "anna-li" });
  const li0 = liPosts.length;
  const tw0 = tweets.length;
  const failures = await postDueScheduled(co.sql, site, { publisher: publisher(), site: async () => site }, Date.now() + 3 * 3600_000);
  assert.deepEqual(failures, []);
  assert.equal(card(id).status, "done");
  assert.equal(liPosts.length, li0 + 1);
  assert.equal(liPosts.at(-1)!.author, "urn:li:person:anna-li");
  assert.equal(tweets.at(-1)!.auth, "Bearer xat-333");
  assert.equal(tweets.length, tw0 + 1);
  // listPosts per account
  const lp = (await tool("listPosts", { account: anna, stats: false })).json;
  assert.ok(lp.posts.length >= 2);
  assert.ok(lp.posts.every((x: any) => x.account === anna && x.network === "linkedin"));
});

await test("a scheduled post whose colleague account changed since the approval doesn't go out from the new one", async () => {
  const at = new Date(Date.now() + 2 * 3600_000).toISOString();
  const id = (await tool("proposeCard", { kind: "post", title: "Later 2", payload: { text: "Later again", channels: [anna], scheduledAt: at } })).json.card.id;
  assert.equal((await founderApproves({ id })).isError, false);
  main.prepare("UPDATE social_account SET account_id = 'anna-other' WHERE account_id = 'anna-li'").run();
  const li0 = liPosts.length;
  const failures = await postDueScheduled(co.sql, site, { publisher: publisher(), site: async () => site }, Date.now() + 3 * 3600_000);
  assert.equal(failures.length, 1);
  assert.match(failures[0].error, /isn't the one connected now/);
  assert.equal(liPosts.length, li0);
  main.prepare("UPDATE social_account SET account_id = 'anna-li' WHERE account_id = 'anna-other'").run();
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

// ---------- Limits ----------

await test("daily limits: per account, and per company and network (the founder's posts and a colleague's share it)", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const key = anna.split(":")[1];
  main.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, ?, 10)").run(day, `social_posts:c1:linkedin:${key}`);
  const id = (await tool("proposeCard", { kind: "post", title: "Capped", payload: { text: "Capped", channels: ["linkedin", anna] } })).json.card.id;
  const r = await founderApproves({ id });
  assert.equal(r.isError, true);
  assert.match(r.text, /Posted on LinkedIn: [^"]*\\nNot posted: 10 posts from this LinkedIn account today/);
  const listed = (await tool("listSocialAccounts")).json.accounts.find((a: any) => a.account === anna);
  assert.equal(listed.postsToday, 10);
  main.prepare("DELETE FROM daily_cap WHERE kind = ?").run(`social_posts:c1:linkedin:${key}`);
  main.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'social_posts:c1:linkedin', 30)").run(day);
  const r2 = await founderApproves({ id });
  assert.match(r2.text, /30 posts on LinkedIn today for the company \(all its accounts\)/);
  assert.equal(q("SELECT n FROM daily_cap WHERE kind = ?", `social_posts:c1:linkedin:${key}`)[0]?.n ?? 0, 0, "the account's place given back");
  // At most so many accounts per network, checked in the statement that adds one
  for (let i = 0; i < 10; i++) main.prepare(`INSERT INTO social_account (company_id, network, account_id, token_enc, connected_at, updated_at) VALUES ('c3', 'x', ?, 't', ?, ?)`).run(`n${i}`, now, now);
  const full = await saveAccount(env, "c3", "x", { profile: { id: "n10" }, tokens: { access: "t" }, grantId: "g1", add: true });
  assert.ok("error" in full && /10 X accounts, the most/.test(full.error));
  main.prepare("DELETE FROM social_account WHERE company_id = 'c3'").run();
  main.prepare("DELETE FROM daily_cap WHERE kind LIKE 'social_posts:c1:linkedin%'").run();
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

// ---------- Disconnecting, revoking ----------

await test("disconnectSocial: one account (by id) goes, the other on that network stays; its own tokens revoked; network alone means the founder's own", async () => {
  const bob = `x:${keyOf("x", "444")}`;
  const before = sent("https://api.x.com/2/oauth2/revoke").length;
  const r = await tool("disconnectSocial", { account: bob });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.owner, "Bob");
  assert.deepEqual(sent("https://api.x.com/2/oauth2/revoke").slice(before).map((s) => form(s).token).sort(), ["xat-bob", "xrt-bob"]);
  assert.deepEqual(
    q("SELECT account_id FROM social_account WHERE company_id = 'c1' AND network = 'x' ORDER BY rowid").map((r) => r.account_id),
    ["333", "222"]
  );
  // network alone: the founder's own (the first)
  const ownKey = keyOf("x", "333");
  const own = await tool("disconnectSocial", { network: "x" });
  assert.equal(own.json.account, `x:${ownKey}`);
  assert.deepEqual(
    q("SELECT account_id FROM social_account WHERE company_id = 'c1' AND network = 'x'").map((r) => r.account_id),
    ["222"],
    "the second stays (and is the founder's own now)"
  );
  assert.equal((await tool("disconnectSocial", { account: "x:0000000000" })).isError, true);
});

await test("the revoke rules per account: Mastodon each with its server's app; YouTube only once no company keeps the channel; Pinterest none", async () => {
  // Mastodon: two accounts on two servers, each token given to its own app
  for (const [host, client] of [["one.social", "ms-one"], ["two.social", "ms-two"]]) {
    const enc = await seal(SECRET, "platform:mastodon-app", `social:mastodon:app:${host}:${client}`, `${client}-secret`);
    main.prepare("INSERT INTO social_mastodon_app (instance, client_id, secret_enc, redirect_uris, created_at) VALUES (?, ?, ?, '[]', ?)").run(host, client, enc, now);
    routes[`https://${host}/oauth/revoke`] = () => Response.json({});
  }
  await saveAccount(env, "c1", "mastodon", { profile: { id: "1", handle: "acme@one.social" }, tokens: { access: "ms-tok-1", clientId: "ms-one" }, pds: "https://one.social", grantId: "g1" });
  await saveAccount(env, "c1", "mastodon", {
    profile: { id: "2", handle: "anna@two.social" },
    tokens: { access: "ms-tok-2", clientId: "ms-two" },
    pds: "https://two.social",
    grantId: "g1",
    owner: { kind: "colleague", label: "Anna b", email: "anna@example.com", inviteId: "x" }
  });
  assert.equal((await tool("disconnectSocial", { account: `mastodon:${keyOf("mastodon", "2")}` })).isError, false);
  assert.deepEqual(sent("https://two.social/oauth/revoke").map(form), [{ client_id: "ms-two", client_secret: "ms-two-secret", token: "ms-tok-2" }]);
  assert.equal(sent("https://one.social/oauth/revoke").length, 0, "the other account's server untouched");
  // YouTube: the founder's channel is kept by company c2 too; a colleague's channel isn't
  const yt = (company: string, id: string, owner?: any) =>
    saveAccount(env, company, "youtube", { profile: { id, handle: "h" + id, ownerId: id }, tokens: { access: `yt-a-${company}-${id}`, refresh: `yt-r-${company}-${id}` }, grantId: "g1", ...(owner ? { owner } : {}) });
  const CH = "UC" + "a".repeat(22);
  const CH2 = "UC" + "b".repeat(22);
  await yt("c1", CH);
  await yt("c2", CH);
  await yt("c1", CH2, { kind: "colleague", label: "Anna b", email: "anna@example.com", inviteId: "x" });
  const g = () => sent("https://oauth2.googleapis.com/revoke").map((s) => form(s).token);
  const g0 = g().length;
  assert.equal((await tool("disconnectSocial", { network: "youtube" })).isError, false);
  assert.equal(g().length, g0, "c2 still uses that channel");
  assert.equal((await tool("disconnectSocial", { account: `youtube:${keyOf("youtube", CH2)}` })).isError, false);
  assert.deepEqual(g().slice(g0), [`yt-r-c1-${CH2}`]);
  // Pinterest: nothing to revoke at
  await saveAccount(env, "c1", "pinterest", { profile: { id: "999", handle: "annapins", ownerId: "anna" }, tokens: { access: "pin-a", refresh: "pin-r" }, grantId: "g1", owner: { kind: "colleague", label: "Anna b", email: "anna@example.com", inviteId: "x" } });
  const s0 = seen.length;
  assert.equal((await tool("disconnectSocial", { account: `pinterest:${keyOf("pinterest", "999")}` })).isError, false);
  assert.equal(seen.slice(s0).filter((s) => s.url.includes("pinterest")).length, 0);
});

await test("the colleague's leave link (in each email): their accounts only, each with Disconnect; the founder's stay", async () => {
  const m = mails.filter((x) => x.to[0] === "anna@example.com" && String(x.text).includes("/connect/leave/")).at(-1);
  const leave = String(m.text).match(/https:\/\/openpolsia\.com\/connect\/leave\/[A-Za-z0-9_.-]+/)![0];
  const page = await call(leave);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Disconnect LinkedIn \(Anna b\)/);
  assert.ok(!html.includes("founder-li") && !/Disconnect X/.test(html), "only theirs");
  const key = anna.split(":")[1];
  const wrong = await call(leave, formPost(`account=${keyOf("linkedin", "founder-li")}`));
  assert.equal(wrong.status, 400, "not theirs");
  const before = sent("https://www.linkedin.com/oauth/v2/revoke").length;
  const r = await call(leave, formPost(`account=${key}`));
  assert.equal(r.status, 200);
  assert.match(await r.text(), /LinkedIn \(Anna b\) is disconnected\./);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE account_id = 'anna-li'")[0].n, 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE account_id = 'founder-li'")[0].n, 1);
  assert.equal(sent("https://www.linkedin.com/oauth/v2/revoke").length, before + 1);
  assert.match(notes.at(-1)!, /^Anna b disconnected their LinkedIn account \(their own link\)$/);
  // Her old approval links now find nothing to approve
  assert.equal((await call(approveLink("anna@example.com"))).status, 410);
});

await test("a deleted company: every account (the founder's and the colleagues') and its invites go", async () => {
  await tool("inviteSocial", { name: "Cara" });
  assert.ok(q("SELECT COUNT(*) AS n FROM social_invite WHERE company_id = 'c1'")[0].n > 0);
  await forgetSocialAccounts(env, "c1");
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE company_id = 'c1'")[0].n, 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_invite WHERE company_id = 'c1'")[0].n, 0);
  assert.ok(q("SELECT COUNT(*) AS n FROM social_account WHERE company_id = 'c2'")[0].n > 0, "another company's stay");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
