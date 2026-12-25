// Tests for the repo pages on the site (/repo/<slug>/<repo>, repos-host.ts
// handleRepoSite), the old repos host that now serves raw files, the old
// clone address and redirects (handleReposHost), the /repos-host routes in
// src/repos.ts and the pages (src/pages/repos-host.ts): private repos hidden
// from everyone outside the company, roles (member, admin, owner), the
// actions' origin checks, the clone proxy allowing only upload-pack, raw
// tokens, escaping and Delete repository; also the admin API's write guard.
// Node's built-in SQLite stands in for the Durable Object's and for D1;
// Artifacts and the upstream Git server are fakes. Fake companies only.
// Run: npm run check:repos (scripts/check.mjs bundles this).
// The Documents list's repo links are checked in scripts/check-dashboard.mjs.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { parseAppHost } from "../src/capabilities/hosting/apps";
import {
  parseReposHost,
  gitRoute,
  proxyGit,
  handleReposHost,
  handleRepoSite,
  signRawToken,
  verifyRawToken,
  safeReturnPath,
  safeRepoPath,
  ipLimitKey,
  type GitProxyDeps,
  type RepoViewer
} from "../src/capabilities/git/repos-host";
import { handleRepoHostRoute, repoTools, repoPageUrl, createRepo, importRepo, type RepoCtx } from "../src/capabilities/git/repos";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { readFileSync } from "node:fs";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { reposListPageHTML, repoTreePageHTML, repoBlobPageHTML, repoCommitsPageHTML, highlightAsset, highlightLang, HIGHLIGHT_MAX, type ReposPageCtx } from "../src/capabilities/git/pages/repos-host";
import vm from "node:vm";
import { renderRepoMarkdown, renderRepoMarkdownCached, mdHref, mdImageSrc, MD_RENDER_MAX, MD_TABLE_COLS, MD_TABLE_ROWS, MD_OUTPUT_MAX } from "../src/capabilities/git/pages/repo-markdown";
import { repoUrlPath, rawFileResponse, RAW_LIMITS, SVG_IMAGE_CSP } from "../src/capabilities/git/repos-host";
import { SVG_IMAGE_MAX } from "../src/capabilities/git/pages/repo-markdown";
import { adminWriteRefusal } from "../src/platform/admin-guard";
import { fileObjects, withFileIndex } from "./file-index-fakes";
import { writeFileTotal } from "../src/platform/file-total";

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
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT, brand TEXT);
    CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT, created_at TEXT NOT NULL, PRIMARY KEY (company_id, user_id));
    CREATE TABLE slug_rename (old_slug TEXT, company_id TEXT, renamed_at TEXT);`);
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
const PDF = new TextEncoder().encode("%PDF-1.4\n%\u00e2\n1 0 obj << >> endobj\n%%EOF\n");
const MP3 = Uint8Array.from({ length: 64 }, (_, i) => i);
const MP4 = Uint8Array.from({ length: 100 }, (_, i) => 255 - i);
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

const SITE = "https://firmkit.ai";
const RAW = "https://acme-repos.openpolsia.com";

/** People: u1 owns acme, u2 is its admin, u3 a member, u4 is in no company */
const PEOPLE: Record<string, RepoViewer> = {
  owner: { userId: "u1", email: "owner@example.com" },
  admin: { userId: "u2", email: "admin@example.com" },
  member: { userId: "u3", email: "member@example.com" },
  outsider: { userId: "u4", email: `x${EVIL}@example.com` }
};

function setup() {
  const sql = doSql();
  sql.exec(REPO_TABLE_SQL);
  sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  sql.exec(CARD_TABLE_SQL);
  const files =(f: Record<string, string | Uint8Array>) => JSON.stringify(Object.fromEntries(Object.entries(f).map(([p, c]) => [p, blob(c)])));
  const add = (name: string, folder: string, isPublic: number, commit: string | null, f: Record<string, string | Uint8Array> = {}) =>
    sql.exec(
      "INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, last_commit_at, last_message, tree_sha, files, public) VALUES (?, ?, ?, '', ?, ?, ?, ?, NULL, ?, ?)",
      name, `c1--${name}`, folder, "2026-11-30T10:00:00.000Z", commit, commit ? "2026-11-30T10:00:00.000Z" : null, commit ? `msg ${EVIL}` : null, files(f), isPublic
    );
  add("secret", "apps/booking", 0, "a".repeat(40), { "index.js": "SECRET-CODE", [`${EVIL}.txt`]: "x", "README.md": "# Secret readme\n\n![shot](shot.png)", "shot.png": PNG });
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
  add("media", "media", 1, "f".repeat(40), { "guide.pdf": PDF, "talk.mp3": MP3, "clip.mp4": MP4, "notes.txt": "plain" });
  add("privmedia", "private-media", 0, "f".repeat(40), { "plan.pdf": PDF, "clip.webm": MP4 });
  add("empty", "website", 1, null);
  add("everything", "", 0, "d".repeat(40), { "Mission": "m" });
  const db = d1();
  db.raw.prepare("INSERT INTO company VALUES ('c1', 'acme', ?, 'u1', 'firmkit')").run(`Acme ${EVIL}`);
  db.raw.prepare("INSERT INTO company VALUES ('c2', 'other', 'Other', 'u4', NULL)").run();
  db.raw.prepare("INSERT INTO company_member VALUES ('c1', 'u2', 'admin', 'u1', '2026-12-01')").run();
  db.raw.prepare("INSERT INTO company_member VALUES ('c1', 'u3', 'member', 'u1', '2026-12-01')").run();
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

type Init = RequestInit & { headers?: Record<string, string> };

/** The old repos host (raw files, the old clone address, redirects) */
const host = { slug: "acme", local: false };
const req = (path: string, init: Init = {}) => new Request(RAW + path, init);
const old = (env: any, path: string, init: Init = {}) => handleReposHost(req(path, init), env, host);

/** The site, as someone (or signed out); `signIns` records sign-in redirects */
const signIns: string[] = [];
async function site(env: any, path: string, as: keyof typeof PEOPLE | null = null, init: Init = {}, origin = SITE): Promise<Response> {
  const request = new Request(origin + path, init);
  const res = await handleRepoSite(request, env, new URL(request.url), {
    viewer: async () => (as ? PEOPLE[as] : null),
    signIn: async (r) => (signIns.push(r), new Response(null, { status: 302, headers: { Location: "https://accounts.google.com/o?cb=" + encodeURIComponent(r) } }))
  });
  if (!res) throw new Error("not a repo path: " + path);
  return res;
}
const page = async (env: any, path: string, as: keyof typeof PEOPLE | null = null) => (await site(env, path, as)).text();
/** A team action from the site's own page (the headers a browser sends) */
const act = (env: any, repo: string, action: string, body: unknown, as: keyof typeof PEOPLE | null = "owner", headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" }) =>
  site(env, `/api/repo/acme/${repo}/${action}`, as, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });

const rawToken = (o: Partial<{ c: string; r: string; u: string; exp: number; p: string }> = {}) =>
  signRawToken("test-secret", { c: "c1", r: "secret", u: "u3", exp: Date.now() + 600_000, ...o });

// Upstream Git server (global fetch, as the worker uses it)
const upstreamCalls: { url: string; init: any }[] = [];
let upstream: (url: string, init: any) => Response = () => new Response("x");
(globalThis as any).fetch = async (url: string, init: any) => {
  upstreamCalls.push({ url: String(url), init });
  return upstream(String(url), init);
};
const advert = () => new Response("001e# service=git-upload-pack\n0000", { headers: { "Content-Type": "application/x-git-upload-pack-advertisement" } });

// ---------- Host names and paths ----------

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
  for (const h of ["acme.openpolsia.com", "repos.openpolsia.com", "-repos.openpolsia.com", "site--acme-repos.openpolsia.com", "acme--repos.openpolsia.com", "acme_co-x-repos.openpolsia.com", "acme-repos.example.com", "acme-repos.openpolsia.com.evil.com", "x.acme-repos.openpolsia.com", "acme-reposx.openpolsia.com", "acme-repos.openpolsia.app", "acme-repos.firmkit.ai"]) {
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

await test("the site answers only /repo/..., /api/repo/... and /repos-login", async () => {
  const { env } = setup();
  for (const p of ["/", "/repos", "/repository", "/repo-x", "/api/repos/acme/open/delete", "/dashboard", "/api/repo/acme/open", "/api/repo/acme"]) {
    const r = new Request(SITE + p);
    assert.equal(await handleRepoSite(r, env, new URL(r.url), { viewer: async () => null, signIn: async () => null }), null, p);
  }
  assert.equal((await site(env, "/repo")).status, 404);
  assert.equal((await site(env, "/repo/")).status, 404);
  assert.equal((await site(env, "/repo/-")).status, 404, '"-" is no company');
});

await test("return paths after sign-in stay on the repo pages", () => {
  // The old host's paths (its /_/login links)
  assert.equal(safeReturnPath("/booking"), "/booking");
  assert.equal(safeReturnPath("/"), "/");
  for (const r of ["//evil.com", "https://evil.com", "/\\evil.com", "/a/b", "/_/api/x/public", "booking", "/%2F%2Fevil", null]) assert.equal(safeReturnPath(r as any), "/", String(r));
  for (const ok of ["/open/commits", "/open/tree/apps/site", "/open/blob/apps/site/a%20b.md"]) assert.equal(safeReturnPath(ok), ok);
  for (const bad of ["/open/tree//evil.com", "/open/blob/a\\b", "/open/raw/x", "/open/tree/", "/open/blob/a b", "//open/commits", "/open/commits/x"]) assert.equal(safeReturnPath(bad), "/", bad);
  // The site's
  for (const ok of ["/repo/acme", "/repo/my-shop/open", "/repo/acme/open/commits", "/repo/acme/open/tree/apps/site", "/repo/acme/open/blob/a%20b.md"]) assert.equal(safeRepoPath(ok), ok);
  for (const bad of ["//evil.com", "https://evil.com", "/repo//evil.com", "/repo/acme/open/raw/x", "/repo/-/sign-in", "/repo/acme/open/tree//x", "/repo/acme/../../dashboard", "/api/repo/acme/open/delete", "/repo/Acme", "/repo/acme/open/blob/a\\b", null, "", "/dashboard/x"]) {
    assert.equal(safeRepoPath(bad as any), "/dashboard", String(bad));
  }
});

// ---------- Raw tokens ----------

await test("raw tokens: signed, purpose-bound, expiring", async () => {
  const claims = { c: "c1", r: "secret", u: "u3", exp: Date.now() + 60_000 };
  const t = await signRawToken("k", claims);
  assert.deepEqual(await verifyRawToken("k", t), claims);
  assert.equal(await verifyRawToken("other", t), null, "wrong key");
  const [body, sig] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ ...claims, r: "everything" })).toString("base64url");
  assert.equal(await verifyRawToken("k", forged + "." + sig), null, "tampered");
  assert.equal(await verifyRawToken("k", body), null, "no signature");
  assert.equal(await verifyRawToken("k", await signRawToken("k", { ...claims, exp: Date.now() - 1 })), null, "expired");
  assert.equal(await verifyRawToken("", t), null, "no secret, no token");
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

// ---------- The site, end to end (worker + DO routes) ----------

await test("visitor: only public repos are listed; private ones 404 like missing ones", async () => {
  const { env } = setup();
  for (const as of [null, "outsider"] as const) {
    const list = await site(env, "/repo/acme", as);
    const html = await list.text();
    assert.equal(list.status, 200);
    assert.ok(html.includes('href="/repo/acme/open"') && html.includes('href="/repo/acme/empty"'));
    assert.ok(!html.includes("secret") && !html.includes("apps/booking"), "no trace of the private repo");
    assert.ok(!html.includes('data-act="public"'), "no controls");

    const priv = await site(env, "/repo/acme/secret", as);
    const missing = await site(env, "/repo/acme/nothere", as);
    assert.equal(priv.status, 404);
    assert.equal(missing.status, 404);
    assert.equal((await priv.text()).replace(/secret/g, "X"), (await missing.text()).replace(/nothere/g, "X"), "same answer as a repo that doesn't exist");
  }

  upstreamCalls.length = 0;
  const gitPriv = await site(env, "/repo/acme/secret.git/info/refs?service=git-upload-pack");
  const gitMissing = await site(env, "/repo/acme/nothere.git/info/refs?service=git-upload-pack");
  assert.equal(gitPriv.status, 404);
  assert.equal(await gitPriv.text(), await gitMissing.text());
  assert.equal(upstreamCalls.length, 0, "nothing fetched for a private repo");
  assert.equal((await act(env, "secret", "public", { public: true }, null)).status, 401, "signed out");
  const outsider = await act(env, "secret", "public", { public: true }, "outsider");
  const outsiderMissing = await act(env, "nothere", "public", { public: true }, "outsider");
  assert.equal(outsider.status, 404, "someone outside the company can't flip the switch");
  assert.deepEqual(await outsider.json(), await outsiderMissing.json(), "and learns nothing");
});

await test("visitor: a public repo page, escaped, with the permanent clone address", async () => {
  const { env } = setup();
  const res = await site(env, "/repo/acme/open");
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes('value="git clone https://firmkit.ai/repo/acme/open.git"'));
  assert.ok(html.includes('href="/repo/acme/open/tree/apps"') && html.includes('href="/repo/acme/open/blob/Mission"'), "top-level file list");
  assert.ok(html.indexOf('href="/repo/acme/open/tree/apps"') < html.indexOf('href="/repo/acme/open/blob/Mission"'), "folders first");
  assert.ok(html.includes('id="readme"') && html.includes('<h1 id="md-booking-app">Booking app</h1>'), "README rendered");
  assert.ok(html.includes(`<img src="${RAW}/open/raw/apps/site/logo.png"`), "README images from the raw host");
  assert.ok(html.includes("About") && html.includes("Mirrors all of Acme"), "About");
  // The site's header and footer (site-chrome.ts), in the site's brand
  const siteHeader = html.match(/<header class="sh sc-light">[\s\S]*?<\/header>/)?.[0] ?? "";
  assert.ok(siteHeader.includes("</svg>Firmkit</a>") && html.includes('<footer class="sf sc-light">'), "the site's brand: " + siteHeader.slice(0, 300));
  const commits = await page(env, "/repo/acme/open/commits");
  assert.ok(commits.includes(">ccccccc</code>") && commits.includes("Commits on"), "commits page");
  assert.ok(!commits.includes("<script>alert") && !commits.includes("<img src=x"), "commits escaped");
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"), "escaped");
  assert.ok(!html.includes('data-act="clone-link"') && !html.includes('data-act="public"') && !html.includes("Revoke"), "no team controls");
  const csp = res.headers.get("content-security-policy") || "";
  const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
  assert.ok(nonce && csp.includes(`'nonce-${nonce}'`) && csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'") && csp.includes("base-uri 'none'"));
  assert.ok(csp.includes(`img-src 'self' ${RAW}`), "images only from the site and the raw host: " + csp);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal([...html.matchAll(/<script/g)].length, 1, "one script, the nonce one");
  assert.ok(!html.includes("/api/repo/"), "no team script for visitors");
  assert.ok(html.includes('href="/repo/-/sign-in?r=%2Frepo%2Facme%2Fopen"'), "Sign in, back here");
  // /<repo>.git and /<repo>/ go to the page; the company's list without a slash
  const dotGit = await site(env, "/repo/acme/open.git");
  assert.equal(dotGit.status, 302, "known only once the repo is visible: never cached");
  assert.equal(dotGit.headers.get("cache-control"), "no-store");
  assert.equal(dotGit.headers.get("location"), "https://firmkit.ai/repo/acme/open");
  assert.equal((await site(env, "/repo/acme/open/")).headers.get("location"), "https://firmkit.ai/repo/acme/open");
  assert.equal((await site(env, "/repo/acme/")).headers.get("location"), "https://firmkit.ai/repo/acme");
  // The same pages on openpolsia.com, in its brand
  const op = await (await site(env, "/repo/acme/open", null, {}, "https://openpolsia.com")).text();
  assert.ok(op.includes('value="git clone https://openpolsia.com/repo/acme/open.git"') && (op.match(/<header class="sh sc-light">[\s\S]*?<\/header>/)?.[0] ?? "").includes("</svg>Open Polsia</a>"));
});

await test("public clone through the proxy, on the site and the old address: only upload-pack, token server-side", async () => {
  const { env, fa } = setup();
  upstreamCalls.length = 0;
  upstream = () => advert();
  const res = await site(env, "/repo/acme/open.git/info/refs?service=git-upload-pack");
  assert.equal(res.status, 200);
  assert.ok(!(await res.text()).includes(SECRET));
  assert.equal(upstreamCalls[0].url, "https://acct.artifacts.example/git/ns/c1--open.git/info/refs?service=git-upload-pack");
  assert.ok(String(upstreamCalls[0].init.headers.get("authorization")).startsWith(`Bearer ${SECRET}`));
  assert.equal(fa.tokens.filter((t) => t.scope === "read").length, 1);
  // The token is reused; the page's address clones too, and the old host's
  assert.equal((await site(env, "/repo/acme/open/info/refs?service=git-upload-pack")).status, 200);
  const oldRefs = await old(env, "/open.git/info/refs?service=git-upload-pack");
  assert.equal(oldRefs.status, 200, "the old clone address works as it did (no redirect)");
  assert.equal(oldRefs.headers.get("content-type"), "application/x-git-upload-pack-advertisement");
  assert.equal(fa.tokens.length, 1);
  upstream = (u) => (u.endsWith("/git-upload-pack") ? new Response("PACK", { headers: { "Content-Type": "application/x-git-upload-pack-result" } }) : advert());
  for (const r of [
    await site(env, "/repo/acme/open.git/git-upload-pack", null, { method: "POST", body: "0000", headers: { "Content-Type": "application/x-git-upload-pack-request" } }),
    await old(env, "/open.git/git-upload-pack", { method: "POST", body: "0000", headers: { "Content-Type": "application/x-git-upload-pack-request" } })
  ]) {
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "PACK");
  }
  // Push and the dumb protocol are refused without going upstream
  upstreamCalls.length = 0;
  for (const [m, p] of [["GET", "/open/info/refs?service=git-receive-pack"], ["POST", "/open/git-receive-pack"], ["GET", "/open/HEAD"], ["GET", "/open/info/refs"]]) {
    for (const r of [await site(env, "/repo/acme" + p, "owner", { method: m, body: m === "POST" ? "0000" : undefined }), await old(env, p, { method: m, body: m === "POST" ? "0000" : undefined })]) {
      assert.ok(r.status === 403 || r.status === 404, `${m} ${p}: ${r.status}`);
    }
  }
  assert.equal(upstreamCalls.length, 0);
  // An empty public repo has nothing to clone
  assert.equal((await site(env, "/repo/acme/empty/info/refs?service=git-upload-pack")).status, 404);
});

await test("clone limits: per IP first, then company; the platform cap counts pack requests only", async () => {
  const { env, db } = setup();
  upstream = (u) => (u.endsWith("/git-upload-pack") ? new Response("PACK", { headers: { "Content-Type": "application/x-git-upload-pack-result" } }) : advert());
  const ip = { "CF-Connecting-IP": "198.51.100.7" };
  const refs = () => site(env, "/repo/acme/open/info/refs?service=git-upload-pack", null, { headers: ip });
  const pack = () => site(env, "/repo/acme/open/git-upload-pack", null, { method: "POST", body: "0000", headers: { ...ip, "Content-Type": "application/x-git-upload-pack-request" } });
  assert.equal((await refs()).status, 200);
  assert.equal((await pack()).status, 200);
  const n = (kind: string) => Number((db.raw.prepare("SELECT n FROM daily_cap WHERE kind = ?").get(kind) as any)?.n || 0);
  assert.equal(n("repo_clone"), 1, "only the POST counts platform-wide");
  assert.equal(n("repo_clone:c1"), 2);
  assert.equal(n(await ipLimitKey("198.51.100.7")), 2);
  // The old address counts the same
  assert.equal((await old(env, "/open/info/refs?service=git-upload-pack", { headers: ip })).status, 200);
  assert.equal(n("repo_clone:c1"), 3);
  // One IP that used its day can't use up the company's
  db.raw.prepare("UPDATE daily_cap SET n = 300 WHERE kind = ?").run(await ipLimitKey("198.51.100.7"));
  assert.equal((await refs()).status, 429);
  assert.equal(n("repo_clone:c1"), 3, "the company's count didn't move");
  const other = await site(env, "/repo/acme/open/info/refs?service=git-upload-pack", null, { headers: { "CF-Connecting-IP": "198.51.100.8" } });
  assert.equal(other.status, 200, "another visitor still can");
});

await test("proxy read token: stored encrypted, reused after a restart, not counted by Revoke all links", async () => {
  const { env, sql, fa } = setup();
  upstream = () => advert();
  assert.equal((await site(env, "/repo/acme/open/info/refs?service=git-upload-pack")).status, 200);
  const row = [...sql.exec("SELECT * FROM repo_proxy_token")][0] as any;
  assert.ok(row && row.token_enc.startsWith("v1.") && !row.token_enc.includes(SECRET), "encrypted at rest");
  // A "restart": nothing in memory; the stored token is used, no new one
  assert.equal((await site(env, "/repo/acme/open/info/refs?service=git-upload-pack")).status, 200);
  assert.equal(fa.tokens.length, 1);
  assert.equal(upstreamCalls.at(-1)!.init.headers.get("authorization"), `Bearer ${fa.tokens[0].plaintext}`);
  // Revoke all links: the links only
  assert.equal((await act(env, "open", "clone-link", {})).status, 200);
  const out = (await (await act(env, "open", "revoke-links", {})).json()) as any;
  assert.equal(out.revoked, 1, "the proxy's token isn't counted");
  assert.equal(fa.tokens[0].state, "active", "the public address keeps working");
  // Going private revokes every proxy token
  await site(env, "/repo/acme/open/info/refs?service=git-upload-pack");
  assert.equal((await act(env, "open", "public", { public: false })).status, 200);
  assert.equal(fa.tokens[0].state, "revoked");
  assert.equal([...sql.exec("SELECT * FROM repo_proxy_token")].length, 0);
});

await test("repo page: recent commits read once per head commit", async () => {
  const { env, sql, fa } = setup();
  // (the cache outlives setup(): a head no earlier test used)
  sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "f".repeat(40));
  for (let i = 0; i < 3; i++) assert.equal((await site(env, "/repo/acme/open")).status, 200);
  assert.equal(fa.calls.log, 1);
  sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "e".repeat(40));
  await site(env, "/repo/acme/open");
  assert.equal(fa.calls.log, 2, "a new commit reads again");
});

await test("the repo of all documents goes public only with its name typed", async () => {
  const { env } = setup();
  const html = await page(env, "/repo/acme/everything", "admin");
  assert.ok(html.includes('data-all-docs="1"') && html.includes("whole Git history"));
  assert.equal((await act(env, "everything", "public", { public: true }, "admin")).status, 400);
  assert.equal((await act(env, "everything", "public", { public: true, confirmName: "wrong" }, "admin")).status, 400);
  assert.equal((await site(env, "/repo/acme/everything")).status, 404);
  assert.equal((await act(env, "everything", "public", { public: true, confirmName: "everything" }, "admin")).status, 200);
  assert.equal((await site(env, "/repo/acme/everything")).status, 200);
});

await test("roles: the owner and admins get every control, a member sees private repos and Clone only", async () => {
  const { env } = setup();
  for (const as of ["owner", "admin", "member"] as const) {
    const list = await page(env, "/repo/acme", as);
    assert.ok(list.includes('href="/repo/acme/secret"') && list.includes(PEOPLE[as].email) && list.includes('href="/dashboard"'), as + ": the private repo in the list");
    const res = await site(env, "/repo/acme/secret", as);
    const html = await res.text();
    assert.equal(res.status, 200, as);
    assert.ok(html.includes("Secret readme") && html.includes('data-act="clone-link"'), as + ": the page, with Clone");
    assert.ok(!html.includes("git clone https://firmkit.ai/repo/acme/secret"), "a private repo has no permanent address");
    const admin = as !== "member";
    assert.equal(html.includes('aria-label="Public"'), admin, as + ": the Public switch");
    assert.equal(html.includes("Share a read-only link"), admin, as + ": Share");
    assert.equal(html.includes('id="revoke-open"'), admin, as + ": Revoke");
    assert.equal(html.includes('id="delete-open"'), admin, as + ": Delete");
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
    assert.ok(script.includes("data-api") && html.includes('data-api="/api/repo/acme/secret"') && html.includes('data-list="/repo/acme"'), "the team script, with the repo's action address");
    new Function(script); // parses
    assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"), "escaped");
  }
  // A member: Clone yes, nothing else
  const clone = await act(env, "secret", "clone-link", {}, "member");
  assert.equal(clone.status, 200);
  assert.ok(((await clone.json()) as any).cloneUrl.startsWith("https://x:"));
  for (const [action, body] of [["public", { public: true }], ["delete", { confirmName: "secret" }], ["share-link", {}], ["revoke-links", {}]] as const) {
    const r = await act(env, "secret", action, body, "member");
    assert.equal(r.status, 403, "member: " + action);
    assert.match(String(((await r.json()) as any).error), /admins and owner/);
  }
  assert.equal((await site(env, "/repo/acme/secret", "member")).status, 200, "still private, still there");
  // An admin: everything
  const share = await act(env, "secret", "share-link", {}, "admin");
  assert.equal(share.status, 200, await share.clone().text());
  assert.ok(((await (await act(env, "secret", "revoke-links", {}, "admin")).json()) as any).revoked >= 2);
  assert.equal((await act(env, "secret", "public", { public: true }, "admin")).status, 200);
  assert.equal((await site(env, "/repo/acme/secret")).status, 200, "public now");
  assert.equal((await act(env, "secret", "public", { public: false }, "owner")).status, 200);
  assert.equal((await site(env, "/repo/acme/secret")).status, 404, "private again");
  // Someone removed from the company: a visitor again
  env.DB.raw.prepare("DELETE FROM company_member WHERE user_id = 'u3'").run();
  assert.equal((await site(env, "/repo/acme/secret", "member")).status, 404);
  assert.equal((await act(env, "secret", "clone-link", {}, "member")).status, 404);
});

await test("actions: same origin and JSON only, POST only, known actions only", async () => {
  const { env } = setup();
  const flip = (headers: Record<string, string>) => act(env, "secret", "public", { public: true }, "owner", headers);
  assert.equal((await flip({})).status, 403, "no Sec-Fetch-Site / Origin");
  assert.equal((await flip({ "Sec-Fetch-Site": "same-site" })).status, 403, "another subdomain (acme-repos.openpolsia.com)");
  assert.equal((await flip({ "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await flip({ Origin: "https://evil--acme.openpolsia.app" })).status, 403);
  assert.equal((await flip({ Origin: "https://openpolsia.com" })).status, 403, "the other brand's site");
  assert.equal((await flip({ Origin: "https://acme-repos.openpolsia.com" })).status, 403, "the raw host");
  const form = await site(env, "/api/repo/acme/secret/public", "owner", { method: "POST", body: "public=true", headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" } });
  assert.equal(form.status, 403, "a form post");
  const plain = await site(env, "/api/repo/acme/secret/public", "owner", { method: "POST", body: '{"public":true}', headers: { "Content-Type": "text/plain", "Sec-Fetch-Site": "same-origin" } });
  assert.equal(plain.status, 403, "a text/plain post (no preflight)");
  assert.equal((await site(env, "/api/repo/acme/secret/public", "owner")).status, 405, "GET");
  assert.equal((await act(env, "secret", "make-public", {})).status, 404, "an unknown action");
  assert.equal((await site(env, "/repo/acme/secret", null)).status, 404, "nothing changed");
  assert.equal((await flip({ Origin: SITE })).status, 200, "the site's own page (Origin)");
  assert.equal((await site(env, "/repo/acme/secret", null)).status, 200);
  // Pages can only be read
  assert.equal((await site(env, "/repo/acme/open", "owner", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" } })).status, 405);
});

await test("sign in: back to the repo page, never elsewhere", async () => {
  const { env } = setup();
  signIns.length = 0;
  const r = await site(env, "/repo/-/sign-in?r=%2Frepo%2Facme%2Fsecret");
  assert.equal(r.status, 302);
  assert.deepEqual(signIns, ["/repo/acme/secret"]);
  for (const bad of ["https://evil.com", "//evil.com", "/repo/acme/x/raw/y", "/api/repo/acme/open/delete"]) {
    await site(env, "/repo/-/sign-in?r=" + encodeURIComponent(bad));
    assert.equal(signIns.at(-1), "/dashboard", bad);
  }
  // Signed in already: straight back
  assert.equal((await site(env, "/repo/-/sign-in?r=%2Frepo%2Facme%2Fsecret", "member")).headers.get("location"), "https://firmkit.ai/repo/acme/secret");
  // A signed-out 404 offers it; a signed-in one doesn't
  assert.ok((await page(env, "/repo/acme/secret")).includes('href="/repo/-/sign-in?r=%2Frepo%2Facme%2Fsecret"'));
  assert.ok(!(await page(env, "/repo/acme/secret", "outsider")).includes("sign-in"));
  // The old host's sign-in step goes to the page
  assert.equal((await site(env, "/repos-login?slug=acme&r=%2Fsecret%2Fcommits", "owner")).headers.get("location"), "https://firmkit.ai/repo/acme/secret/commits");
  assert.equal((await site(env, "/repos-login?slug=acme&r=%2F%2Fevil.com")).headers.get("location"), "https://firmkit.ai/repo/acme");
  assert.equal((await site(env, "/repos-login?slug=..%2Fx")).headers.get("location"), "https://firmkit.ai/dashboard");
});

await test("unknown company: 404 for pages and Git; a renamed one: 301", async () => {
  const { env, db } = setup();
  assert.equal((await site(env, "/repo/nobody")).status, 404);
  assert.equal((await site(env, "/repo/nobody/x")).status, 404);
  assert.equal((await site(env, "/repo/nobody/x/info/refs?service=git-upload-pack")).status, 404);
  assert.equal((await site(env, "/repo/ACME")).status, 404, "slugs are lowercase");
  assert.equal((await handleReposHost(req("/"), env, { slug: "nobody", local: false })).status, 404);
  assert.equal((await handleReposHost(req("/x/info/refs?service=git-upload-pack"), env, { slug: "nobody", local: false })).status, 404);
  db.raw.prepare("INSERT INTO slug_rename VALUES ('acme-old', 'c1', '2026-12-01')").run();
  const moved = await site(env, "/repo/acme-old/open/blob/Mission?plain=1");
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get("location"), "https://firmkit.ai/repo/acme/open/blob/Mission?plain=1");
  assert.equal((await site(env, "/repo/acme-old/open.git/info/refs?service=git-upload-pack")).headers.get("location"), "https://firmkit.ai/repo/acme/open.git/info/refs?service=git-upload-pack");
});

// ---------- The old repos host ----------

await test("old repos host: pages 301 to the company's brand's site, path and query kept", async () => {
  const { env, db } = setup();
  const want: Record<string, string> = {
    "/": "https://firmkit.ai/repo/acme",
    "/open": "https://firmkit.ai/repo/acme/open",
    "/open/": "https://firmkit.ai/repo/acme/open/",
    "/open.git": "https://firmkit.ai/repo/acme/open.git",
    "/open/tree/apps/site": "https://firmkit.ai/repo/acme/open/tree/apps/site",
    "/open/blob/apps/site/README.md?plain=1": "https://firmkit.ai/repo/acme/open/blob/apps/site/README.md?plain=1",
    "/open/commits": "https://firmkit.ai/repo/acme/open/commits",
    "/secret": "https://firmkit.ai/repo/acme/secret"
  };
  for (const [p, to] of Object.entries(want)) {
    const r = await old(env, p);
    assert.equal(r.status, 301, p);
    assert.equal(r.headers.get("location"), to, p);
  }
  // The old sign-in link goes to the page it was for
  assert.equal((await old(env, "/_/login?r=%2Fsecret")).headers.get("location"), "https://firmkit.ai/repo/acme/secret");
  assert.equal((await old(env, "/_/login?r=%2F%2Fevil.com")).headers.get("location"), "https://firmkit.ai/repo/acme");
  // The rest of the old sign-in and actions are gone
  for (const p of ["/_/auth?t=x", "/_/logout", "/_/api/open/public", "/a/b/c", "/open/other"]) assert.equal((await old(env, p)).status, 404, p);
  assert.equal((await old(env, "/_/api/open/public", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status, 405);
  // An OpenPolsia company's go to openpolsia.com
  db.raw.prepare("UPDATE company SET brand = NULL WHERE id = 'c1'").run();
  assert.equal((await old(env, "/open")).headers.get("location"), "https://openpolsia.com/repo/acme/open");
  // wrangler dev
  const local = await handleReposHost(new Request("http://acme-repos.localhost.localhost:8787/open"), env, { slug: "acme", local: true });
  assert.equal(local.headers.get("location"), "http://localhost:8787/repo/acme/open");
});

// ---------- Folders, files, raw, commits ----------

const SUBPAGES = ["/secret/tree/x", "/secret/blob/index.js", "/secret/commits", "/secret/blob/README.md"];
const RAWS = ["/secret/raw/index.js", "/secret/raw/README.md"];

await test("private repo: tree, blob, raw and commits 404 for visitors, exactly like a missing repo", async () => {
  const { env, fa } = setup();
  const reads = fa.calls.readBlob;
  for (const as of [null, "outsider"] as const) {
    for (const p of SUBPAGES) {
      const priv = await site(env, "/repo/acme" + p, as);
      const missing = await site(env, "/repo/acme" + p.replace("/secret/", "/nothere/"), as);
      assert.equal(priv.status, 404, p);
      assert.equal(missing.status, 404, p);
      const a = (await priv.text()).replace(/secret/g, "X");
      const b = (await missing.text()).replace(/nothere/g, "X");
      assert.equal(a, b, p + ": same answer as a repo that doesn't exist");
      assert.ok(!a.includes("SECRET-CODE") && !a.includes("Secret readme"));
    }
  }
  for (const p of RAWS) {
    const priv = await old(env, p);
    const missing = await old(env, p.replace("/secret/", "/nothere/"));
    assert.equal(priv.status, 404, p);
    assert.equal(await priv.text(), await missing.text(), p);
  }
  assert.equal(fa.calls.readBlob, reads, "nothing read from Artifacts for a visitor");
  // The company's people see them
  assert.equal((await site(env, "/repo/acme/secret/blob/index.js", "member")).status, 200);
  assert.equal((await site(env, "/repo/acme/secret/commits", "member")).status, 200);
  assert.ok((await page(env, "/repo/acme/secret", "member")).includes("Secret readme"), "README of a private repo");
});

await test("raw on the site: never served there, 302 to the raw host (a raw token for the company's people)", async () => {
  const { env } = setup();
  const pub = await site(env, "/repo/acme/open/raw/apps/site/index.html");
  assert.equal(pub.status, 302);
  assert.equal(pub.headers.get("location"), `${RAW}/open/raw/apps/site/index.html`);
  assert.equal(pub.body, null, "no bytes from the site");
  // A visitor: the same redirect for a private and a missing repo; the raw host says 404
  assert.equal((await site(env, "/repo/acme/secret/raw/index.js")).headers.get("location"), `${RAW}/secret/raw/index.js`);
  assert.equal((await site(env, "/repo/acme/nothere/raw/index.js")).headers.get("location"), `${RAW}/nothere/raw/index.js`);
  // Someone in the company: a token for that repo and person
  const to = new URL(String((await site(env, "/repo/acme/secret/raw/index.js", "member")).headers.get("location")));
  assert.equal(to.origin + to.pathname, `${RAW}/secret/raw/index.js`);
  const claims = await verifyRawToken("test-secret", to.searchParams.get("t"));
  assert.ok(claims && claims.c === "c1" && claims.r === "secret" && claims.u === "u3");
  assert.ok(claims.exp - Date.now() >= 14 * 60_000 && claims.exp - Date.now() <= 21 * 60_000, "15 to 20 minutes");
  assert.equal(await (await old(env, to.pathname + to.search)).text(), "SECRET-CODE");
  // A bad path: 404 on the site itself
  assert.equal((await site(env, "/repo/acme/open/raw/..%2Fx")).status, 404);
  assert.equal((await site(env, "/repo/acme/open/raw")).status, 404);
});

await test("raw tokens on the raw host: that company, that repo, someone still in it, not expired", async () => {
  const { env, db } = setup();
  const get = async (t: string, p = "/secret/raw/index.js") => old(env, `${p}?t=${encodeURIComponent(t)}`);
  assert.equal(await (await get(await rawToken())).text(), "SECRET-CODE");
  assert.equal((await get(await rawToken({ u: "u1" }))).status, 200, "the owner");
  for (const [why, t] of [
    ["another repo's", await rawToken({ r: "everything" })],
    ["another company's", await rawToken({ c: "c2", u: "u4" })],
    ["someone outside", await rawToken({ u: "u4" })],
    ["expired", await rawToken({ exp: Date.now() - 1 })],
    ["forged", (await rawToken()).replace(/\.(.)/, (_m, ch) => "." + (ch === "A" ? "B" : "A"))],
    ["another key", await signRawToken("other-secret", { c: "c1", r: "secret", u: "u3", exp: Date.now() + 60_000 })],
    ["junk", "x.y"]
  ] as const) {
    assert.equal((await get(t)).status, 404, why);
  }
  // A token for one repo doesn't open another
  assert.equal((await get(await rawToken(), "/everything/raw/Mission")).status, 404);
  // Removed from the company: the token stops at once
  const t = await rawToken();
  db.raw.prepare("DELETE FROM company_member WHERE user_id = 'u3'").run();
  assert.equal((await get(t)).status, 404);
});

await test("folders and files: listing, redirects, text with line numbers, images, binary, too large", async () => {
  const { env } = setup();
  const get = (p: string) => site(env, "/repo/acme" + p);
  const tree = await get("/open/tree/apps/site");
  const html = await tree.text();
  assert.equal(tree.status, 200);
  assert.ok(html.includes('href="/repo/acme/open/blob/apps/site/index.html"') && html.includes('href="/repo/acme/open/tree/apps"'), "files and the parent");
  assert.ok(html.includes(`<img src="${RAW}/open/raw/apps/site/logo.png" alt="logo"`), "the folder's README, images from the raw host");
  assert.ok(html.includes('href="/repo/acme/open/blob/apps/site/index.html"') && html.includes('href="/repo/acme/open"'), "README links resolve in the folder");
  // A folder at /blob/ and a file at /tree/ go to the right place; /tree alone is the repo
  const folderAsFile = await get("/open/blob/apps");
  assert.equal(folderAsFile.headers.get("location"), "https://firmkit.ai/repo/acme/open/tree/apps");
  assert.equal(folderAsFile.status, 302, "only someone who sees the repo gets it: not a cacheable 301");
  assert.equal(folderAsFile.headers.get("cache-control"), "no-store");
  assert.equal((await get("/open/tree/Mission")).headers.get("location"), "https://firmkit.ai/repo/acme/open/blob/Mission");
  assert.equal((await get("/open/tree")).headers.get("location"), "https://firmkit.ai/repo/acme/open");
  assert.equal((await get("/open.git/blob/Mission")).headers.get("location"), "https://firmkit.ai/repo/acme/open/blob/Mission");
  // Missing paths: 404
  for (const p of ["/open/blob/nope", "/open/tree/nope", "/open/blob", "/open/commits/x"]) assert.equal((await get(p)).status, 404, p);
  for (const p of ["/open/raw/nope", "/open/raw/apps"]) assert.equal((await old(env, p)).status, 404, p);
  // A text file: escaped, with line numbers
  const text = await (await get("/open/blob/apps/site/index.html")).text();
  assert.ok(text.includes('<td class="ln" data-n="1"></td><td class="lc">&lt;script&gt;alert(5)&lt;/script&gt;</td>'), "escaped code");
  assert.ok(!text.includes("<script>alert(5)"));
  assert.ok(text.includes(`href="${RAW}/open/raw/apps/site/index.html"`), "Raw button, on the raw host");
  // SVG: a picture, only as an <img> from the raw host (?as=image), never in the page; its source with Code
  const svgPage = await (await get("/open/blob/apps/site/icon.svg")).text();
  assert.ok(svgPage.includes(`<img src="${RAW}/open/raw/apps/site/icon.svg?as=image" alt="icon.svg">`) && !svgPage.includes("<svg xmlns") && !svgPage.includes("&lt;svg"), "the picture, not the source");
  assert.ok(svgPage.includes('href="/repo/acme/open/blob/apps/site/icon.svg?plain=1">Code</a>'), "a way to the source");
  const svgCode = await (await get("/open/blob/apps/site/icon.svg?plain=1")).text();
  assert.ok(svgCode.includes("&lt;svg") && svgCode.includes('onload=&quot;alert(6)&quot;') && !svgCode.includes("<img src=") && !svgCode.includes("<svg xmlns"), "Code: the source, escaped");
  // An image, a binary file, a large file
  assert.ok((await (await get("/open/blob/apps/site/logo.png")).text()).includes(`<img src="${RAW}/open/raw/apps/site/logo.png"`));
  assert.ok((await (await get("/open/blob/data.bin")).text()).includes("Binary file, 4 Bytes"));
  assert.ok((await (await get("/open/blob/big.txt")).text()).includes("too large to show (600 KB)"));
  // Markdown: rendered, or its code with ?plain=1
  const md = await (await get("/open/blob/apps/site/README.md")).text();
  assert.ok(md.includes('<h1 id="md-site">Site</h1>') && md.includes(">Preview</a>"));
  const plainMd = await (await get("/open/blob/apps/site/README.md?plain=1")).text();
  assert.ok(plainMd.includes('<td class="lc"># Site</td>'));
  // A private repo's images and Raw links carry the member's raw token, and work
  const priv = await page(env, "/repo/acme/secret", "member");
  const src = priv.match(/<img src="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") || "";
  assert.ok(src.startsWith(`${RAW}/secret/raw/shot.png?t=`), src);
  const img = await old(env, src.slice(RAW.length));
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/png");
  const blobPage = await page(env, "/repo/acme/secret/blob/index.js", "member");
  assert.ok(blobPage.includes(`href="${RAW}/secret/raw/index.js?t=`), "Raw with a token");
  assert.ok(!(await page(env, "/repo/acme/open", "member")).includes("?t="), "a public repo's links need none");
});

await test("PDF, audio and video in a repo: a frame or a player from the raw host; ranges; no change for other files", async () => {
  const { env } = setup();
  const pdfRes = await site(env, "/repo/acme/media/blob/guide.pdf");
  assert.ok(String(pdfRes.headers.get("content-security-policy")).includes(`frame-src ${RAW}`));
  const pdf = await pdfRes.text();
  assert.ok(pdf.includes(`<iframe src="${RAW}/media/raw/guide.pdf" title="guide.pdf" referrerpolicy="no-referrer"></iframe>`), "the frame");
  assert.ok(pdf.includes(`<a href="${RAW}/media/raw/guide.pdf" target="_blank" rel="noopener">Open PDF</a>`));
  const raw = await old(env, "/media/raw/guide.pdf");
  assert.equal(raw.headers.get("content-type"), "application/pdf");
  assert.ok(String(raw.headers.get("content-disposition")).startsWith("inline"));
  assert.equal(raw.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors https://openpolsia.com https://firmkit.ai");
  assert.equal(raw.headers.get("x-frame-options"), null);
  assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), PDF);
  // Audio and video: players, media-src the raw host
  const mp3 = await site(env, "/repo/acme/media/blob/talk.mp3");
  assert.ok(String(mp3.headers.get("content-security-policy")).includes(`media-src ${RAW}`));
  assert.ok((await mp3.text()).includes(`<audio src="${RAW}/media/raw/talk.mp3" controls preload="metadata"></audio>`));
  const mp4 = await page(env, "/repo/acme/media/blob/clip.mp4");
  assert.ok(mp4.includes(`<video src="${RAW}/media/raw/clip.mp4" controls playsinline preload="metadata"></video>`));
  assert.ok(mp4.includes(`<a href="${RAW}/media/raw/clip.mp4">Download</a> &middot; 100 Bytes`));
  const part = await old(env, "/media/raw/clip.mp4", { headers: { Range: "bytes=10-" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-type"), "video/mp4");
  assert.equal(part.headers.get("content-range"), "bytes 10-99/100");
  assert.equal(part.headers.get("content-security-policy"), "sandbox allow-same-origin; default-src 'none'; media-src 'self'", "no scripts; the browser's player may load it when opened directly");
  assert.equal(part.headers.get("x-frame-options"), "DENY");
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), MP4.subarray(10));
  assert.equal((await old(env, "/media/raw/talk.mp3", { headers: { Range: "bytes=64-" } })).status, 416);
  // Other files: no frame or player, the page's CSP as before
  const txt = await site(env, "/repo/acme/media/blob/notes.txt");
  const csp = String(txt.headers.get("content-security-policy"));
  assert.ok(!csp.includes("frame-src") && !csp.includes("media-src"), csp);
  assert.ok(!/<(iframe|audio|video)/.test(await txt.text()));
  assert.equal((await old(env, "/media/raw/notes.txt")).headers.get("content-security-policy"), "sandbox; default-src 'none'");
  // A private repo: the member's frame carries the repo's token and works; a visitor gets the 404
  const priv = await page(env, "/repo/acme/privmedia/blob/plan.pdf", "member");
  const src = String(priv.match(/<iframe src="([^"]+)"/)?.[1]).replace(/&amp;/g, "&");
  assert.ok(src.startsWith(`${RAW}/privmedia/raw/plan.pdf?t=`), src);
  assert.equal((await old(env, src.slice(RAW.length))).headers.get("content-type"), "application/pdf");
  const vid = await page(env, "/repo/acme/privmedia/blob/clip.webm", "member");
  assert.ok(vid.includes(`<video src="${RAW}/privmedia/raw/clip.webm?t=`));
  for (const as of [null, "outsider"] as const) {
    const res = await site(env, "/repo/acme/privmedia/blob/plan.pdf", as);
    assert.equal(res.status, 404);
    const html = await res.text();
    assert.ok(!html.includes("<iframe") && !html.includes("?t="), String(as));
    assert.ok(!String(res.headers.get("content-security-policy")).includes("frame-src"), String(as));
  }
  assert.equal((await old(env, "/privmedia/raw/plan.pdf")).status, 404, "no token: missing");
  // Without the brands' sites (a direct call): a PDF is never framable
  const bare = rawFileResponse("x.pdf", PDF, false);
  assert.equal(bare.headers.get("x-frame-options"), "DENY");
  assert.equal(bare.headers.get("content-security-policy"), "sandbox; default-src 'none'");
});

await test("raw: never HTML, SVG or script as active content", async () => {
  const { env } = setup();
  const get = (p: string) => old(env, p);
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
    assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin", p);
    assert.equal(res.headers.get("x-frame-options"), "DENY", p);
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
  assert.equal((await old(env, "/open/raw/Mission", { method: "POST" })).status, 405);
});

await test("raw: an SVG is an image only at its image address (?as=image), sandboxed, never framed, nosniff; its script stays inert", async () => {
  const { env } = setup();
  const img = await old(env, "/open/raw/apps/site/icon.svg?as=image");
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/svg+xml");
  assert.equal(img.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox", "no script, nothing loaded; opened directly: sandboxed");
  assert.equal(SVG_IMAGE_CSP, "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.equal(img.headers.get("x-content-type-options"), "nosniff");
  assert.equal(img.headers.get("x-frame-options"), "DENY");
  assert.equal(img.headers.get("cross-origin-resource-policy"), "cross-origin", "the site's pages show it");
  assert.equal(await img.text(), '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(6)"/>', "the bytes as they are (inert in an <img>)");
  // Asked for as an image (Sec-Fetch-Dest), or by a browser that doesn't say: the picture; opened as a page or in a frame: text
  assert.equal((await old(env, "/open/raw/apps/site/icon.svg?as=image", { headers: { "sec-fetch-dest": "image" } })).headers.get("content-type"), "image/svg+xml");
  for (const dest of ["document", "iframe", "frame", "embed", "object", "empty", "script", "style"]) {
    const res = await old(env, "/open/raw/apps/site/icon.svg?as=image", { headers: { "sec-fetch-dest": dest } });
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", dest);
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'", dest);
  }
  // Without the image address, or for anything but an SVG: as before
  for (const p of ["/open/raw/apps/site/icon.svg", "/open/raw/apps/site/icon.svg?as=img", "/open/raw/apps/site/index.html?as=image", "/open/raw/apps/site/app.js?as=image"]) {
    const res = await old(env, p);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", p);
    assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'", p);
  }
  // Too large, a range of it, or not text: never an image
  const big = new TextEncoder().encode("<svg/>");
  assert.equal(rawFileResponse("a.svg", big, true, { size: SVG_IMAGE_MAX + 1, svgImage: true }).headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(rawFileResponse("a.svg", big, true, { size: 100, range: { start: 0, end: 5 }, svgImage: true }).headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(rawFileResponse("a.svg", big, false, { size: 6, svgImage: true }).headers.get("content-type"), "application/octet-stream");
  assert.equal(rawFileResponse("a.svg", big, true, { svgImage: true }).headers.get("content-type"), "text/plain; charset=utf-8", "size unknown");
  assert.equal(rawFileResponse("a.SVG", big, true, { size: 6, svgImage: true }).headers.get("content-type"), "image/svg+xml");
  // A private repo's SVG: its token still needed
  assert.equal((await old(env, "/secret/raw/icon.svg?as=image")).status, 404);
  // The site's /raw/ keeps the image address on its way to the raw host
  const to = await site(env, "/repo/acme/open/raw/apps/site/icon.svg?as=image");
  assert.equal(to.headers.get("location"), `${RAW}/open/raw/apps/site/icon.svg?as=image`);
  assert.equal((await site(env, "/repo/acme/open/raw/apps/site/index.html?as=image")).headers.get("location"), `${RAW}/open/raw/apps/site/index.html`, "only for an SVG");
  const own = await site(env, "/repo/acme/secret/raw/icon.svg?as=image", "member");
  assert.ok(/\/secret\/raw\/icon\.svg\?t=[^&]+&as=image$/.test(own.headers.get("location") || ""), "after a private repo's token");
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
    const res = await site(env, "/repo/acme" + p, "owner");
    assert.ok(res.status === 404 || res.status === 301, `${p}: ${res.status}`);
    if (res.status === 301) assert.ok(!String(res.headers.get("location")).includes("secret"), p);
    assert.ok(!(await res.text()).includes("SECRET-CODE"), p);
    // The old host: raw answers 404 itself; a page goes to the site, which answers as above
    const o = await old(env, p);
    assert.ok(o.status === 404 || (o.status === 301 && String(o.headers.get("location")).startsWith("https://firmkit.ai/repo/acme/open/")), `old ${p}: ${o.status}`);
    assert.ok(!(await o.text()).includes("SECRET-CODE"), p);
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
  assert.ok(html.includes('<a href="/open/blob/apps/site/logo.png" class="md-img"><img src="/open/raw/apps/site/logo.png" alt="logo" loading="lazy"></a>'), "an image opens full size on its file page");
  assert.ok(html.includes('<a href="/open/blob/apps/site/icon.svg" class="md-img"><img src="/open/raw/apps/site/icon.svg?as=image"'), "an SVG too");
  const inLink = renderRepoMarkdown("[![a](a.png)](https://example.com/x) [![b](b.svg)](../../x)", { repo: "r", dir: "" });
  assert.ok(!inLink.includes("md-img") && inLink.includes('<a href="https://example.com/x" rel="nofollow noopener noreferrer"><img src="/r/raw/a.png"') && inLink.includes("b.svg?as=image"), "an image inside a link: that link's, one link only; " + inLink);
  assert.ok(html.includes('<img src="/open/raw/apps/site/icon.svg?as=image" alt="svg" loading="lazy">') && !html.includes('src="/open/raw/apps/site/icon.svg"'), "an SVG of the repo: an image, from its image address only");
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
  assert.equal(mdImageSrc("pic.svg", L), "/r/raw/a/b/pic.svg?as=image");
  for (const out of ["https://x.example/a.svg", "//x.example/a.svg", "data:image/svg+xml,<svg/>", "../../../a.svg", "javascript:a.svg"]) assert.equal(mdImageSrc(out, L), null, out);
  assert.equal(mdImageSrc("https://x.example/a.png", L), null);
  assert.equal(mdImageSrc("pic.PNG", L), "/r/raw/a/b/pic.PNG");
  // On the site: pages under /repo/<slug>, images from the raw host (with a private repo's token)
  const S = { repo: "r", dir: "a", base: "/repo/acme", raw: RAW, rawQuery: "?t=T" };
  assert.equal(mdHref("../c.md", S), "/repo/acme/r/blob/c.md");
  assert.equal(mdHref("../", S), "/repo/acme/r");
  assert.equal(mdImageSrc("p.png", S), `${RAW}/r/raw/a/p.png?t=T`);
  assert.equal(mdImageSrc("p.svg", S), `${RAW}/r/raw/a/p.svg?t=T&as=image`);
  assert.equal(mdImageSrc("../../x.png", S), null);
  // Long or odd input stays fast and closed
  const t = Date.now();
  renderRepoMarkdown("*a ".repeat(60000) + "[".repeat(20000) + "`".repeat(5000) + "_x ".repeat(20000), L);
  renderRepoMarkdown("[a](".repeat(30000), L);
  renderRepoMarkdown("line  \n".repeat(50000), L);
  assert.ok(Date.now() - t < 3000, `pathological input renders quickly (${Date.now() - t} ms)`);
  assert.ok(!renderRepoMarkdown("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>", L).includes("<script"));
});

await test("team pages: confirmations are inline (no confirm() or prompt()), on the page only for admins", async () => {
  const { env } = setup();
  for (const p of ["/everything", "/secret", "/open", "/open/tree/apps", "/open/blob/Mission", "/open/commits"]) {
    const html = await page(env, "/repo/acme" + p, "owner");
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
    new Function(script);
    assert.ok(!/(^|[^\w$.])(confirm|prompt|alert)\s*\(/.test(script) && !/window\.(confirm|prompt|alert)/.test(script), p + ": no browser dialogs");
  }
  const all = await page(env, "/repo/acme/everything", "owner");
  assert.ok(all.includes('id="public-confirm" hidden') && all.includes('id="public-name"') && all.includes("Type <code>everything</code> to make it public"), "type the name of the all-documents repo");
  assert.ok(all.includes('id="revoke-confirm" hidden') && all.includes('id="revoke-go"'), "revoke asks inline");
  const folder = await page(env, "/repo/acme/secret", "owner");
  assert.ok(folder.includes('id="public-confirm"') && !folder.includes('id="public-name"'), "a folder repo: a confirm button, no name to type");
  assert.ok(folder.includes("whole Git history"));
  // Visitors and members get none of it
  for (const as of [null, "outsider", "member"] as const) {
    const html = await page(env, "/repo/acme/open", as);
    assert.ok(!html.includes('id="public-confirm"') && !html.includes('id="revoke-confirm"') && !html.includes('id="delete-confirm"'), String(as));
    assert.equal(html.includes("data-api="), as === "member", String(as) + ": the action address for the company's people only");
  }
  const visitor = await page(env, "/repo/acme/open");
  assert.ok(!visitor.includes("/api/repo/") && visitor.includes(">Sign in</a>") && visitor.includes('<span class="pill">Public</span>'));
  const outsider = await page(env, "/repo/acme/open", "outsider");
  assert.ok(!outsider.includes("/api/repo/") && !outsider.includes(EVIL) && outsider.includes("x&quot;&gt;&lt;script&gt;"), "the signed-in email, escaped");
});

await test("file contents are read once (cached by blob)", async () => {
  const { env, fa } = setup();
  const before = fa.calls.readBlob;
  for (let i = 0; i < 3; i++) await old(env, "/open/raw/apps/site/app.js");
  assert.equal(fa.calls.readBlob - before, 1);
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
  // Rendered READMEs are cached by blob and place (links depend on the company, folder and token)
  const a = renderRepoMarkdownCached("s".repeat(40), "[x](y.md) ![i](i.png)", { repo: "r", dir: "a" });
  assert.equal(renderRepoMarkdownCached("s".repeat(40), "changed", { repo: "r", dir: "a" }), a, "same blob, same HTML");
  assert.ok(renderRepoMarkdownCached("s".repeat(40), "[x](y.md) ![i](i.png)", { repo: "r", dir: "b" }).includes("/r/blob/b/y.md"));
  assert.ok(renderRepoMarkdownCached("s".repeat(40), "[x](y.md) ![i](i.png)", { repo: "r", dir: "a", base: "/repo/other" }).includes("/repo/other/r/blob/a/y.md"), "another company");
  assert.ok(renderRepoMarkdownCached("s".repeat(40), "[x](y.md) ![i](i.png)", { repo: "r", dir: "a", rawQuery: "?t=2" }).includes("i.png?t=2"), "another token");
});

const pageCtx = (o: Partial<ReposPageCtx> = {}): ReposPageCtx => ({
  companyName: "Acme",
  slug: "acme",
  base: "/repo/acme",
  cloneBase: "https://firmkit.ai/repo/acme",
  raw: { origin: RAW, query: "" },
  api: "/api/repo/acme/r",
  member: false,
  admin: false,
  email: "",
  site: { name: "Firmkit", host: "firmkit.ai" },
  nonce: "n",
  path: "/repo/acme",
  ...o
});

await test("pages: long Markdown shows as code, long files show 5,000 lines, README problems say what happened", async () => {
  const { env } = setup();
  const get = async (p: string) => page(env, "/repo/acme" + p);
  const longMd = await get("/open/blob/long.md");
  assert.ok(!longMd.includes(">Preview</a>") && longMd.includes('<td class="lc"># Long</td>'), "over MD_RENDER_MAX: the code view");
  const many = await get("/open/blob/many.txt");
  assert.equal((many.match(/<td class="ln"/g) || []).length, 5000);
  assert.ok(many.includes("Showing the first 5,000 of 6,000 lines.") && many.includes(`href="${RAW}/open/raw/many.txt"`));
  const ctx = pageCtx();
  const repo = { name: "r", folder: "", public: true, created_at: "", last_commit: "a".repeat(40), last_commit_at: "", last_message: "m", files: 1 };
  const tree = (readme: any) => repoTreePageHTML(ctx, { repo, path: "", entries: [{ name: "README.md", dir: false }], entryTotal: 1, readme, commits: [], commitsMore: false });
  const down = tree({ path: "README.md", sha: "x", size: 0, text: null, problem: "unavailable" });
  assert.ok(down.includes("README.md couldn&#39;t be loaded right now") && !down.includes("0 Bytes"));
  assert.ok(tree({ path: "README.md", sha: "x", size: 600 * 1024, text: null, problem: "large" }).includes("too large to show here (600 KB)"));
  assert.ok(tree({ path: "README.md", sha: "x", size: 10, text: null, problem: "binary" }).includes("isn&#39;t a text file"));
  assert.ok(tree({ path: "README.md", sha: "x", size: 1, text: "# " + "x ".repeat(MD_RENDER_MAX) }).includes('<pre class="plain-readme"># x'), "a long README is plain text");
  // A name no address can carry is listed without a link
  const top = await get("/open");
  assert.ok(top.includes("odd\tname.txt") && !top.includes("odd%09name.txt"));
});

await test("commits: \"100+\" only when there are more than 100", async () => {
  const { env, sql } = setup();
  try {
    LOG_COUNT = 100;
    sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "1".repeat(40));
    let html = await page(env, "/repo/acme/open/commits");
    assert.ok(html.includes('<span class="count">100</span>') && !html.includes("100+"), "exactly 100");
    LOG_COUNT = 150;
    sql.exec("UPDATE repo SET last_commit = ? WHERE name = 'open'", "2".repeat(40));
    html = await page(env, "/repo/acme/open/commits");
    assert.ok(html.includes('<span class="count">100+</span>') && (html.match(/class="sha-box"/g) || []).length === 100, "more than 100");
  } finally {
    LOG_COUNT = 1;
  }
});

await test("raw: streamed up to 2 MB; every error is sandboxed plain text", async () => {
  const { env } = setup();
  const get = (p: string, headers: Record<string, string> = {}) => old(env, p, { headers });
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
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
  }
  assert.equal(await (await get("/secret/raw/index.js")).text(), await (await get("/nothere/raw/index.js")).text(), "private = missing");
  // An unknown company's raw file: the same plain text
  const none = await handleReposHost(req("/x/raw/y"), env, { slug: "nobody", local: false });
  assert.equal(none.status, 404);
  assert.equal(none.headers.get("content-security-policy"), "sandbox; default-src 'none'");
});

await test("raw: daily limits per visitor IP, then per company; a raw token has none", async () => {
  const { env, db } = setup();
  const ip = { "CF-Connecting-IP": "203.0.113.9" };
  const get = (p: string, headers: Record<string, string> = ip) => old(env, p, { headers });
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
  assert.equal((await get(`/secret/raw/index.js?t=${encodeURIComponent(await rawToken())}`, ip)).status, 200, "someone in the company");
});

// ---------- Pages: escaping of everything untrusted ----------

await test("pages escape names, folders, paths, messages, the company name and the email", () => {
  const ctx = pageCtx({ companyName: EVIL, member: true, admin: true, email: EVIL, api: "/api/repo/acme/" + encodeURIComponent(EVIL), path: "/repo/acme/" + EVIL, raw: { origin: RAW, query: "?t=" + encodeURIComponent(EVIL) } });
  const repo = { name: EVIL, folder: EVIL, public: true, created_at: "", last_commit: EVIL, last_commit_at: EVIL, last_message: EVIL, files: 2 };
  const commits = [{ commit: EVIL, message: EVIL, at: EVIL, author: EVIL }];
  const entries = [{ name: EVIL, dir: true }, { name: EVIL, dir: false }];
  const b64 = Buffer.from(EVIL).toString("base64");
  for (const html of [
    reposListPageHTML(ctx, [repo]),
    reposListPageHTML({ ...ctx, member: false, admin: false, email: "" }, [repo]),
    repoTreePageHTML(ctx, { repo, path: "", entries, entryTotal: 3, readme: { path: "README.md", size: 1, text: EVIL } as any, commits, commitsMore: false }),
    repoTreePageHTML(ctx, { repo: { ...repo, folder: "" }, path: EVIL + "/" + EVIL, entries, entryTotal: 2, readme: { path: EVIL + "/README", size: 1, text: EVIL } as any, commits, commitsMore: true }),
    repoTreePageHTML({ ...ctx, member: false, admin: false }, { repo: { ...repo, public: false }, path: "", entries: [], entryTotal: 0, readme: null, commits: null, commitsMore: false }),
    repoTreePageHTML({ ...ctx, admin: false }, { repo: { ...repo, public: false }, path: "", entries: [], entryTotal: 0, readme: null, commits: null, commitsMore: false }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + "/" + EVIL, size: 9, content: b64 } as any),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".md", size: 9, content: b64 } as any),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".md", size: 9, content: b64 } as any, { plain: true }),
    repoBlobPageHTML(ctx, { repo, path: EVIL + ".png", size: 9, content: null } as any),
    repoCommitsPageHTML(ctx, { repo, commits, commitsMore: true })
  ]) {
    assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x") && !html.includes(`"><script`), html.slice(0, 400));
  }
});

// ---------- The repo tools ----------

await test("repo tools: clone links point to the repo page and the permanent URL; setRepoPublic is the one tool that makes a repo public", async () => {
  const { ctx, sql } = setup();
  const tools = repoTools(ctx) as any;
  assert.deepEqual(Object.keys(tools).filter((k) => /public/i.test(k)), ["setRepoPublic"], "one tool flips the switch (repo-public-test.ts has the rest)");
  const flag = (name: string) => Number(([...sql.exec("SELECT public FROM repo WHERE name = ?", name)][0] as any).public);
  assert.equal((await tools.setRepoPublic.execute({ repo: "secret", public: true })).public, true);
  assert.equal(flag("secret"), 1);
  assert.equal((await tools.setRepoPublic.execute({ repo: "secret", public: false })).public, false);
  assert.equal(flag("secret"), 0);
  assert.match((await tools.setRepoPublic.execute({ repo: "everything", public: true })).error, /only the founder makes it public, on its page/);
  assert.equal(flag("everything"), 0);
  const pub = await tools.repoCloneLink.execute({ repo: "open", for: "customer", customer: "Bob", readOnly: true });
  assert.equal(pub.cloneCommand, "git clone https://openpolsia.com/repo/acme/open.git");
  assert.equal(pub.page, "https://openpolsia.com/repo/acme/open");
  const founder = await tools.repoCloneLink.execute({ repo: "secret", for: "founder", readOnly: true });
  assert.ok(founder.message.includes("https://openpolsia.com/repo/acme/secret") && !JSON.stringify(founder).includes(SECRET));
  // On the site the agent connected to
  const fk = repoTools({ ...ctx, site: "firmkit.ai" }) as any;
  assert.equal((await fk.repoCloneLink.execute({ repo: "open", for: "founder", readOnly: true })).cloneCommand, "git clone https://firmkit.ai/repo/acme/open.git");
  assert.ok((await fk.repoCloneLink.execute({ repo: "secret", for: "founder", readOnly: true })).message.includes("https://firmkit.ai/repo/acme/secret (signed in on firmkit.ai)"));
  assert.equal(repoPageUrl("my-shop"), "https://openpolsia.com/repo/my-shop");
});

await test("Delete repository: an admin, with its name typed; gone everywhere afterwards", async () => {
  const { env, fa, sql, ctx } = setup();
  const del = (body: unknown, as: keyof typeof PEOPLE | null = "admin", headers?: Record<string, string>) => act(env, "open", "delete", body, as, headers);
  const card = (id: string, kind: string, repo: string) =>
    sql.exec("INSERT INTO card (id, kind, title, payload, status, created_at) VALUES (?, ?, 't', ?, 'pending', '2026-11-30')", id, kind, JSON.stringify({ repo }));
  card("k1", "clone_link", "open");
  card("k2", "decision", "open");
  card("k3", "clone_link", "secret");
  // The public repo in use: a proxy read token, its history and a file in memory
  upstream = () => advert();
  assert.equal((await site(env, "/repo/acme/open/info/refs?service=git-upload-pack")).status, 200);
  assert.ok([...sql.exec("SELECT 1 FROM repo_proxy_token WHERE artifact_name = 'c1--open'")].length >= 1);
  await site(env, "/repo/acme/open");
  const logs = fa.calls.log;

  // The page: inline, the name to type, admins only
  const html = await page(env, "/repo/acme/open", "admin");
  assert.ok(html.includes('id="delete-confirm" hidden') && html.includes("Type <code>open</code> to delete it") && html.includes('id="delete-go" disabled'));
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] || "";
  assert.ok(script.includes("post('delete'") && script.includes("data-list") && !/(^|[^\w$.])(confirm|prompt)\s*\(/.test(script));
  assert.ok(!(await page(env, "/repo/acme/open")).includes("delete-confirm"), "visitors don't see it");

  // Refused: signed out, a member, other origins, no or a wrong name, Artifacts down
  assert.equal((await del({ confirmName: "open" }, null)).status, 401, "not signed in");
  assert.equal((await del({ confirmName: "open" }, "member")).status, 403, "a member");
  assert.equal((await del({ confirmName: "open" }, "outsider")).status, 404, "someone outside");
  assert.equal((await del({ confirmName: "open" }, "admin", { "Sec-Fetch-Site": "same-site" })).status, 403, "another subdomain");
  assert.equal((await del({ confirmName: "open" }, "admin", { Origin: "https://evil--acme.openpolsia.app" })).status, 403);
  assert.equal((await del({})).status, 400, "no name typed");
  assert.equal((await del({ confirmName: "Open" })).status, 400, "a wrong name");
  fa.deleteFails = true;
  const down = await del({ confirmName: "open" });
  assert.ok(down.status === 400 && !JSON.stringify(await down.json()).includes("INTERNAL_ERROR"), "Artifacts down: an error, nothing removed");
  fa.deleteFails = false;
  assert.equal(fa.deleted.length, 0);
  assert.equal((await site(env, "/repo/acme/open")).status, 200, "still there");

  // Deleted
  const ok = await del({ confirmName: "open" });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual(await ok.json(), { deleted: "open" });
  assert.deepEqual(fa.deleted, ["c1--open"], "the Artifacts repo is deleted");
  for (const p of ["/open", "/open/tree/apps", "/open/blob/Mission", "/open/commits"]) {
    assert.equal((await site(env, "/repo/acme" + p, "owner")).status, 404, "owner: " + p);
    assert.equal((await site(env, "/repo/acme" + p)).status, 404, "visitor: " + p);
  }
  assert.equal((await old(env, "/open/raw/Mission")).status, 404, "raw");
  assert.equal((await site(env, "/repo/acme/open/info/refs?service=git-upload-pack")).status, 404, "no clone");
  assert.ok(!(await page(env, "/repo/acme", "owner")).includes('href="/repo/acme/open"'), "not listed");
  assert.equal([...sql.exec("SELECT 1 FROM repo_proxy_token WHERE artifact_name = 'c1--open'")].length, 0, "its proxy tokens are gone");
  const status = (id: string) => ([...sql.exec("SELECT status FROM card WHERE id = ?", id)][0] as any).status;
  assert.deepEqual([status("k1"), status("k2"), status("k3")], ["rejected", "pending", "pending"], "its waiting clone-link cards close; others stay");
  assert.equal((await del({ confirmName: "open" })).status, 404, "a second delete: not found");
  // Its history isn't served from memory to a new repo with the same name
  sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, files, public) VALUES ('open', 'c1--open', '', '', '2026-11-30', ?, '{}', 1)", "b".repeat(40));
  // (The list pages above read the "empty" repo's branch: refreshRepos)
  const before = fa.calls.log;
  await site(env, "/repo/acme/open");
  assert.ok(before >= logs);
  assert.equal(fa.calls.log, before + 1, "history read again");

  // The AI deletes repos only into the trash (scripts/trash-test.ts)
  assert.deepEqual(Object.keys(repoTools(ctx) as any).filter((k) => /delete|remove/i.test(k)), ["deleteRepo"], "its one delete tool");
});

// The admin API's write guard (admin-guard.ts): the same kind of rule as the
// team actions above, for /admin on openpolsia.com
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

// ---------- The files repo (files-repo.ts): all of the company's files ----------

/** setup() with documents, stored files (R2 and its index in the company's
 *  object, file-index.ts; its totals in D1's file_total) and an app */
function filesSetup() {
  const s = setup();
  s.sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  s.sql.exec(DOC_REV_SQL);
  s.sql.exec("CREATE TABLE app (name TEXT PRIMARY KEY)");
  s.sql.exec("INSERT INTO app (name) VALUES ('shop')");
  for (const f of ["0022_files", "0120_file_total", "0153_drop_file_object"]) s.db.raw.exec(readFileSync(`migrations/${f}.sql`, "utf8"));
  s.db.raw.prepare("INSERT INTO file_total VALUES ('c1', 0, 0, '2026-12-01')").run();
  const files = fileObjects(s.db);
  s.env.COMPANY_DO = withFileIndex(s.env.COMPANY_DO, files);
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const meta = (key: string, o: { bytes: Uint8Array; type: string }) => ({ key, size: o.bytes.byteLength, uploaded: ((o as { at?: Date }).at ??= new Date()), httpMetadata: { contentType: o.type } });
  const bucket = {
    head: async (key: string) => (objects.has(key) ? meta(key, objects.get(key)!) : null),
    // R2's range reads: { offset, length? }
    get: async (key: string, o?: { range?: { offset: number; length?: number } }) => {
      if (!objects.has(key)) return null;
      ranges.push(o?.range ? { key, ...o.range } : { key });
      const b = objects.get(key)!.bytes;
      const part = o?.range ? b.subarray(o.range.offset, o.range.length === undefined ? undefined : o.range.offset + o.range.length) : b;
      return { ...meta(key, objects.get(key)!), body: new Response(part as Uint8Array<ArrayBuffer>).body };
    }
  };
  const ranges: { key: string; offset?: number; length?: number }[] = [];
  s.ctx.env = { FILES: bucket as any, COMPANY_DO: s.env.COMPANY_DO };
  let n = 0;
  const doc = (title: string, content: string) => s.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", "d" + ++n, title, content, new Date(Date.now() + n).toISOString());
  const file = (path: string, bytes: Uint8Array, type: string) => {
    const app = /^apps\/shop\/preview\/(.+)$/.exec(path);
    const key = app ? `c1/apps/shop/preview/${app[1]}` : `c1/files/${path}`;
    objects.set(key, { bytes, type });
    files.rows("c1").set({ key, size: bytes.byteLength, ver: "v" + ++n, updated_at: "2026-12-01" });
  };
  doc("README.md", `# Our files ${EVIL}\n\n![logo](brand/logo.png)`);
  doc("Mission.md", `Mission ${EVIL}`);
  doc("notes.txt", "line one\nline two");
  doc("brand/logo.png", btoa(String.fromCharCode(...PNG)));
  doc("apps/booking/index.js", "SECRET-CODE");
  file("reports/q3.pdf", new Uint8Array(600 * 1024).fill(7), "application/pdf");
  file("reports/small.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 2]), "application/pdf");
  file("photos/a.png", PNG, "image/png");
  file("apps/shop/preview/hero.png", PNG, "image/png");
  file("media/talk.mp3", MP3, "audio/mpeg");
  file("media/clip.mp4", MP4, "video/mp4");
  return { ...s, files, doc, file, objects, ranges };
}

await test("files repo: only the company's team; never visitors, share links, Git or another repo's raw token", async () => {
  const { env } = filesSetup();
  for (const as of ["owner", "admin", "member"] as const) {
    const r = await site(env, "/repo/acme/files", as);
    assert.equal(r.status, 200, as);
    assert.ok((await r.text()).includes('href="/repo/acme/files/tree/reports"'), as);
  }
  for (const as of [null, "outsider"] as const) {
    for (const p of ["", "/tree/reports", "/blob/Mission.md", "/blob/reports/q3.pdf", "/commits"]) {
      const res = await site(env, "/repo/acme/files" + p, as);
      const missing = await site(env, "/repo/acme/nothere" + p, as);
      assert.equal(res.status, 404, `${as} ${p}`);
      assert.equal((await res.text()).replace(/acme%2Ffiles/g, "X"), (await missing.text()).replace(/acme%2Fnothere/g, "X"), `${as} ${p}: as a missing repo`);
    }
  }
  // The raw host: a token for this company's "files" and someone in it, nothing else
  const raw = (t: string | null, p = "/files/raw/Mission.md") => old(env, p + (t ? `?t=${encodeURIComponent(t)}` : ""));
  assert.equal((await raw(null)).status, 404, "no token");
  assert.equal((await raw(await rawToken({ r: "secret" }))).status, 404, "another repo's token");
  assert.equal((await raw(await rawToken({ r: "files", u: "u4", p: "Mission.md" }))).status, 404, "someone outside");
  assert.equal(await (await raw(await rawToken({ r: "files", p: "Mission.md" }))).text(), `Mission ${EVIL}`, "the team's token for this file");
  // A token opens its one file: a pasted link opens no other
  assert.equal((await raw(await rawToken({ r: "files" }))).status, 404, "a files token without a path");
  assert.equal((await raw(await rawToken({ r: "files", p: "reports/q3.pdf" }))).status, 404, "a token for path A refused on path B");
  assert.equal((await raw(await rawToken({ r: "files", p: "Mission" }))).status, 404, "not a prefix either");
  // The site makes one per file, for the team only
  const loc = String((await site(env, "/repo/acme/files/raw/reports/q3.pdf", "member")).headers.get("location"));
  const claims = await verifyRawToken("test-secret", new URL(loc).searchParams.get("t"));
  assert.ok(claims && claims.r === "files" && claims.p === "reports/q3.pdf" && claims.u === "u3", "bound to the path");
  assert.equal((await old(env, new URL(loc).pathname + new URL(loc).search)).status, 200);
  assert.equal((await old(env, "/files/raw/Mission.md" + new URL(loc).search)).status, 404, "that link's token on another file");
  for (const as of [null, "outsider"] as const) assert.equal(new URL(String((await site(env, "/repo/acme/files/raw/Mission.md", as)).headers.get("location"))).search, "", `${as}: no token`);
  // Normal repos keep a token per repo
  assert.equal((await old(env, "/secret/raw/README.md?t=" + encodeURIComponent(await rawToken()))).status, 200);
  // No share or clone links, no settings, no Git
  for (const a of ["share-link", "clone-link", "public", "delete"]) assert.equal((await act(env, "files", a, { public: true, confirmName: "files" })).status, 404, a);
  const git = await site(env, "/repo/acme/files.git/info/refs?service=git-upload-pack");
  assert.equal(git.status, 404);
  // The list of repos: a "Files" row first for the team, with the count; nothing for visitors
  env.DB.raw.exec("CREATE TABLE IF NOT EXISTS company_documents (company_id TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  env.DB.raw.prepare("INSERT INTO company_documents VALUES ('c1', 5)").run();
  env.DB.raw.prepare("UPDATE file_total SET files = 6 WHERE company_id = 'c1'").run();
  for (const as of ["owner", "member"] as const) {
    const list = await page(env, "/repo/acme", as);
    assert.ok(list.includes('<ul class="repo-list"><li><div class="repo-title"><a href="/repo/acme/files">Files</a>'), as + ": first");
    assert.ok(list.includes("All of the company&#39;s files &middot; 11 files"), as + ": the count");
  }
  for (const as of [null, "outsider"] as const) {
    const list = await page(env, "/repo/acme", as);
    assert.ok(!list.includes('href="/repo/acme/files"') && !list.includes(">Files</a>"), String(as));
  }
  // Counts not readable: the row without a count
  env.DB.raw.exec("DROP TABLE company_documents");
  assert.ok((await page(env, "/repo/acme", "member")).includes("All of the company&#39;s files</p>"));
});

await test("files repo: documents and stored files in one tree, folders first, README, repo links, no Git controls", async () => {
  const { env } = filesSetup();
  const html = await page(env, "/repo/acme/files", "member");
  const names = [...html.matchAll(/<td class="name"><a href="([^"]+)">([^<]+)<\/a>/g)].map((m) => m[2]);
  assert.deepEqual(names, ["apps", "brand", "media", "photos", "reports", "Mission.md", "notes.txt", "README.md"]);
  assert.ok(html.includes(">Our files &quot;&gt;&lt;script&gt;") && !html.includes("<script>alert(1)"), "README rendered, escaped");
  assert.ok(html.includes(`<img src="${SITE}/repo/acme/files/raw/brand/logo.png"`) && !html.includes("?t="), "an image document in the README, through the site's raw (a token per file); no token on the page");
  assert.ok(html.includes("11 files"), "the count: 5 documents, 6 stored files");
  for (const not of ["Commits", "Clone", 'data-act="', "data-api=", "Settings", "Mirrors", "main</span>"]) assert.ok(!html.includes(not), not);
  // A folder a real repo mirrors links to it (in the list and on its page)
  const apps = await page(env, "/repo/acme/files/tree/apps", "member");
  assert.ok(apps.includes('<a href="/repo/acme/files/tree/apps/booking">booking</a> <a class="pill" href="/repo/acme/secret">repo →</a>'), "repo link");
  assert.ok(apps.includes('href="/repo/acme/files/tree/apps/shop"'), "an app's preview files");
  assert.ok((await page(env, "/repo/acme/files/tree/apps/booking", "member")).includes('<a class="pill" href="/repo/acme/secret">repo →</a>'));
  assert.ok((await page(env, "/repo/acme/files/tree/apps/shop/preview", "member")).includes('href="/repo/acme/files/blob/apps/shop/preview/hero.png"'));
  // Redirects and misses as in a repo
  assert.equal((await site(env, "/repo/acme/files/tree/Mission.md", "member")).headers.get("location"), "https://firmkit.ai/repo/acme/files/blob/Mission.md");
  assert.equal((await site(env, "/repo/acme/files/blob/reports", "member")).headers.get("location"), "https://firmkit.ai/repo/acme/files/tree/reports");
  for (const p of ["/tree/nope", "/blob/nope.txt", "/commits"]) assert.equal((await site(env, "/repo/acme/files" + p, "member")).status, 404, p);
});

await test("files repo: at the root without a README, FIRM.md shows as the readme; README.md wins; not in a folder", async () => {
  const readme = (html: string) => /<section class="box readme"[\s\S]*?<\/section>/.exec(html)?.[0] || "";
  const both = filesSetup();
  both.doc("FIRM.md", "# Acme\n\nWebsites for bakers.");
  assert.ok(readme(await page(both.env, "/repo/acme/files", "member")).includes("Our files"), "README.md wins");
  const { env, sql, doc } = filesSetup();
  sql.exec("DELETE FROM document WHERE title = 'README.md'");
  doc("FIRM.md", "# Acme\n\nWebsites for bakers.");
  doc("notes/FIRM.md", "# Not this one");
  const root = readme(await page(env, "/repo/acme/files", "member"));
  assert.ok(root.includes('class="readme-name">FIRM.md</a>') && root.includes('<h1 id="md-acme">Acme</h1>'), "FIRM.md rendered as a README: " + root.slice(300, 900));
  assert.equal(readme(await page(env, "/repo/acme/files/tree/notes", "member")), "", "a folder's FIRM.md isn't its readme");
});

// ---------- Pages: the code view's colours ----------

/** A DOM just big enough for the highlighter: cells, fragments, spans, text */
class FakeNode {
  kids: FakeNode[] = [];
  className = "";
  constructor(public tag: string, public text = "") {}
  appendChild(n: FakeNode) {
    if (n.tag === "#frag") this.kids.push(...n.kids.splice(0));
    else this.kids.push(n);
    return n;
  }
  get textContent(): string {
    return this.tag === "#text" ? this.text : this.kids.map((k) => k.textContent).join("");
  }
  set textContent(v: string) {
    this.kids = v ? [new FakeNode("#text", v)] : [];
  }
  html(): string {
    if (this.tag === "#text") return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const inner = this.kids.map((k) => k.html()).join("");
    return this.tag === "span" ? `<span class="${this.className}">${inner}</span>` : inner;
  }
}
/** Runs the served highlighter on a code view of `lines` as `lang`; the cells after */
function runHighlighter(lang: string, lines: string[]) {
  const cells = lines.map((l) => Object.assign(new FakeNode("td"), { textContent: l }));
  const head = new FakeNode("head");
  const view = { getAttribute: (a: string) => (a === "data-lang" ? lang : null), querySelectorAll: () => cells };
  const document = {
    querySelector: (q: string) => (q === ".code-view[data-lang]" ? view : null),
    createElement: (t: string) => new FakeNode(t),
    createTextNode: (t: string) => new FakeNode("#text", t),
    createDocumentFragment: () => new FakeNode("#frag"),
    getElementsByTagName: () => [],
    head,
    currentScript: null,
    readyState: "complete"
  };
  const win: any = { document };
  win.window = win;
  vm.runInNewContext(highlightAsset().body, win);
  return { cells: cells.map((c) => c.html()), text: cells.map((c) => c.textContent), style: head.kids.map((k) => k.textContent).join("") };
}

await test("code files: the highlighter (our origin, the page's nonce) and a language class; not on other files, Markdown's preview or a large file", async () => {
  const { env } = setup();
  const res = await site(env, "/repo/acme/open/blob/apps/site/app.js");
  const csp = String(res.headers.get("content-security-policy"));
  assert.ok(/script-src 'nonce-[^']+'(;|$)/.test(csp) && !csp.includes("script-src 'self'") && csp.includes("style-src 'unsafe-inline'"), "the CSP stays as it was: " + csp);
  const nonce = /'nonce-([^']+)'/.exec(csp)![1];
  const js = await res.text();
  const { version } = highlightAsset();
  assert.ok(js.includes(`<script src="/repo/-/highlight.js?v=${version}" nonce="${nonce}" defer></script>`), "the highlighter, with this response's nonce");
  assert.ok(js.includes('<div class="code-view language-javascript" data-lang="javascript">') && js.includes('<td class="lc">alert(7)</td>'), "a language class; the line itself as before");
  const html = await page(env, "/repo/acme/open/blob/apps/site/index.html");
  assert.ok(html.includes('class="code-view language-markup" data-lang="markup"') && html.includes("<td class=\"lc\">&lt;script&gt;alert(5)&lt;/script&gt;</td>"), "HTML: markup, still escaped");
  const plainMd = await page(env, "/repo/acme/open/blob/apps/site/README.md?plain=1");
  assert.ok(plainMd.includes('data-lang="markdown"') && plainMd.includes("/repo/-/highlight.js"), "Markdown's code view");
  // Not on: no known language, Markdown's preview, the README, images, binary, too large, the commits
  for (const p of ["/open/blob/Mission", "/open/blob/many.txt", "/open/blob/apps/site/README.md", "/open", "/open/tree/apps/site", "/open/blob/apps/site/logo.png", "/open/blob/data.bin", "/open/blob/big.txt", "/open/commits", ""]) {
    const other = await page(env, "/repo/acme" + p);
    assert.ok(!other.includes("/repo/-/highlight.js") && !other.includes('class="code-view language-'), p);
  }
  // The files repo too
  const { env: fenv } = filesSetup();
  assert.ok((await page(fenv, "/repo/acme/files/blob/Mission.md?plain=1", "member")).includes('data-lang="markdown"'));
  assert.ok(!(await page(fenv, "/repo/acme/files/blob/notes.txt", "member")).includes("/repo/-/highlight.js"));
  // From the extension only; never from a key of Object's prototype; plain above HIGHLIGHT_MAX
  assert.equal(highlightLang("a/b.TSX", "x"), "tsx");
  assert.equal(highlightLang("wrangler.toml", "x"), "toml");
  for (const n of ["Mission", "a.txt", "a.constructor", "a.__proto__", "a.toString", "js"]) assert.equal(highlightLang(n, "x"), null, n);
  assert.equal(highlightLang("a.js", "x".repeat(HIGHLIGHT_MAX)), "javascript");
  assert.equal(highlightLang("a.js", "x".repeat(HIGHLIGHT_MAX + 1)), null);
  const name = EVIL + ".js";
  const evil = repoBlobPageHTML(pageCtx(), { repo: { name: "r", folder: "", public: true, files: 1 }, path: name, size: 9, content: Buffer.from(EVIL).toString("base64") } as any);
  assert.ok(evil.includes('data-lang="javascript"') && !evil.includes("<script>alert") && !evil.includes("<img src=x"));
});

await test("the highlighter: served from /repo/-/ as JavaScript, cached for good under its hash; colours lines with spans and text, never markup from the file", async () => {
  const { env } = setup();
  const { version, body } = highlightAsset();
  const res = await site(env, "/repo/-/highlight.js?v=" + version);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/javascript;charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await res.text(), body);
  assert.equal((await site(env, "/repo/-/highlight.js?v=old")).headers.get("cache-control"), "public, max-age=300", "another hash: briefly");
  assert.equal((await site(env, "/repo/-/highlight.js", null, { method: "POST" })).status, 404);
  assert.ok(body.length < 60_000, "small: " + body.length);
  assert.ok(body.startsWith("/*") && body.includes("window.Prism={manual:true"), "Prism in manual mode: it colours nothing by itself");
  const ours = body.slice(body.indexOf("// ---------- Ours"));
  assert.ok(ours.length > 500 && !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(ours), "ours builds nodes only");
  // A block comment over two lines, a string with markup, a template literal over two lines
  const lines = ["/* a", " b */", 'const s = "<img src=x onerror=alert(1)>";', "f(`x", "${y}`);", ""];
  const out = runHighlighter("javascript", lines);
  assert.deepEqual(out.text, lines, "the same text in each line");
  assert.equal(out.cells[0], '<span class="token comment">/* a</span>');
  assert.equal(out.cells[1], '<span class="token comment"> b */</span>');
  assert.ok(out.cells[2].startsWith('<span class="token keyword">const</span> s <span class="token operator">=</span> <span class="token string">"&lt;img src=x onerror=alert(1)>"</span>'), out.cells[2]);
  assert.ok(out.cells[4].includes('<span class="token template-string"><span class="token interpolation"><span class="token interpolation-punctuation punctuation">${</span>'), out.cells[4]);
  assert.ok(out.style.includes(".code-view .token.keyword,") && out.style.includes(".code-view .token.deleted{color:#cf222e}") && out.style.includes("prefers-color-scheme: dark"), "light colours; dark ones for a dark page");
  // Other languages; an unknown one or a prototype key leaves the cells alone
  assert.ok(runHighlighter("python", ["def f(x):", "    return 'y'  # z"]).cells[1].includes('<span class="token comment"># z</span>'));
  assert.ok(runHighlighter("yaml", ["name: x"]).cells[0].includes('<span class="token key atrule">name</span>'));
  for (const l of ["nope", "constructor", "extend"]) assert.deepEqual(runHighlighter(l, ["<b>x</b>"]).cells, ["&lt;b>x&lt;/b>"], l);
});

await test("files repo: a document's text, images whether document or stored, stored files as a download", async () => {
  const { env } = filesSetup();
  const text = await page(env, "/repo/acme/files/blob/notes.txt", "member");
  assert.ok(text.includes('<td class="lc">line two</td>') && text.includes("2 lines"));
  assert.ok((await page(env, "/repo/acme/files/blob/Mission.md", "member")).includes("Mission &quot;&gt;&lt;script&gt;"));
  for (const p of ["brand/logo.png", "photos/a.png", "apps/shop/preview/hero.png"]) {
    const html = await page(env, "/repo/acme/files/blob/" + p, "member");
    const src = html.match(/<img src="([^"]+)"/)?.[1];
    assert.equal(src, `${SITE}/repo/acme/files/raw/${p}`, p);
    const to = new URL(String((await site(env, new URL(src!).pathname, "member")).headers.get("location")));
    assert.equal(to.origin + to.pathname, `${RAW}/files/raw/${p}`, p);
    const res = await old(env, to.pathname + to.search);
    assert.equal(res.headers.get("content-type"), "image/png", p);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG, p);
  }
  // A PDF: in a frame straight from the raw host, with this file's token (no hop through the site)
  const pdfRes = await site(env, "/repo/acme/files/blob/reports/q3.pdf", "member");
  const csp = String(pdfRes.headers.get("content-security-policy"));
  assert.ok(csp.includes(`frame-src ${RAW}`) && !csp.includes("media-src"), csp);
  const pdf = await pdfRes.text();
  const src = new URL(String(pdf.match(/<iframe src="([^"]+)"/)?.[1]).replace(/&amp;/g, "&"));
  assert.equal(src.origin + src.pathname, `${RAW}/files/raw/reports/q3.pdf`);
  const claims = await verifyRawToken("test-secret", src.searchParams.get("t"));
  assert.ok(claims && claims.r === "files" && claims.p === "reports/q3.pdf" && claims.u === "u3", "a token for this file and this member");
  assert.ok(pdf.includes(`<a href="${SITE}/repo/acme/files/raw/reports/q3.pdf" target="_blank" rel="noopener">Open PDF</a> &middot; 600 KB`), "Open PDF (phones), through the site");
  const dl = await old(env, src.pathname + src.search);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("content-type"), "application/pdf");
  assert.ok(String(dl.headers.get("content-disposition")).startsWith("inline"));
  assert.equal(dl.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors https://openpolsia.com https://firmkit.ai", "framed by the brands' sites only, no sandbox (Chrome's viewer)");
  assert.equal(dl.headers.get("x-frame-options"), null);
  assert.equal(dl.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await dl.arrayBuffer()).byteLength, 600 * 1024);
  assert.ok((await page(env, "/repo/acme/files/blob/reports/small.pdf", "member")).includes("<iframe src="), "a small one too");
  // The Raw button: the raw host, never the site
  assert.ok(text.includes(`<a class="btn btn-sm" href="${SITE}/repo/acme/files/raw/notes.txt">Raw</a>`));
});

await test("files repo: audio and video play from the raw host, a range at a time (R2 reads only it)", async () => {
  const { env, ranges } = filesSetup();
  for (const [p, tag, type, bytes] of [["media/talk.mp3", "audio", "audio/mpeg", MP3], ["media/clip.mp4", "video", "video/mp4", MP4]] as const) {
    const res = await site(env, "/repo/acme/files/blob/" + p, "member");
    const csp = String(res.headers.get("content-security-policy"));
    assert.ok(csp.includes(`media-src ${RAW}`) && !csp.includes("frame-src"), csp);
    const html = await res.text();
    const m = html.match(new RegExp(`<${tag} src="([^"]+)" controls${tag === "video" ? " playsinline" : ""} preload="metadata"></${tag}>`));
    assert.ok(m, p + ": the player");
    const src = new URL(m![1].replace(/&amp;/g, "&"));
    assert.equal(src.origin + src.pathname, `${RAW}/files/raw/${p}`);
    assert.equal((await verifyRawToken("test-secret", src.searchParams.get("t")))?.p, p);
    assert.ok(html.includes(`<a href="${SITE}/repo/acme/files/raw/${p}">Download</a>`), p + ": Download");
    const path = src.pathname + src.search;
    const whole = await old(env, path);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("content-type"), type);
    assert.equal(whole.headers.get("accept-ranges"), "bytes");
    assert.ok(String(whole.headers.get("content-disposition")).startsWith("inline"));
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);
    ranges.length = 0;
    const part = await old(env, path, { headers: { Range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 2-5/${bytes.length}`);
    assert.equal(part.headers.get("content-length"), "4");
    assert.equal(part.headers.get("content-type"), type);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.subarray(2, 6));
    assert.deepEqual(ranges.map((r) => [r.offset, r.length]), [[2, 4]], "R2 reads the range only");
    const tail = await old(env, path, { headers: { Range: "bytes=-3" } });
    assert.equal(tail.headers.get("content-range"), `bytes ${bytes.length - 3}-${bytes.length - 1}/${bytes.length}`);
    assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), bytes.subarray(bytes.length - 3));
    const past = await old(env, path, { headers: { Range: "bytes=99999-" } });
    assert.equal(past.status, 416);
    assert.equal(past.headers.get("content-range"), `bytes */${bytes.length}`);
    assert.equal((await old(env, path, { headers: { Range: "bytes=0-1,4-5" } })).status, 200, "several ranges: the whole file");
    // Without the team's token: nothing, range or not
    assert.equal((await old(env, `/files/raw/${p}`, { headers: { Range: "bytes=0-1" } })).status, 404);
  }
  // A visitor or an outsider gets no page, so no player or token either
  for (const as of [null, "outsider"] as const) {
    const html = await page(env, "/repo/acme/files/blob/media/clip.mp4", as);
    assert.ok(!html.includes("<video") && !html.includes("?t="), String(as));
  }
});

await test("files repo: a large folder shows the first 1000 entries", async () => {
  const { env, doc } = filesSetup();
  for (let i = 0; i < 1002; i++) doc(`many/f${String(i).padStart(4, "0")}.txt`, "x");
  const html = await page(env, "/repo/acme/files/tree/many", "member");
  assert.equal((html.match(/<td class="name"><a href="\/repo\/acme\/files\/blob\//g) || []).length, 1000);
  assert.ok(html.includes("and 2 more</span>") && !html.includes("clone the repository"));
  assert.ok(!html.includes("more files, not listed"), "all stored files listed: no note");
});

await test("files repo: stored files past the tree's 10,000 are counted, not dropped silently", async () => {
  const { env, files } = filesSetup();
  const rows = files.rows("c1");
  for (let i = 0; i < 10_003; i++) rows.set({ key: `c1/files/bulk/f${String(i).padStart(5, "0")}.bin`, size: 1, ver: "v", updated_at: "2026-12-01" });
  // (its totals to D1, as the object writes them)
  await writeFileTotal(env.DB, "c1", rows.sum());
  const html = await page(env, "/repo/acme/files", "member");
  // 6 stored files before, 10,003 more: 10,000 listed, 9 counted
  assert.ok(html.includes("and 9 more files, not listed here"), "the note");
  assert.ok(html.includes("10,014 files") || html.includes("10014 files"), "the count has them too");
  // (the tree lists the first 10,000 by path: reports/ is past them now)
  assert.ok((await page(env, "/repo/acme/files/tree/brand", "member")).includes("and 9 more files"), "on every folder");
});

await test("a repo page: the team sees one line for the folder's files git doesn't hold, linked to Files there; visitors and subfolders don't", async () => {
  const { env, file } = filesSetup();
  file("media/long.mp3", new Uint8Array(1_500_000), "audio/mpeg");
  const line = /<p class="note"><a href="\/repo\/acme\/files\/tree\/media">2 files \(1\.4 MB\)<\/a> stay in Files only, not in git\.<\/p>/;
  for (const as of ["owner", "member"] as const) assert.match(await (await site(env, "/repo/acme/media", as)).text(), line, as);
  assert.doesNotMatch(await (await site(env, "/repo/acme/media", null)).text(), /in Files only/, "a visitor of the public repo");
  // The repo of all documents: every company file that isn't in git, linked to the top of Files
  const all = await (await site(env, "/repo/acme/open", "member")).text();
  assert.match(all, /<a href="\/repo\/acme\/files">\d+ files \([\d.]+ [KMG]B\)<\/a> stay in Files only/, "folder \"\": the top of Files");
  // One file; none: no line
  const page = (n: any) => repoTreePageHTML(pageCtx(), { repo: { name: "x", folder: "apps/a b", public: false, last_commit: "a".repeat(40), files: 1 } as any, path: "", entries: [], entryTotal: 0, readme: null, commits: [], commitsMore: false, ...(n ? { inFilesOnly: n } : {}) });
  assert.match(page({ files: 1, bytes: 2048 }), /<a href="\/repo\/acme\/files\/tree\/apps\/a%20b">1 file \(2 KB\)<\/a> stays in Files only/);
  assert.match(page({ files: 10000, bytes: 3.2 * 1024 ** 3, more: true }), />More than 10,000 files \(3\.2 GB\)<\/a> stay/);
  assert.match(page({ files: 0, bytes: 0, unchecked: 120 }), /<a href="[^"]+">120 more files<\/a> weren&#39;t checked for what stays in Files only, not in git\./);
  assert.doesNotMatch(page(null), /in Files only/);
});

await test("files repo: the name is reserved; an older real repo of that name stays for visitors", async () => {
  const { ctx, env, sql } = filesSetup();
  for (const name of ["files", "Files", " FILES "]) {
    assert.match(String((await createRepo(ctx, { name }) as any).error), /"files" is taken/, name);
    assert.match(String((await importRepo(ctx, { name, url: "https://example.com/x.git" }) as any).error), /"files" is taken/, name);
  }
  assert.ok(String((await createRepo(ctx, { name: "files2" }) as any).error || "").indexOf("taken") < 0, "other names are free");
  // A public repo called "files" from before: visitors still see it, the team sees all files there
  sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, last_commit_at, last_message, files, public) VALUES ('files', 'c1--files', 'website', '', '2026-11-30', ?, '2026-11-30', 'old', ?, 1)", "e".repeat(40), JSON.stringify({}));
  assert.ok((await page(env, "/repo/acme/files")).includes("<code>website/</code>"), "a visitor: the old repo");
  assert.ok((await page(env, "/repo/acme/files", "member")).includes('href="/repo/acme/files/tree/reports"'), "the team: all files");
});

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\n${passed} tests passed`);
if (failed) process.exit(1);
