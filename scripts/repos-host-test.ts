// Tests for the repos host (src/repos-host.ts, the /repos-host routes in
// src/repos.ts, src/pages/repos-host.ts): host parsing, private repos
// hidden, the clone proxy allowing only upload-pack, owner sign-in,
// escaping and Delete repository; also the admin API's write guard. Node's
// built-in SQLite stands in for the Durable Object's and for D1; Artifacts
// and the upstream Git server are fakes.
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
import { CARD_TABLE_SQL } from "../src/cards";
import { reposListPageHTML, repoTreePageHTML, repoBlobPageHTML, repoCommitsPageHTML } from "../src/pages/repos-host";
import { renderRepoMarkdown, renderRepoMarkdownCached, mdHref, mdImageSrc, MD_RENDER_MAX, MD_TABLE_COLS, MD_TABLE_ROWS, MD_OUTPUT_MAX } from "../src/pages/repo-markdown";
import { repoUrlPath, rawFileResponse, RAW_LIMITS } from "../src/repos-host";
import { adminWriteRefusal } from "../src/admin-guard";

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
    log: async ({ limit }: { limit: number }) =>
      LOG_COUNT === 1
        ? [{ hash: "c".repeat(40), message: `Add ${EVIL}\nmore`, committedAt: 1764500000, author: { name: `Acme ${EVIL}` } }]
        : Array.from({ length: Math.min(LOG_COUNT, limit) }, (_, i) => ({ hash: String(i).padStart(40, "9"), message: "c" + i, committedAt: 1764500000 - i * 60, author: { name: "Acme" } })),
    readBlob: async (sha: string) => {
      if (BROKEN.has(sha)) throw new Error("Artifacts is down");
      return BLOBS.has(sha) ? new Blob([BLOBS.get(sha)!]) : null;
    },
    [Symbol.dispose]() {}
  });
  const calls = { log: 0, readBlob: 0 };
  const wrapped = (name: string) => {
    const r = repo(name);
    return { ...r, log: async (o: { limit: number }) => (calls.log++, r.log(o)), readBlob: async (sha: string) => (calls.readBlob++, r.readBlob(sha)) };
  };
  const deleted: string[] = [];
  const fake = {
    tokens,
    calls,
    deleted,
    /** Set to make the next delete() throw (Artifacts down) */
    deleteFails: false,
    artifacts: {
      get: async (name: string) => wrapped(name),
      delete: async (name: string) => {
        if (fake.deleteFails) throw Object.assign(new Error("Artifacts is down"), { code: "INTERNAL_ERROR" });
        deleted.push(name);
        return true;
      }
    } as any
  };
  return fake;
}

// Blob contents by sha (shared by every setup(): content-addressed)
const BLOBS = new Map<string, Uint8Array>();
/** Blobs whose read fails (Artifacts down) */
const BROKEN = new Set<string>();
/** How many commits the fake history has */
let LOG_COUNT = 1;
let blobN = 0;
function blob(content: string | Uint8Array): string {
  const sha = (++blobN).toString(16).padStart(40, "0");
  BLOBS.set(sha, typeof content === "string" ? new TextEncoder().encode(content) : content);
  return sha;
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const README = [
  "# Booking app",
  "",
  `Hello ${EVIL} <b onmouseover=alert(3)>bold</b> <!-- hidden -->`,
  "",
  "[js](javascript:alert(1)) [JS2]( JaVaScRiPt:alert(1)) [tab](java\tscript:alert(1)) [data](data:text/html,<script>alert(1)</script>) [vb](vbscript:msgbox) [mail](mailto:a@b.c) [proto](//evil.com/x)",
  '[ok](https://example.com/a?b=1&c="2") [rel](docs/setup.md#Run-it) [up](../../../../etc/passwd) [top](/Mission) [anchor](#booking-app) [enc](..%2F..%2Fsecret)',
  "",
  '![logo](apps/site/logo.png) ![svg](apps/site/icon.svg) ![remote](https://tracker.example/p.png) ![x" onerror="alert(1)](apps/site/logo.png)',
  "",
  "| a | b |",
  "|---|:-:|",
  "| `<i>` | **x** |",
  "",
  "```html",
  "<script>alert(4)</script>",
  "```",
  "",
  "> quote",
  "",
  "- one",
  "  - nested",
  "- [x] done",
  "",
  "1. first",
  "2. second",
  "",
  "---",
  "",
  "## link out"
].join("\n");

function setup() {
  const sql = doSql();
  sql.exec(REPO_TABLE_SQL);
  sql.exec(REPO_HANDOFF_TABLE_SQL);
  sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  sql.exec(CARD_TABLE_SQL);
  const files =(f: Record<string, string | Uint8Array>) => JSON.stringify(Object.fromEntries(Object.entries(f).map(([p, c]) => [p, blob(c)])));
  const add = (name: string, folder: string, isPublic: number, commit: string | null, f: Record<string, string | Uint8Array> = {}) =>
    sql.exec(
      "INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, last_commit_at, last_message, tree_sha, files, public) VALUES (?, ?, ?, '', ?, ?, ?, ?, NULL, ?, ?)",
      name, `c1--${name}`, folder, "2026-11-30T10:00:00.000Z", commit, commit ? "2026-11-30T10:00:00.000Z" : null, commit ? `msg ${EVIL}` : null, files(f), isPublic
    );
  add("secret", "apps/booking", 0, "a".repeat(40), { "index.js": "SECRET-CODE", [`${EVIL}.txt`]: "x", "README.md": "# Secret readme" });
  add("open", "", 1, "b".repeat(40), {
    "README.md": README,
    "Mission": `Our mission ${EVIL}`,
    "apps/site/index.html": "<script>alert(5)</script>",
    "apps/site/logo.png": PNG,
    "apps/site/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(6)"/>',
    "apps/site/app.js": "alert(7)",
    "apps/site/README.md": "# Site\n\n![logo](logo.png) [home](index.html) [up](..)",
    "data.bin": new Uint8Array([1, 0, 2, 255]),
    "big.txt": "x".repeat(600 * 1024),
    "mid.txt": "m".repeat(1536 * 1024),
    "huge.bin": new Uint8Array(2560 * 1024),
    "broken.txt": "never read",
    "odd\tname.txt": "tab in the name",
    "many.txt": Array.from({ length: 6000 }, (_, i) => "line " + i).join("\n"),
    "long.md": "# Long\n\n" + "word ".repeat(30000)
  });
  BROKEN.add(JSON.parse(String(([...sql.exec("SELECT files FROM repo WHERE name = 'open'")][0] as any).files))["broken.txt"]);
  add("empty", "website", 1, null);
  add("everything", "", 0, "d".repeat(40), { "Mission": "m" });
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
  // Slugs have single hyphens now (slugs.ts): the last "-repos" is cut off
  assert.deepEqual(parseReposHost("acme-co-1a2b-repos.openpolsia.com"), { slug: "acme-co-1a2b", local: false });
  assert.deepEqual(parseReposHost("a-b-repos.openpolsia.com"), { slug: "a-b", local: false });
  assert.deepEqual(parseReposHost("acme-repos-repos.openpolsia.com"), { slug: "acme-repos", local: false });
  assert.equal(parseReposHost("acme-repos.localhost.localhost"), null, "dev hosts only in wrangler dev");
  assert.deepEqual(parseReposHost("acme-repos.localhost.localhost", true), { slug: "acme", local: true });
  // A slug from before migration 0037 parses: it only gets the redirect to its new name
  assert.deepEqual(parseReposHost("acme_co_1a2b-repos.openpolsia.com"), { slug: "acme_co_1a2b", local: false });
  for (const h of ["acme.openpolsia.com", "repos.openpolsia.com", "-repos.openpolsia.com", "site--acme-repos.openpolsia.com", "acme--repos.openpolsia.com", "acme_co-x-repos.openpolsia.com", "acme-repos.example.com", "acme-repos.openpolsia.com.evil.com", "x.acme-repos.openpolsia.com", "acme-reposx.openpolsia.com", "acme-repos.openpolsia.app"]) {
    assert.equal(parseReposHost(h), null, h);
  }
});

await test("repos host is never an app host or a company slug", () => {
  // The repos host is on openpolsia.com, where no app host exists any more
  assert.equal(parseAppHost("acme-repos.openpolsia.com"), null);
  assert.equal(parseAppHost("site--acme-repos.openpolsia.com"), null, "no app host on openpolsia.com");
  assert.equal(parseAppHost("booking--acme.openpolsia.com"), null, "no app host on openpolsia.com");
  // and app hosts stay app hosts, on openpolsia.app
  assert.deepEqual(parseAppHost("booking--acme.openpolsia.app"), { app: "booking", slug: "acme", env: "production" });
  assert.deepEqual(parseAppHost("booking--my-shop.openpolsia.app"), { app: "booking", slug: "my-shop", env: "production" });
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
  assert.ok(html.includes('href="/open/tree/apps"') && html.includes('href="/open/blob/Mission"'), "top-level file list");
  assert.ok(html.indexOf('href="/open/tree/apps"') < html.indexOf('href="/open/blob/Mission"'), "folders first");
  assert.ok(html.includes('id="readme"') && html.includes('<h1 id="md-booking-app">Booking app</h1>'), "README rendered");
  assert.ok(html.includes("About") && html.includes("Mirrors all of Acme"), "About");
  const commits = await (await handleReposHost(req("/open/commits"), env, host)).text();
  assert.ok(commits.includes(">ccccccc</code>") && commits.includes("Commits on"), "commits page");
  assert.ok(!commits.includes("<script>alert") && !commits.includes("<img src=x"), "commits escaped");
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
  assert.equal((await post("/_/api/secret/public", { public: true }, { Origin: "https://evil--acme.openpolsia.app" })).status, 403);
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

// ---------- Folders, files, raw, commits ----------

const SUBPAGES = ["/secret/tree/x", "/secret/blob/index.js", "/secret/raw/index.js", "/secret/commits", "/secret/blob/README.md", "/secret/raw/README.md"];

await test("private repo: tree, blob, raw and commits 404 for visitors, exactly like a missing repo", async () => {
  const { env, fa } = setup();
  const reads = fa.calls.readBlob;
  for (const p of SUBPAGES) {
    const priv = await handleReposHost(req(p), env, host);
    const missing = await handleReposHost(req(p.replace("/secret/", "/nothere/")), env, host);
    assert.equal(priv.status, 404, p);
    assert.equal(missing.status, 404, p);
    const a = (await priv.text()).replace(/secret/g, "X");
    const b = (await missing.text()).replace(/nothere/g, "X");
    assert.equal(a, b, p + ": same answer as a repo that doesn't exist");
    assert.ok(!a.includes("SECRET-CODE") && !a.includes("Secret readme"));
  }
  assert.equal(fa.calls.readBlob, reads, "nothing read from Artifacts for a visitor");
  // Other cookies are visitors too
  for (const p of SUBPAGES) {
    assert.equal((await handleReposHost(req(p, { headers: { Cookie: await ownerCookie({ u: "u2" }) } }), env, host)).status, 404, p);
  }
  // The owner sees them
  const cookie = await ownerCookie();
  const get = (p: string) => handleReposHost(req(p, { headers: { Cookie: cookie } }), env, host);
  assert.equal((await get("/secret/blob/index.js")).status, 200);
  assert.ok((await (await get("/secret/raw/index.js")).text()) === "SECRET-CODE");
  assert.equal((await get("/secret/commits")).status, 200);
  assert.ok((await (await get("/secret")).text()).includes("Secret readme"), "README of a private repo for the owner");
});

await test("folders and files: listing, redirects, text with line numbers, images, binary, too large", async () => {
  const { env } = setup();
  const get = (p: string) => handleReposHost(req(p), env, host);
  const tree = await get("/open/tree/apps/site");
  const html = await tree.text();
  assert.equal(tree.status, 200);
  assert.ok(html.includes('href="/open/blob/apps/site/index.html"') && html.includes('href="/open/tree/apps"'), "files and the parent");
  assert.ok(html.includes('<img src="/open/raw/apps/site/logo.png" alt="logo"'), "the folder's README, images via raw");
  assert.ok(html.includes('href="/open/blob/apps/site/index.html"') && html.includes('href="/open"'), "README links resolve in the folder");
  // A folder at /blob/ and a file at /tree/ go to the right place; /tree alone is the repo
  assert.equal((await get("/open/blob/apps")).headers.get("location"), "https://acme-repos.openpolsia.com/open/tree/apps");
  assert.equal((await get("/open/tree/Mission")).headers.get("location"), "https://acme-repos.openpolsia.com/open/blob/Mission");
  assert.equal((await get("/open/tree")).headers.get("location"), "https://acme-repos.openpolsia.com/open");
  assert.equal((await get("/open.git/blob/Mission")).headers.get("location"), "https://acme-repos.openpolsia.com/open/blob/Mission");
  // Missing paths: 404
  for (const p of ["/open/blob/nope", "/open/tree/nope", "/open/raw/nope", "/open/raw/apps", "/open/blob", "/open/raw", "/open/commits/x"]) assert.equal((await get(p)).status, 404, p);
  // A text file: escaped, with line numbers
  const text = await (await get("/open/blob/apps/site/index.html")).text();
  assert.ok(text.includes('<td class="ln" data-n="1"></td><td class="lc">&lt;script&gt;alert(5)&lt;/script&gt;</td>'), "escaped code");
  assert.ok(!text.includes("<script>alert(5)"));
  assert.ok(text.includes('href="/open/raw/apps/site/index.html"'), "Raw button");
  // SVG is shown as its source
  const svgPage = await (await get("/open/blob/apps/site/icon.svg")).text();
  assert.ok(svgPage.includes("&lt;svg") && !svgPage.includes('<img src="/open/raw/apps/site/icon.svg"'));
  // An image, a binary file, a large file
  assert.ok((await (await get("/open/blob/apps/site/logo.png")).text()).includes('<img src="/open/raw/apps/site/logo.png"'));
  assert.ok((await (await get("/open/blob/data.bin")).text()).includes("Binary file, 4 Bytes"));
  assert.ok((await (await get("/open/blob/big.txt")).text()).includes("too large to show (600 KB)"));
  // Markdown: rendered, or its code with ?plain=1
  const md = await (await get("/open/blob/apps/site/README.md")).text();
  assert.ok(md.includes('<h1 id="md-site">Site</h1>') && md.includes(">Preview</a>"));
  const plainMd = await (await get("/open/blob/apps/site/README.md?plain=1")).text();
  assert.ok(plainMd.includes('<td class="lc"># Site</td>'));
});

await test("raw: never HTML, SVG or script as active content", async () => {
  const { env } = setup();
  const get = (p: string) => handleReposHost(req(p), env, host);
  const want: Record<string, [string, string]> = {
    "/open/raw/apps/site/index.html": ["text/plain; charset=utf-8", "inline"],
    "/open/raw/apps/site/icon.svg": ["text/plain; charset=utf-8", "inline"],
    "/open/raw/apps/site/app.js": ["text/plain; charset=utf-8", "inline"],
    "/open/raw/README.md": ["text/plain; charset=utf-8", "inline"],
    "/open/raw/apps/site/logo.png": ["image/png", "inline"],
    "/open/raw/data.bin": ["application/octet-stream", "attachment"]
  };
  for (const [p, [type, disp]] of Object.entries(want)) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    const ct = res.headers.get("content-type") || "";
    assert.equal(ct, type, p);
    assert.ok(!/html|svg|javascript|xml/i.test(ct), p + " is never active");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'", p);
    assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin", p);
    assert.ok((res.headers.get("content-disposition") || "").startsWith(disp + ";"), p);
  }
  assert.equal(await (await get("/open/raw/apps/site/index.html")).text(), "<script>alert(5)</script>", "the bytes as they are");
  assert.deepEqual(new Uint8Array(await (await get("/open/raw/apps/site/logo.png")).arrayBuffer()), PNG);
  // A file name can't break the header
  const odd = rawFileResponse(`a"b;\r\nX-Evil: 1.png`, PNG, false);
  assert.equal(odd.headers.get("x-evil"), null);
  assert.ok(!/[\r\n]/.test(odd.headers.get("content-disposition") || ""));
  // Even a .png that holds HTML is served as an image, with nosniff and the sandbox
  const fake = rawFileResponse("x.png", new TextEncoder().encode("<html><script>alert(1)</script>"), true);
  assert.equal(fake.headers.get("content-type"), "image/png");
  assert.equal(fake.headers.get("x-content-type-options"), "nosniff");
});

await test("paths: .., encoded slashes and dots are refused", async () => {
  const { env, ctx } = setup();
  for (const r of ["..", "a/../b", "a/./b", "a//b", "..%2Fsecret", "a%2Fb", "%2e%2e", ".git/config", "a%00b", "%E0%A4%A"]) assert.equal(repoUrlPath(r), null, r);
  assert.equal(repoUrlPath("apps/site/index.html"), "apps/site/index.html");
  assert.equal(repoUrlPath("a%20b/c%23d"), "a b/c#d");
  assert.equal(repoUrlPath("apps/"), "apps", "a trailing slash on a folder");
  for (const p of [
    "/open/blob/..%2Fsecret%2Findex.js",
    "/open/raw/..%2F..%2Fsecret/index.js",
    "/open/raw/apps%2Fsite%2Findex.html",
    "/open/blob/apps/%2e%2e%2F%2e%2e%2Fsecret",
    "/open/raw/%2E%2E/secret/index.js",
    "/open/tree/apps/..%5C..%5Csecret",
    "/open/raw/.git/config",
    "/open/raw/apps/site/index.html%00.png"
  ]) {
    const res = await handleReposHost(req(p), env, host);
    assert.ok(res.status === 404 || res.status === 301, `${p}: ${res.status}`);
    if (res.status === 301) assert.ok(!String(res.headers.get("location")).includes("secret"), p);
    assert.ok(!(await res.text()).includes("SECRET-CODE"), p);
  }
  // The DO itself only finds exact paths of the repo's file list
  for (const path of ["../secret/index.js", "apps/../Mission", "/Mission", "Mission/", ".git"]) {
    for (const route of ["blob", "raw", "repo"]) {
      const r = await handleRepoHostRoute(ctx, new Request(`https://do/repos-host/${route}?name=open&path=${encodeURIComponent(path)}`, { headers: { "x-repos-owner": "1" } }), new URL(`https://do/repos-host/${route}?name=open&path=${encodeURIComponent(path)}`));
      assert.equal(r.status, 404, `${route} ${path}`);
    }
  }
});

await test("README: Markdown rendered safely (no HTML, no script links, images only from the repo)", () => {
  const html = renderRepoMarkdown(README, { repo: "open", dir: "" });
  for (const bad of ["<script", "<b onmouseover", "<img src=x", "javascript:", "JaVaScRiPt", "data:text", "vbscript", "mailto:", "//evil.com", 'src="https://tracker', "hidden", "onerror=\"", "/etc/passwd", "..%2F"]) {
    assert.ok(!html.includes(bad), `${bad} in\n${html}`);
  }
  assert.ok(html.includes("&lt;b onmouseover=alert(3)&gt;bold&lt;/b&gt;"), "HTML shown as text");
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'), "text escaped");
  assert.ok(html.includes('<a href="https://example.com/a?b=1&amp;c=%222%22" rel="nofollow noopener noreferrer">ok</a>'), "http(s) links");
  assert.ok(html.includes('<a href="/open/blob/docs/setup.md#md-run-it"'), "relative links stay in the repo");
  assert.ok(html.includes('<a href="/open/blob/Mission"'), "/ is the repo root");
  assert.ok(html.includes('<a href="#md-booking-app"'), "anchors");
  assert.ok(html.includes("</a> up <a") && !html.includes('">up</a>'), "a link above the repo is text");
  assert.ok(html.includes('<img src="/open/raw/apps/site/logo.png" alt="logo" loading="lazy">'), "images via raw");
  assert.ok(html.includes('<a href="/open/blob/apps/site/icon.svg"') && !html.includes('src="/open/raw/apps/site/icon.svg"'), "an SVG is a link, not an image");
  assert.ok(html.includes('<a href="https://tracker.example/p.png"') && !html.includes('src="https://'), "outside images are links");
  assert.ok(html.includes('alt="x&quot; onerror=&quot;alert(1)"'), "alt escaped");
  assert.ok(html.includes("<table>") && html.includes('<th align="center">b</th>') && html.includes("<code>&lt;i&gt;</code>") && html.includes("<strong>x</strong>"), "table");
  assert.ok(html.includes('<pre data-lang="html"><code>&lt;script&gt;alert(4)&lt;/script&gt;</code></pre>'), "code block");
  assert.ok(html.includes("<blockquote>") && html.includes("<hr>") && html.includes("<ol>") && html.includes('<input type="checkbox" disabled checked>'), "blocks");
  assert.ok(/<li>one\n<ul>\n<li>nested/.test(html), "nested list");
  assert.ok(html.includes('<h2 id="md-link-out">'), "ids are prefixed: a README can't take the page's ids");
  // Link rules on their own
  const L = { repo: "r", dir: "a/b" };
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "JAVASCRIPT:x", "data:x", "file:///etc/passwd", "//evil.com", "\\\\evil.com", "../../../x", "%2e%2e/%2e%2e/%2e%2e/x", "a%2Fb", "%zz"]) assert.equal(mdHref(bad, L), null, bad);
  assert.equal(mdHref("../c.md", L), "/r/blob/a/c.md");
  assert.equal(mdHref("../../", L), "/r");
  assert.equal(mdHref("x y.md?q=1#Top", L), "/r/blob/a/b/x%20y.md#md-top");
  assert.equal(mdImageSrc("pic.svg", L), null);
  assert.equal(mdImageSrc("https://x.example/a.png", L), null);
  assert.equal(mdImageSrc("pic.PNG", L), "/r/raw/a/b/pic.PNG");
  // Long or odd input stays fast and closed
  const t = Date.now();
  renderRepoMarkdown("*a ".repeat(60000) + "[".repeat(20000) + "`".repeat(5000) + "_x ".repeat(20000), L);
  renderRepoMarkdown("[a](".repeat(30000), L);
  renderRepoMarkdown("line  \n".repeat(50000), L);
  assert.ok(Date.now() - t < 3000, `pathological input renders quickly (${Date.now() - t} ms)`);
  assert.ok(!renderRepoMarkdown("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>", L).includes("<script"));
});

await test("owner page: confirmations are inline (no confirm() or prompt()), on the page only for the owner", async () => {
  const { env } = setup();
  const cookie = await ownerCookie();
  for (const p of ["/everything", "/secret", "/open", "/open/tree/apps", "/open/blob/Mission", "/open/commits"]) {
    const html = await (await handleReposHost(req(p, { headers: { Cookie: cookie } }), env, host)).text();
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
    new Function(script);
    assert.ok(!/(^|[^\w$.])(confirm|prompt|alert)\s*\(/.test(script) && !/window\.(confirm|prompt|alert)/.test(script), p + ": no browser dialogs");
  }
  const all = await (await handleReposHost(req("/everything", { headers: { Cookie: cookie } }), env, host)).text();
  assert.ok(all.includes('id="public-confirm" hidden') && all.includes('id="public-name"') && all.includes("Type <code>everything</code> to make it public"), "type the name of the all-documents repo");
  assert.ok(all.includes('id="revoke-confirm" hidden') && all.includes('id="revoke-go"'), "revoke asks inline");
  const folder = await (await handleReposHost(req("/secret", { headers: { Cookie: cookie } }), env, host)).text();
  assert.ok(folder.includes('id="public-confirm"') && !folder.includes('id="public-name"'), "a folder repo: a confirm button, no name to type");
  assert.ok(folder.includes("whole Git history"));
  // Visitors get none of it
  const visitor = await (await handleReposHost(req("/open"), env, host)).text();
  assert.ok(!visitor.includes("public-confirm") && !visitor.includes("revoke-confirm") && !visitor.includes("/_/api/"));
  assert.ok(visitor.includes("Owner? Sign in") && visitor.includes('<span class="pill">Public</span>'));
});

await test("file contents are read once (cached by blob)", async () => {
  const { env, fa } = setup();
  const before = fa.calls.readBlob;
  for (let i = 0; i < 3; i++) await handleReposHost(req("/open/raw/apps/site/app.js"), env, host);
  assert.equal(fa.calls.readBlob - before, 1);
});

await test("return paths after sign-in: deeper repo pages, nothing else", () => {
  for (const ok of ["/open/commits", "/open/tree/apps/site", "/open/blob/apps/site/a%20b.md"]) assert.equal(safeReturnPath(ok), ok);
  for (const bad of ["/open/tree//evil.com", "/open/blob/a\\b", "/open/raw/x", "/open/tree/", "/open/blob/a b", "//open/commits", "/open/commits/x"]) assert.equal(safeReturnPath(bad), "/", bad);
});

// ---------- Cost: crafted README / files can't burn the Worker ----------

await test("Markdown: crafted input renders in bounded time and size (regression)", () => {
  const L = { repo: "r", dir: "" };
  const N = 512 * 1024;
  const rep = (u: string, n = N) => u.repeat(Math.floor(n / u.length));
  // Each of these took seconds to minutes before (quadratic regexes and loops, uncapped tables)
  const cases: Record<string, string> = {
    "ATX heading + spaces": "# a" + " ".repeat(N - 5) + "x",
    "table separator + spaces": "a|b\n--" + " ".repeat(N - 10) + "x",
    "bare URL + )": "http://a" + ")".repeat(N - 10),
    "bare URL + .)": "http://a" + ".)".repeat((N - 10) / 2),
    "unclosed comments": "<!--".repeat(N / 4),
    "long heading of [": "# " + "[".repeat(N - 3),
    "trailing spaces": "a" + " ".repeat(N - 2) + "b",
    "trailing spaces, many lines": rep("a" + " ".repeat(1000) + "b\n"),
    "hr-like + spaces": "-" + " ".repeat(N - 3) + "x",
    "fence close + spaces": "```\n" + "`".repeat(1000) + " ".repeat(N - 2000) + "x",
    "setext of [": "[".repeat(N - 10) + "\n===",
    "brackets": "[".repeat(N),
    "link titles": rep('[a](b "'),
    "link parens": rep("[a](" + "(".repeat(100)),
    "emphasis *": rep("*a "),
    "emphasis **": rep("**a "),
    "emphasis mixed": rep("**a __b ~~c *d _e "),
    "code span runs": Array.from({ length: 20000 }, (_, i) => "`".repeat((i % 50) + 1) + "a").join("").slice(0, N),
    "lists alternating": rep("- a\n* b\n+ c\n1. d\n2) e\n"),
    "deep quotes": rep(">".repeat(5000) + " a\n"),
    "deep list": Array.from({ length: 3000 }, (_, i) => " ".repeat(i * 2) + "- a").join("\n").slice(0, N),
    "wide table": "|" + "a|".repeat(10000) + "\n|" + "-|".repeat(10000) + "\n" + ("|" + "a|".repeat(10000) + "\n").repeat(20),
    "table rows padded to header": "|" + "a|".repeat(2000) + "\n|" + "-|".repeat(2000) + "\n" + "|\n".repeat(5000),
    "many tables": rep("|" + "a|".repeat(64) + "\n|" + "-|".repeat(64) + "\n" + "|\n".repeat(1000) + "\n"),
    "headings": rep("# a\n")
  };
  let total = 0;
  for (const [name, src] of Object.entries(cases)) {
    for (const input of [src.slice(0, MD_RENDER_MAX), src]) {
      const t = performance.now();
      const html = renderRepoMarkdown(input, L);
      const ms = performance.now() - t;
      total += ms;
      assert.ok(ms < 1000, `${name} (${input.length} chars): ${ms.toFixed(0)} ms`);
      assert.ok(html.length <= MD_OUTPUT_MAX + 64 * 1024, `${name}: ${html.length} chars of HTML`);
    }
  }
  assert.ok(total < 5000, `all cases: ${total.toFixed(0)} ms`);
});

await test("Markdown: tables are capped (columns, rows), long files are cut with a note", () => {
  const L = { repo: "r", dir: "" };
  const wide = renderRepoMarkdown("|" + "h|".repeat(200) + "\n|" + "-|".repeat(200) + "\n" + "|x|\n".repeat(MD_TABLE_ROWS + 500), L);
  assert.equal((wide.match(/<th>/g) || []).length, MD_TABLE_COLS);
  assert.equal((wide.match(/<tr>/g) || []).length, MD_TABLE_ROWS + 1, "header row + capped rows");
  assert.ok(wide.includes("500 more rows aren&#39;t shown."));
  const many = renderRepoMarkdown(("|" + "a|".repeat(64) + "\n|" + "-|".repeat(64) + "\n" + "|\n".repeat(1000) + "\n").repeat(40).slice(0, MD_RENDER_MAX), L);
  assert.ok(many.length <= MD_OUTPUT_MAX + 64 * 1024 && many.includes("The rest of this file isn&#39;t shown here."), "output cap");
  const long = renderRepoMarkdown("# A\n\n" + "x ".repeat(MD_RENDER_MAX), L);
  assert.ok(long.includes("The rest of this file isn&#39;t shown here."), "input cap");
  // Rendered READMEs are cached by blob and place (links depend on the folder)
  const a = renderRepoMarkdownCached("s".repeat(40), "[x](y.md)", { repo: "r", dir: "a" });
  assert.equal(renderRepoMarkdownCached("s".repeat(40), "changed", { repo: "r", dir: "a" }), a, "same blob, same HTML");
  assert.ok(renderRepoMarkdownCached("s".repeat(40), "[x](y.md)", { repo: "r", dir: "b" }).includes("/r/blob/b/y.md"));
});

await test("pages: long Markdown shows as code, long files show 5,000 lines, README problems say what happened", async () => {
  const { env } = setup();
  const get = async (p: string) => (await handleReposHost(req(p), env, host)).text();
  const longMd = await get("/open/blob/long.md");
  assert.ok(!longMd.includes(">Preview</a>") && longMd.includes('<td class="lc"># Long</td>'), "over MD_RENDER_MAX: the code view");
  const many = await get("/open/blob/many.txt");
  assert.equal((many.match(/<td class="ln"/g) || []).length, 5000);
  assert.ok(many.includes("Showing the first 5,000 of 6,000 lines.") && many.includes('href="/open/raw/many.txt"'));
  const ctx = { companyName: "Acme", slug: "acme", base: "https://acme-repos.openpolsia.com", owner: false, nonce: "n", path: "/" };
  const repo = { name: "r", folder: "", public: true, created_at: "", last_commit: "a".repeat(40), last_commit_at: "", last_message: "m", files: 1 };
  const page = (readme: any) => repoTreePageHTML(ctx, { repo, path: "", entries: [{ name: "README.md", dir: false }], entryTotal: 1, readme, commits: [], commitsMore: false });
  const down = page({ path: "README.md", sha: "x", size: 0, text: null, problem: "unavailable" });
  assert.ok(down.includes("README.md couldn&#39;t be loaded right now") && !down.includes("0 Bytes"));
  assert.ok(page({ path: "README.md", sha: "x", size: 600 * 1024, text: null, problem: "large" }).includes("too large to show here (600 KB)"));
  assert.ok(page({ path: "README.md", sha: "x", size: 10, text: null, problem: "binary" }).includes("isn&#39;t a text file"));
  assert.ok(page({ path: "README.md", sha: "x", size: 1, text: "# " + "x ".repeat(MD_RENDER_MAX) }).includes('<pre class="plain-readme"># x'), "a long README is plain text");
  // A name no address can carry is listed without a link
  const top = await get("/open");
  assert.ok(top.includes("odd\tname.txt") && !top.includes("odd%09name.txt"));
});

await test("commits: \"100+\" only when there are more than 100", async () => {
  const { env, sql } = setup();
  try {
    LOG_COUNT = 100;
    sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "1".repeat(40));
    let html = await (await handleReposHost(req("/open/commits"), env, host)).text();
    assert.ok(html.includes('<span class="count">100</span>') && !html.includes("100+"), "exactly 100");
    LOG_COUNT = 150;
    sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "2".repeat(40));
    html = await (await handleReposHost(req("/open/commits"), env, host)).text();
    assert.ok(html.includes('<span class="count">100+</span>') && (html.match(/class="sha-box"/g) || []).length === 100, "more than 100");
  } finally {
    LOG_COUNT = 1;
  }
});

await test("raw: streamed up to 2 MB; every error is sandboxed plain text", async () => {
  const { env } = setup();
  const get = (p: string, headers: Record<string, string> = {}) => handleReposHost(req(p, { headers }), env, host);
  const mid = await get("/open/raw/mid.txt");
  assert.equal(mid.status, 200);
  assert.equal(mid.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal((await mid.arrayBuffer()).byteLength, 1536 * 1024, "a blob over the cache size is served whole");
  const errs: [string, number][] = [["/open/raw/huge.bin", 413], ["/open/raw/broken.txt", 503], ["/open/raw/nope", 404], ["/secret/raw/index.js", 404], ["/open/raw/..%2Fx", 404]];
  for (const [p, status] of errs) {
    const res = await get(p);
    assert.equal(res.status, status, p);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", p);
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'", p);
    assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin", p);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
  }
  assert.equal(await (await get("/secret/raw/index.js")).text(), await (await get("/nothere/raw/index.js")).text(), "private = missing");
});

await test("raw: daily limits per visitor IP, then per company; the owner has none", async () => {
  const { env, db } = setup();
  const ip = { "CF-Connecting-IP": "203.0.113.9" };
  const get = (p: string, headers: Record<string, string> = ip) => handleReposHost(req(p, { headers }), env, host);
  assert.equal((await get("/open/raw/Mission")).status, 200);
  const n = (kind: string) => Number((db.raw.prepare("SELECT n FROM daily_cap WHERE kind = ?").get(kind) as any)?.n || 0);
  const ipKey = await ipLimitKey("203.0.113.9", "repo_raw_ip");
  assert.equal(n(ipKey), 1);
  assert.equal(n("repo_raw:c1"), 1);
  assert.ok(ipKey.startsWith("repo_raw_ip:") && !ipKey.includes("203"), "hashed");
  // Private and missing files count the same (no difference to see)
  await get("/secret/raw/index.js");
  assert.equal(n(ipKey), 2);
  db.raw.prepare("UPDATE daily_cap SET n = ? WHERE kind = ?").run(RAW_LIMITS.perIpPerDay, ipKey);
  const limited = await get("/open/raw/Mission");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal((await get("/open/raw/Mission", { "CF-Connecting-IP": "203.0.113.10" })).status, 200, "another visitor");
  db.raw.prepare("UPDATE daily_cap SET n = ? WHERE kind = ?").run(RAW_LIMITS.perCompanyPerDay, "repo_raw:c1");
  assert.equal((await get("/open/raw/Mission", { "CF-Connecting-IP": "203.0.113.11" })).status, 429, "the company's day");
  assert.equal((await get("/open/raw/Mission", { "CF-Connecting-IP": "203.0.113.9", Cookie: await ownerCookie() })).status, 200, "the owner");
});

// ---------- Pages: escaping of everything untrusted ----------

await test("pages escape names, folders, paths, messages and the company name", () => {
  const ctx = { companyName: EVIL, slug: "acme", base: "https://acme-repos.openpolsia.com", owner: true, nonce: "n0nce", path: "/" + EVIL };
  const repo = { name: EVIL, folder: EVIL, public: true, created_at: "", last_commit: EVIL, last_commit_at: EVIL, last_message: EVIL, files: 2 };
  const commits = [{ commit: EVIL, message: EVIL, at: EVIL, author: EVIL }];
  const entries = [{ name: EVIL, dir: true }, { name: EVIL, dir: false }];
  const b64 = Buffer.from(EVIL).toString("base64");
  for (const html of [
    reposListPageHTML(ctx, [repo]),
    reposListPageHTML({ ...ctx, owner: false }, [repo]),
    repoTreePageHTML(ctx, { repo, path: "", entries, entryTotal: 3, readme: { path: "README.md", size: 1, text: EVIL }, commits, commitsMore: false }),
    repoTreePageHTML(ctx, { repo: { ...repo, folder: "" }, path: EVIL + "/" + EVIL, entries, entryTotal: 2, readme: { path: EVIL + "/README", size: 1, text: EVIL }, commits, commitsMore: true }),
    repoTreePageHTML({ ...ctx, owner: false }, { repo: { ...repo, public: false }, path: "", entries: [], entryTotal: 0, readme: null, commits: null, commitsMore: false }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + "/" + EVIL, size: 9, content: b64 }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".md", size: 9, content: b64 }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".md", size: 9, content: b64 }, { plain: true }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".png", size: 9, content: null }),
    repoCommitsPageHTML(ctx, { repo, commits, commitsMore: true })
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
  assert.ok(/A README\.md in the repo's folder is shown on that page: when you create a repo for an app, add one/.test(p), "README hint");
  assert.ok(p.includes("Committing to a public repo publishes that content at once") && p.includes("Give customers a repo page link only for a public repo"));
  assert.ok(p.includes("nothing secret). Point the founder"), "sentences are spaced");
  assert.ok(!/[a-z)][.!?][A-Z]/.test(p.replace(/https?:\/\/\S+/g, "")), "no sentence runs into the next");
  const tools = repoTools(ctx) as any;
  assert.ok(!Object.keys(tools).some((k) => /public/i.test(k)), "no tool flips the switch");
  const pub = await tools.repoCloneLink.execute({ repo: "open", for: "customer", customer: "Bob", readOnly: true });
  assert.equal(pub.cloneCommand, "git clone https://acme-repos.openpolsia.com/open");
  const founder = await tools.repoCloneLink.execute({ repo: "secret", for: "founder", readOnly: true });
  assert.ok(founder.message.includes("https://acme-repos.openpolsia.com/secret") && !JSON.stringify(founder).includes(SECRET));
});

await test("owner: Delete repository, only with its name typed; gone everywhere afterwards", async () => {
  const { env, fa, sql, ctx } = setup();
  const cookie = await ownerCookie();
  const post = (path: string, body: unknown, headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" }, withCookie = true) =>
    handleReposHost(
      req(path, { method: "POST", body: JSON.stringify(body), headers: { ...(withCookie ? { Cookie: cookie } : {}), "Content-Type": "application/json", ...headers } }),
      env,
      host
    );
  const card = (id: string, kind: string, repo: string) =>
    sql.exec("INSERT INTO card (id, kind, title, payload, status, created_at) VALUES (?, ?, 't', ?, 'pending', '2026-11-30')", id, kind, JSON.stringify({ repo }));
  card("k1", "clone_link", "open");
  card("k2", "decision", "open");
  card("k3", "clone_link", "secret");
  // The public repo in use: a proxy read token, its history and a file in memory
  upstream = () => advert();
  assert.equal((await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host)).status, 200);
  assert.ok([...sql.exec("SELECT 1 FROM repo_proxy_token WHERE artifact_name = 'c1--open'")].length >= 1);
  await handleReposHost(req("/open"), env, host);
  const logs = fa.calls.log;

  // The page: inline, the name to type, the owner only
  const page = await (await handleReposHost(req("/open", { headers: { Cookie: cookie } }), env, host)).text();
  assert.ok(page.includes('id="delete-confirm" hidden') && page.includes("Type <code>open</code> to delete it") && page.includes('id="delete-go" disabled'));
  const script = page.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
  assert.ok(script.includes("post('delete'") && !/(^|[^\w$.])(confirm|prompt)\s*\(/.test(script));
  assert.ok(!(await (await handleReposHost(req("/open"), env, host)).text()).includes("delete-confirm"), "visitors don't see it");

  // Refused: visitors, other origins, no or a wrong name, Artifacts down
  assert.equal((await post("/_/api/open/delete", { confirmName: "open" }, { "Sec-Fetch-Site": "same-origin" }, false)).status, 403, "not signed in");
  assert.equal((await post("/_/api/open/delete", { confirmName: "open" }, { "Sec-Fetch-Site": "same-site" })).status, 403, "another subdomain");
  assert.equal((await post("/_/api/open/delete", { confirmName: "open" }, { Origin: "https://evil--acme.openpolsia.app" })).status, 403);
  assert.equal((await handleReposHost(req("/_/api/open/delete", { method: "POST", body: "confirmName=open", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" } }), env, host)).status, 403, "a form post");
  assert.equal((await handleReposHost(req("/_/api/open/delete", { headers: { Cookie: cookie } }), env, host)).status, 405, "GET");
  assert.equal((await post("/_/api/open/delete", {})).status, 400, "no name typed");
  assert.equal((await post("/_/api/open/delete", { confirmName: "Open" })).status, 400, "a wrong name");
  fa.deleteFails = true;
  const down = await post("/_/api/open/delete", { confirmName: "open" });
  assert.ok(down.status === 400 && !JSON.stringify(await down.json()).includes("INTERNAL_ERROR"), "Artifacts down: an error, nothing removed");
  fa.deleteFails = false;
  assert.equal(fa.deleted.length, 0);
  assert.equal((await handleReposHost(req("/open"), env, host)).status, 200, "still there");

  // Deleted
  const ok = await post("/_/api/open/delete", { confirmName: "open" });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual(await ok.json(), { deleted: "open" });
  assert.deepEqual(fa.deleted, ["c1--open"], "the Artifacts repo is deleted");
  for (const p of ["/open", "/open/tree/apps", "/open/blob/Mission", "/open/raw/Mission", "/open/commits"]) {
    assert.equal((await handleReposHost(req(p, { headers: { Cookie: cookie } }), env, host)).status, 404, "owner: " + p);
    assert.equal((await handleReposHost(req(p), env, host)).status, 404, "visitor: " + p);
  }
  assert.equal((await handleReposHost(req("/open/info/refs?service=git-upload-pack"), env, host)).status, 404, "no clone");
  assert.ok(!(await (await handleReposHost(req("/", { headers: { Cookie: cookie } }), env, host)).text()).includes('href="/open"'), "not listed");
  assert.equal([...sql.exec("SELECT 1 FROM repo_proxy_token WHERE artifact_name = 'c1--open'")].length, 0, "its proxy tokens are gone");
  const status = (id: string) => ([...sql.exec("SELECT status FROM card WHERE id = ?", id)][0] as any).status;
  assert.deepEqual([status("k1"), status("k2"), status("k3")], ["rejected", "pending", "pending"], "its waiting clone-link cards close; others stay");
  assert.equal((await post("/_/api/open/delete", { confirmName: "open" })).status, 404, "a second delete: not found");
  // Its history isn't served from memory to a new repo with the same name
  sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, files, public) VALUES ('open', 'c1--open', '', '', '2026-11-30', ?, '{}', 1)", "b".repeat(40));
  await handleReposHost(req("/open"), env, host);
  assert.equal(fa.calls.log, logs + 1, "history read again");

  // The AI deletes repos only into the trash (scripts/trash-test.ts)
  assert.deepEqual(Object.keys(repoTools(ctx) as any).filter((k) => /delete|remove/i.test(k)), ["deleteRepo"], "its one delete tool");
});

// The admin API's write guard (admin-guard.ts): the same kind of rule as the
// owner actions above, for /admin on openpolsia.com
await test("admin writes: own origin or a bearer without Origin, JSON only", () => {
  const ENV = { BETTER_AUTH_URL: "https://openpolsia.com" };
  const req = (method: string, path: string, headers: Record<string, string> = {}, host = "https://openpolsia.com") => {
    const url = new URL(host + path);
    return adminWriteRefusal(new Request(url, { method, headers }), url, ENV);
  };
  const JSON_CT = { "content-type": "application/json" };
  const BEARER = { authorization: "Bearer opa_abcDEF123_-" };
  const OWN = { origin: "https://openpolsia.com" };
  const W = "/admin/api/company/c1/task";
  assert.equal(req("GET", "/admin/api/companies"), null, "GET: no check");
  assert.equal(req("POST", W, { ...OWN, ...JSON_CT }), null, "the admin page (own origin, JSON): allowed");
  assert.equal(req("POST", W, { ...BEARER, ...JSON_CT }), null, "opadmin.sh (bearer, no Origin, JSON): allowed");
  assert.equal(req("POST", W, { origin: "https://acme.openpolsia.app", ...JSON_CT, ...BEARER })?.status, 403, "a company site (openpolsia.app): 403, even with a bearer header");
  assert.equal(req("POST", W, { origin: "null", ...JSON_CT })?.status, 403, "Origin null: 403");
  assert.equal(req("POST", W, { origin: "https://evil.example", ...JSON_CT })?.status, 403, "another site: 403");
  assert.equal(req("POST", W, JSON_CT)?.status, 403, "no Origin and no bearer token: 403");
  assert.equal(req("POST", W, { authorization: "Bearer xyz", ...JSON_CT })?.status, 403, "a bearer that isn't an admin token: 403");
  assert.ok(req("DELETE", "/admin/api/x", JSON_CT)?.status === 403 && req("PUT", "/admin/api/x", JSON_CT)?.status === 403 && req("PATCH", "/admin/api/x", JSON_CT)?.status === 403, "PUT, PATCH and DELETE too");
  assert.equal(req("POST", W, { ...OWN, "content-type": "text/plain" })?.status, 415, "a text/plain body (a form): 415");
  assert.equal(req("POST", W, { ...BEARER })?.status, 415, "no Content-Type: 415");
  assert.equal(req("POST", W, { ...OWN, "content-type": "application/json; charset=utf-8" }), null, "JSON with a charset: allowed");
  assert.equal(req("POST", "/admin/api/device/start", {}), null, "device login start (opadmin.sh login: no Origin, no body): allowed");
  assert.equal(req("POST", "/admin/api/device/token", JSON_CT), null, "device login token (no token yet, JSON): allowed");
  assert.equal(req("POST", "/admin/api/device/token", {})?.status, 415, "device login token without JSON: 415");
  assert.equal(req("POST", "/admin/api/device/start", { origin: "https://acme.openpolsia.app" })?.status, 403, "device login from a company site: 403");
  assert.ok(
    req("POST", "/admin/passkey/auth/verify", { origin: "http://localhost:8787", ...JSON_CT }, "http://localhost:8787") === null &&
      req("POST", "/admin/passkey/auth/verify", { origin: "http://localhost:8787", ...JSON_CT })?.status === 403,
    "local dev origin only on the local server"
  );
});

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\n${passed} tests passed`);
if (failed) process.exit(1);
