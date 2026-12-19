// Checks for personal social accounts (src/capabilities/social/personal.ts,
// migration 0184): node scripts/check.mjs personal-socials (also part of
// social and mcp). The real worker with D1 on Node's SQLite, the company
// tools on fake companies (app-fakes.ts), the networks mocked at fetch.
// Ann owns Acme and Beta and is a member of Gamma, which Bob owns.
// - Connected once: usable in every company its person is in, also one made
//   or joined later; stored once, sealed with the person's id.
// - Whose an account is: asked on the link's page where it can be either,
//   with who can use it said before the button; a member connects only their own.
// - A bare network: the company's own account, else the asker's, else named.
// - What went out, per company, with who asked and approved, on /dashboard;
//   every network an icon there, and on the step after an invite, once.
// - One renewal at a time, one daily limit, one row for an account that is
//   also the company's.
// - Leaving ends the use at once, also of scheduled posts; disconnecting
//   and deleting the user end it everywhere; a company deleted or handed
//   over touches nobody's account.
// - The posting rule covers them, never TikTok; the inbox doesn't read them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { founderCard, type FounderCardDeps } from "../src/platform/founder-cards";
import { accountsLeft, renameAccountOnCards } from "../src/capabilities/social/account-cards";
import { postDueScheduled, withProposer } from "../src/platform/cards";
import { toolRole } from "../src/platform/tool-roles";
import { open } from "../src/platform/secrets";
import { disconnectTheirAccounts, forgetPersonalAccounts, forgetSocialAccounts, POSTS_PER_DAY, saveAccount, socialPublisher, usableAccounts, type SocialNetwork } from "../src/capabilities/social/social";
import { personalPostApproved, personalPosts, whose } from "../src/capabilities/social/personal";
import { ruleChannels, ruleGap } from "../src/capabilities/social/post-rule";
import { inboxReads } from "../src/capabilities/social/inbox";
import { pollSocialInboxes } from "../src/capabilities/social/inbox";
import { socialRows } from "../src/capabilities/social/social-app";
import { socialsInChat, startForMember } from "../src/platform/start-flow";
import { brandOfHost } from "../src/platform/brand";
import { GAPS } from "../src/platform/business-fit";

const ROOT = process.env.OP_ROOT || process.cwd();
// TikTok as it will be once its app review passes (business-fit.ts says no today): its sign-in stays tested
const tiktokStatus = GAPS["social-networks"].networks!.find((n) => n.ids.includes("tiktok"))!;
const tiktokOpen = tiktokStatus.everyone;
tiktokStatus.everyone = true;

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

const conv = (v: unknown): any => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(sql, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(sql).all(...args) as any[])[0];
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => ({ success: true, results: [], meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (sql: string) => db.exec(sql) } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
const migrate = (m: string) => main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
migrate("0001_auth");
migrate("0105_session_sign_in");
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, brand TEXT);`);
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0072_members", "0141_social_inbox", "0160_post_rule"]) migrate(m);
// (/dashboard's)
for (const m of ["0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0146_app_user_domains", "0096_company_repo", "0106_company_app", "0110_domain_hostnames", "0080_phone"]) migrate(m);
main.exec(`ALTER TABLE company_repo ADD COLUMN app TEXT; ALTER TABLE company_app ADD COLUMN live INTEGER NOT NULL DEFAULT 1`);
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
const PEOPLE: Record<string, string> = { ann: "ann@example.com", bob: "bob@example.com", eve: "eve@example.com" };
for (const [id, email] of Object.entries(PEOPLE)) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id[0].toUpperCase() + id.slice(1), email, now, now);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'acme', 'full', ?, 'Cursor', ?)`).run(`g-${id}`, id, `cl-${id}`, now);
}
const SLUGS = ["acme", "beta", "gamma", "later"] as const;
type Co = (typeof SLUGS)[number];
const company = (id: Co, user: string) => main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'describe', ?)`).run(id, user, id[0].toUpperCase() + id.slice(1), id, now);
company("acme", "ann");
company("beta", "ann");
company("gamma", "bob");
const join_ = (c: Co, user: string, role = "member") => main.prepare(`INSERT OR REPLACE INTO company_member (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`).run(c, user, role, now);
const leave = (c: Co, user: string) => main.prepare(`DELETE FROM company_member WHERE company_id = ? AND user_id = ?`).run(c, user);
join_("gamma", "ann");

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

// ---------- A LinkedIn profile connected before the migration ----------

await test("migration 0184: no row moves; what is connected stays its company's", async () => {
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, token_enc, grant_id, connected_at, updated_at, account_key, owner_kind) VALUES ('beta', 'linkedin', 'li-ann', 't', 'g-ann', ?, ?, 'abcdef0123', 'founder')`).run(now, now);
  const before = q("SELECT * FROM social_account");
  migrate("0184_personal_socials");
  assert.deepEqual(q("SELECT * FROM social_account").map(({ renewing_until, ...r }) => r), before);
});

// ---------- The companies, the worker ----------

const cos = Object.fromEntries(SLUGS.map((id) => [id, fakeCompany({ companyId: id })])) as Record<Co, ReturnType<typeof fakeCompany>>;
const notes: string[] = [];
const left: string[] = [];
const env: any = {
  DB,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  LINKEDIN_CLIENT_ID: "li-client",
  LINKEDIN_CLIENT_SECRET: "li-secret",
  X_CLIENT_ID: "x-client",
  X_CLIENT_SECRET: "x-secret",
  TIKTOK_CLIENT_KEY: "tt-client",
  TIKTOK_CLIENT_SECRET: "tt-secret",
  COMPANY_DO: {
    idFromName: (n: string) => n,
    get: (id: Co) => ({
      mcpAccountNote: async (what: string) => void notes.push(`${id}: ${what}`),
      socialAccountsLeft: async (...[accounts, who, why]: [Parameters<typeof accountsLeft>[1], string, Parameters<typeof accountsLeft>[3]]) => {
        left.push(`${id}: ${who} ${why}`);
        const { n, note } = accountsLeft(cos[id].sql, accounts, who, why);
        if (note) notes.push(`${id}: ${note}`);
        return n;
      },
      socialAccountRenamed: async (a: Parameters<typeof renameAccountOnCards>[1]) => renameAccountOnCards(cos[id].sql, a)
    })
  }
};
const caller = (who: string): McpCaller => ({ userId: who, grantId: `g-${who}`, client: "Claude", origin: ORIGIN });
async function tool(who: string, co: Co, name: string, args: Record<string, unknown> = {}) {
  const deps = { sql: cos[co].sql, db: DB, env, apps: cos[co].apps, companyId: co, companySlug: co, companyName: co, paid: true, mailDryRun: false };
  const r: any = await withProposer(PEOPLE[who], () => mcpRunTool(mcpContext(deps, caller(who)), name, args));
  const text = r.content[0].text as string;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { isError: r.isError as boolean, text, json };
}
const publisher = (co: Co) => socialPublisher(env, async () => co);
const site = (co: Co) => ({ slug: co, sitesDomain: "openpolsia.app" });
/** The founder's yes (company-do.ts mcpFounderCard: the decision, then who approved) */
async function approve(who: string, co: Co, id: string) {
  const deps = { sender: { sql: cos[co].sql, resendApiKey: "", companySlug: co, companyName: co, mailDryRun: true, db: DB, companyId: co }, site: async () => site(co), actions: () => ({}), publisher: publisher(co) } as unknown as FounderCardDeps;
  const out = await founderCard(deps, id, "decide", { action: "approve" });
  await personalPostApproved(DB, co, id, PEOPLE[who]);
  return out;
}
const propose = async (who: string, co: Co, text: string, channels: string[], more: Record<string, unknown> = {}) => tool(who, co, "proposeCard", { kind: "post", title: text, payload: { text, channels, ...more } });
const card = (co: Co, id: string) => [...cos[co].sql.exec("SELECT * FROM card WHERE id = ?", id)][0] as any;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input.startsWith("/") ? ORIGIN + input : input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId;
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), new Date(Date.now() + 7 * 86400_000).toISOString(), token, now, now, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
const cookies: Record<string, string> = { ann: await sessionCookie("ann"), bob: await sessionCookie("bob") };
const get = (url: string, who: string) => call(url, { headers: { cookie: cookies[who] } });
const post = (url: string, who: string, body: string) => call(url, { method: "POST", headers: { cookie: cookies[who], "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body });

// ---------- The networks, mocked ----------

type Seen = { url: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
const routes: Record<string, (s: Seen) => Response | Promise<Response>> = {};
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = new Request(input, init);
  const s: Seen = { url: req.url, headers: Object.fromEntries(req.headers), body: req.method === "GET" ? "" : await req.text() };
  seen.push(s);
  const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => s.url.startsWith(k));
  return key ? routes[key](s) : new Response("not mocked: " + s.url, { status: 599 });
}) as typeof fetch;
const sent = (prefix: string) => seen.filter((s) => s.url.startsWith(prefix));
let xMe = { id: "x-ann", username: "ann" };
xMe = { id: "1001", username: "ann" };
let renewals = 0;
routes["https://api.x.com/2/oauth2/token"] = async (s) => {
  const refresh = new URLSearchParams(s.body).get("refresh_token");
  if (!refresh) return Response.json({ access_token: `xat-${xMe.id}`, refresh_token: `xrt-${xMe.id}`, expires_in: 7200, scope: "tweet.read tweet.write users.read offline.access media.write" });
  renewals++;
  await new Promise((r) => setTimeout(r, 50));
  return Response.json({ access_token: `renewed-${renewals}`, refresh_token: `renewed-refresh-${renewals}`, expires_in: 7200 });
};
routes["https://api.x.com/2/users/me"] = () => Response.json({ data: xMe });
routes["https://api.x.com/2/oauth2/revoke"] = () => Response.json({ revoked: true });
const tweets: { text: string; auth: string }[] = [];
routes["https://api.x.com/2/tweets"] = (s) => {
  tweets.push({ text: JSON.parse(s.body).text, auth: s.headers.authorization });
  return Response.json({ data: { id: String(9000 + tweets.length) } }, { status: 201 });
};
let liSub = "li-ann";
routes["https://www.linkedin.com/oauth/v2/accessToken"] = () => Response.json({ access_token: `li-access-${liSub}`, expires_in: 5184000, scope: "openid,profile,w_member_social" });
routes["https://api.linkedin.com/v2/userinfo"] = () => Response.json({ sub: liSub, name: "Ann" });
routes["https://www.linkedin.com/oauth/v2/revoke"] = () => new Response(null, { status: 200 });
const liPosts: string[] = [];
routes["https://api.linkedin.com/rest/posts"] = (s) => {
  liPosts.push(JSON.parse(s.body).author);
  return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:7000" + liPosts.length } });
};

const SHARED = "Every company you are in, now or later, can post from it and use it in full, and so can the other people in those companies. To stop: disconnect the account, or leave the company.";
const stateOf = (r: Response) => new URL(r.headers.get("location")!).searchParams.get("state")!;
/** A connect link opened, answered and signed in through */
async function connect(who: string, url: string, network: SocialNetwork, answer: "mine" | "company" | null) {
  const go = answer ? await post(url, who, `whose=${answer}`) : await get(url, who);
  return get(`/connect/${network}/callback?state=${stateOf(go)}&code=c`, who);
}
/** The accounts listSocialAccounts names on a network, in a company */
const listed = async (who: string, co: Co, network: string) =>
  (await tool(who, co, "listSocialAccounts")).json.accounts.filter((a: any) => a.network === network && a.account).map((a: any) => [a.handle ?? a.account.split(":")[0], a.owner, !!a.personal]);
const own = (who: string) => q("SELECT * FROM social_account WHERE company_id = ? ORDER BY rowid", `user:${who}`);
const key = (who: string, network: string) => String(q("SELECT account_key FROM social_account WHERE company_id = ? AND network = ?", `user:${who}`, network)[0]?.account_key);

// ---------- Connecting ----------

await test("X can be either's: the link's page asks whose, says who can use a personal one before its button, and goes on from the answer (the last one counts)", async () => {
  const r = await tool("ann", "acme", "connectSocial", { network: "x" });
  assert.match(r.json.note, /say there whether it is their own account or the company's/);
  assert.equal(r.json.personal, undefined);
  const page = await get(r.json.url, "ann");
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<h1>Whose X account is it\?<\/h1>/);
  assert.ok(html.includes(SHARED) && html.indexOf(SHARED) < html.indexOf(">Mine<"), "who can use it, before the button");
  assert.match(html, /value="company">Acme's<\/button>/);
  assert.match(String(page.headers.get("content-security-policy")), /form-action 'self' https:/, "its form goes on to the network");
  assert.equal(sent("https://api.x.com").length, 0);
  // Another site's form, and somebody else signed in
  assert.equal((await call(r.json.url, { method: "POST", headers: { cookie: cookies.ann, "sec-fetch-site": "cross-site" }, body: "whose=mine" })).status, 403);
  assert.equal((await post(r.json.url, "bob", "whose=mine")).status, 403);
  // Acme's first, then back: asked again
  const go = await post(r.json.url, "ann", "whose=company");
  assert.equal(go.status, 303);
  assert.match(go.headers.get("location")!, /^https:\/\/x\.com\/i\/oauth2\/authorize/);
  assert.match(await (await get(r.json.url, "ann")).text(), /Whose X account is it\?/);
  const done = await connect("ann", r.json.url, "x", "mine");
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Connected <b>@ann<\/b> \(X\) to your account\.[\s\S]*To stop: disconnect the account, or leave the company\./);
  assert.ok(notes.some((n) => /^acme: connected their own X account .*every company they are in can use it/.test(n)), notes.join("\n"));
});

await test("stored once, with the person: its tokens open with their id only, and it is usable in every company they own or are in, also one they make or join later", async () => {
  const rows = q("SELECT * FROM social_account WHERE network = 'x'");
  assert.deepEqual(rows.map((r) => [r.company_id, r.owner_kind, r.connected_by]), [["user:ann", "user", "ann"]]);
  assert.equal(await open(SECRET, "user:ann", "social:x:token", rows[0].token_enc), "xat-1001");
  assert.equal(await open(SECRET, "acme", "social:x:token", rows[0].token_enc).catch(() => null), null);
  for (const co of ["acme", "beta", "gamma"] as const) assert.deepEqual(await listed("ann", co, "x"), [["ann", "Ann", true]], co);
  assert.deepEqual(await listed("bob", "gamma", "x"), [["ann", "Ann", true]], "the others there see whose it is");
  company("later", "bob");
  assert.deepEqual(await listed("bob", "later", "x"), []);
  join_("later", "ann");
  assert.deepEqual(await listed("bob", "later", "x"), [["ann", "Ann", true]], "joined later");
  leave("later", "ann");
  assert.deepEqual(await listed("bob", "later", "x"), [], "left: gone at once");
});

await test("the panel: connected, and whose (yours, or their name); nothing to connect again in a second company", async () => {
  const row = (rows: ReturnType<typeof socialRows>) => rows.filter((r) => r.network === "x").map((r) => [r.state, r.who, r.whose]);
  const gamma = await usableAccounts(DB, "gamma");
  assert.deepEqual(row(socialRows(env, gamma, "ann")), [["connected", "@ann", "yours"]]);
  assert.deepEqual(row(socialRows(env, gamma, "bob")), [["connected", "@ann", "Ann"]]);
});

await test("a LinkedIn profile is always the person's; the one Beta had from before becomes theirs with its id, once; Pages and channels are always the company's", async () => {
  const r = await tool("ann", "beta", "connectSocial", { network: "linkedin" });
  assert.equal(r.json.personal, true);
  const html = await (await get(r.json.url, "ann")).text();
  assert.match(html, /<h1>Connect your LinkedIn<\/h1>/);
  assert.ok(html.includes(SHARED) && !/value="company"/.test(html));
  assert.equal((await connect("ann", r.json.url, "linkedin", "mine")).status, 200);
  assert.deepEqual(q("SELECT company_id, account_key, owner_kind FROM social_account WHERE network = 'linkedin'"), [{ company_id: "user:ann", account_key: "abcdef0123", owner_kind: "user" }]);
  assert.match((await tool("ann", "beta", "connectSocial", { network: "linkedin", personal: false })).text, /always a person's own/);
  for (const network of ["linkedin_page", "facebook", "gbp", "telegram", "discord"]) assert.equal(whose(network), "company", network);
  assert.match((await tool("ann", "beta", "connectSocial", { network: "telegram", personal: true })).text, /always the company's own/);
});

await test("a member connects their own account, never the company's: the tool's role, and the page offers no other", async () => {
  assert.equal(toolRole("connectSocial", { network: "x" }), "member");
  assert.equal(toolRole("connectSocial", { network: "linkedin" }), "member");
  for (const args of [{ network: "x", personal: false }, { network: "facebook" }, { network: "telegram", inbox: true }]) assert.equal(toolRole("connectSocial", args), "admin", JSON.stringify(args));
  const url = (await tool("ann", "gamma", "connectSocial", { network: "x" })).json.url;
  assert.doesNotMatch(await (await get(url, "ann")).text(), /Whose X|value="company"/);
  assert.doesNotMatch((await post(url, "ann", "whose=company")).headers.get("location") || "", /x\.com/, "asking for the company's goes nowhere");
  const forced = (await tool("ann", "gamma", "connectSocial", { network: "x", personal: false })).json.url;
  assert.equal((await get(forced, "ann")).status, 403);
});

// ---------- Posting ----------

await test("a bare network: the company's own account first, else the asker's, else the AI names one of the members'", async () => {
  // Ann asks in Gamma: hers, and the card says so
  const a = await propose("ann", "gamma", "From Ann", ["x"]);
  assert.deepEqual(a.json.card.payload.channels, [`x:${key("ann", "x")}`]);
  // Bob asks: he has none there, so name one
  const b = await propose("bob", "gamma", "From Bob", ["x"]);
  assert.equal(b.isError, true);
  assert.match(b.json.error, new RegExp(`Name one: x:${key("ann", "x")} \\(X \\(Ann\\)\\)`));
  // Once Gamma has its own, a bare network means that
  await saveAccount(env, "gamma", "x", { profile: { id: "2002", handle: "gamma_co", name: "Gamma" }, tokens: { access: "xat-gamma", refresh: "xrt-gamma" }, grantId: "g-bob", connectedBy: "bob" });
  const c = await propose("ann", "gamma", "From Gamma", ["x"]);
  assert.deepEqual(c.json.card.payload.channels, ["x"]);
  assert.equal((await approve("bob", "gamma", c.json.card.id)).status, 200);
  assert.deepEqual(tweets.at(-1), { text: "From Gamma", auth: "Bearer xat-gamma" });
  for (const id of [a.json.card.id, c.json.card.id]) cos.gamma.sql.exec("DELETE FROM card WHERE id = ?", id);
});

await test("somebody else in the company posts from it: the record has the company, whose AI asked and who approved, and only its owner reads it, on /dashboard", async () => {
  const r = await propose("bob", "gamma", "Hello", [`x:${key("ann", "x")}`]);
  assert.equal(r.isError, false, r.text);
  const out = await approve("bob", "gamma", r.json.card.id);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.match(String(out.body.card?.result), /X \(Ann\)/, "the card says whose account");
  assert.equal(tweets.at(-1)!.auth, "Bearer xat-1001");
  const posts = await personalPosts(DB, "ann");
  assert.deepEqual(posts.map((p) => [p.network, p.company, p.asked, p.approved]), [["x", "Gamma", PEOPLE.bob, PEOPLE.bob]]);
  assert.deepEqual(await personalPosts(DB, "bob"), []);
  const html = await (await get("/dashboard", "ann")).text();
  assert.match(html, new RegExp(`id="soc-x"[\\s\\S]*<b>Gamma</b>[\\s\\S]*href="${posts[0].url.replace(/[.?/]/g, "\\$&")}"[^>]*>Hello</a></span><small>${now.slice(0, 10)}, bob@example\\.com</small>`));
  assert.doesNotMatch(await (await get("/dashboard", "bob")).text(), /id="soc-/, "hers isn't on his");
  assert.match(await (await get("/account", "ann")).text(), /href="\/dashboard#socials"/);
});

await test("two companies at once with a token that ran out: renewed once, both post with the new one", async () => {
  main.prepare("UPDATE social_account SET expires_at = 1 WHERE company_id = 'user:ann' AND network = 'x'").run();
  const ch = `x:${key("ann", "x")}`;
  const ids = await Promise.all((["acme", "beta"] as const).map(async (co) => [co, (await propose("ann", co, `At once ${co}`, [ch])).json.card.id] as const));
  const outs = await Promise.all(ids.map(([co, id]) => approve("ann", co, id)));
  assert.deepEqual(outs.map((o) => o.status), [200, 200], JSON.stringify(outs.map((o) => o.body)));
  assert.equal(renewals, 1, "X's refresh token works once");
  assert.deepEqual(tweets.slice(-2).map((t) => t.auth), ["Bearer renewed-1", "Bearer renewed-1"]);
  assert.equal(await open(SECRET, "user:ann", "social:x:refresh", own("ann").find((r) => r.network === "x")!.refresh_enc), "renewed-refresh-1");
});

await test("the daily limit is the account's, over every company", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const kind = q("SELECT kind FROM daily_cap WHERE kind LIKE '%user:ann%' AND kind LIKE '%x%' AND kind NOT LIKE 'social_connect%'")[0].kind;
  main.prepare("UPDATE daily_cap SET n = ? WHERE day = ? AND kind = ?").run(POSTS_PER_DAY.x, day, kind);
  for (const co of ["acme", "beta"] as const) {
    const r = await propose("ann", co, `Over ${co}`, ["x"]);
    const out = await approve("ann", co, r.json.card.id);
    assert.equal(out.status, 400);
    assert.match(String(out.body.error), /posts from this X account today, the most a day/);
    cos[co].sql.exec("DELETE FROM card WHERE id = ?", r.json.card.id);
  }
  main.prepare("DELETE FROM daily_cap WHERE kind = ?").run(kind);
});

await test("the same account as Beta's own too: listed once there, posted once with Beta's connection; when that stops, the person's goes on; elsewhere theirs", async () => {
  await saveAccount(env, "beta", "x", { profile: { id: "1001", handle: "ann", name: "Ann" }, tokens: { access: "xat-beta", refresh: "xrt-beta" }, grantId: "g-ann", connectedBy: "ann" });
  assert.deepEqual(await listed("ann", "beta", "x"), [["ann", "founder", false]]);
  assert.deepEqual(await listed("ann", "acme", "x"), [["ann", "Ann", true]]);
  const betaKey = q("SELECT account_key FROM social_account WHERE company_id = 'beta' AND network = 'x'")[0].account_key;
  const before = tweets.length;
  const both = await propose("ann", "beta", "Once", ["x", `x:${key("ann", "x")}`, `x:${betaKey}`]);
  assert.equal((await approve("ann", "beta", both.json.card.id)).status, 200);
  assert.deepEqual(tweets.slice(before), [{ text: "Once", auth: "Bearer xat-beta" }]);
  main.prepare("UPDATE social_account SET last_error = 'reconnect' WHERE company_id = 'beta' AND network = 'x'").run();
  const again = await propose("ann", "beta", "Still", ["x"]);
  const out = await approve("ann", "beta", again.json.card.id);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(tweets.at(-1), { text: "Still", auth: "Bearer renewed-1" });
  main.prepare("DELETE FROM social_account WHERE company_id = 'beta' AND network = 'x'").run();
});

await test("the posting rule covers the members' own accounts, in full, and never TikTok", async () => {
  main.prepare(`INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES ('gamma', '[]', 'bob', ?)`).run(now);
  await saveAccount(env, "user:ann", "tiktok", { owner: { kind: "user" }, profile: { id: "tt-ann", handle: "ann", name: "Ann" }, tokens: { access: "tt", refresh: "ttr" }, grantId: "", connectedBy: "ann" });
  const channels = await ruleChannels(DB, "gamma", "bob");
  assert.ok(channels.includes(`x:${key("ann", "x")}`) && channels.includes(`linkedin:${key("ann", "linkedin")}`), channels.join(", "));
  const gap = (chs: string[]) => ruleGap({ networks: [], maxPerDay: null } as any, chs, channels);
  assert.equal(gap([`x:${key("ann", "x")}`]), null);
  assert.ok(gap([`tiktok:${key("ann", "tiktok")}`]), "TikTok asks the creator on each post");
  main.prepare("DELETE FROM social_account WHERE network = 'tiktok'").run();
});

await test("its comments and DMs aren't read: no DM permission asked at X (which would open its chats with our key), nothing polled, and the inbox says nothing of it", async () => {
  const keys = { X_CHAT_KEYS: "A".repeat(86) + "==", X_CHAT_KEY_VERSION: "1", X_CHAT_OWNER_ID: "1", X_CHAT_APP_ID: "2" };
  Object.assign(env, keys);
  const scope = async (answer: "mine" | "company") => new URL((await post((await tool("ann", "acme", "connectSocial", { network: "x" })).json.url, "ann", `whose=${answer}`)).headers.get("location")!).searchParams.get("scope")!;
  assert.doesNotMatch(await scope("mine"), /dm\./);
  assert.match(await scope("company"), /dm\.read/);
  for (const k of Object.keys(keys)) delete env[k];
  assert.equal(inboxReads({ owner_kind: "user", network: "x" }, null, true), false);
  main.prepare("DELETE FROM social_account WHERE company_id = 'gamma'").run();
  const before = seen.length;
  await pollSocialInboxes(env);
  assert.equal(seen.length, before, "nothing asked of any network");
  assert.ok(!(await tool("ann", "acme", "listSocialAccounts")).json.accounts.some((a: any) => a.personal && a.inbox !== undefined));
});

// ---------- Leaving, disconnecting, deleting ----------

const soon = () => new Date(Date.now() + 2 * 3600_000).toISOString();
const later = Date.now() + 3 * 3600_000;
const due = (co: Co) => postDueScheduled(cos[co].sql, site(co), { publisher: publisher(co), site: async () => site(co) }, later);
/** Scheduled in Gamma from Ann's account, approved by Bob */
async function scheduled(text: string, channels: string[]) {
  const r = await propose("bob", "gamma", text, channels, { scheduledAt: soon() });
  assert.equal(r.isError, false, r.text);
  const out = await approve("bob", "gamma", r.json.card.id);
  assert.equal(card("gamma", r.json.card.id).status, "scheduled", JSON.stringify(out.body));
  return r.json.card.id as string;
}

await test("somebody leaves: their scheduled posts there are cancelled, a card for more accounts goes on without it; the account stays theirs", async () => {
  const ann = `x:${key("ann", "x")}`;
  await saveAccount(env, "gamma", "x", { profile: { id: "2002", handle: "gamma_co", name: "Gamma" }, tokens: { access: "xat-gamma", refresh: "xrt-gamma", expiresAt: later + 3600_000 }, grantId: "g-bob", connectedBy: "bob" });
  const only = await scheduled("Only Ann", [ann]);
  const mixed = await scheduled("Both", ["x", ann]);
  leave("gamma", "ann");
  assert.equal(await disconnectTheirAccounts(env, "gamma", "ann"), 2, "X and LinkedIn");
  assert.deepEqual(left.splice(0), ["gamma: Ann left"]);
  assert.equal(card("gamma", only).status, "rejected");
  assert.match(card("gamma", only).result, /^Cancelled: Ann left/);
  assert.deepEqual([card("gamma", mixed).status, JSON.parse(card("gamma", mixed).payload).channels], ["scheduled", ["x"]]);
  const before = tweets.length;
  await due("gamma");
  assert.deepEqual(tweets.slice(before), [{ text: "Both", auth: "Bearer xat-gamma" }]);
  assert.deepEqual(own("ann").map((r) => r.network).sort(), ["linkedin", "x"]);
  assert.deepEqual(await listed("ann", "acme", "x"), [["ann", "Ann", true]]);
});

await test("the rule is read again when the post goes out: somebody out of the company whose posts nobody cancelled still posts nothing", async () => {
  join_("gamma", "ann");
  const id = await scheduled("Too late", [`x:${key("ann", "x")}`]);
  leave("gamma", "ann");
  const before = tweets.length;
  await due("gamma");
  assert.equal(tweets.length, before);
  assert.notEqual(card("gamma", id).status, "done");
  join_("gamma", "ann");
});

await test("the same account connected by two members: one leaves, and what was scheduled on theirs is cancelled, with the notice; what names the other's, or the company's own, stays", async () => {
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, handle, token_enc, grant_id, connected_at, updated_at, account_key, owner_kind) SELECT 'user:eve', network, account_id, handle, token_enc, grant_id, connected_at, updated_at, 'e0e0e0e0e0', owner_kind FROM social_account WHERE company_id = 'user:ann' AND network = 'x'`).run();
  // (the account is listed once, by who came first: Eve's while Ann is out)
  leave("gamma", "ann");
  join_("gamma", "eve");
  const eve = await scheduled("On Eve's", ["x:e0e0e0e0e0"]);
  join_("gamma", "ann");
  const ann = await scheduled("On Ann's", [`x:${key("ann", "x")}`]);
  const own_ = await scheduled("On Gamma's", ["x"]);
  leave("gamma", "ann");
  left.splice(0);
  await disconnectTheirAccounts(env, "gamma", "ann");
  assert.deepEqual(left.splice(0), ["gamma: Ann left"]);
  assert.equal(card("gamma", ann).status, "rejected");
  assert.match(card("gamma", ann).result, /^Cancelled: Ann left/);
  assert.deepEqual([card("gamma", eve).status, card("gamma", own_).status], ["scheduled", "scheduled"]);
  assert.deepEqual(JSON.parse(card("gamma", own_).payload).channels, ["x"]);
  for (const id of [eve, own_]) cos.gamma.sql.exec("DELETE FROM card WHERE id = ?", id);
  main.prepare("DELETE FROM social_account WHERE company_id = 'user:eve'").run();
  leave("gamma", "eve");
  join_("gamma", "ann");
});

await test("a company deleted or handed over touches nobody's account", async () => {
  const before = own("ann");
  await forgetSocialAccounts(env, "beta");
  main.prepare(`UPDATE "company" SET user_id = 'bob' WHERE id = 'beta'`).run();
  assert.deepEqual(own("ann"), before);
  assert.deepEqual(await listed("bob", "beta", "x"), [], "the new owner doesn't get the old one's");
  main.prepare(`DELETE FROM "company" WHERE id = 'beta'`).run();
  assert.deepEqual(own("ann"), before);
});

await test("only its own person disconnects it, from any company or on /dashboard: gone everywhere, its tokens revoked, its scheduled posts cancelled, its record gone", async () => {
  const ch = `x:${key("ann", "x")}`;
  assert.match((await tool("bob", "gamma", "disconnectSocial", { account: ch })).json.error, /It is Ann's own account: only they disconnect it/);
  await post("/api/account/socials", "bob", `key=${key("ann", "x")}`);
  assert.equal(own("ann").length, 2);
  const id = await scheduled("Going", [ch]);
  const revoked = sent("https://api.x.com/2/oauth2/revoke").length;
  const out = await post("/api/account/socials", "ann", `key=${key("ann", "x")}`);
  assert.deepEqual([out.status, out.headers.get("location")], [303, "/dashboard#socials"]);
  assert.deepEqual(own("ann").map((r) => r.network), ["linkedin"]);
  assert.equal(sent("https://api.x.com/2/oauth2/revoke").length, revoked + 2);
  assert.equal(card("gamma", id).status, "rejected");
  assert.deepEqual(await listed("ann", "acme", "x"), []);
  assert.ok(!(await personalPosts(DB, "ann")).some((p) => p.network === "x"));
});

await test("/dashboard: Connect opens the same page for their own account, with no company or AI behind it; a Page can't be connected there", async () => {
  const html = await (await get("/dashboard", "ann")).text();
  assert.match(html, /<form method="post" action="\/api\/account\/socials"[^>]*><button class="si" name="network" value="x" aria-label="Connect X"/);
  assert.doesNotMatch(html, /Connect (Facebook|Discord|Telegram|LinkedIn page)/);
  const go = await post("/api/account/socials", "ann", "network=x");
  assert.equal(go.status, 303);
  const url = go.headers.get("location")!;
  assert.ok((await (await get(url, "ann")).text()).includes(SHARED));
  assert.equal((await post(url, "bob", "whose=mine")).status, 403);
  xMe = { id: "1003", username: "ann_new" };
  const back = await connect("ann", url, "x", "mine");
  assert.deepEqual([back.status, back.headers.get("location")], [303, "/dashboard#socials"], "back where they clicked");
  assert.match(await (await get("/dashboard", "ann")).text(), /class="si on" popovertarget="soc-x" aria-label="X: @ann_new, connected"/);
  // Used, or cancelled at the network
  const used = await get(url, "ann");
  assert.equal(used.status, 410);
  assert.match(await used.text(), /href="\/dashboard#socials"/);
  const other = (await post("/api/account/socials", "ann", "network=x")).headers.get("location")!;
  const no = await get(`/connect/x/callback?state=${stateOf(await post(other, "ann", "whose=mine"))}&error=access_denied`, "ann");
  assert.deepEqual([no.status, no.headers.get("location")], [303, "/dashboard#socials"]);
  assert.deepEqual(await listed("bob", "gamma", "x"), [["gamma_co", "founder", false], ["ann_new", "Ann", true]]);
  assert.equal((await post("/api/account/socials", "ann", "network=facebook")).status, 400);
  assert.equal((await post("/api/account/socials", "ann", "network=discord")).status, 400);
  assert.equal((await call("/api/account/socials", { method: "POST", body: "network=x" })).status, 302, "signed out: to the sign-in");
});

await test("TikTok's sign-in has one site of ours: it ends on the site they started from, one of ours only, also cancelled", async () => {
  const start = async (site: string, from = "") => (await call(`${site}/api/account/socials`, { method: "POST", headers: { cookie: cookies.ann, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body: `${from}network=tiktok` })).headers.get("location")!;
  const cancelled = async (url: string) => {
    const go = url.includes("firmkit.cc") && (await post(url, "ann", "whose=mine"));
    assert.ok(go, url);
    return (await get(`https://firmkit.cc/connect/tiktok/callback?state=${stateOf(go)}&error=access_denied`, "ann")).headers.get("location");
  };
  assert.equal(await cancelled(await start(ORIGIN)), "https://openpolsia.com/dashboard#socials");
  assert.equal(await cancelled(await start("https://firmkit.ai", "from=start&")), "https://firmkit.ai/start/socials");
  assert.equal(await cancelled(await start("https://firmkit.cc")), "/dashboard#socials", "the same site");
  // The page with "Go back", and a site that isn't ours
  const url = await start(ORIGIN);
  main.prepare("UPDATE social_connect_link SET used_at = 1 WHERE back_site IS NOT NULL").run();
  assert.match(await (await get(url, "ann")).text(), /href="https:\/\/openpolsia\.com\/dashboard#socials"/);
  main.prepare("UPDATE social_connect_link SET back_site = 'evil.example' WHERE back_site IS NOT NULL").run();
  assert.match(await (await get(url, "ann")).text(), /href="\/dashboard#socials"/);
});

await test("a network with a form of ours (Bluesky's app password): whose first, then the form, which keeps the answer and who can use it on the page", async () => {
  const DID = "did:plc:abcdefghijklmnopqrstuvwx";
  const jwt = (claims: unknown) => `h.${btoa(JSON.stringify(claims))}.s`;
  routes["https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle"] = () => Response.json({ did: DID });
  routes["https://plc.directory/"] = () => Response.json({ id: DID, service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }] });
  routes["https://pds.example.com/xrpc/com.atproto.server.createSession"] = () => Response.json({ did: DID, handle: "ann.bsky.social", accessJwt: jwt({ scope: "com.atproto.appPass", exp: 4102444800 }), refreshJwt: jwt({ exp: 4102444800 }) });
  const url = (await post("/api/account/socials", "ann", "network=bluesky")).headers.get("location")!;
  const form = await (await post(url, "ann", "whose=mine")).text();
  assert.match(form, /<h1>Connect your Bluesky<\/h1>/);
  assert.doesNotMatch(form, /inbox/, "its DMs aren't read");
  assert.ok(form.includes(SHARED) && form.includes('<input type="hidden" name="whose" value="mine">'));
  const done = await post(url, "ann", "whose=mine&handle=ann.bsky.social&password=abcd-efgh-ijkl-mnop");
  assert.deepEqual([done.status, done.headers.get("location")], [303, "/dashboard#socials"]);
  assert.deepEqual(own("ann").map((r) => r.network).sort(), ["bluesky", "linkedin", "x"]);
  assert.deepEqual(await listed("bob", "gamma", "bluesky"), [["ann.bsky.social", "Ann", true]]);
  main.prepare("DELETE FROM social_account WHERE network = 'bluesky'").run();
});

// (the start flow's tables)
const funnel = readFileSync(join(ROOT, "migrations/0063_trial_funnel.sql"), "utf8").match(/CREATE TABLE IF NOT EXISTS funnel_event[\s\S]*?\);/)![0];
main.exec(funnel);
for (const m of ["0118_start_flow", "0119_start_flow_company"]) migrate(m);

// ---------- The icons: /dashboard, and the step after an invite ----------

const icons = (html: string) => [...html.replace(/<li class="soon">[\s\S]*?<\/li>/g, "").matchAll(/class="si( on)?( again)?"[^>]*? aria-label="([^"]+)"/g)].map((m) => m[3]);
const section = (html: string) => html.match(/<section class="card" id="socials"[\s\S]*?<\/section>/)?.[0] ?? "";

await test("/dashboard: above the companies, an icon per network that can be connected now, said in words too; several accounts behind one; Reconnect on it", async () => {
  const none = await (await get("/dashboard", "bob")).text();
  assert.deepEqual(icons(section(none)), ["Connect LinkedIn", "Connect X", "Connect Bluesky", "Connect TikTok", "Connect Mastodon"], "what this env allows (socialAvailable), never a company's networks");
  assert.ok(none.indexOf('id="socials"') < none.search(/<h1[^>]*>Companies/), "on top");
  const key_ = env.TIKTOK_CLIENT_KEY;
  delete env.TIKTOK_CLIENT_KEY;
  assert.ok(!icons(section(await (await get("/dashboard", "bob")).text())).includes("Connect TikTok"), "no app for it: no icon");
  env.TIKTOK_CLIENT_KEY = key_;
  // A second one, next to the first; the first asks to sign in again
  await saveAccount(env, "user:ann", "x", { owner: { kind: "user" }, add: true, profile: { id: "1004", handle: "ann_two", name: "Ann" }, tokens: { access: "a2", refresh: "r2" }, grantId: "", connectedBy: "ann" } as any);
  let html = section(await (await get("/dashboard", "ann")).text());
  assert.deepEqual(icons(html).filter((n) => /X/.test(n)), ["X: @ann_new, @ann_two, connected"]);
  assert.match(html, /name="network" value="x">Add another</);
  assert.equal(html.match(/name="key"/g)?.length, 3, "Disconnect for each (X twice, LinkedIn)");
  main.prepare("UPDATE social_account SET last_error = 'reconnect' WHERE account_id = '1003'").run();
  html = section(await (await get("/dashboard", "ann")).text());
  assert.ok(icons(html).includes("X: @ann_new, @ann_two, reconnect"));
  assert.match(html, /<span>Reconnect<\/span>/);
  main.prepare("UPDATE social_account SET last_error = NULL WHERE account_id = '1003'").run();
  main.prepare("DELETE FROM social_account WHERE account_id = '1004'").run();
});

await test("coming soon: the networks that wait for an approval come last, named, in no button and no colour; one connected there shows as connected; a company's networks never", async () => {
  tiktokStatus.everyone = tiktokOpen;
  const soon = (html: string) => [...html.matchAll(/<li class="soon">([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  const html = section(await (await get("/dashboard", "bob")).text());
  assert.deepEqual(soon(html).map((li) => li.match(/aria-label="([^"]+)"/)?.[1]), ["TikTok: coming soon", "Threads: coming soon", "Instagram: coming soon", "Pinterest: coming soon"]);
  assert.ok(soon(html).every((li) => li.includes(">coming soon</small>") && !/<button|<form|class="mk"|--c:/.test(li)), "nothing to click, no plus, no brand colour");
  assert.ok(html.indexOf('class="soon"') > html.lastIndexOf('class="mk"'), "after the ones that work");
  for (const n of ["instagram", "tiktok"]) assert.equal((await post("/api/account/socials", "bob", `network=${n}`)).status, 400, "nor by hand");
  await saveAccount(env, "user:bob", "pinterest", { owner: { kind: "user" }, profile: { id: "pin-bob", handle: "bob", name: "Bob" }, tokens: { access: "a", refresh: "r" }, grantId: "", connectedBy: "bob" } as any);
  const some = section(await (await get("/dashboard", "bob")).text());
  assert.equal(soon(some).length, 3);
  main.prepare("UPDATE social_account SET last_error = 'reconnect' WHERE company_id = 'user:bob'").run();
  const again = section(await (await get("/dashboard", "bob")).text());
  assert.match(again, /can't be connected again until Pinterest approves our app/);
  assert.doesNotMatch(again, /through Claude for now/);
  assert.ok(icons(some).some((n) => /^Pinterest: .*(connected|reconnect)$/.test(n)));
  main.prepare("DELETE FROM social_account WHERE company_id = 'user:bob'").run();
  tiktokStatus.everyone = true;
});

await test("no new Bluesky while the AI they used last is Claude (mcp-claude.ts): no icon and no link, on the dashboard and after an invite; one connected before stays, without a way to sign in again", async () => {
  const used = (name: string, at: string) => main.prepare("UPDATE mcp_grant SET client_name = ?, last_used_at = ? WHERE id = 'g-bob'").run(name, at);
  const shown = async () => icons(section(await (await get("/dashboard", "bob")).text()));
  const connect = (from = "") => post("/api/account/socials", "bob", `network=bluesky${from}`);
  used("Claude", "2026-12-19T10:00:00.000Z");
  assert.deepEqual(await shown(), ["Connect LinkedIn", "Connect X", "Connect TikTok", "Connect Mastodon"]);
  assert.deepEqual([(await connect()).status, (await connect("&from=start")).status], [400, 400]);
  assert.equal((await post("/api/account/socials", "bob", "network=x")).status, 303, "the others as before");
  // Another AI used after it
  main.prepare("INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, last_used_at) VALUES ('g-bob2', 'bob', 'acme', 'full', 'cl-bob2', 'Cursor', ?, '2026-12-19T11:00:00.000Z')").run(now);
  assert.ok((await shown()).includes("Connect Bluesky"));
  assert.equal((await connect()).status, 303);
  main.prepare("DELETE FROM mcp_grant WHERE id = 'g-bob2'").run();
  // Connected before: it stays, with Disconnect
  await saveAccount(env, "user:bob", "bluesky", { owner: { kind: "user" }, profile: { id: "did:plc:bob", handle: "bob.bsky.social", name: "Bob" }, tokens: { access: "a", refresh: "r" }, grantId: "", connectedBy: "bob" } as any);
  assert.ok((await shown()).includes("Bluesky: @bob.bsky.social, connected"));
  main.prepare("UPDATE social_account SET last_error = 'reconnect' WHERE company_id = 'user:bob'").run();
  const html = section(await (await get("/dashboard", "bob")).text());
  assert.match(html, /can't be connected again through Claude for now/);
  assert.match(html, />Disconnect</);
  assert.doesNotMatch(html, /name="network" value="bluesky"/);
  main.prepare("DELETE FROM social_account WHERE company_id = 'user:bob'").run();
  used("Cursor", now);
});

main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('dan', 'Dan', 'dan@example.com', 1, ?, ?), ('fay', 'Fay', 'fay@example.com', 1, ?, ?)`).run(now, now, now, now);
cookies.dan = await sessionCookie("dan");
cookies.fay = await sessionCookie("fay");
const joins = async (who: string) => {
  join_("gamma", who);
  return startForMember(env, new Request(ORIGIN + "/invite/x", { headers: { "accept-language": "en" } }), who, "gamma", brandOfHost("openpolsia.com"));
};
const did = (who: string) => q("SELECT feature FROM funnel_event WHERE user_id = ? AND kind = 'start_socials' ORDER BY rowid", who).map((r) => r.feature);

await test("after an invite, before the AI: their socials, once; an icon there goes straight to the network's sign-in and comes back; Continue goes on", async () => {
  assert.equal(await joins("dan"), "/start/socials");
  const page = await get("/start/socials", "dan");
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<h1>Add your socials to Gamma<\/h1>/);
  const them = SHARED.replace("from it and use it", "from them and use them");
  assert.ok(html.includes(them) && html.includes(">Skip</button>") && !html.includes("Disconnect"));
  assert.match(String(page.headers.get("content-security-policy")), /form-action 'self' https:/, "its buttons lead on to the network");
  const url = (await post("/api/account/socials", "dan", "from=start&network=x")).headers.get("location")!;
  assert.equal((await get(url, "ann")).status, 403, "somebody else's link");
  const go = await get(url, "dan");
  assert.equal(go.status, 302);
  assert.match(go.headers.get("location")!, /^https:\/\/x\.com\/i\/oauth2\/authorize/);
  assert.doesNotMatch(new URL(go.headers.get("location")!).searchParams.get("scope")!, /dm\./);
  xMe = { id: "3001", username: "dan" };
  const back = await get(`/connect/x/callback?state=${stateOf(go)}&code=c`, "dan");
  assert.deepEqual([back.status, back.headers.get("location")], [303, "/start/socials"]);
  assert.deepEqual(own("dan").map((r) => [r.network, r.handle, r.owner_kind]), [["x", "dan", "user"]]);
  const then = await (await get("/start/socials", "dan")).text();
  assert.ok(icons(then).includes("X: @dan, connected") && then.includes(">Continue</button>"));
  // Networks with a form of ours keep their page
  for (const n of ["bluesky", "mastodon"]) {
    const form = await (await get((await post("/api/account/socials", "dan", `from=start&network=${n}`)).headers.get("location")!, "dan")).text();
    assert.ok(form.includes(SHARED) && /<input/.test(form), n);
  }
  // From the dashboard the page that says it stays
  assert.ok((await (await get((await post("/api/account/socials", "dan", "network=x")).headers.get("location")!, "dan")).text()).includes(SHARED));
  assert.equal((await post("/start/socials", "dan", "")).headers.get("location"), "/start/ai");
  assert.deepEqual([...new Set(did("dan"))], ["shown", "connected", "continued"]);
  assert.equal((await get("/start/socials", "dan")).headers.get("location"), "/start/ai", "done with it");
  assert.equal(await joins("dan"), "/start/ai", "never twice");
});

await test("skipped counts too; not for who has an account, nor with nothing to connect; in their language; in a chat the AI offers it once", async () => {
  assert.equal(await joins("fay"), "/start/socials");
  const nl = await (await call("/start/socials", { headers: { cookie: cookies.fay + "; op_lang=nl", "accept-language": "nl" } })).text();
  assert.match(nl, /Voeg je socials toe aan Gamma/);
  assert.match(nl, /aria-label="X koppelen"/);
  assert.equal((await post("/start/socials", "fay", "")).headers.get("location"), "/start/ai");
  assert.equal(did("fay").at(-1), "skipped");
  assert.equal(await joins("fay"), "/start/ai");
  assert.equal(await socialsInChat(env, "fay", ORIGIN), null, "asked already");
  main.prepare("DELETE FROM funnel_event WHERE user_id IN ('fay', 'ann')").run();
  assert.equal(await joins("ann"), "/start/done", "has some already (and an AI)");
  const off = { ...env, BETTER_AUTH_SECRET: "" };
  assert.equal(await socialsInChat(off, "fay", ORIGIN), null, "no network to connect");
  const step = await socialsInChat(env, "fay", ORIGIN);
  assert.match(String(step?.next), /Connect your own social accounts/);
  // Without a network connectSocial is an admin's (its button for the whole company): the AI asks which one first
  assert.equal(toolRole("connectSocial", {}), "admin");
  assert.match(String(step?.yes), /First ask me which one \(LinkedIn, X, .*TikTok.*\), then connect that network with personal true/);
  assert.equal(toolRole("connectSocial", { network: "x", personal: true }), "member");
  assert.equal(await socialsInChat(env, "fay", ORIGIN), null, "once");
  assert.equal(await joins("fay"), "/start/ai", "and no page after it");
  main.prepare("DELETE FROM social_account WHERE company_id = 'user:dan'").run();
});

await test("a LinkedIn profile companies had from before, connected on /dashboard: theirs in all of them, whoever connected it there; disconnected, nothing of it posts anywhere", async () => {
  main.prepare("DELETE FROM social_account WHERE network = 'linkedin'").run();
  company("beta", "ann");
  const profile = { id: "li-ann", name: "Ann" };
  // Acme's and Beta's (Ann's own), Later's (she left it), a colleague's invite at Gamma
  const keys: Record<string, string> = {};
  for (const co of ["acme", "beta", "later"] as const) {
    const s: any = await saveAccount(env, co, "linkedin", { profile, tokens: { access: `li-old-${co}` }, grantId: "g-bob" });
    keys[co] = s.key;
  }
  await saveAccount(env, "gamma", "linkedin", { profile, tokens: { access: "li-colleague" }, grantId: "g-bob", owner: { kind: "colleague", label: "Ann", email: null, inviteId: "i1" } });
  main.prepare("UPDATE social_account SET connected_by = NULL WHERE network = 'linkedin'").run();
  const at = async (who: string, co: Co, text: string, channels: string[], when = true) => {
    const r = await propose(who, co, text, channels, when ? { scheduledAt: soon() } : {});
    assert.equal(r.isError, false, r.text);
    if (when) await approve(who, co, r.json.card.id);
    assert.equal(card(co, r.json.card.id).status, when ? "scheduled" : "pending");
    return r.json.card.id as string;
  };
  const bare = await at("ann", "beta", "Bare", ["linkedin"]);
  const named = await at("ann", "beta", "Named", [`linkedin:${keys.beta}`]);
  const waits = await at("ann", "beta", "Waits", ["linkedin"], false);
  leave("later", "ann");
  const gone = await at("bob", "later", "Gone", ["linkedin"]);
  // She has another profile already: theirs keeps its own key
  await saveAccount(env, "user:ann", "linkedin", { owner: { kind: "user" }, add: true, profile: { id: "li-other", name: "Ann" }, tokens: { access: "li-other" }, grantId: "", connectedBy: "ann" } as any);
  const connectAgain = async () => connect("ann", (await post("/api/account/socials", "ann", "network=linkedin")).headers.get("location")!, "linkedin", "mine");
  const revokes = () => sent("https://www.linkedin.com/oauth/v2/revoke").length;
  let revoked = revokes();
  assert.equal((await connectAgain()).status, 303);
  assert.equal(revokes(), revoked, "a takeover revokes nothing at LinkedIn: it might end the new token too");
  const rows = () => q("SELECT company_id, owner_kind FROM social_account WHERE network = 'linkedin' AND account_id = 'li-ann' ORDER BY company_id");
  assert.deepEqual(rows(), [{ company_id: "gamma", owner_kind: "colleague" }, { company_id: "user:ann", owner_kind: "user" }]);
  const mine = String(q("SELECT account_key FROM social_account WHERE company_id = 'user:ann' AND account_id = 'li-ann'")[0].account_key);
  assert.ok([keys.acme, keys.beta].includes(mine), "the key of one she is in");
  for (const id of [bare, named, waits]) assert.deepEqual(JSON.parse(card("beta", id).payload).channels, [`linkedin:${mine}`]);
  assert.deepEqual(JSON.parse(card("beta", bare).payload)._targets, { [`linkedin:${mine}`]: "li-ann" });
  assert.equal(card("later", gone).result, "Cancelled: Ann connected the account as their own.");
  assert.ok(notes.includes("later: Ann connected a social account of the company as their own: 1 scheduled post from it was taken off."), notes.join("\n"));
  // A card that waited goes out on hers; so would the scheduled ones
  assert.equal((await approve("ann", "beta", waits)).status, 200);
  assert.equal(liPosts.at(-1), "urn:li:person:li-ann");
  // Disconnected: Beta has nothing of it, and what was approved doesn't go out
  await post("/api/account/socials", "ann", `key=${mine}`);
  assert.equal(revokes(), revoked + 1, "hers, now");
  assert.deepEqual(rows(), [{ company_id: "gamma", owner_kind: "colleague" }]);
  assert.ok(!(await usableAccounts(DB, "beta")).some((r) => r.account_id === "li-ann"));
  const before = liPosts.length;
  for (const co of ["beta", "later"] as const) await due(co);
  assert.equal(liPosts.length, before);
  for (const id of [bare, named]) assert.equal(card("beta", id).status, "rejected");
  main.prepare("DELETE FROM social_account WHERE network = 'linkedin' AND (owner_kind = 'colleague' OR account_id = 'li-other')").run();
  // A takeover whose DELETE failed: the company's old row goes when she disconnects, or is deleted
  for (const end of ["disconnected", "deleted"] as const) {
    await saveAccount(env, "beta", "linkedin", { profile, tokens: { access: "li-old-beta" }, grantId: "g-bob" });
    const prepare = DB.prepare;
    (DB as any).prepare = (sql: string) => {
      if (!/^DELETE FROM social_account/.test(sql)) return prepare(sql);
      DB.prepare = prepare;
      throw new Error("D1_ERROR");
    };
    assert.equal((await connectAgain()).status, 303);
    assert.equal(DB.prepare, prepare, "one failed");
    assert.deepEqual(rows(), [{ company_id: "beta", owner_kind: "founder" }, { company_id: "user:ann", owner_kind: "user" }]);
    revoked = revokes();
    const others = q("SELECT * FROM social_account WHERE company_id = 'user:ann' AND network <> 'linkedin'");
    if (end === "deleted") await forgetPersonalAccounts(env, "ann");
    else await post("/api/account/socials", "ann", `key=${key("ann", "linkedin")}`);
    assert.deepEqual(rows(), [], end);
    assert.equal(revokes(), revoked + 2, "both tokens");
    for (const r of end === "deleted" ? others : []) main.prepare(`INSERT INTO social_account (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`).run(...(Object.values(r) as any[]));
  }
  assert.equal((await connectAgain()).status, 303);
  main.prepare(`DELETE FROM "company" WHERE id = 'beta'`).run();
});

await test("a database error while the user is deleted: it throws, so the deletion is tried again, and then no token is left", async () => {
  const prepare = DB.prepare;
  (DB as any).prepare = (sql: string) => {
    if (!/^DELETE FROM social_account/.test(sql)) return prepare(sql);
    DB.prepare = prepare;
    throw new Error("D1_ERROR");
  };
  const n = own("ann").length;
  assert.ok(n > 1);
  await assert.rejects(() => forgetPersonalAccounts(env, "ann"));
  assert.ok(own("ann").length > 0);
  assert.equal(DB.prepare, prepare, "one failed");
  // Put back for the next check
  await forgetPersonalAccounts(env, "ann");
  assert.deepEqual(own("ann"), []);
});

await test("the user deleted: their accounts, tokens, links and record go, in every company", async () => {
  await connect("ann", (await post("/api/account/socials", "ann", "network=linkedin")).headers.get("location")!, "linkedin", "mine");
  await connect("ann", (await post("/api/account/socials", "ann", "network=x")).headers.get("location")!, "x", "mine");
  const id = await scheduled("Never", [`x:${key("ann", "x")}`]);
  const revoked = sent("https://www.linkedin.com/oauth/v2/revoke").length;
  assert.equal(await forgetPersonalAccounts(env, "ann"), 2);
  assert.deepEqual(own("ann"), []);
  assert.equal(sent("https://www.linkedin.com/oauth/v2/revoke").length, revoked + 1);
  assert.equal(card("gamma", id).status, "rejected");
  assert.deepEqual(q("SELECT COUNT(*) AS n FROM social_personal_post"), [{ n: 0 }]);
  assert.deepEqual(q("SELECT COUNT(*) AS n FROM social_connect_link WHERE company_id = 'user:ann'"), [{ n: 0 }]);
  assert.deepEqual(await listed("bob", "gamma", "x"), [["gamma_co", "founder", false]]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
