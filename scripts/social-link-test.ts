// Checks for the social link (src/capabilities/social/social-link.ts,
// migrations 0149 and 0180): node scripts/check.mjs social-link (also
// part of social and mcp). The real worker with D1 on Node's SQLite, the
// company tools on a fake company (app-fakes.ts), X, LinkedIn and Resend
// mocked at fetch.
// - The tool (connectSocial link): the default businesses (owned, with a
//   network not connected), named ones (owned, or run as an admin; never
//   another founder's), networks, days, list, revoke, the limits; only the
//   token's hash is stored.
// - The page: a row per business, a column per network (connected,
//   Connect, coming; TikTok on its own site), the brand info,
//   no address to sign up with and no codes, no referrer, never framed, a nonce for its one script,
//   the views limit; unknown, stopped and expired links; another site's
//   POST refused.
// - Connect: a one-time link bound to the contributor's browser (a cookie),
//   straight to the network; stored as the company's own account; the
//   company's note and activity; a network the company has an account on
//   already is never replaced (also when it got one meanwhile: the new
//   tokens revoked); a stopped link stops a sign-in started from it; a
//   business the founder lost is refused.
// - A network's mail with a code: in the inbox like any other, read and kept
//   nowhere else; <slug>+social@ still reaches the company.
// - The founder's emails: one when everything that can be connected is, a
//   daily digest of the rest.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { resolveCall } from "../src/mcp/tool-surface";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { socialLinkDigests, DEFAULT_LINK_NETWORKS } from "../src/capabilities/social/social-link";
import { saveAccount } from "../src/capabilities/social/social";
import { GAPS, connectableByAnyone } from "../src/platform/business-fit";
import { handleInboundMail, type InboundMail } from "../src/capabilities/email/inbound-mail";

const ROOT = process.env.OP_ROOT || process.cwd();
// TikTok as it will be once its app review passes (business-fit.ts says no today): its sign-in stays tested
const tiktokStatus = GAPS["social-networks"].networks!.find((n) => n.ids.includes("tiktok"))!;
tiktokStatus.everyone = true;
// ... and Reddit once it grants API access
GAPS["social-networks"].networks!.find((n) => n.ids.includes("reddit"))!.everyone = true;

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
main.exec(
  `CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, brand TEXT, context_line TEXT);`
);
main.exec(`CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT, app_name TEXT, env TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, updated_at TEXT, created_at TEXT, is_primary INTEGER);`);
main.exec(`CREATE TABLE company_app (company_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (company_id, name)) WITHOUT ROWID;`);
main.exec(
  `CREATE TABLE mail_domain (domain TEXT PRIMARY KEY, company_id TEXT NOT NULL, resend_domain_id TEXT, local_part TEXT NOT NULL DEFAULT 'hello', is_default INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', receiving INTEGER NOT NULL DEFAULT 0, records TEXT, created_at TEXT NOT NULL, verified_at TEXT, last_checked_at TEXT, catch_all TEXT NOT NULL DEFAULT 'inbox', catch_all_forward TEXT);`
);
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0072_members", "0085_company_audit", "0149_social_link", "0180_drop_social_link_code", "0184_personal_socials"]) migrate(m);
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
for (const [id, email] of [["u1", "founder@example.com"], ["u2", "other@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, now, now);
}
const company = (id: string, user: string, name: string, slug: string, at: string, more: { description?: string; line?: string } = {}) =>
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, description, context_line, method, created_at) VALUES (?, ?, ?, ?, ?, ?, 'describe', ?)`).run(id, user, name, slug, more.description ?? null, more.line ?? null, at);
company("c1", "u1", "Acme", "acme", "2026-01-01", { description: "Old text", line: "Fresh bread every morning, delivered by bike in Utrecht." });
company("c3", "u1", "Gamma", "gamma", "2026-01-02", { description: "Plants for offices" });
company("c2", "u2", "Beta", "beta", "2026-01-03");
company("c4", "u2", "Delta", "delta", "2026-01-04");
company("c5", "u2", "Epsilon", "epsilon", "2026-01-05");
// u1 runs Delta as an admin, Epsilon only as a member
main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c4', 'u1', 'admin', ?)`).run(now);
main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c5', 'u1', 'member', ?)`).run(now);
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl1', 'Claude', ?)`).run(now);
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g2', 'u2', 'c2', 'full', 'cl2', 'Claude', ?)`).run(now);
// Gamma receives mail on its own domain; Acme has a brand app
main.prepare(`INSERT INTO mail_domain (domain, company_id, is_default, status, receiving, created_at) VALUES ('gamma.example', 'c3', 1, 'verified', 1, ?)`).run(now);
main.prepare(`INSERT INTO company_app (company_id, name) VALUES ('c1', 'brand')`).run();

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

// ---------- The company, its DO's side, the worker ----------

const co = fakeCompany({ companyId: "c1" });
const notes: { company: string; what: string }[] = [];
const doStub = (id: string) => ({
  mcpAccountNote: async (what: string) => void notes.push({ company: id, what }),
  fetch: async () => Response.json({ id: "email-1" })
});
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
  TIKTOK_CLIENT_KEY: "tt-client",
  TIKTOK_CLIENT_SECRET: "tt-secret",
  COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => doStub(id) }
};
env.REDDIT_CLIENT_ID = "rd-client";
env.REDDIT_CLIENT_SECRET = "rd-secret";
const deps = () => ({ sql: co.sql, db: DB, env, apps: co.apps, companyId: "c1", companySlug: "acme", companyName: "Acme", paid: true, mailDryRun: false });
const caller: McpCaller = { userId: "u1", grantId: "g1", client: "Claude", origin: ORIGIN };
async function tool(name: string, args: Record<string, unknown> = {}, who: McpCaller = caller, d = deps()) {
  const r: any = await mcpRunTool(mcpContext(d, who), name, args);
  const text = r.content[0].text as string;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { isError: r.isError as boolean, text, json };
}
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
const formPost = (body: string, cookie?: string, site = "same-origin"): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": site, ...(cookie ? { cookie } : {}) },
  body
});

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
let xMe = { id: "1001", username: "acme_bakes" };
routes["https://api.x.com/2/oauth2/token"] = () => Response.json({ access_token: `xat-${xMe.id}`, refresh_token: `xrt-${xMe.id}`, expires_in: 7200, scope: "tweet.read tweet.write users.read offline.access media.write" });
routes["https://api.x.com/2/users/me"] = () => Response.json({ data: xMe });
routes["https://api.x.com/2/oauth2/revoke"] = () => Response.json({ revoked: true });
let liSub = "";
routes["https://www.linkedin.com/oauth/v2/accessToken"] = () => Response.json({ access_token: `li-access-${liSub}`, expires_in: 5184000, scope: "openid,profile,w_member_social" });
routes["https://api.linkedin.com/v2/userinfo"] = () => Response.json({ sub: liSub, name: "Someone" });
routes["https://www.linkedin.com/oauth/v2/revoke"] = () => new Response(null, { status: 200 });

routes["https://www.reddit.com/api/v1/access_token"] = () => Response.json({ access_token: `rd-${liSub}`, refresh_token: `rdr-${liSub}`, token_type: "bearer", expires_in: 86400, scope: "identity submit read" });
routes["https://www.reddit.com/api/v1/revoke_token"] = () => new Response(null, { status: 204 });
routes["https://oauth.reddit.com/api/v1/me"] = () => Response.json({ id: liSub.replace(/\W/g, ""), name: liSub.replace(/\W/g, "_") });

/** A page's own words (its heading and lines), for a failed check's message */
const words = (html: string) => (html.match(/<main>([\s\S]*)<\/main>/)?.[1] || html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
const linkRow = (id = linkId) => q("SELECT * FROM social_link WHERE id = ?", id)[0];
const accounts = (company: string) => q("SELECT network, account_id, owner_kind, handle FROM social_account WHERE company_id = ? ORDER BY rowid", company);

// ---------- The tool ----------

let url = "";
let path = "";
let linkId = "";
await test("connectSocial link: the founder's own businesses with a network not connected (never another founder's), the networks asked, the URL on a site the networks know; only the token's hash is stored", async () => {
  const r = await tool("socialLink", { networks: ["x", "linkedin", "reddit", "instagram", "tiktok"] });
  assert.equal(r.isError, false, r.text);
  url = r.json.url;
  assert.match(url, /^https:\/\/openpolsia\.com\/connect\/social-link\/opsl_[A-Za-z0-9_-]{43}$/);
  path = new URL(url).pathname;
  linkId = r.json.link;
  assert.deepEqual(r.json.businesses, [
    { company: "acme", name: "Acme" },
    { company: "gamma", name: "Gamma" }
  ]);
  assert.deepEqual(r.json.networks, ["x", "tiktok", "instagram", "reddit"], "never a LinkedIn profile: a person's own");
  assert.match((await tool("socialLink", { networks: ["linkedin"] })).text, /A LinkedIn profile is a person's own/);
  assert.deepEqual(r.json.coming, ["instagram"], "Meta's app isn't open to everyone (and has no keys here)");
  assert.ok(Date.parse(r.json.expiresAt) - Date.now() > 6.9 * 86400_000 && Date.parse(r.json.expiresAt) - Date.now() < 7.1 * 86400_000);
  assert.match(r.json.note, /connectSocial link with revoke/);
  const row = linkRow();
  assert.equal(row.id, linkId);
  assert.notEqual(row.id, url.split("/").pop(), "only the hash");
  assert.ok(!JSON.stringify(row).includes(url.split("/").pop()!));
  assert.deepEqual(JSON.parse(row.companies), ["c1", "c3"]);
  assert.equal(row.user_id, "u1");
  assert.equal(row.grant_id, "g1");
  assert.ok(DEFAULT_LINK_NETWORKS.includes("instagram") && !DEFAULT_LINK_NETWORKS.includes("linkedin"), "a business's own pages by default");
});

await test("connectSocial link: named businesses (an admin's too, never a member's or another founder's), days, list, revoke, the limits", async () => {
  const named = await tool("socialLink", { companies: ["delta", "c1"], networks: ["x"], days: 30 });
  assert.equal(named.isError, false, named.text);
  assert.deepEqual(named.json.businesses.map((b: any) => b.company), ["delta", "acme"]);
  assert.ok(Date.parse(named.json.expiresAt) - Date.now() > 29.9 * 86400_000);
  for (const other of ["epsilon", "beta", "nope"]) {
    const r = await tool("socialLink", { companies: [other] });
    assert.equal(r.isError, true, other);
    assert.match(r.text, /No business of the founder's/);
  }
  assert.equal((await tool("socialLink", { days: 31 })).isError, true, "at most 30 days");
  const listed = await tool("socialLink", { list: true });
  assert.deepEqual(
    listed.json.links.map((l: any) => [l.businesses, l.networks]),
    [
      [["Delta", "Acme"], ["x"]],
      [["Acme", "Gamma"], ["x", "tiktok", "instagram", "reddit"]]
    ]
  );
  // Through the listed tool: connectSocial with action link
  const working = await mcpToolListWithoutCompany();
  const via = resolveCall("connectSocial", { action: "link", revoke: named.json.link }, working);
  assert.equal(via.name, "socialLink");
  assert.deepEqual(via.args, { revoke: named.json.link });
  const rv = await tool("socialLink", { revoke: named.json.link });
  assert.equal(rv.json.revoked, true, rv.text);
  assert.equal((await tool("socialLink", { revoke: named.json.link })).isError, true, "once");
  assert.equal((await tool("socialLink", { revoke: linkId }, { userId: "u2", grantId: "g2", client: "Claude", origin: ORIGIN }, { ...deps(), companyId: "c2", companySlug: "beta", companyName: "Beta" })).isError, true, "only the founder's own");
  assert.equal((await tool("socialLink", { list: true })).json.links.length, 1);
  // Open links at once: 5
  const made: string[] = [];
  for (let i = 0; i < 4; i++) made.push((await tool("socialLink", { companies: ["acme", "delta"], networks: ["x"] })).json.link);
  const sixth = await tool("socialLink", { companies: ["acme", "delta"], networks: ["x"] });
  assert.equal(sixth.isError, true);
  assert.match(sixth.text, /5 social links are open/);
  for (const l of made) await tool("socialLink", { revoke: l });
  // One business: a new link replaces this founder's open one for it alone (the panel's button), never a link with others on it
  const one = await tool("socialLink", { companies: ["acme"], networks: ["x"] });
  const again = await tool("socialLink", { companies: ["acme"], networks: ["x", "reddit"] });
  assert.deepEqual(again.json.replaced, [one.json.link]);
  assert.match(again.json.note, /^It replaces the earlier open link/);
  assert.equal(main.prepare("SELECT revoked_at FROM social_link WHERE id = ?").get(one.json.link)?.revoked_at != null, true);
  assert.deepEqual((await tool("socialLink", { list: true })).json.links.map((l: any) => l.link).sort(), [again.json.link, linkId].sort());
  await tool("socialLink", { revoke: again.json.link });
  // (Those two off today's 10, for the tests below)
  main.prepare("UPDATE daily_cap SET n = n - 2 WHERE kind LIKE 'social_links:%'").run();
  // Every business the founder owns has the networks asked for: nothing to make
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, token_enc, grant_id, connected_at, updated_at, owner_kind) VALUES ('c1', 'mastodon', 'm1', 't', 'g1', ?, ?, 'founder'), ('c3', 'mastodon', 'm2', 't', 'g1', ?, ?, 'founder')`).run(now, now, now, now);
  const none = await tool("socialLink", { networks: ["mastodon"] });
  assert.equal(none.isError, true);
  assert.match(none.text, /has these networks connected already/);
  main.prepare("DELETE FROM social_account WHERE network = 'mastodon'").run();
});

// ---------- The page ----------

await test("the page: a row per business, a column per network, the brand info, no sign-up address and no codes; coming and TikTok's own site; no referrer, never framed, one script with a nonce", async () => {
  const res = await call(url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /frame-ancestors 'none'/);
  // The Connect form's answer redirects on to the network: the browser checks that too
  assert.match(csp, /form-action 'self' https:;/);
  const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)![1];
  assert.equal([...html.matchAll(/<script/g)].length, 1);
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.match(html, /<th>Business<\/th><th>X<\/th><th>TikTok<\/th><th>Instagram<\/th><th>Reddit<\/th>/);
  // Acme: Connect for Reddit and X, TikTok on firmkit.cc, Instagram coming
  const acme = html.match(/<tr><td class="biz"><a href="#acme">Acme<\/a><\/td>([\s\S]*?)<\/tr>/)![1];
  assert.match(acme, /data-n="Reddit"><form method="post" target="_blank"><input type="hidden" name="company" value="c1"><input type="hidden" name="network" value="reddit"><button/);
  assert.match(acme, new RegExp(`data-n="TikTok"><a href="https://firmkit\\.cc${path}#acme" target="_blank"`));
  assert.match(acme, /data-n="Instagram"><span class="dim">coming<\/span>/);
  // The brand info: the one-liner as bio (150 at most), website, logo from the brand app
  assert.match(html, /value="Fresh bread every morning, delivered by bike in Utrecht\." readonly/);
  assert.match(html, /value="https:\/\/acme\.openpolsia\.app" readonly/);
  // No address to sign up with, and nothing that shows a code
  assert.ok(!/\+social@|social@gamma|sign-up email/i.test(html));
  assert.ok(!html.includes("<iframe"));
  assert.equal((await call(`${url}/codes`)).status, 404);
  assert.match(html, /Don't add your own phone number as a second factor/);
  assert.match(html, /<img class="logo" src="https:\/\/brand--acme\.openpolsia\.app\/icon\.png"/);
  assert.match(html, /value="Plants for offices" readonly/);
  assert.ok(!html.includes("Delta") && !html.includes("Beta"), "only the link's businesses");
  // Nothing of the founder's: no email, no tokens
  assert.ok(!html.includes("founder@example.com"));
  // TikTok on its own site: the same page, TikTok's cell a Connect button there
  const tt = await call(`https://firmkit.cc${path}`);
  assert.equal(tt.status, 200);
  assert.match(await tt.text(), /data-n="TikTok"><form method="post"/);
});

await test("the page: unknown, stopped and expired links; another site's form; the views limit", async () => {
  assert.equal((await call(`${ORIGIN}/connect/social-link/opsl_${"A".repeat(43)}`)).status, 404);
  assert.equal((await call(`${ORIGIN}/connect/social-link/nope`)).status, 404);
  const other = await call(url, formPost("company=c1&network=x", undefined, "cross-site"));
  assert.equal(other.status, 403);
  const extra = (await tool("socialLink", { companies: ["acme"], networks: ["x"] })).json;
  main.prepare("UPDATE social_link SET expires_at = ? WHERE id = ?").run(Date.now() - 1, extra.link);
  const late = await call(extra.url);
  assert.equal(late.status, 410);
  assert.match(await late.text(), /expired/);
  // The connection that made it revoked: the link stops
  main.prepare("UPDATE social_link SET expires_at = ? WHERE id = ?").run(Date.now() + 86400_000, extra.link);
  main.prepare("UPDATE mcp_grant SET revoked_at = ? WHERE id = 'g1'").run(now);
  assert.equal((await call(extra.url)).status, 410);
  main.prepare("UPDATE mcp_grant SET revoked_at = NULL WHERE id = 'g1'").run();
  assert.equal((await call(extra.url)).status, 200);
  // Views a day
  const day = new Date().toISOString().slice(0, 10);
  main.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, ?, 1000)`).run(day, `social_link_views:${extra.link}`);
  assert.equal((await call(extra.url)).status, 429);
  await tool("socialLink", { revoke: extra.link });
});

// ---------- Connect ----------

let cookie = "";
await test("Connect X for Acme: a one-time link bound to this browser, straight to X; stored as the company's own account; its note, its activity, the link's log", async () => {
  const post = await call(url, formPost("company=c1&network=x"));
  assert.equal(post.status, 303, await post.clone().text());
  const to = post.headers.get("location")!;
  assert.match(to, /^\/connect\/x\/opsc_[A-Za-z0-9_-]{43}$/);
  assert.equal(post.headers.get("referrer-policy"), "no-referrer");
  cookie = (post.headers.get("set-cookie") || "").split(";")[0];
  assert.match(cookie, /^op_invite=[A-Za-z0-9_-]{43}$/);
  const link = q("SELECT * FROM social_connect_link WHERE social_link_id IS NOT NULL")[0];
  assert.equal(link.social_link_id, linkId);
  assert.equal(link.company_id, "c1");
  assert.equal(link.grant_id, "g1");
  assert.match(link.browser_hash, /^[a-f0-9]{64}$/);
  // Another browser (none, or another cookie) can't use it; no sign-in of ours is needed
  assert.equal((await call(ORIGIN + to)).status, 403);
  assert.equal((await call(ORIGIN + to, { headers: { cookie: "op_invite=" + "B".repeat(43) } })).status, 403);
  const go = await call(ORIGIN + to, { headers: { cookie } });
  assert.equal(go.status, 302);
  assert.match(go.headers.get("location")!, /^https:\/\/x\.com\/i\/oauth2\/authorize\?/);
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  xMe = { id: "1001", username: "acme_bakes" };
  const cb = await call(`${ORIGIN}/connect/x/callback?state=${st}&code=c`, { headers: { cookie } });
  const text = await cb.text();
  assert.equal(cb.status, 200, words(text));
  assert.match(text, /Connected <b>@acme_bakes<\/b> \(X\) to <b>Acme<\/b>\. Posts go out from it only once the company owner approves them\./);
  assert.deepEqual(accounts("c1"), [{ network: "x", account_id: "1001", owner_kind: "founder", handle: "acme_bakes" }]);
  assert.match(notes.at(-1)!.what, /^connected via social link by contributor: the company's X account `@acme_bakes` \(x:[a-f0-9]{10}\)$/);
  assert.equal(notes.at(-1)!.company, "c1");
  const audit = q("SELECT * FROM company_audit WHERE company_id = 'c1' AND action = 'socialConnect'").at(-1);
  assert.equal(audit.actor_kind, "colleague");
  assert.equal(audit.actor_label, "social link (contributor)");
  assert.equal(audit.via, "link");
  const log = JSON.parse(linkRow().log);
  assert.deepEqual(log.map((x: any) => [x.c, x.n, x.w]), [["c1", "x", "@acme_bakes"]]);
  // The grid shows it
  assert.match(await (await call(url)).text(), /data-n="X"><span class="ok">✓ @acme_bakes<\/span>/);
});

await test("the contributor never replaces an account: Connect on a connected network is refused, and a sign-in that ends after the company got one meanwhile stores nothing (its tokens revoked)", async () => {
  const again = await call(url, formPost("company=c1&network=x", cookie));
  assert.equal(again.status, 409);
  assert.match(await again.text(), /X is connected already/);
  // Gamma: Connect X, then the founder connects their own X meanwhile
  const post = await call(url, formPost("company=c3&network=x", cookie));
  assert.equal(post.status, 303);
  const go = await call(ORIGIN + post.headers.get("location")!, { headers: { cookie } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  main
    .prepare(`INSERT INTO social_account (company_id, network, account_id, handle, token_enc, grant_id, connected_at, updated_at, owner_kind) VALUES ('c3', 'x', '1002', 'gamma_own', 'sealed', 'g1', ?, ?, 'founder')`)
    .run(now, now);
  xMe = { id: "1003", username: "gamma_other" };
  const revBefore = sent("https://api.x.com/2/oauth2/revoke").length;
  const cb = await call(`${ORIGIN}/connect/x/callback?state=${st}&code=c`, { headers: { cookie } });
  assert.equal(cb.status, 409);
  assert.match(await cb.text(), /Gamma has a X account already: only its owner changes it\./);
  assert.deepEqual(accounts("c3").map((a) => a.account_id), ["1002"], "the company's own stays");
  assert.deepEqual(
    sent("https://api.x.com/2/oauth2/revoke").slice(revBefore).map((s) => form(s).token).sort(),
    ["xat-1003", "xrt-1003"]
  );
  main.prepare("DELETE FROM social_account WHERE company_id = 'c3'").run();
});

await test("a stopped link stops a sign-in started from it; a business the founder lost is refused; a network not on the link is refused", async () => {
  const post = await call(url, formPost("company=c1&network=reddit", cookie));
  assert.equal(post.status, 303);
  const go = await call(ORIGIN + post.headers.get("location")!, { headers: { cookie } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  main.prepare("UPDATE social_link SET revoked_at = ? WHERE id = ?").run(Date.now(), linkId);
  liSub = "acme-li";
  const tok0 = sent("https://www.reddit.com/api/v1/access_token").length;
  const cb = await call(`${ORIGIN}/connect/reddit/callback?state=${st}&code=c`, { headers: { cookie } });
  assert.equal(cb.status, 410);
  assert.match(await cb.text(), /The owner stopped this link/);
  assert.equal(sent("https://www.reddit.com/api/v1/access_token").length, tok0, "no code exchanged");
  assert.equal(accounts("c1").filter((a) => a.network === "reddit").length, 0);
  assert.equal((await call(url)).status, 410);
  main.prepare("UPDATE social_link SET revoked_at = NULL WHERE id = ?").run(linkId);
  // Not on the link: Beta, Pinterest
  assert.equal((await call(url, formPost("company=c2&network=x", cookie))).status, 403);
  assert.equal((await call(url, formPost("company=c1&network=pinterest", cookie))).status, 400);
  assert.equal((await call(url, formPost("company=c1&network=instagram", cookie))).status, 400, "coming");
  // The founder no longer runs Gamma (handed over): its row goes, its Connect refused
  main.prepare("UPDATE company SET user_id = 'u2' WHERE id = 'c3'").run();
  const html = await (await call(url)).text();
  assert.ok(!html.includes("Gamma"));
  assert.equal((await call(url, formPost("company=c3&network=x", cookie))).status, 403);
  main.prepare("UPDATE company SET user_id = 'u1' WHERE id = 'c3'").run();
});

// ---------- Mail from the networks ----------

/** An email as inbound-mail.ts makes it (through Resend: its DMARC result) */
const inbound = (to: string, from: string, subject: string, text: string, dmarc = "pass"): InboundMail => ({
  from,
  fromHeaders: [from],
  envelopeFrom: from,
  to,
  subject,
  text,
  headers: new Headers() as any,
  messageId: "<m@x>",
  references: "",
  authentication: { spf: "pass", dkim: "pass", dmarc },
  resendFrom: from
});

await test("a network's code by email: the inbox gets it like any mail; nothing of it is read or kept anywhere else", async () => {
  const acme = { id: "c1", slug: "acme", user_id: "u1" };
  const stored: string[] = [];
  const envMail = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (stored.push(await r.text()), Response.json({ id: "e1" })), mcpAccountNote: async () => {} }) } };
  const open = (await tool("socialLink", { companies: ["acme"], networks: ["instagram"] })).json;
  await handleInboundMail(envMail, acme, inbound("acme+social@openpolsia.app", "security@mail.instagram.com", "123456 is your Instagram code", "Hi, someone tried to sign up for Instagram. Enter this confirmation code: 123456."));
  assert.equal(stored.length, 1, "in the inbox");
  assert.equal(q("SELECT name FROM sqlite_master WHERE name = 'social_link_code'").length, 0, "no table for codes (migration 0180)");
  assert.ok(!(await (await call(open.url)).text()).includes("123456"));
  await tool("socialLink", { revoke: open.link });
});

await test("the address new accounts got before reaches the company (Cloudflare Email Routing): <slug>+social@ like <slug>@", async () => {
  const raw = [
    "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=accounts.google.com",
    "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=accounts.google.com",
    "From: noreply@accounts.google.com",
    "To: acme+social@openpolsia.app",
    "Subject: Verify your email address",
    "Content-Type: text/plain",
    "",
    "Use this code to verify your email address for your new Google Account: 638201"
  ].join("\r\n");
  let rejected = "";
  const message: any = {
    from: "noreply@accounts.google.com",
    to: "acme+social@openpolsia.app",
    headers: new Headers({ from: "noreply@accounts.google.com", subject: "Verify your email address", "content-type": "text/plain" }),
    raw: new Response(raw).body,
    rawSize: raw.length,
    setReject: (why: string) => void (rejected = why)
  };
  await (worker as any).email(message, env, ctx);
  await Promise.all(pending.splice(0));
  assert.equal(rejected, "", "an account made with it before keeps getting its mail");
});

await test("two sign-ins at once can't both add the company's account: the check is in the one statement that adds it", async () => {
  const profile = { id: "li-race-2", name: "Race" };
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, token_enc, grant_id, connected_at, updated_at, owner_kind) VALUES ('c4', 'linkedin', 'li-race-1', 't', 'g1', ?, ?, 'founder')`).run(now, now);
  const r = await saveAccount(env, "c4", "linkedin", { profile, tokens: { access: "a" }, grantId: "g1", noReplace: true });
  assert.ok("error" in r && /only its owner changes it/.test(r.error), JSON.stringify(r));
  main.prepare("DELETE FROM social_account WHERE company_id = 'c4'").run();
  const ok = await saveAccount(env, "c4", "linkedin", { profile, tokens: { access: "a" }, grantId: "g1", noReplace: true });
  assert.ok("key" in ok);
  // The same account again renews it
  assert.ok("key" in (await saveAccount(env, "c4", "linkedin", { profile, tokens: { access: "b" }, grantId: "g1", noReplace: true })));
  main.prepare("DELETE FROM social_account WHERE company_id = 'c4'").run();
});

// ---------- The founder's emails ----------

await test("the founder: one email once everything that can be connected is (coming networks aside), and a daily digest of what was connected", async () => {
  // Only Reddit and X can be connected now on openpolsia.com... TikTok too (on firmkit.cc); Instagram is coming
  assert.equal(connectableByAnyone("instagram"), false);
  assert.equal(connectableByAnyone("tiktok"), true);
  assert.equal(connectableByAnyone("reddit"), true, "opened at the top");
  const before = mails.length;
  const connect = async (company: string, network: "x" | "reddit" | "tiktok", origin = ORIGIN) => {
    const post = await call(`${origin}${path}`, formPost(`company=${company}&network=${network}`, cookie));
    assert.equal(post.status, 303, `${company} ${network}: ${await post.clone().text()}`);
    const c = (post.headers.get("set-cookie") || "").split(";")[0] || cookie;
    const go = await call(origin + post.headers.get("location")!, { headers: { cookie: c } });
    const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
    const cb = await call(`${origin}/connect/${network}/callback?state=${st}&code=c`, { headers: { cookie: c } });
    assert.equal(cb.status, 200, words(await cb.clone().text()));
    return c;
  };
  liSub = "acme-li";
  await connect("c1", "reddit");
  xMe = { id: "1004", username: "gamma_plants" };
  await connect("c3", "x");
  liSub = "gamma-li";
  await connect("c3", "reddit");
  assert.equal(mails.length, before, "TikTok still open: no email yet");
  // TikTok on firmkit.cc (its own cookie there)
  routes["https://open.tiktokapis.com/v2/oauth/token/"] = () => Response.json({ access_token: "tt-acc", refresh_token: "tt-ref", expires_in: 86400, refresh_expires_in: 86400 * 365, open_id: "tt-open", scope: "user.info.basic,video.publish" });
  routes["https://open.tiktokapis.com/v2/user/info/"] = () => Response.json({ data: { user: { open_id: "tt-open", display_name: "Acme" } }, error: { code: "ok" } });
  routes["https://open.tiktokapis.com/v2/post/publish/creator_info/query/"] = () =>
    Response.json({ data: { creator_username: "acmebakes", creator_nickname: "Acme", privacy_level_options: ["SELF_ONLY"], comment_disabled: false, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 600 }, error: { code: "ok" } });
  const tiktokCookie = await connect("c1", "tiktok", "https://firmkit.cc");
  routes["https://open.tiktokapis.com/v2/user/info/"] = () => Response.json({ data: { user: { open_id: "tt-open-2", display_name: "Gamma" } }, error: { code: "ok" } });
  const post = await call(`https://firmkit.cc${path}`, formPost("company=c3&network=tiktok", tiktokCookie));
  const go = await call("https://firmkit.cc" + post.headers.get("location")!, { headers: { cookie: tiktokCookie } });
  const st = new URL(go.headers.get("location")!).searchParams.get("state")!;
  const cb = await call(`https://firmkit.cc/connect/tiktok/callback?state=${st}&code=c`, { headers: { cookie: tiktokCookie } });
  assert.equal(cb.status, 200, await cb.clone().text());
  const done = mails.slice(before);
  assert.equal(done.length, 1, JSON.stringify(done.map((m) => m.subject)));
  assert.deepEqual(done[0].to, ["founder@example.com"]);
  assert.equal(done[0].subject, "Your social accounts are connected");
  assert.match(done[0].text, /- Acme: X \(@acme_bakes\)/);
  assert.match(done[0].text, /- Gamma: Reddit/);
  assert.ok(linkRow().done_at > 0);
  // The daily digest: nothing new since the "all connected" email
  assert.equal(await socialLinkDigests(env), 0);
  // A link with connects and no "done" yet: one digest a day
  const other = (await tool("socialLink", { companies: ["delta"], networks: ["x", "reddit"] })).json;
  main.prepare("UPDATE social_link SET log = ? WHERE id = ?").run(JSON.stringify([{ c: "c4", n: "x", w: "@delta", at: Date.now() - 1000 }]), other.link);
  assert.equal(await socialLinkDigests(env), 1);
  const digest = mails.at(-1);
  assert.equal(digest.subject, "Social link: 1 account connected");
  assert.match(digest.text, /- Delta: X \(@delta\)/);
  assert.equal(await socialLinkDigests(env), 0, "once a day");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
