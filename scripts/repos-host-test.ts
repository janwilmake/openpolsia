// Tests for the repos host (src/repos-host.ts, the /repos-host routes in
// src/repos.ts, src/pages/repos-host.ts): host parsing, private repos
// hidden, the clone proxy allowing only upload-pack, owner sign-in, and
// escaping. Node's built-in SQLite stands in for the Durable Object's and
// for D1; Artifacts and the upstream Git server are fakes.
// Run: npm run check:repos (scripts/check-repos.mjs bundles this).
// The Documents list's repo links are checked in scripts/check-dashboard.mjs.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { parseAppHost } from "../src/apps";
import {
  parseReposHost,
  gitRoute,
  proxyGit,
  handleReposHost,
  signToken,
  verifyToken,
  safeReturnPath,
  OWNER_PURPOSE,
  HANDOFF_PURPOSE,
  OWNER_COOKIE,
  ipLimitKey,
  type GitProxyDeps
} from "../src/repos-host";
import { REPO_TABLE_SQL, REPO_HANDOFF_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL, handleRepoHostRoute, reposPromptSection, repoTools, type RepoCtx } from "../src/repos";
import { MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import { reposListPageHTML, repoPageHTML } from "../src/pages/repos-host";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 6).join("\n  "));
  }
}

const EVIL = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
const SECRET = "art_v1_SECRET";

// ---------- Fakes ----------

function doSql() {
  const raw = new DatabaseSync(":memory:");
  return {
    raw,
    exec(query: string, ...b: any[]) {
      const rows: any[] = b.length === 0 && query.trim().split(";").filter((s) => s.trim()).length > 1 ? (raw.exec(query), []) : (raw.prepare(query).all(...b) as any[]);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows });
    }
  };
}

function d1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    CREATE TABLE session (id TEXT, "userId" TEXT, "expiresAt" TEXT);`);
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (raw.prepare(q).get(...args) as any) ?? null,
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: raw.prepare(q).all(...args) })
  });
  return { raw, prepare: (q: string) => stmt(q) } as any;
}

function fakeArtifacts() {
  const tokens: any[] = [];
  let n = 0;
  const repo = (name: string) => ({
    info: async () => ({ remote: `https://acct.artifacts.example/git/ns/${name}.git` }),
    createToken: async (scope: string, ttl: number) => {
      const t = { id: "tok" + ++n, plaintext: `${SECRET}${n}?expires=9`, scope, state: "active", createdAt: "", expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
      tokens.push(t);
      return t;
    },
    revokeToken: async (id: string) => {
      const t = tokens.find((x) => x.id === id || x.plaintext === id);
      if (t && t.state === "active") return (t.state = "revoked"), true;
      return false;
    },
    listTokens: async () => ({ tokens: tokens.map(({ plaintext, ...t }) => t), total: tokens.length }),
    log: async () => [{ hash: "c".repeat(40), message: `Add ${EVIL}\nmore`, committedAt: 1764500000, author: { name: "x" } }],
    [Symbol.dispose]() {}
  });
  const calls = { log: 0 };
  const wrapped = (name: string) => {
    const r = repo(name);
    return { ...r, log: async () => (calls.log++, r.log()) };
  };
  return { tokens, calls, artifacts: { get: async (name: string) => wrapped(name) } as any };
}

function setup() {
  const sql = doSql();
  sql.exec(REPO_TABLE_SQL);
  sql.exec(REPO_HANDOFF_TABLE_SQL);
  sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  const files = (paths: string[]) => JSON.stringify(Object.fromEntries(paths.map((p) => [p, "b".repeat(40)])));
  const add = (name: string, folder: string, isPublic: number, commit: string | null, paths: string[] = []) =>
    sql.exec(
      "INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, last_commit_at, last_message, tree_sha, files, public) VALUES (?, ?, ?, '', ?, ?, ?, ?, NULL, ?, ?)",
      name, `c1--${name}`, folder, "2026-11-30T10:00:00.000Z", commit, commit ? "2026-11-30T10:00:00.000Z" : null, commit ? `msg ${EVIL}` : null, files(paths), isPublic
    );
  add("secret", "apps/booking", 0, "a".repeat(40), ["index.js", `${EVIL}.txt`]);
  add("open", "", 1, "b".repeat(40), ["apps/site/index.html", "Mission"]);
  add("empty", "website", 1, null);
  add("everything", "", 0, "d".repeat(40), ["Mission"]);
  const db = d1();
  db.raw.prepare("INSERT INTO company VALUES ('c1', 'acme', ?, 'u1')").run(`Acme ${EVIL}`);
  db.raw.prepare("INSERT INTO session VALUES ('s1', 'u1', ?)").run(new Date(Date.now() + 86400000).toISOString());
  const fa = fakeArtifacts();
  const ctx: RepoCtx = { sql, db, artifacts: fa.artifacts, companyId: "c1", companySlug: "acme", authSecret: "test-secret" };
  const env = {
    DB: db,
    BETTER_AUTH_SECRET: "test-secret",
    BETTER_AUTH_URL: "https://openpolsia.com",
    COMPANY_DO: { idFromName: (id: string) => id, get: () => ({ fetch: (req: Request) => handleRepoHostRoute(ctx, req, new URL(req.url)) }) }
  } as any;
  return { sql, db, env, ctx, fa };
}

const host = { slug: "acme", local: false };
const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => new Request("https://acme-repos.openpolsia.com" + path, init);
const ownerCookie = async (o: Partial<{ c: string; u: string; s: string; exp: number }> = {}) =>
  `${OWNER_COOKIE}=${await signToken("test-secret", OWNER_PURPOSE, { c: "c1", u: "u1", s: "s1", exp: Date.now() + 3600_000, ...o })}`;

// Upstream Git server (global fetch, as the worker uses it)
const upstreamCalls: { url: string; init: any }[] = [];
let upstream: (url: string, init: any) => Response = () => new Response("x");
(globalThis as any).fetch = async (url: string, init: any) => {
  upstreamCalls.push({ url: String(url), init });
  return upstream(String(url), init);
};
const advert = () => new Response("001e# service=git-upload-pack\n0000", { headers: { "Content-Type": "application/x-git-upload-pack-advertisement" } });

// ---------- Host names ----------

await test("repos host: <slug>-repos parses, nothing else does", () => {
  assert.deepEqual(parseReposHost("acme-repos.openpolsia.com"), { slug: "acme", local: false });
  assert.deepEqual(parseReposHost("acme_co_1a2b-repos.openpolsia.com"), { slug: "acme_co_1a2b", local: false });
  assert.equal(parseReposHost("acme-repos.localhost.localhost"), null, "dev hosts only in wrangler dev");
  assert.deepEqual(parseReposHost("acme-repos.localhost.localhost", true), { slug: "acme", local: true });
  for (const h of ["acme.openpolsia.com", "repos.openpolsia.com", "-repos.openpolsia.com", "site--acme-repos.openpolsia.com", "acme--repos.openpolsia.com", "a-b-repos.openpolsia.com", "acme-repos.example.com", "acme-repos.openpolsia.com.evil.com", "x.acme-repos.openpolsia.com", "acme-reposx.openpolsia.com"]) {
    assert.equal(parseReposHost(h), null, h);
  }
});

await test("repos host is never an app host or a company slug", () => {
  assert.equal(parseAppHost("acme-repos.openpolsia.com"), null);
  assert.equal(parseAppHost("site--acme-repos.openpolsia.com"), null, "slug with '-' is refused");
  assert.equal(/^[a-z0-9_]+$/.test("acme-repos"), false, "slugs have no '-'");
  // and app hosts stay app hosts
  assert.deepEqual(parseAppHost("booking--acme.openpolsia.com"), { app: "booking", slug: "acme", env: "production" });
});

await test("return paths after sign-in stay on the host", () => {
  assert.equal(safeReturnPath("/booking"), "/booking");
  assert.equal(safeReturnPath("/"), "/");
  for (const r of ["//evil.com", "https://evil.com", "/\\evil.com", "/a/b", "/_/api/x/public", "booking", "/%2F%2Fevil", null]) assert.equal(safeReturnPath(r as any), "/", String(r));
});

// ---------- Signed tokens ----------

await test("handoff and owner tokens: signed, purpose-bound, expiring", async () => {
  const claims = { c: "c1", u: "u1", s: "s1", exp: Date.now() + 60_000, n: "n".repeat(24) };
  const t = await signToken("k", HANDOFF_PURPOSE, claims);
  assert.deepEqual(await verifyToken("k", HANDOFF_PURPOSE, t), claims);
  assert.equal(await verifyToken("k", OWNER_PURPOSE, t), null, "a handoff token is no owner cookie");
  assert.equal(await verifyToken("other", HANDOFF_PURPOSE, t), null, "wrong key");
  const [body, sig] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ ...claims, u: "u2" })).toString("base64url");
  assert.equal(await verifyToken("k", HANDOFF_PURPOSE, forged + "." + sig), null, "tampered");
  assert.equal(await verifyToken("k", HANDOFF_PURPOSE, body), null, "no signature");
  assert.equal(await verifyToken("k", HANDOFF_PURPOSE, await signToken("k", HANDOFF_PURPOSE, { ...claims, exp: Date.now() - 1 })), null, "expired");
  assert.equal(await verifyToken("", HANDOFF_PURPOSE, t), null, "no secret, no owner");
});

// ---------- Git routes: only upload-pack ----------

await test("git routes: only info/refs?service=git-upload-pack (GET) and git-upload-pack (POST)", () => {
  const r = (m: string, p: string, q = "") => gitRoute(m, p, new URLSearchParams(q));
  assert.deepEqual(r("GET", "/booking/info/refs", "service=git-upload-pack"), { kind: "refs", repo: "booking" });
  assert.deepEqual(r("GET", "/booking.git/info/refs", "service=git-upload-pack"), { kind: "refs", repo: "booking.git" });
  assert.deepEqual(r("POST", "/booking/git-upload-pack"), { kind: "upload-pack", repo: "booking" });
  const refused = (x: any, status: number) => assert.ok(x && x.kind === "refused" && x.status === status, JSON.stringify(x));
  refused(r("GET", "/booking/info/refs", "service=git-receive-pack"), 403);
  refused(r("POST", "/booking/git-receive-pack"), 403);
  refused(r("GET", "/booking/git-receive-pack"), 403);
  refused(r("POST", "/booking/info/refs", "service=git-upload-pack"), 405);
  refused(r("GET", "/booking/git-upload-pack"), 405);
  refused(r("PUT", "/booking/git-upload-pack"), 405);
  refused(r("GET", "/booking/info/refs"), 403); // dumb protocol
  refused(r("GET", "/booking/HEAD"), 404);
  refused(r("GET", "/booking/objects/info/packs"), 404);
  refused(r("GET", "/booking/objects/ab/cdef"), 404);
  refused(r("GET", "/", "service=git-receive-pack"), 403);
  refused(r("GET", "/x/y", "service=git-upload-pack"), 404);
  refused(r("GET", "/..%2F/info/refs", "service=git-upload-pack"), 404);
  assert.equal(r("GET", "/booking"), null, "a page");
  assert.equal(r("GET", "/"), null);
});

function deps(o: Partial<GitProxyDeps> = {}): GitProxyDeps & { calls: any[] } {
  const calls: any[] = [];
  return {
    calls,
    credentials: async () => ({ remote: "https://up.example/git/ns/r.git", token: SECRET + "1?expires=9" }),
    reserve: async (_kind) => true,
    fetch: (async (url: string, init: any) => (calls.push({ url, init }), advert())) as any,
    ...o
  };
}

await test("proxy: refs goes upstream with the token as a header, never back", async () => {
  const d = deps();
  const res = await proxyGit(req("/r/info/refs?service=git-upload-pack", { headers: { "Git-Protocol": "version=2", Authorization: "Basic eDp5", Cookie: "a=b" } }), { kind: "refs", repo: "r" }, d);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/x-git-upload-pack-advertisement");
  const text = await res.text();
  assert.ok(text.includes("service=git-upload-pack") && !text.includes(SECRET));
  assert.equal(d.calls[0].url, "https://up.example/git/ns/r.git/info/refs?service=git-upload-pack");
  const h = d.calls[0].init.headers as Headers;
  assert.equal(h.get("authorization"), `Bearer ${SECRET}1?expires=9`, "server-side token");
  assert.equal(h.get("git-protocol"), "version=2");
  assert.equal(h.get("cookie"), null, "visitor cookies don't go upstream");
  assert.equal(d.calls[0].init.redirect, "manual", "a redirect can't carry the token elsewhere");
  for (const [k, v] of res.headers) assert.ok(!v.includes(SECRET), k);
});

await test("proxy: upstream errors are not passed on (no token echo)", async () => {
  for (const status of [400, 401, 404, 500]) {
    const d = deps({ fetch: (async () => new Response(`bad token ${SECRET}1`, { status })) as any });
    const res = await proxyGit(req("/r/git-upload-pack", { method: "POST", body: "0000", headers: { "Content-Type": "application/x-git-upload-pack-request" } }), { kind: "upload-pack", repo: "r" }, d);
    const text = await res.text();
    assert.ok(res.status >= 400 && !text.includes(SECRET), `${status} -> ${res.status} ${text}`);
  }
  // A 200 with the wrong content type isn't passed on either
  const d = deps({ fetch: (async () => new Response(`<html>${SECRET}</html>`, { headers: { "Content-Type": "text/html" } })) as any });
  const res = await proxyGit(req("/r/info/refs?service=git-upload-pack"), { kind: "refs", repo: "r" }, d);
  assert.equal(res.status, 502);
  assert.ok(!(await res.text()).includes(SECRET));
});

await test("proxy: a revoked token is replaced once (refs)", async () => {
  let n = 0;
  const refreshes: boolean[] = [];
  const d = deps({
    credentials: async (refresh) => (refreshes.push(refresh), { remote: "https://up.example/r.git", token: refresh ? "new" : "old" }),
    fetch: (async (_u: string, init: any) => (++n === 1 ? new Response("no", { status: 401 }) : (assert.equal(init.headers.get("authorization"), "Bearer new"), advert()))) as any
  });
  const res = await proxyGit(req("/r/info/refs?service=git-upload-pack"), { kind: "refs", repo: "r" }, d);
  assert.equal(res.status, 200);
  assert.deepEqual(refreshes, [false, true]);
});

await test("proxy: private or missing repo, daily cap, sizes, content type", async () => {
  const pack = (body: BodyInit, headers: Record<string, string> = { "Content-Type": "application/x-git-upload-pack-request" }) =>
    req("/r/git-upload-pack", { method: "POST", body, headers });
  const route = { kind: "upload-pack" as const, repo: "r" };
  assert.equal((await proxyGit(pack("0000"), route, deps({ credentials: async () => null }))).status, 404);
  let reserved = 0;
  assert.equal((await proxyGit(pack("0000"), route, deps({ credentials: async () => null, reserve: async () => (reserved++, true) }))).status, 404);
  assert.equal(reserved, 0, "a private repo takes no place of the cap");
  assert.equal((await proxyGit(pack("0000"), route, deps({ reserve: async () => false }))).status, 429);
  assert.equal((await proxyGit(pack("0000", { "Content-Type": "text/plain" }), route, deps())).status, 415);
  assert.equal((await proxyGit(pack("0000", { "Content-Type": "application/x-git-upload-pack-request", "Content-Encoding": "br" }), route, deps())).status, 415);
  assert.equal((await proxyGit(pack("0000", { "Content-Type": "application/x-git-upload-pack-request", "Content-Length": String(5 * 1024 * 1024) }), route, deps())).status, 413);
  // Without a Content-Length, the stream itself stops at the limit
  const d = deps({
    limits: { requestBytes: 10 },
    fetch: (async (_u: string, init: any) => {
      await new Response(init.body).arrayBuffer();
      return new Response("ok", { headers: { "Content-Type": "application/x-git-upload-pack-result" } });
    }) as any
  });
  assert.equal((await proxyGit(pack("x".repeat(50)), route, d)).status, 502);
  // The response stream stops at its limit
  const big = deps({ limits: { responseBytes: 10 }, fetch: (async () => new Response("y".repeat(100), { headers: { "Content-Type": "application/x-git-upload-pack-result" } })) as any });
  const res = await proxyGit(pack("0000"), route, big);
  assert.equal(res.status, 200);
  await assert.rejects(res.arrayBuffer());
  // A refused route never asks for credentials
  let asked = false;
  const refused = await proxyGit(req("/r/git-receive-pack", { method: "POST" }), { kind: "refused", status: 403, message: "read-only" }, deps({ credentials: async () => ((asked = true), null) }));
  assert.equal(refused.status, 403);
  assert.equal(asked, false);
});

await test("per-IP limit key: hashed, IPv6 by /64", async () => {
  const a = await ipLimitKey("2001:db8:1:2:aaaa::1");
  assert.equal(a, await ipLimitKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), "same /64");
  assert.notEqual(a, await ipLimitKey("2001:db8:1:3::1"), "another /64");
  assert.equal(await ipLimitKey("::1"), await ipLimitKey("0:0:0:0:0:0:0:1"));
  assert.notEqual(await ipLimitKey("192.0.2.1"), await ipLimitKey("192.0.2.2"));
  assert.ok(a.startsWith("repo_clone_ip:") && !a.includes("2001") && !(await ipLimitKey("192.0.2.1")).includes("192"), "no address stored");
});

// ---------- The host, end to end (worker + DO routes) ----------

await test("visitor: only public repos are listed; private ones 404 like missing ones", async () => {
  const { env } = setup();
  const list = await handleReposHost(req("/"), env, host);
  const html = await list.text();
  assert.equal(list.status, 200);
  assert.ok(html.includes('href="/open"') && html.includes('href="/empty"'));
  assert.ok(!html.includes("secret") && !html.includes("apps/booking"), "no trace of the private repo");
  assert.ok(!html.includes('data-act="public"'), "no owner controls");

  const priv = await handleReposHost(req("/secret"), env, host);
  const missing = await handleReposHost(req("/nothere"), env, host);
  assert.equal(priv.status, 404);
  assert.equal(missing.status, 404);
  assert.equal((await priv.text()).replace(/secret/g, "X"), (await missing.text()).replace(/nothere/g, "X"), "same answer as a repo that doesn't exist");

  upstreamCalls.length = 0;
  const gitPriv = await handleReposHost(req("/secret/info/refs?service=git-upload-pack"), env, host);
  const gitMissing = await handleReposHost(req("/nothere/info/refs?service=git-upload-pack"), env, host);
  assert.equal(gitPriv.status, 404);
  assert.equal(await gitPriv.text(), await gitMissing.text());
  assert.equal(upstreamCalls.length, 0, "nothing fetched for a private repo");
  const api = await handleReposHost(req("/_/api/secret/public", { method: "POST", body: JSON.stringify({ public: true }), headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } }), env, host);
  assert.equal(api.status, 403, "visitors can't flip the switch");
});

await test("visitor: a public repo page, escaped, with the permanent clone address", async () => {
  const { env } = setup();
  const res = await handleReposHost(req("/open"), env, host);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes('value="git clone https://acme-repos.openpolsia.com/open"'));
  assert.ok(html.includes("apps/site/index.html") && html.includes("Mission"), "file list");
  assert.ok(html.includes("<code>ccccccc</code>"), "recent commits");
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"), "escaped");
  assert.ok(!html.includes('data-act="clone-link"') && !html.includes('data-act="public"') && !html.includes("Revoke"), "no owner controls");
  const csp = res.headers.get("content-security-policy") || "";
  const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
  assert.ok(nonce && csp.includes(`'nonce-${nonce}'`) && csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'"));
  assert.equal([...html.matchAll(/<script/g)].length, 1, "one script, the nonce one");
  assert.ok(!html.includes("/_/api/"), "no owner script for visitors");
  // /<repo>.git and /<repo>/ go to the page
  const dotGit = await handleReposHost(req("/open.git"), env, host);
  assert.equal(dotGit.status, 301);
  assert.equal(dotGit.headers.get("location"), "https://acme-repos.openpolsia.com/open");
});

await test("public clone through the proxy: only upload-pack, token server-side", async () => {
  const { env, fa } = setup();
  upstreamCalls.length = 0;
  upstream = () => advert();
  const res = await handleReposHost(req("/open.git/info/refs?service=git-upload-pack"), env, host);
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).includes(SECRET));
  assert.equal(upstreamCalls[0].url, "https://acct.artifacts.example/git/ns/c1--open.git/info/refs?service=git-upload-pack");
  assert.ok(String(upstreamCalls[0].init.headers.get("authorization")).startsWith(`Bearer ${SECRET}`));
  assert.equal(fa.tokens.filter((t) => t.scope === "read").length, 1);
  // The token is reused
  await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host);
  assert.equal(fa.tokens.length, 1);
  // Push and the dumb protocol are refused without going upstream
  upstreamCalls.length = 0;
  for (const [m, p] of [["GET", "/open/info/refs?service=git-receive-pack"], ["POST", "/open/git-receive-pack"], ["GET", "/open/HEAD"], ["GET", "/open/info/refs"]]) {
    const r = await handleReposHost(req(p, { method: m, body: m === "POST" ? "0000" : undefined }), env, host);
    assert.ok(r.status === 403 || r.status === 404, `${m} ${p}: ${r.status}`);
  }
  assert.equal(upstreamCalls.length, 0);
  // An empty public repo has nothing to clone
  assert.equal((await handleReposHost(req("/empty/info/refs?service=git-upload-pack"), env, host)).status, 404);
});

await test("clone limits: per IP first, then company; the platform cap counts pack requests only", async () => {
  const { env, db } = setup();
  upstream = (u) => (u.endsWith("/git-upload-pack") ? new Response("PACK", { headers: { "Content-Type": "application/x-git-upload-pack-result" } }) : advert());
  const ip = { "CF-Connecting-IP": "198.51.100.7" };
  const refs = () => handleReposHost(req("/open/info/refs?service=git-upload-pack", { headers: ip }), env, host);
  const pack = () => handleReposHost(req("/open/git-upload-pack", { method: "POST", body: "0000", headers: { ...ip, "Content-Type": "application/x-git-upload-pack-request" } }), env, host);
  assert.equal((await refs()).status, 200);
  assert.equal((await pack()).status, 200);
  const n = (kind: string) => Number((db.raw.prepare("SELECT n FROM daily_cap WHERE kind = ?").get(kind) as any)?.n || 0);
  assert.equal(n("repo_clone"), 1, "only the POST counts platform-wide");
  assert.equal(n("repo_clone:c1"), 2);
  assert.equal(n(await ipLimitKey("198.51.100.7")), 2);
  // One IP that used its day can't use up the company's
  db.raw.prepare("UPDATE daily_cap SET n = 300 WHERE kind = ?").run(await ipLimitKey("198.51.100.7"));
  assert.equal((await refs()).status, 429);
  assert.equal(n("repo_clone:c1"), 2, "the company's count didn't move");
  const other = await handleReposHost(req("/open/info/refs?service=git-upload-pack", { headers: { "CF-Connecting-IP": "198.51.100.8" } }), env, host);
  assert.equal(other.status, 200, "another visitor still can");
});

await test("proxy read token: stored encrypted, reused after a restart, not counted by Revoke all links", async () => {
  const { env, sql, fa } = setup();
  upstream = () => advert();
  assert.equal((await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host)).status, 200);
  const row = [...sql.exec("SELECT * FROM repo_proxy_token")][0] as any;
  assert.ok(row && row.token_enc.startsWith("v1.") && !row.token_enc.includes(SECRET), "encrypted at rest");
  // A "restart": nothing in memory; the stored token is used, no new one
  assert.equal((await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host)).status, 200);
  assert.equal(fa.tokens.length, 1);
  assert.equal(upstreamCalls.at(-1)!.init.headers.get("authorization"), `Bearer ${fa.tokens[0].plaintext}`);
  // The founder's Revoke all links: their links only
  const cookie = await ownerCookie();
  const post = (path: string, body: unknown) =>
    handleReposHost(req(path, { method: "POST", body: JSON.stringify(body), headers: { Cookie: cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } }), env, host);
  assert.equal((await post("/_/api/open/clone-link", {})).status, 200);
  const out = (await (await post("/_/api/open/revoke-links", {})).json()) as any;
  assert.equal(out.revoked, 1, "the proxy's token isn't counted");
  assert.equal(fa.tokens[0].state, "active", "the public address keeps working");
  // Going private revokes every proxy token
  await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host);
  assert.equal((await post("/_/api/open/public", { public: false })).status, 200);
  assert.equal(fa.tokens[0].state, "revoked");
  assert.equal([...sql.exec("SELECT * FROM repo_proxy_token")].length, 0);
});

await test("repo page: recent commits read once per head commit", async () => {
  const { env, sql, fa } = setup();
  // (the cache outlives setup(): a head no earlier test used)
  sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "f".repeat(40));
  for (let i = 0; i < 3; i++) assert.equal((await handleReposHost(req("/open"), env, host)).status, 200);
  assert.equal(fa.calls.log, 1);
  sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "e".repeat(40));
  await handleReposHost(req("/open"), env, host);
  assert.equal(fa.calls.log, 2, "a new commit reads again");
});

await test("the repo of all documents goes public only with its name typed", async () => {
  const { env } = setup();
  const cookie = await ownerCookie();
  const post = (body: unknown) =>
    handleReposHost(req("/_/api/everything/public", { method: "POST", body: JSON.stringify(body), headers: { Cookie: cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } }), env, host);
  const page = await (await handleReposHost(req("/everything", { headers: { Cookie: cookie } }), env, host)).text();
  assert.ok(page.includes('data-all-docs="1"') && page.includes("whole Git history"));
  assert.equal((await post({ public: true })).status, 400);
  assert.equal((await post({ public: true, confirmName: "wrong" })).status, 400);
  assert.equal((await handleReposHost(req("/everything"), env, host)).status, 404);
  assert.equal((await post({ public: true, confirmName: "everything" })).status, 200);
  assert.equal((await handleReposHost(req("/everything"), env, host)).status, 200);
});

await test("owner: sees private repos and the controls; the switch needs this host's own page", async () => {
  const { env, fa } = setup();
  const cookie = await ownerCookie();
  const list = await (await handleReposHost(req("/", { headers: { Cookie: cookie } }), env, host)).text();
  assert.ok(list.includes('href="/secret"') && list.includes("Signed in as the owner"));
  const page = await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes('data-act="public"') && html.includes('data-act="clone-link"') && html.includes("Share a read-only link") && html.includes("Revoke all links"));
  assert.ok(!html.includes("git clone https://acme-repos"), "a private repo has no permanent address");
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
  assert.ok(script.includes("/_/api/"), "the owner script");
  new Function(script); // parses
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"), "escaped");

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handleReposHost(req(path, { method: "POST", body: JSON.stringify(body), headers: { Cookie: cookie, "Content-Type": "application/json", ...headers } }), env, host);
  assert.equal((await post("/_/api/secret/public", { public: true })).status, 403, "no Sec-Fetch-Site / Origin");
  assert.equal((await post("/_/api/secret/public", { public: true }, { "Sec-Fetch-Site": "same-site" })).status, 403, "another subdomain");
  assert.equal((await post("/_/api/secret/public", { public: true }, { Origin: "https://evil--acme.openpolsia.com" })).status, 403);
  const flip = await post("/_/api/secret/public", { public: true }, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(flip.status, 200, await flip.clone().text());
  // Now anyone sees it and can clone it
  assert.equal((await handleReposHost(req("/secret"), env, host)).status, 200);
  upstream = () => advert();
  assert.equal((await handleReposHost(req("/secret/info/refs?service=git-upload-pack"), env, host)).status, 200);
  const minted = fa.tokens.find((t) => t.scope === "read" && t.state === "active");
  assert.ok(minted);
  // Back to private: the proxy token is revoked and it is hidden again
  assert.equal((await post("/_/api/secret/public", { public: false }, { Origin: "https://acme-repos.openpolsia.com" })).status, 200);
  assert.equal(minted.state, "revoked");
  assert.equal((await handleReposHost(req("/secret"), env, host)).status, 404);
  assert.equal((await handleReposHost(req("/secret/info/refs?service=git-upload-pack"), env, host)).status, 404);

  // Clone link (owner, minted on click) and revoke
  const link = await post("/_/api/secret/clone-link", {}, { "Sec-Fetch-Site": "same-origin" });
  const j = (await link.json()) as any;
  assert.equal(link.status, 200);
  assert.ok(j.cloneUrl.startsWith("https://x:") && j.readOnly === true);
  const revoked = (await (await post("/_/api/secret/revoke-links", {}, { "Sec-Fetch-Site": "same-origin" })).json()) as any;
  assert.ok(revoked.revoked >= 1);
});

await test("owner cookie: other company, other user, ended session, forged = visitor", async () => {
  const { env, db } = setup();
  for (const cookie of [
    await ownerCookie({ c: "c2" }),
    await ownerCookie({ u: "u2" }),
    await ownerCookie({ s: "gone" }),
    await ownerCookie({ exp: Date.now() - 1 }),
    (await ownerCookie()).replace(/\.(.)/, (_m, ch) => "." + (ch === "A" ? "B" : "A")),
    `${OWNER_COOKIE}=${await signToken("test-secret", HANDOFF_PURPOSE, { c: "c1", u: "u1", s: "s1", exp: Date.now() + 60_000 })}`
  ]) {
    assert.equal((await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host)).status, 404, cookie);
  }
  // Signing out of the dashboard (the session row goes) ends it too
  const cookie = await ownerCookie();
  assert.equal((await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host)).status, 200);
  db.raw.prepare("DELETE FROM session").run();
  assert.equal((await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host)).status, 404);
});

await test("handoff: /_/auth sets the owner cookie once", async () => {
  const { env } = setup();
  const t = await signToken("test-secret", HANDOFF_PURPOSE, { c: "c1", u: "u1", s: "s1", exp: Date.now() + 60_000, n: "N".repeat(24) });
  const res = await handleReposHost(req(`/_/auth?t=${encodeURIComponent(t)}&r=%2Fsecret`), env, host);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/secret");
  const set = res.headers.get("set-cookie") || "";
  assert.ok(set.startsWith(OWNER_COOKIE + "=") && /HttpOnly/.test(set) && /Secure/.test(set) && /SameSite=Lax/.test(set) && /Path=\//.test(set) && !/Domain=/i.test(set));
  const cookie = set.split(";")[0];
  assert.equal((await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host)).status, 200);
  // The same link again, an open redirect, another company's token
  assert.equal((await handleReposHost(req(`/_/auth?t=${encodeURIComponent(t)}`), env, host)).status, 403, "single use");
  const t2 = await signToken("test-secret", HANDOFF_PURPOSE, { c: "c1", u: "u1", s: "s1", exp: Date.now() + 60_000, n: "M".repeat(24) });
  assert.equal((await handleReposHost(req(`/_/auth?t=${encodeURIComponent(t2)}&r=${encodeURIComponent("//evil.com")}`), env, host)).headers.get("location"), "/");
  const t3 = await signToken("test-secret", HANDOFF_PURPOSE, { c: "c2", u: "u1", s: "s1", exp: Date.now() + 60_000, n: "O".repeat(24) });
  assert.equal((await handleReposHost(req(`/_/auth?t=${encodeURIComponent(t3)}`), env, host)).status, 403);
  // Login goes to the main host
  const login = await handleReposHost(req("/_/login?r=%2Fsecret"), env, host);
  assert.equal(login.headers.get("location"), "https://openpolsia.com/repos-login?slug=acme&r=%2Fsecret");
  // Logout only from this host
  assert.equal((await handleReposHost(req("/_/logout", { method: "POST", headers: { Cookie: cookie } }), env, host)).status, 403);
  const out = await handleReposHost(req("/_/logout", { method: "POST", headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" } }), env, host);
  assert.equal(out.status, 303);
  assert.ok((out.headers.get("set-cookie") || "").includes("Max-Age=0"));
});

await test("unknown company: 404 for pages and Git", async () => {
  const { env } = setup();
  assert.equal((await handleReposHost(req("/"), env, { slug: "nobody", local: false })).status, 404);
  assert.equal((await handleReposHost(req("/x/info/refs?service=git-upload-pack"), env, { slug: "nobody", local: false })).status, 404);
});

// ---------- Pages: escaping of everything untrusted ----------

await test("pages escape names, folders, paths, messages and the company name", () => {
  const ctx = { companyName: EVIL, slug: "acme", base: "https://acme-repos.openpolsia.com", owner: true, nonce: "n0nce", path: "/" + EVIL };
  const repo = { name: EVIL, folder: EVIL, public: true, created_at: "", last_commit: EVIL, last_commit_at: EVIL, last_message: EVIL, files: 2 };
  for (const html of [
    reposListPageHTML(ctx, [repo]),
    reposListPageHTML({ ...ctx, owner: false }, [repo]),
    repoPageHTML(ctx, { repo, files: [EVIL, "a/" + EVIL], fileTotal: 3, commits: [{ commit: EVIL, message: EVIL, at: EVIL }] }),
    repoPageHTML({ ...ctx, owner: false }, { repo: { ...repo, public: false }, files: [], fileTotal: 0, commits: null })
  ]) {
    assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x") && !html.includes(`"><script`), html.slice(0, 400));
  }
});

// ---------- What the AI is told ----------

await test("AI: points to the repo page and the permanent URL; can't make a repo public", async () => {
  const { sql, ctx } = setup();
  const p = reposPromptSection(sql, false, "acme");
  assert.ok(p.includes("https://acme-repos.openpolsia.com/<repo>") && p.includes("git clone https://acme-repos.openpolsia.com/<repo>"));
  assert.ok(p.includes("open (all files, public)") && p.includes("secret (apps/booking, private)"));
  assert.ok(/only the founder flips the Public switch/.test(p));
  assert.ok(p.includes("Committing to a public repo publishes that content at once") && p.includes("Give customers a repo page link only for a public repo"));
  const tools = repoTools(ctx) as any;
  assert.ok(!Object.keys(tools).some((k) => /public/i.test(k)), "no tool flips the switch");
  const pub = await tools.repoCloneLink.execute({ repo: "open", for: "customer", customer: "Bob", readOnly: true });
  assert.equal(pub.cloneCommand, "git clone https://acme-repos.openpolsia.com/open");
  const founder = await tools.repoCloneLink.execute({ repo: "secret", for: "founder", readOnly: true });
  assert.ok(founder.message.includes("https://acme-repos.openpolsia.com/secret") && !JSON.stringify(founder).includes(SECRET));
});

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\n${passed} tests passed`);
if (failed) process.exit(1);
