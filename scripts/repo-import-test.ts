// Tests for Git with history (src/capabilities/git/git-import.ts and
// importRepo, repoPushLink, the branch sync and commitFolder's guard in
// src/capabilities/git/repos.ts). Real Git does the serving: the source
// repository answers smart HTTP through `git upload-pack --stateless-rpc`,
// and the fake Artifacts keeps each repo as a bare repository that takes
// pushes through `git receive-pack --stateless-rpc` and answers log,
// readTree, readCommit and readBlob from `git`. Node's built-in SQLite
// stands in for the company DO; R2 and D1 are small fakes.
// Run: npm run check:repos (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// First, as the worker loads them: cards.ts and the social modules import each other
import "../src/capabilities/hosting/apps";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { revokeAllRepoLinks, bytesLabel, filesNotInRepo, importRepo, createRepo, repoMoveSource, copyRepoFrom, repoMoveDone, dropRepoCopy, repoRefs, pushLink, commitFolder, repoHistory, restoreFromRepo, trashRepo, revokeCloneLinks, revokeTeamRepoLinks, hostRepoPage, hostBlobPage, hostRawFile, listRepos, refreshRepos, handleRepoHostRoute, repoTools, READ_LIMIT, type RepoCtx } from "../src/capabilities/git/repos";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { checkedPack, sourceUrl, wantedRef, pickDefaultBranch, bundleSource, IMPORT_LIMITS, ImportError } from "../src/capabilities/git/git-import";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { TRASH_SQL, DOCUMENT_TRASH, CompanyTrash, trashRow } from "../src/platform/trash";
import { withDocFiles } from "../src/capabilities/files/doc-files";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { fileObjects } from "./file-index-fakes";
import { transferToEu, outsideState, deleteOldCopies, deleteAllRepos, deleteRepo, repoTrashHandler, cloneLink, gitReadCredentials, setRepoPublic } from "../src/capabilities/git/repos";
import { CALL_LIMITS, WHOLE_LIMITS, checkToEu, commitSourceFiles, PUSH_LIMITS } from "../src/capabilities/git/repos";
import { countPack } from "../src/capabilities/git/pack-count";
import { companyFacts, euReposReport } from "../src/capabilities/git/repo-eu";
import { repoStore, NO_EU_STORE } from "../src/capabilities/git/repo-store";

/** The DO's sql.exec on Node's SQLite (rows, iterable) */
function sqlShim(db: DatabaseSync) {
  return {
    exec(q: string, ...args: any[]) {
      if (!args.length && q.trim().replace(/;\s*$/, "").includes(";")) {
        db.exec(q);
        return Object.assign([] as any[], { toArray: () => [] });
      }
      const st = db.prepare(q);
      const rows = /^\s*(SELECT|WITH|PRAGMA)/i.test(q) || /\bRETURNING\b/i.test(q) ? (st.all(...args) as any[]).map((r) => ({ ...r })) : (st.run(...args), []);
      return Object.assign(rows, { toArray: () => rows });
    }
  };
}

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

// ---------- Git ----------

const ROOT = mkdtempSync(join(tmpdir(), "repo-import-"));
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
  GIT_PROTOCOL: ""
};
function git(cwd: string, args: string[], input?: Uint8Array): Buffer {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, input, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr).slice(0, 400)}`);
  return r.stdout;
}
const out = (cwd: string, args: string[]) => git(cwd, args).toString().trim();

/** A working repository: main with 5 commits (a binary and an executable
 *  file among them), a branch with 2 more, an annotated and a lightweight
 *  tag, and a pull request ref (left out of imports). */
function makeSource(dir: string, opts: { head?: string; binary?: boolean } = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(dir, "README.md"), `# Shop\n\nversion ${i}\n`);
    if (i === 2) {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/index.js"), "export default {};\n");
      writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(dir, "run.sh"), 0o755);
    }
    if (i === 3 && opts.binary !== false) writeFileSync(join(dir, "data.bin"), Buffer.from([0x77, 0x4f, 0x46, 0x46, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", `Commit ${i}`]);
    if (i === 1) git(dir, ["tag", "v0"]);
  }
  git(dir, ["tag", "-a", "v1", "-m", "Release 1"]);
  git(dir, ["checkout", "-q", "-b", "feature"]);
  for (let i = 1; i <= 2; i++) {
    writeFileSync(join(dir, `feature-${i}.txt`), `f${i}\n`);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", `Feature ${i}`]);
  }
  git(dir, ["checkout", "-q", "main"]);
  git(dir, ["update-ref", "refs/pull/1/head", "feature"]);
  if (opts.head) git(dir, ["branch", "-m", "main", opts.head]);
  return dir;
}

/** One smart HTTP request against a repository on disk (what
 *  git-http-backend does). */
async function serveGit(dir: string, url: URL, init?: RequestInit): Promise<Response> {
  const service = url.searchParams.get("service") || (url.pathname.endsWith("/git-receive-pack") ? "git-receive-pack" : "git-upload-pack");
  const cmd = service.slice(4);
  if (url.pathname.endsWith("/info/refs")) {
    const adv = git(dir, [cmd, "--stateless-rpc", "--advertise-refs", "."]);
    const head = `# service=${service}\n`;
    const pkt = (head.length + 4).toString(16).padStart(4, "0") + head + "0000";
    return new Response(Buffer.concat([Buffer.from(pkt), adv]), { headers: { "Content-Type": `application/x-${service}-advertisement` } });
  }
  const body = new Uint8Array(await new Response(init?.body as any).arrayBuffer());
  const r = spawnSync("git", [cmd, "--stateless-rpc", "."], { cwd: dir, env: GIT_ENV, input: body, maxBuffer: 256 * 1024 * 1024 });
  return new Response(r.stdout, { headers: { "Content-Type": `application/x-${service}-result` } });
}

// ---------- Artifacts, on bare repositories ----------

function fakeArtifacts(ns = "ns") {
  const repos = new Map<string, { dir: string; tokens: { id: string; plaintext: string; scope: string; state: string; expiresAt: string }[] }>();
  let n = 0;
  const remoteOf = (name: string) => `https://art.example.net/git/${ns}/${name}.git`;
  const mint = (name: string, scope: string, ttl: number) => {
    const t = { id: "tok" + ++n, plaintext: `art_v1_secret${n}?expires=${Math.floor(Date.now() / 1000) + ttl}`, scope, state: "active", expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
    repos.get(name)!.tokens.push(t);
    return t;
  };
  const handle = (name: string) => {
    const r = repos.get(name);
    if (!r) throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
    const dir = r.dir;
    const tryOut = (args: string[]) => {
      const p = spawnSync("git", args, { cwd: dir, env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 });
      return p.status === 0 ? p.stdout : null;
    };
    const commitOf = (hash: string) => {
      const o = tryOut(["log", "-1", "--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%ct%x00%B", hash, "--"]);
      if (!o) return null;
      const [h, t, p, an, ae, ct, ...msg] = o.toString().split("\0");
      return { hash: h, treeHash: t, parents: p ? p.split(" ") : [], author: { name: an, email: ae }, committer: { name: an, email: ae }, authoredAt: Number(ct), committedAt: Number(ct), message: msg.join("\0").replace(/\n+$/, "") };
    };
    return {
      info: async () => ({ remote: remoteOf(name), defaultBranch: String(tryOut(["symbolic-ref", "-q", "HEAD"]) ?? "").trim().replace("refs/heads/", "") }),
      createToken: async (scope = "write", ttl = 86400) => mint(name, scope, ttl),
      revokeToken: async (idOrToken: string) => {
        const t = r.tokens.find((x) => x.id === idOrToken || x.plaintext === idOrToken);
        if (!t || t.state !== "active") return false;
        t.state = "revoked";
        return true;
      },
      listTokens: async () => ({ tokens: r.tokens.map(({ plaintext, ...t }) => t), total: r.tokens.length }),
      log: async ({ ref, limit, offset }: { ref: string; limit: number; offset?: number }) => {
        const o = tryOut(["log", "--first-parent", `-n${limit}`, `--skip=${offset || 0}`, "--format=%H", ref, "--"]);
        return o ? o.toString().trim().split("\n").filter(Boolean).map((h) => commitOf(h)!) : [];
      },
      readCommit: async (hash: string) => commitOf(hash),
      readTree: async (hash: string) => {
        const o = tryOut(["ls-tree", hash]);
        if (!o) return null;
        return o
          .toString()
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const [meta, name] = l.split("\t");
            const [mode, , h] = meta.split(" ");
            const type = mode === "040000" ? "tree" : mode === "100755" ? "exec" : mode === "120000" ? "symlink" : mode === "160000" ? "gitlink" : "blob";
            return { name, mode, hash: h, type };
          });
      },
      readBlob: async (hash: string) => {
        const o = tryOut(["cat-file", "blob", hash]);
        return o ? new Blob([o]) : null;
      },
      [Symbol.dispose]() {}
    };
  };
  const artifacts = {
    create: async (name: string, opts: { setDefaultBranch?: string } = {}) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw Object.assign(new Error("bad name"), { code: "INVALID_REPO_NAME" });
      if (repos.has(name)) throw Object.assign(new Error("exists"), { code: "ALREADY_EXISTS" });
      const dir = join(ROOT, (ns === "ns" ? "art-" : `art-${ns}-`) + name);
      mkdirSync(dir, { recursive: true });
      git(dir, ["init", "-q", "--bare", "-b", opts.setDefaultBranch || "main"]);
      repos.set(name, { dir, tokens: [] });
      const t = mint(name, "write", 86400);
      return { id: name, name, description: null, defaultBranch: opts.setDefaultBranch || "main", remote: remoteOf(name), token: t.plaintext };
    },
    get: async (name: string) => handle(name),
    delete: async (name: string) => {
      const r = repos.get(name);
      if (!r) return false;
      rmSync(r.dir, { recursive: true, force: true });
      repos.delete(name);
      return true;
    }
  } as unknown as Artifacts;
  /** Only the repo's active tokens open it (Bearer, or Basic x:<secret>) */
  const authorized = (name: string, auth: string | null, write: boolean) => {
    const r = repos.get(name);
    if (!r || !auth) return false;
    const secret = auth.startsWith("Bearer ") ? auth.slice(7).split("?")[0] : Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":")[1];
    return r.tokens.some((t) => t.state === "active" && t.plaintext.split("?")[0] === secret && (!write || t.scope === "write"));
  };
  return { artifacts, repos, authorized, remoteOf };
}

// ---------- The world ----------

const SOURCES = new Map<string, string>(); // "host/path" -> working repository
let refuseReceive = false;
const ART = fakeArtifacts();
/** The namespace in the EU (repo-store.ts) */
const EU = fakeArtifacts("eu-ns");
/** Runs before each Git request to a namespace (a push from elsewhere, a store that loses something) */
let onGit: ((ns: string, name: string, path: string, method: string) => unknown) | null = null;
/** Turns a namespace's answer to a Git request into another one (cut off on the way) */
let onAnswer: ((ns: string, path: string, res: Response) => Response | Promise<Response>) | null = null;
const DEFAULT_ART = ART;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname === "art.example.net") {
    const [, ns, name] = url.pathname.match(/^\/git\/([^/]+)\/([^/]+)\.git\//) || ["", "", ""];
    const ART = ns === "eu-ns" ? EU : DEFAULT_ART;
    onGit?.(ns, name, url.pathname.split(".git/")[1] + url.search, req.method);
    const repo = ART.repos.get(name);
    const receive = url.pathname.endsWith("git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
    if (!repo) return new Response("not found", { status: 404 });
    if (!ART.authorized(name, req.headers.get("authorization"), receive)) return new Response("unauthorized", { status: 401 });
    if (receive && refuseReceive && req.method === "POST") return new Response("boom", { status: 500 });
    const answer = await serveGit(repo.dir, url, init);
    return onAnswer ? onAnswer(ns, url.pathname.split(".git/")[1], answer) : answer;
  }
  const key = url.hostname + url.pathname.replace(/\/(info\/refs|git-upload-pack)$/, "");
  if (url.hostname === "private.example.com") return new Response("auth", { status: 401 });
  // A renamed repository, and one that redirects to a private address
  if (key === "git.example.com/acme/moved") return new Response(null, { status: 301, headers: { Location: "/acme/shop/info/refs?service=git-upload-pack" } });
  if (key === "git.example.com/acme/sneaky") return new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/x/info/refs?service=git-upload-pack" } });
  const dir = SOURCES.get(key);
  if (dir) return serveGit(dir, url, init);
  return new Response("not found", { status: 404 });
}) as typeof fetch;

/** An R2 bucket in memory (what ScopedFiles reads, and the documents'
 *  binary files are written to: doc-files.ts) */
function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const meta = (key: string) => ({ key, size: objects.get(key)!.byteLength, uploaded: ((objects.get(key) as { written?: Date }).written ??= new Date()), etag: `e${objects.get(key)!.byteLength}`, httpEtag: `"e${objects.get(key)!.byteLength}"`, httpMetadata: {} });
  return {
    objects,
    get: async (key: string) => {
      const b = objects.get(key);
      return b ? { ...meta(key), body: new Blob([b]).stream(), arrayBuffer: async () => b.slice().buffer } : null;
    },
    head: async (key: string) => (objects.has(key) ? meta(key) : null),
    put: async (key: string, value: any) => {
      objects.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer()));
      return meta(key);
    },
    delete: async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    list: async (o: { prefix?: string } = {}) => ({ objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix || "")).sort().map(meta), truncated: false })
  };
}
/** D1 with what the daily limits and the files use */
function fakeD1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE daily_cap (day TEXT, kind TEXT, n INTEGER, PRIMARY KEY (day, kind))");
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (raw.prepare(q).get(...args) as any) ?? null,
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: raw.prepare(q).all(...args) })
  });
  return { prepare: (q: string) => stmt(q), batch: async (stmts: any[]) => { const out = []; for (const x of stmts) out.push(await x.all()); return out; } } as any;
}

let companyN = 0;
function company(paid = true) {
  const sql = sqlShim(new DatabaseSync(":memory:")) as any;
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  for (const s of [DOC_REV_SQL, TRASH_SQL, CARD_TABLE_SQL, REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL, MAIL_QUOTA_TABLE_SQL]) sql.exec(s);
  const bucket = fakeBucket();
  const companyId = "co" + ++companyN;
  const db = fakeD1();
  // The company's file index: in its object (file-index.ts)
  const files = fileObjects(db);
  const ctx: RepoCtx = { sql, db, artifacts: ART.artifacts, companyId, companySlug: "acme" + companyN, companyName: "Acme", paidSubscriber: paid, env: { FILES: bucket as unknown as R2Bucket, COMPANY_DO: files.ns } as any };
  return { ctx, sql, bucket, companyId, files };
}
const rowOf = (sql: any, name: string) => [...sql.exec("SELECT * FROM repo WHERE name = ?", name)][0] as any;
const artDir = (companyId: string, name: string) => ART.repos.get(`${companyId}--${name}`)?.dir || "";
const isErr = (x: unknown): x is { error: string } => !!x && typeof x === "object" && "error" in (x as any);

const SRC = makeSource(join(ROOT, "src-shop"));
SOURCES.set("git.example.com/acme/shop", SRC);
const SRC_MASTER = makeSource(join(ROOT, "src-old"), { head: "master" });
SOURCES.set("git.example.com/acme/old", SRC_MASTER);
const SRC_TEXT = makeSource(join(ROOT, "src-text"), { binary: false });
SOURCES.set("git.example.com/acme/text", SRC_TEXT);

// ---------- Units ----------

await test("sourceUrl: public https only, no credentials, no IPs, a GitHub repo address", () => {
  assert.equal(sourceUrl("https://github.com/acme/shop.git/"), "https://github.com/acme/shop.git");
  assert.equal(sourceUrl("https://gitlab.com/group/sub/repo"), "https://gitlab.com/group/sub/repo");
  for (const bad of ["http://github.com/a/b", "git@github.com:a/b.git", "https://user:pass@github.com/a/b", "https://127.0.0.1/a/b", "https://localhost/a", "https://github.com/a/b/tree/main", "https://github.com/a/b?x=1", "nonsense"]) {
    assert.ok(typeof sourceUrl(bad) === "object", bad);
  }
});

await test("wantedRef and pickDefaultBranch: branches and tags only; HEAD, then main, master", () => {
  assert.ok(wantedRef("refs/heads/main") && wantedRef("refs/tags/v1.0") && wantedRef("refs/heads/feat/x"));
  for (const r of ["refs/pull/1/head", "HEAD", "refs/heads/a..b", "refs/heads/x.lock", "refs/heads/.hidden", "refs/heads/a b", "refs/tags/v1^{}"]) assert.ok(!wantedRef(r), r);
  const refs = [
    { name: "refs/heads/dev", sha: "a".repeat(40) },
    { name: "refs/heads/master", sha: "b".repeat(40) }
  ];
  assert.equal(pickDefaultBranch(refs, "refs/heads/dev"), "refs/heads/dev");
  assert.equal(pickDefaultBranch(refs, null), "refs/heads/master");
  assert.equal(pickDefaultBranch(refs, "refs/heads/gone"), "refs/heads/master");
});

await test("checkedPack: refuses what isn't a pack, too many objects and too many bytes, with what to do", async () => {
  const header = (objects: number) => {
    const h = new Uint8Array(12);
    h.set(new TextEncoder().encode("PACK"));
    new DataView(h.buffer).setUint32(4, 2);
    new DataView(h.buffer).setUint32(8, objects);
    return h;
  };
  const read = (bytes: Uint8Array, max?: number) => new Response(checkedPack(new Blob([bytes as any]).stream(), max)).arrayBuffer();
  assert.equal((await read(header(3))).byteLength, 12);
  await assert.rejects(read(new TextEncoder().encode("NOTAPACK1234")), /didn't send a Git pack/);
  await assert.rejects(read(header(IMPORT_LIMITS.objects + 1)), (e: any) => e instanceof ImportError && /50001 Git objects/.test(e.message) && /repoPushLink/.test(e.message));
  await assert.rejects(read(new Uint8Array(2000), 1000), (e: any) => e instanceof ImportError && /larger than/.test(e.message) && /repoPushLink/.test(e.message));
});

await test("bundleSource: refuses a file that isn't a bundle, and one made from a range", async () => {
  await assert.rejects(bundleSource(new Blob(["hello world\n"]).stream()), /isn't a git bundle/);
  const range = join(ROOT, "range.bundle");
  git(SRC, ["bundle", "create", "-q", range, "main~2..main"]);
  await assert.rejects(bundleSource(new Blob([readFileSync(range)]).stream()), /needs commits it doesn't contain/);
});

// ---------- importRepo from a URL ----------

await test("importRepo url: every branch and tag with the whole history, no pull refs; the repo opens on the source's branch", async () => {
  const { ctx, sql, companyId } = company();
  const res = await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" });
  assert.ok(!isErr(res), JSON.stringify(res));
  assert.equal(res.branch, "main");
  assert.equal(res.branches, 2);
  assert.equal(res.tags, 2);
  assert.equal(res.commits, 5);
  const dir = artDir(companyId, "shop");
  assert.deepEqual(out(dir, ["for-each-ref", "--format=%(refname)"]).split("\n").sort(), ["refs/heads/feature", "refs/heads/main", "refs/tags/v0", "refs/tags/v1"]);
  assert.equal(out(dir, ["rev-list", "--all", "--count"]), out(SRC, ["rev-list", "--branches", "--tags", "--count"]));
  assert.equal(out(dir, ["rev-parse", "main"]), out(SRC, ["rev-parse", "main"]));
  assert.equal(out(dir, ["cat-file", "-t", "v1"]), "tag", "an annotated tag stays a tag object");
  assert.equal(out(dir, ["symbolic-ref", "HEAD"]), "refs/heads/main");
  // The row follows the branch; the documents match none of it
  const row = rowOf(sql, "shop");
  assert.equal(row.last_commit, out(SRC, ["rev-parse", "main"]));
  assert.equal(row.docs_commit, "");
  assert.equal(row.folder, "repos/shop");
  assert.deepEqual(Object.keys(JSON.parse(row.files)).sort(), ["README.md", "data.bin", "run.sh", "src/index.js"]);
  // The import's own token is revoked
  assert.ok(ART.repos.get(`${companyId}--shop`)!.tokens.every((t) => t.state !== "active"));
  const page = await hostRepoPage(ctx, "shop", true);
  assert.ok(page && "entries" in page && page.entries.some((e) => e.name === "src" && e.dir));
  const h = await repoHistory(ctx, { repo: "shop", limit: 3 });
  assert.ok(!isErr(h) && h.commits.length === 3 && h.commits[0].message === "Commit 5");
});

await test("importRepo url: a source on master opens on master", async () => {
  const { ctx, sql, companyId } = company();
  const res = await importRepo(ctx, { name: "old", url: "https://git.example.com/acme/old" });
  assert.ok(!isErr(res), JSON.stringify(res));
  assert.equal(res.branch, "master");
  assert.equal(rowOf(sql, "old").branch, "master");
  assert.equal(out(artDir(companyId, "old"), ["symbolic-ref", "HEAD"]), "refs/heads/master");
});

await test("importRepo url: a private or missing repo says to use a bundle; nothing is left behind", async () => {
  const { ctx, sql, companyId } = company();
  const res = await importRepo(ctx, { name: "secret", url: "https://private.example.com/acme/secret" });
  assert.ok(isErr(res) && /private/.test(res.error) && /git bundle create/.test(res.error), JSON.stringify(res));
  assert.equal(rowOf(sql, "secret"), undefined);
  assert.ok(!ART.repos.has(`${companyId}--secret`));
  const bad = await importRepo(ctx, { name: "x", url: "http://github.com/a/b" });
  assert.ok(isErr(bad) && /https/.test(bad.error));
  const both = await importRepo(ctx, { name: "x", url: "https://git.example.com/acme/shop", bundle: "a.bundle" });
  assert.ok(isErr(both) && /one of them/.test(both.error));
  const sneaky = await importRepo(ctx, { name: "x", url: "https://git.example.com/acme/sneaky" });
  assert.ok(isErr(sneaky) && /redirects/.test(sneaky.error), JSON.stringify(sneaky));
});

await test("importRepo url: a renamed repository's redirect is followed", async () => {
  const { ctx, sql } = company();
  const res = await importRepo(ctx, { name: "moved", url: "https://git.example.com/acme/moved" });
  assert.ok(!isErr(res) && res.commits === 5, JSON.stringify(res));
  assert.equal(rowOf(sql, "moved").last_commit, out(SRC, ["rev-parse", "main"]));
});

await test("importRepo: a push the server refuses leaves no row and no storage behind", async () => {
  const { ctx, sql, companyId } = company();
  refuseReceive = true;
  try {
    const res = await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" });
    assert.ok(isErr(res), JSON.stringify(res));
  } finally {
    refuseReceive = false;
  }
  assert.equal(rowOf(sql, "shop"), undefined);
  assert.ok(!ART.repos.has(`${companyId}--shop`));
  // The name is free again
  assert.ok(!isErr(await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
});

await test("importRepo: the repo limit of the plan applies", async () => {
  const { ctx } = company(false);
  assert.ok(!isErr(await importRepo(ctx, { name: "a", url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await importRepo(ctx, { name: "b", url: "https://git.example.com/acme/text" })));
  const third = await importRepo(ctx, { name: "c", url: "https://git.example.com/acme/shop" });
  assert.ok(isErr(third) && /2 of 2 repos/.test(third.error));
});

// ---------- importRepo from a bundle ----------

await test("importRepo bundle: an uploaded git bundle (--all) comes in with its whole history", async () => {
  const { ctx, sql, bucket, companyId } = company();
  const file = join(ROOT, "shop.bundle");
  git(SRC, ["bundle", "create", "-q", file, "--all"]);
  bucket.objects.set(`${companyId}/files/imports/shop.bundle`, new Uint8Array(readFileSync(file)));
  const res = await importRepo(ctx, { name: "shop", bundle: "imports/shop.bundle" });
  assert.ok(!isErr(res), JSON.stringify(res));
  assert.equal(res.branch, "main");
  assert.equal(res.tags, 2);
  const dir = artDir(companyId, "shop");
  assert.equal(out(dir, ["rev-list", "--all", "--count"]), out(SRC, ["rev-list", "--branches", "--tags", "--count"]));
  assert.equal(rowOf(sql, "shop").last_commit, out(SRC, ["rev-parse", "main"]));
  const missing = await importRepo(ctx, { name: "other", bundle: "imports/nope.bundle" });
  assert.ok(isErr(missing) && /uploadLink/.test(missing.error));
});

// ---------- Pushes, and the documents ----------

await test("commitFolder won't build on what came in by git after an import into a folder with documents (which commit they are based on isn't known); restoreFromRepo of a binary commit refuses; of a text one joins them", async () => {
  const { ctx, sql, companyId } = company();
  assert.ok(!isErr(await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop", folder: "apps/shop" })));
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d1', 'apps/shop/index.html', '<h1>new</h1>', ?)", new Date().toISOString());
  const head = rowOf(sql, "shop").last_commit;
  const refused = await commitFolder(ctx, { repo: "shop", message: "Snapshot" });
  assert.ok(isErr(refused) && refused.error.includes(head.slice(0, 7)) && refused.error.includes(head) && /isn't known/.test(refused.error) && /manageRepo restoreFiles/.test(refused.error), JSON.stringify(refused));
  assert.equal(out(artDir(companyId, "shop"), ["rev-parse", "main"]), head, "the branch didn't move");
  assert.equal([...sql.exec("SELECT 1 FROM document WHERE title LIKE 'apps/shop/%'")].length, 1, "nothing was written");
  const bin = await restoreFromRepo(ctx, { repo: "shop", commit: head });
  assert.ok(isErr(bin) && /data\.bin/.test(bin.error), JSON.stringify(bin));
  assert.equal(out(artDir(companyId, "shop"), ["rev-parse", "main"]), head, "nothing was committed");

  // A text-only repo: restore its head into the documents, then commitFolder works on top
  assert.ok(!isErr(await importRepo(ctx, { name: "text", url: "https://git.example.com/acme/text", folder: "apps/text" })));
  const textHead = rowOf(sql, "text").last_commit;
  const restored = await restoreFromRepo(ctx, { repo: "text", commit: textHead });
  assert.ok(!isErr(restored), JSON.stringify(restored));
  const docs = [...sql.exec("SELECT title FROM document WHERE title LIKE 'apps/text/%' ORDER BY title")].map((d: any) => d.title);
  assert.deepEqual(docs, ["apps/text/README.md", "apps/text/run.sh", "apps/text/src/index.js"]);
  const textDir = artDir(companyId, "text");
  // The documents are exactly the head (the executable stays executable): no new commit
  assert.equal(out(textDir, ["rev-list", "--count", "main"]), "5");
  assert.equal(out(textDir, ["rev-parse", "main"]), textHead);
  assert.equal(rowOf(sql, "text").docs_commit, textHead);
  sql.exec("UPDATE document SET content = '# Changed' WHERE title = 'apps/text/README.md'");
  const c = await commitFolder(ctx, { repo: "text", message: "Edit README" });
  assert.ok(!isErr(c) && "commit" in c, JSON.stringify(c));
  assert.equal(out(textDir, ["log", "-1", "--format=%s", "main"]), "Edit README");
  assert.equal(out(textDir, ["rev-parse", "main~1"]), textHead, "on top of the imported history");
  assert.match(out(textDir, ["ls-tree", "main", "run.sh"]), /^100755 /, "run.sh stays executable");
});

await test("restoreFromRepo: a small PDF from git becomes a company file at its path (not a base64 document); an audio file too large for an app's folder is refused before anything is written; a commit of the folder takes the file", async () => {
  const { ctx, sql, bucket, companyId } = company();
  const dir = join(ROOT, "src-media");
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "index.html"), "<h1>Hi</h1>\n");
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]);
  writeFileSync(join(dir, "guide.pdf"), pdf);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "Small"]);
  const small = out(dir, ["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "song.mp3"), Buffer.concat([Buffer.from("ID3"), Buffer.alloc(1_500_000, 0x55)]));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "Large"]);
  SOURCES.set("git.example.com/acme/media", dir);
  assert.ok(!isErr(await importRepo(ctx, { name: "media", url: "https://git.example.com/acme/media", folder: "apps/media" })));
  const big = await restoreFromRepo(ctx, { repo: "media", commit: rowOf(sql, "media").last_commit });
  assert.ok(isErr(big) && /too large/.test(big.error) && /song\.mp3/.test(big.error), JSON.stringify(big));
  assert.equal([...sql.exec("SELECT 1 FROM document WHERE title LIKE 'apps/media/%'")].length, 0, "nothing was written");
  // A larger file at a path the commit writes (it was never in a repo): kept in the restore's entry, not overwritten
  const larger = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(1_600_000, 0x41)]);
  bucket.objects.set(`${companyId}/files/apps/media/guide.pdf`, new Uint8Array(larger));
  const ok = await restoreFromRepo(ctx, { repo: "media", commit: small });
  assert.ok(!isErr(ok), JSON.stringify(ok));
  assert.equal([...sql.exec("SELECT content FROM document WHERE title = 'apps/media/guide.pdf'")].length, 0, "no base64 document");
  assert.deepEqual(Buffer.from(bucket.objects.get(`${companyId}/files/apps/media/guide.pdf`)!), pdf, "the file, byte for byte");
  assert.equal([...sql.exec("SELECT content FROM document WHERE title = 'apps/media/index.html'")].length, 1, "text stays a document");
  // The folder's commit has the file as it is (and nothing changed: no new commit needed)
  const head = rowOf(sql, "media").last_commit;
  const again = await commitFolder(ctx, { repo: "media", message: "again" });
  assert.ok(!isErr(again), JSON.stringify(again));
  assert.equal(rowOf(sql, "media").last_commit, head, "the restored folder is the commit: nothing to commit");
  // The restore's undo takes the file away again
  const t = (ok as any).trashed?.[0]?.id;
  assert.ok(t, JSON.stringify(ok));
  assert.deepEqual(Buffer.from(bucket.objects.get(`${companyId}/trash/${t}/apps/media/guide.pdf`) ?? []), larger, "the larger file it replaced, in the restore's entry");
  const trash = new CompanyTrash(sql, { document: withDocFiles(DOCUMENT_TRASH(sql), sql, { FILES: bucket as any, DB: ctx.db!, COMPANY_DO: ctx.env!.COMPANY_DO }, companyId) });
  const undone = await trash.restore(t);
  assert.ok(!("error" in undone), JSON.stringify(undone));
  assert.deepEqual(Buffer.from(bucket.objects.get(`${companyId}/files/apps/media/guide.pdf`) ?? []), larger, "the undo puts the larger file back (the restored one into a trash entry of its own)");
  assert.equal([...sql.exec("SELECT 1 FROM document WHERE title LIKE 'apps/media/%'")].length, 0, "and the restored documents");
});

await test("restoreFromRepo refuses a commit with a symlink (documents can't hold one)", async () => {
  const { ctx, sql } = company();
  const dir = join(ROOT, "src-link");
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  spawnSync("ln", ["-s", "a.txt", "link.txt"], { cwd: dir });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "With a link"]);
  SOURCES.set("git.example.com/acme/link", dir);
  assert.ok(!isErr(await importRepo(ctx, { name: "link", url: "https://git.example.com/acme/link", folder: "" })));
  assert.equal(rowOf(sql, "link").folder, "repos/link", 'folder "" is the default, never all documents');
  const res = await restoreFromRepo(ctx, { repo: "link", commit: rowOf(sql, "link").last_commit });
  assert.ok(isErr(res) && /symlinks/.test(res.error) && /link\.txt/.test(res.error), JSON.stringify(res));
});

await test("repoPushLink: a write URL for git push; the pages follow the push, commitFolder then brings it into the documents", async () => {
  const { ctx, sql, companyId } = company();
  assert.ok(!isErr(await importRepo(ctx, { name: "text", url: "https://git.example.com/acme/text", folder: "apps/text" })));
  assert.ok(!isErr(await restoreFromRepo(ctx, { repo: "text", commit: rowOf(sql, "text").last_commit })));
  const link = await pushLink(ctx, { repo: "text", hours: 2 });
  assert.ok(!isErr(link), JSON.stringify(link));
  const u = new URL(link.pushUrl);
  assert.equal(u.username, "x");
  assert.ok(u.password.startsWith("art_v1_") && !u.password.includes("expires"));
  assert.match(link.commands.pushAll, /git push '.+' --all && git push '.+' --tags/);
  const name = `${companyId}--text`;
  assert.ok(ART.authorized(name, "Basic " + Buffer.from(`x:${u.password}`).toString("base64"), true), "the URL's token can push");
  assert.ok(rowOf(sql, "text").push_until > Date.now() + 3600_000);

  // A push from the founder's shell (straight into the bare repository)
  const work = join(ROOT, "push-" + companyId);
  git(ROOT, ["clone", "-q", artDir(companyId, "text"), work]);
  writeFileSync(join(work, "pushed.md"), "from git\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "Pushed by git"]);
  git(work, ["push", "-q", "origin", "main"]);
  const pushed = out(work, ["rev-parse", "HEAD"]);

  const page = await hostRepoPage(ctx, "text", true);
  assert.ok(page && "entries" in page && page.entries.some((e) => e.name === "pushed.md"), "the page shows the pushed file");
  assert.equal(rowOf(sql, "text").last_commit, pushed);
  const h = await repoHistory(ctx, { repo: "text" });
  assert.ok(!isErr(h) && h.commits[0].message === "Pushed by git");
  // The documents had no edits: the push's file is written into them, and they are the head then (no new commit)
  const c = await commitFolder(ctx, { repo: "text", message: "Snapshot" });
  assert.ok(!isErr(c) && "unchanged" in c && c.fromGit?.commit === pushed && c.fromGit.written === 1 && c.fromGit.removed === 0 && /restoreFromTrash/.test(c.fromGit.undo || ""), JSON.stringify(c));
  assert.equal([...sql.exec("SELECT content FROM document WHERE title = 'apps/text/pushed.md'")].map((d: any) => d.content).join(), "from git\n");
  assert.equal(rowOf(sql, "text").docs_commit, pushed);
  assert.equal(out(artDir(companyId, "text"), ["rev-parse", "main"]), pushed);
});

await test("listRepos shows the last commit of a git push into a new repo (refreshRepos), and fills it in for a repo whose head was never read", async () => {
  const { ctx, sql, companyId } = company();
  assert.ok(!isErr(await createRepo(ctx, { name: "pushed", folder: "apps/pushed" })));
  assert.ok(!isErr(await pushLink(ctx, { repo: "pushed" })));
  const work = join(ROOT, "list-" + companyId);
  git(ROOT, ["clone", "-q", artDir(companyId, "pushed"), work]);
  writeFileSync(join(work, "index.html"), "<h1>Hi</h1>\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "First push"]);
  git(work, ["push", "-q", "origin", "HEAD:main"]);
  const pushed = out(work, ["rev-parse", "HEAD"]);
  assert.equal(listRepos(sql)[0].last_commit, null, "nothing read the branch yet");
  await refreshRepos(ctx);
  const r = listRepos(sql).find((x) => x.name === "pushed")!;
  assert.equal(r.last_commit, pushed);
  assert.equal(r.last_message, "First push");
  assert.ok(r.last_commit_at);
  // The repos page's list reads it the same way (the MCP tool: mcp-dashboard.ts)
  const page = await handleRepoHostRoute(ctx, new Request("https://do/repos-host/list", { headers: { "x-repos-owner": "1" } }), new URL("https://do/repos-host/list"));
  assert.equal(((await page.json()) as any).repos[0].last_commit, pushed);

  // Backfill: a row from before, pushed to with no push link on record and never read back
  assert.ok(!isErr(await createRepo(ctx, { name: "old", folder: "apps/old" })));
  const oldWork = join(ROOT, "list-old-" + companyId);
  git(ROOT, ["clone", "-q", artDir(companyId, "old"), oldWork]);
  writeFileSync(join(oldWork, "a.txt"), "a\n");
  git(oldWork, ["add", "-A"]);
  git(oldWork, ["commit", "-q", "-m", "Old push"]);
  git(oldWork, ["push", "-q", "origin", "HEAD:main"]);
  assert.equal(rowOf(sql, "old").push_until, null);
  assert.equal(rowOf(sql, "old").last_commit, null);
  await refreshRepos(ctx);
  assert.equal(rowOf(sql, "old").last_commit, out(oldWork, ["rev-parse", "HEAD"]));
});

await test("commitFolder after a git push: git's changes and the documents' edits merge; a file changed on both sides refuses and names the safe way out", async () => {
  const { ctx, sql, companyId } = company();
  assert.ok(!isErr(await importRepo(ctx, { name: "text", url: "https://git.example.com/acme/text", folder: "apps/text" })));
  assert.ok(!isErr(await restoreFromRepo(ctx, { repo: "text", commit: rowOf(sql, "text").last_commit })));
  assert.ok(!isErr(await pushLink(ctx, { repo: "text" })));
  const dir = artDir(companyId, "text");
  const work = join(ROOT, "merge-" + companyId);
  git(ROOT, ["clone", "-q", dir, work]);
  // Git: changes a file, adds one, removes one
  writeFileSync(join(work, "src/index.js"), "export default { git: true };\n");
  writeFileSync(join(work, "pushed.md"), "from git\n");
  git(work, ["rm", "-q", "run.sh"]);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "Pushed by git"]);
  git(work, ["push", "-q", "origin", "main"]);
  const pushed = out(work, ["rev-parse", "HEAD"]);
  // The documents, after the push: another file edited, one added
  const doc = (title: string) => [...sql.exec("SELECT content FROM document WHERE title = ?", "apps/text/" + title)].map((d: any) => d.content);
  sql.exec("UPDATE document SET content = '# Edited in the documents' WHERE title = 'apps/text/README.md'");
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('n1', 'apps/text/notes.md', 'notes', ?)", new Date().toISOString());

  const c = await commitFolder(ctx, { repo: "text", message: "Edit README" });
  assert.ok(!isErr(c) && "commit" in c && c.fromGit?.commit === pushed && c.fromGit.written === 2 && c.fromGit.removed === 1 && /restoreFromTrash/.test(c.fromGit.undo || ""), JSON.stringify(c));
  // Both sides are in the documents and in the commit, on top of the push
  assert.deepEqual(doc("README.md"), ["# Edited in the documents"]);
  assert.deepEqual(doc("src/index.js"), ["export default { git: true };\n"]);
  assert.deepEqual(doc("pushed.md"), ["from git\n"]);
  assert.deepEqual(doc("notes.md"), ["notes"]);
  assert.deepEqual(doc("run.sh"), [], "removed in git: removed from the documents (to the trash)");
  assert.equal(out(dir, ["rev-parse", "main~1"]), pushed, "on top of the push");
  assert.equal(out(dir, ["log", "-1", "--format=%s", "main"]), "Edit README");
  assert.deepEqual(out(dir, ["ls-tree", "-r", "--name-only", "main"]).split("\n"), ["README.md", "notes.md", "pushed.md", "src/index.js"]);
  assert.equal(out(dir, ["show", "main:src/index.js"]), "export default { git: true };");
  assert.equal(rowOf(sql, "text").docs_commit, rowOf(sql, "text").last_commit);

  // The same file changed in git and in the documents: refused, nothing written or committed
  git(work, ["pull", "-q", "origin", "main"]);
  writeFileSync(join(work, "README.md"), "# Git side\n");
  writeFileSync(join(work, "more.md"), "more\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "README from git"]);
  git(work, ["push", "-q", "origin", "main"]);
  const second = out(work, ["rev-parse", "HEAD"]);
  sql.exec("UPDATE document SET content = '# Documents side' WHERE title = 'apps/text/README.md'");
  const refused = await commitFolder(ctx, { repo: "text", message: "Clash" });
  assert.ok(isErr(refused) && /changed both in git and in the documents: README\.md/.test(refused.error), JSON.stringify(refused));
  assert.ok(refused.error.includes(`manageRepo restoreFiles {repo: "text", commit: "${second}"}`) && /only if the documents in apps\/text have no changes since that push/.test(refused.error), refused.error);
  assert.equal(out(dir, ["rev-parse", "main"]), second, "the branch didn't move");
  assert.deepEqual(doc("README.md"), ["# Documents side"]);
  assert.deepEqual(doc("more.md"), [], "nothing was written");
});

/** The text repo imported into apps/text and restored into the documents
 *  (they are based on its head), and a clone to push from. */
async function textRepo(tag: string, c = company()) {
  assert.ok(!isErr(await importRepo(c.ctx, { name: "text", url: "https://git.example.com/acme/text", folder: "apps/text" })));
  const base = rowOf(c.sql, "text").last_commit as string;
  assert.ok(!isErr(await restoreFromRepo(c.ctx, { repo: "text", commit: base })));
  assert.equal(rowOf(c.sql, "text").docs_commit, base);
  assert.ok(!isErr(await pushLink(c.ctx, { repo: "text" })));
  const dir = artDir(c.companyId, "text");
  const work = join(ROOT, `${tag}-${c.companyId}`);
  git(ROOT, ["clone", "-q", dir, work]);
  const push = (message: string, change: () => void) => {
    change();
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", message]);
    git(work, ["push", "-q", "origin", "main"]);
    return out(work, ["rev-parse", "HEAD"]);
  };
  const doc = (title: string) => [...c.sql.exec("SELECT content FROM document WHERE title = ?", "apps/text/" + title)].map((d: any) => d.content);
  const setDoc = (title: string, content: string) => c.sql.exec("UPDATE document SET content = ? WHERE title = ?", content, "apps/text/" + title);
  return { ...c, base, dir, work, push, doc, setDoc };
}
const trashIdOf = (undo?: string) => /id: "([^"]+)"/.exec(undo || "")?.[1] || "";
/** ctx with Artifacts whose first readBlob runs `hook` first (an edit while the repo is read) */
function withBlobHook(ctx: RepoCtx, hook: () => void): RepoCtx {
  let once: (() => void) | null = hook;
  const a = ART.artifacts as any;
  const artifacts = {
    ...a,
    get: async (n: string) => {
      const h = await a.get(n);
      return { ...h, readBlob: async (sha: string) => (once?.(), (once = null), h.readBlob(sha)) };
    }
  } as Artifacts;
  return { ...ctx, artifacts };
}

await test("commitFolder after a push: undoing the merge (restoreFromTrash) puts the documents back; an adds-only merge has an undo too", async () => {
  const r = await textRepo("undo");
  const pushed = r.push("Change, add, remove", () => {
    writeFileSync(join(r.work, "src/index.js"), "export default { git: true };\n");
    writeFileSync(join(r.work, "pushed.md"), "from git\n");
    git(r.work, ["rm", "-q", "run.sh"]);
  });
  r.setDoc("README.md", "# Mine");
  const c = await commitFolder(r.ctx, { repo: "text", message: "Mine" });
  assert.ok(!isErr(c) && c.fromGit?.commit === pushed && c.fromGit.ids.length === 2 && /commitFolder after that undoes/.test(c.fromGit.undo || ""), JSON.stringify(c));
  const undone = DOCUMENT_TRASH(r.sql).restore(trashRow(r.sql, trashIdOf(c.fromGit!.undo))!) as any;
  assert.ok(!undone.error, JSON.stringify(undone));
  assert.deepEqual(r.doc("src/index.js"), ["export default {};\n"], "back as it was");
  assert.deepEqual(r.doc("run.sh"), ["#!/bin/sh\necho hi\n"]);
  assert.deepEqual(r.doc("pushed.md"), [], "what the merge added is gone");
  assert.deepEqual(r.doc("README.md"), ["# Mine"], "the founder's own edit stays");

  // Only an added file: still one undo step
  const r2 = await textRepo("undo-add");
  r2.push("Add", () => writeFileSync(join(r2.work, "added.md"), "added\n"));
  const c2 = await commitFolder(r2.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(!isErr(c2) && c2.fromGit?.written === 1 && c2.fromGit.ids.length === 1 && trashIdOf(c2.fromGit.undo), JSON.stringify(c2));
  assert.match(trashRow(r2.sql, trashIdOf(c2.fromGit!.undo))!.name, /^1 document added by bringing /);
  const undone2 = DOCUMENT_TRASH(r2.sql).restore(trashRow(r2.sql, trashIdOf(c2.fromGit!.undo))!) as any;
  assert.ok(!undone2.error && /added are gone/.test(undone2.restored), JSON.stringify(undone2));
  assert.deepEqual(r2.doc("added.md"), []);
});

await test("commitFolder after a push: git removes a file the documents edited: refused; a force push to an older commit: refused", async () => {
  const r = await textRepo("del-edit");
  const pushed = r.push("Remove index.js", () => git(r.work, ["rm", "-q", "src/index.js"]));
  r.setDoc("src/index.js", "export default { mine: true };");
  const refused = await commitFolder(r.ctx, { repo: "text", message: "Mine" });
  assert.ok(isErr(refused) && /changed both in git and in the documents: src\/index\.js/.test(refused.error) && refused.error.includes(pushed), JSON.stringify(refused));
  assert.deepEqual(r.doc("src/index.js"), ["export default { mine: true };"]);
  assert.equal(out(r.dir, ["rev-parse", "main"]), pushed);

  // The documents are based on a commit the branch no longer has in its history
  const r2 = await textRepo("force");
  r2.push("Add", () => writeFileSync(join(r2.work, "a.md"), "a\n"));
  r2.setDoc("README.md", "# Mine");
  const merged = await commitFolder(r2.ctx, { repo: "text", message: "Mine" });
  assert.ok(!isErr(merged) && "commit" in merged, JSON.stringify(merged));
  git(r2.work, ["push", "-q", "-f", "origin", `${r2.base}:main`]);
  r2.setDoc("README.md", "# Mine again");
  const refused2 = await commitFolder(r2.ctx, { repo: "text", message: "Again" });
  assert.ok(isErr(refused2) && /isn't in the history of/.test(refused2.error), JSON.stringify(refused2));
  assert.deepEqual(r2.doc("a.md"), ["a\n"], "nothing was removed");
});

await test("commitFolder after a push: a document edited while the repo is read is never replaced; the same for restoreFromRepo", async () => {
  const r = await textRepo("race");
  const pushed = r.push("Change index.js", () => writeFileSync(join(r.work, "src/index.js"), "export default { git: true };\n"));
  const ctx = withBlobHook(r.ctx, () => r.setDoc("src/index.js", "edited meanwhile"));
  const refused = await commitFolder(ctx, { repo: "text", message: "Race" });
  assert.ok(isErr(refused) && /changed while commitFolder read the repo \(src\/index\.js\)/.test(refused.error), JSON.stringify(refused));
  assert.deepEqual(r.doc("src/index.js"), ["edited meanwhile"]);
  assert.equal(rowOf(r.sql, "text").docs_commit, r.base, "still based on the old commit");
  assert.equal(out(r.dir, ["rev-parse", "main"]), pushed);
  // Now it is a clash, and says so
  const again = await commitFolder(r.ctx, { repo: "text", message: "Again" });
  assert.ok(isErr(again) && /changed both/.test(again.error), JSON.stringify(again));

  // A restore: the document edited meanwhile isn't in its "before" commit, so it refuses
  r.setDoc("src/index.js", "export default {};\n");
  const ctx2 = withBlobHook(r.ctx, () => r.setDoc("README.md", "edited meanwhile"));
  const res = await restoreFromRepo(ctx2, { repo: "text", commit: pushed });
  assert.ok(isErr(res) && /changed meanwhile \(README\.md\)/.test(res.error), JSON.stringify(res));
  assert.deepEqual(r.doc("README.md"), ["edited meanwhile"]);
});

await test("commitFolder after a push: what it replaces goes to the trash; the tool reports the documents changed", async () => {
  const r = await textRepo("budget");
  r.push("Change and remove", () => {
    writeFileSync(join(r.work, "src/index.js"), "export default { git: true };\n");
    git(r.work, ["rm", "-q", "run.sh"]);
  });
  const changes: string[] = [];
  const tools = repoTools(r.ctx, (t) => changes.push(t)) as Record<string, any>;
  const c = await tools.commitFolder.execute({ repo: "text", message: "Snapshot" }, {} as any);
  assert.ok(!isErr(c) && c.fromGit.removed === 1 && c.fromGit.written === 1, JSON.stringify(c));
  assert.deepEqual(r.doc("run.sh"), []);
  assert.deepEqual(changes.sort(), ["document", "repo", "trash"]);
});

await test("commitFolder after a push: the commit after the merge fails: the answer has the undo, the tool reports the documents changed, the next commitFolder commits", async () => {
  const r = await textRepo("fail");
  const pushed = r.push("Add", () => writeFileSync(join(r.work, "pushed.md"), "from git\n"));
  r.setDoc("README.md", "# Mine");
  const changes: string[] = [];
  const tools = repoTools(r.ctx, (t) => changes.push(t)) as Record<string, any>;
  refuseReceive = true;
  let c: any;
  try {
    c = await tools.commitFolder.execute({ repo: "text", message: "Mine" }, {} as any);
  } finally {
    refuseReceive = false;
  }
  assert.ok(isErr(c) && /Commit failed/.test(c.error) && /restoreFromTrash \{id: "/.test(c.error) && c.fromGit?.commit === pushed, JSON.stringify(c));
  assert.deepEqual(changes.sort(), ["document", "trash"]);
  assert.deepEqual(r.doc("pushed.md"), ["from git\n"]);
  assert.equal(rowOf(r.sql, "text").docs_commit, pushed, "the documents are based on the push now");
  const again = await commitFolder(r.ctx, { repo: "text", message: "Mine" });
  assert.ok(!isErr(again) && "commit" in again && !again.fromGit, JSON.stringify(again));
  assert.equal(out(r.dir, ["rev-parse", "main~1"]), pushed);
});

await test("a new repo's first push merges into the documents (nothing committed before: the empty base)", async () => {
  const { ctx, sql, companyId } = company();
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('f1', 'apps/fresh/index.html', '<h1>hi</h1>', ?)", new Date().toISOString());
  assert.ok(!isErr(await createRepo(ctx, { name: "fresh", folder: "apps/fresh" })));
  assert.equal(rowOf(sql, "fresh").docs_commit, "empty");
  const work = join(ROOT, "fresh-" + companyId);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "First, by git"]);
  git(work, ["push", "-q", artDir(companyId, "fresh"), "main"]);
  const c = await commitFolder(ctx, { repo: "fresh", message: "Add the page" });
  assert.ok(!isErr(c) && "commit" in c && c.fromGit?.written === 1, JSON.stringify(c));
  assert.deepEqual(out(artDir(companyId, "fresh"), ["ls-tree", "-r", "--name-only", "main"]).split("\n"), ["a.txt", "index.html"]);
  assert.equal(out(artDir(companyId, "fresh"), ["log", "-1", "--format=%s", "main~1"]), "First, by git");
});

await test("a move's copy takes the original's base only where its documents match it; else commitFolder refuses (base not known)", async () => {
  const a = await textRepo("move-src");
  const pushed = a.push("Add", () => writeFileSync(join(a.work, "pushed.md"), "from git\n"));
  const src = await repoMoveSource(a.ctx, "text");
  assert.ok(!isErr(src) && src.docsCommit === a.base, JSON.stringify(src));
  const docsOf = (sql: any) => [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title LIKE 'apps/text/%'")] as any[];

  // The documents moved first, unedited: the copy is based on the same commit, and merges the push
  const b = company();
  for (const d of docsOf(a.sql)) b.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", d.id, d.title, d.content, d.created_at);
  assert.ok(!isErr(await copyRepoFrom(b.ctx, src)));
  assert.equal(rowOf(b.sql, "text").docs_commit, a.base);
  const cb = await commitFolder(b.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(!isErr(cb) && cb.fromGit?.commit === pushed, JSON.stringify(cb));

  // Documents that differ: not known, refused, nothing written
  const c = company();
  for (const d of docsOf(a.sql)) c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", d.id, d.title, d.title.endsWith("README.md") ? "# Other" : d.content, d.created_at);
  assert.ok(!isErr(await copyRepoFrom(c.ctx, src)));
  assert.equal(rowOf(c.sql, "text").docs_commit, "");
  const cc = await commitFolder(c.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(isErr(cc) && /isn't known/.test(cc.error) && /manageRepo restoreFiles/.test(cc.error), JSON.stringify(cc));
  assert.equal([...c.sql.exec("SELECT 1 FROM document WHERE title = 'apps/text/pushed.md'")].length, 0);
});

await test("commitFolder after a push: a document no commit holds (a title that is also a folder) clashes with any git change there, and stays", async () => {
  const r = await textRepo("skipped");
  r.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('s1', 'apps/text/src', 'the founder''s note', ?)", new Date().toISOString());
  r.push("src becomes a file", () => {
    git(r.work, ["rm", "-q", "-r", "src"]);
    writeFileSync(join(r.work, "src"), "from git\n");
  });
  const refused = await commitFolder(r.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(isErr(refused) && /changed both in git and in the documents: src\b/.test(refused.error), JSON.stringify(refused));
  assert.deepEqual(r.doc("src"), ["the founder's note"]);
  assert.deepEqual(r.doc("src/index.js"), ["export default {};\n"]);

  // Git leaves it alone: the merge goes through, the document stays
  const r2 = await textRepo("skipped-ok");
  r2.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('s2', 'apps/text/src', 'note', ?)", new Date().toISOString());
  r2.push("Add", () => writeFileSync(join(r2.work, "pushed.md"), "from git\n"));
  const c = await commitFolder(r2.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(!isErr(c) && c.fromGit?.written === 1, JSON.stringify(c));
  assert.deepEqual(r2.doc("src"), ["note"]);
});

await test("restoreFromRepo whose commit fails while a push waits: the documents are based on the head, so the next commitFolder completes the restore", async () => {
  const r = await textRepo("restore-fail");
  const pushed = r.push("Add", () => writeFileSync(join(r.work, "pushed.md"), "from git\n"));
  const older = out(r.dir, ["rev-parse", `${r.base}~1`]);
  refuseReceive = true;
  let res: any;
  try {
    res = await restoreFromRepo(r.ctx, { repo: "text", commit: older });
  } finally {
    refuseReceive = false;
  }
  assert.ok(!isErr(res) && /The repo wasn't updated/.test(res.restored), JSON.stringify(res));
  assert.deepEqual(r.doc("README.md"), ["# Shop\n\nversion 4\n"]);
  assert.equal(rowOf(r.sql, "text").docs_commit, pushed);
  const c = await commitFolder(r.ctx, { repo: "text", message: "Restore, again" });
  assert.ok(!isErr(c) && "commit" in c && !c.fromGit, JSON.stringify(c));
  assert.equal(out(r.dir, ["rev-parse", "main~1"]), pushed);
  assert.equal(out(r.dir, ["show", "main:README.md"]), "# Shop\n\nversion 4");
  assert.deepEqual(r.doc("pushed.md"), [], "the restore isn't undone");
});

await test("a new repo's empty folder after a push merges; a folder a merge emptied doesn't merge the next push", async () => {
  const { ctx, sql, companyId } = company();
  assert.ok(!isErr(await createRepo(ctx, { name: "blank", folder: "apps/blank" })));
  const dir = artDir(companyId, "blank");
  const work = join(ROOT, "blank-" + companyId);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  const push = (message: string, change: () => void) => {
    change();
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", message]);
    git(work, ["push", "-q", dir, "main"]);
  };
  const docs = () => [...sql.exec("SELECT title FROM document WHERE title LIKE 'apps/blank/%' ORDER BY title")].map((d: any) => d.title);
  push("a", () => writeFileSync(join(work, "a.txt"), "a\n"));
  const c1 = await commitFolder(ctx, { repo: "blank", message: "Snapshot" });
  assert.ok(!isErr(c1) && "unchanged" in c1 && c1.fromGit?.written === 1, "c1 " + JSON.stringify(c1));
  assert.deepEqual(docs(), ["apps/blank/a.txt"]);
  push("none", () => git(work, ["rm", "-q", "a.txt"]));
  const c2 = await commitFolder(ctx, { repo: "blank", message: "Snapshot" });
  assert.ok(isErr(c2) && /no files to commit/.test(c2.error) && c2.fromGit?.removed === 1, JSON.stringify(c2));
  assert.deepEqual(docs(), []);
  push("b", () => writeFileSync(join(work, "b.txt"), "b\n"));
  const c3 = await commitFolder(ctx, { repo: "blank", message: "Snapshot" });
  assert.ok(isErr(c3) && /no files to commit/.test(c3.error) && !c3.fromGit, "c3 " + JSON.stringify(c3));
  assert.deepEqual(docs(), [], "an emptied folder doesn't merge (restoreFromRepo brings b.txt in)");
  assert.equal(out(dir, ["log", "-1", "--format=%s", "main"]), "b");
});

/** ctx whose Artifacts' nth call of `method` runs `hook` first (it may throw) */
function withHook(ctx: RepoCtx, method: string, nth: number, hook: () => void): RepoCtx {
  let n = 0;
  const a = ART.artifacts as any;
  const artifacts = {
    ...a,
    get: async (name: string) => {
      const h = await a.get(name);
      return { ...h, [method]: async (...args: any[]) => (++n === nth && hook(), h[method](...args)) };
    }
  } as Artifacts;
  return { ...ctx, artifacts };
}

await test("commitFolder after a push into a folder emptied since its commit: refused, the branch keeps its files (also when emptied during the merge)", async () => {
  const r = await textRepo("emptied");
  const pushed = r.push("Add", () => writeFileSync(join(r.work, "new.md"), "new\n"));
  r.sql.exec("DELETE FROM document WHERE title LIKE 'apps/text/%'");
  const refused = await commitFolder(r.ctx, { repo: "text", message: "Snapshot" });
  assert.ok(isErr(refused) && /no files to commit/.test(refused.error), JSON.stringify(refused));
  assert.equal(out(r.dir, ["rev-parse", "main"]), pushed, "the branch didn't move");

  // Emptied after commitFolder saw documents (mergePush's own read of the branch: the 2nd log)
  const r2 = await textRepo("emptied-race");
  const pushed2 = r2.push("Add", () => writeFileSync(join(r2.work, "new.md"), "new\n"));
  const ctx = withHook(r2.ctx, "log", 2, () => r2.sql.exec("DELETE FROM document WHERE title LIKE 'apps/text/%'"));
  const refused2 = await commitFolder(ctx, { repo: "text", message: "Snapshot" });
  assert.ok(isErr(refused2) && /has no documents/.test(refused2.error) && /manageRepo restoreFiles/.test(refused2.error), JSON.stringify(refused2));
  assert.equal(out(r2.dir, ["rev-parse", "main"]), pushed2);
  assert.equal([...r2.sql.exec("SELECT 1 FROM document WHERE title LIKE 'apps/text/%'")].length, 0, "nothing written");
});

await test("commitFolder after a push: reading the branch fails during the merge: an answer, not a thrown error", async () => {
  const r = await textRepo("sync-fail");
  r.push("Add", () => writeFileSync(join(r.work, "new.md"), "new\n"));
  const ctx = withHook(r.ctx, "log", 2, () => {
    throw new Error("Artifacts is down");
  });
  const res = await commitFolder(ctx, { repo: "text", message: "Snapshot" });
  assert.ok(isErr(res) && /reading the branch failed \(Artifacts is down\)/.test(res.error), JSON.stringify(res));
  assert.deepEqual(r.doc("new.md"), []);
});

await test("the tools: importRepo and repoPushLink exist with short descriptions", () => {
  const { ctx } = company();
  const tools = repoTools(ctx) as Record<string, any>;
  for (const n of ["importRepo", "repoPushLink"]) {
    assert.ok(tools[n], n);
    assert.ok(tools[n].description.length < 700, `${n}: ${tools[n].description.length} characters`);
  }
});

await test("deleteRepo (the trash) revokes push links too", async () => {
  const { ctx, companyId } = company();
  assert.ok(!isErr(await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  const link = await pushLink(ctx, { repo: "shop" });
  assert.ok(!isErr(link));
  const out2 = await trashRepo(ctx, { repo: "shop" });
  assert.ok(!isErr(out2));
  const tokens = ART.repos.get(`${companyId}--shop`)!.tokens;
  assert.ok(tokens.every((t) => t.state !== "active"), "no token works after the delete");
  assert.equal(listRepos(ctx.sql).length, 0);
});

await test("Revoke all links (the repo page) revokes push links too", async () => {
  const { ctx, companyId } = company();
  assert.ok(!isErr(await importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await pushLink(ctx, { repo: "shop" })));
  const res = await revokeCloneLinks(ctx, { repo: "shop" });
  assert.ok(!isErr(res) && res.revoked === 1, JSON.stringify(res));
  assert.ok(ART.repos.get(`${companyId}--shop`)!.tokens.every((t) => t.state !== "active"));
});

await test("someone leaves or is demoted (members, team-shrank.ts): every repo's clone and push links stop, the public clone proxy's tokens stay", async () => {
  const { ctx, companyId } = company();
  for (const name of ["shop", "blog"]) assert.ok(!isErr(await importRepo(ctx, { name, url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await pushLink(ctx, { repo: "shop" })));
  assert.ok(!isErr(await pushLink(ctx, { repo: "blog" })));
  // A public repo's permanent address: its proxy token is kept
  const blog = ART.repos.get(`${companyId}--blog`)!;
  const proxy = blog.tokens.find((t) => t.state === "active")!;
  ctx.sql.exec("INSERT INTO repo_proxy_token (id, artifact_name, exp, token_enc) VALUES (?, ?, ?, 'x')", proxy.id, `${companyId}--blog`, Date.now() + 86400_000);
  assert.ok(!isErr(await pushLink(ctx, { repo: "blog" })));
  const n = await revokeTeamRepoLinks(ctx.sql, ctx.artifacts);
  assert.equal(n, 2, "shop's link and blog's second one");
  assert.ok(ART.repos.get(`${companyId}--shop`)!.tokens.every((t) => t.state !== "active"));
  assert.deepEqual(blog.tokens.filter((t) => t.state === "active").map((t) => t.id), [proxy.id]);
  assert.equal(await revokeTeamRepoLinks(ctx.sql, undefined), 0, "no binding: nothing to do");
});

await test("importRepo holds the repo's lock: a commit at the same time waits for it", async () => {
  const { ctx, sql } = company();
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d1', 'repos/shop/x.txt', 'x', ?)", new Date().toISOString());
  const [imp, commit] = await Promise.all([importRepo(ctx, { name: "shop", url: "https://git.example.com/acme/shop" }), commitFolder(ctx, { repo: "shop", message: "Race" })]);
  assert.ok(!isErr(imp), JSON.stringify(imp));
  // The commit ran after the import and refused to undo it (its base isn't known)
  assert.ok(isErr(commit) && /isn't known/.test(commit.error) && /manageRepo restoreFiles/.test(commit.error), JSON.stringify(commit));
  assert.equal(rowOf(sql, "shop").last_commit, out(SRC, ["rev-parse", "main"]), "the branch didn't move");
});

// ---------- The move tool's repo kind (mcp-move.ts: repoMoveSource, copyRepoFrom, repoMoveDone) ----------

await test("move: a repo goes to another company with every branch and tag and its public flag, checked ref by ref; the old one to the trash, its read token revoked", async () => {
  const a = company();
  const b = company();
  assert.ok(!isErr(await importRepo(a.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  a.sql.exec("UPDATE repo SET public = 1 WHERE name = 'shop'");
  const src = await repoMoveSource(a.ctx, "shop");
  assert.ok(!isErr(src), JSON.stringify(src));
  assert.equal(src.public, true);
  assert.equal(src.empty, false);
  const copied = await copyRepoFrom(b.ctx, src);
  assert.ok(!isErr(copied), JSON.stringify(copied));
  assert.deepEqual([copied.branches, copied.tags, copied.commits], [2, 2, 5]);
  const from = artDir(a.companyId, "shop");
  const to = artDir(b.companyId, "shop");
  const refs = (dir: string) => out(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  assert.equal(refs(to), refs(from), "every ref at the same commit");
  assert.equal(out(to, ["rev-list", "--all", "--count"]), out(from, ["rev-list", "--all", "--count"]));
  assert.equal(rowOf(b.sql, "shop").public, 1, "public stays public");
  assert.equal(rowOf(b.sql, "shop").folder, "repos/shop");
  assert.equal(Object.keys(copied.refs).length, 4);
  const done = await repoMoveDone(a.ctx, { name: src.name, tokenId: src.tokenId, artifactName: src.artifactName, trash: true, refs: copied.refs, remote: src.remote, secret: src.secret });
  assert.ok(!isErr(done) && done.trashId, JSON.stringify(done));
  assert.equal(rowOf(a.sql, "shop"), undefined, "out of the old company");
  assert.ok([...a.sql.exec("SELECT 1 FROM trash WHERE kind = 'repo' AND name = 'shop'")].length, "into its trash");
  assert.ok(ART.repos.has(`${a.companyId}--shop`), "its history is kept until the trash is purged");
  assert.ok(ART.repos.get(`${a.companyId}--shop`)!.tokens.every((t) => t.state !== "active"), "the move's read token is revoked");
});

await test("move: a repo with the same name there is refused (never renamed); a push that fails leaves nothing there and the old repo as it was", async () => {
  const a = company();
  const b = company();
  assert.ok(!isErr(await importRepo(a.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await importRepo(b.ctx, { name: "shop", url: "https://git.example.com/acme/old" })));
  const src = await repoMoveSource(a.ctx, "shop");
  assert.ok(!isErr(src));
  const clash = await copyRepoFrom(b.ctx, src);
  assert.ok(isErr(clash));
  const c = company();
  refuseReceive = true;
  try {
    assert.ok(isErr(await copyRepoFrom(c.ctx, src)));
  } finally {
    refuseReceive = false;
  }
  assert.equal(rowOf(c.sql, "shop"), undefined);
  assert.ok(!ART.repos.has(`${c.companyId}--shop`));
  assert.ok(!isErr(await repoMoveDone(a.ctx, { name: src.name, tokenId: src.tokenId, artifactName: src.artifactName, trash: false })));
  assert.ok(rowOf(a.sql, "shop"), "the old repo stays");
  assert.match((await repoMoveSource(a.ctx, "nope") as any).error, /No repo named "nope"/);
});

await test("move: a push to the original during the copy: the original isn't put in the trash (the move takes its copy back), the read token is revoked", async () => {
  const a = company();
  const b = company();
  assert.ok(!isErr(await importRepo(a.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  const src = await repoMoveSource(a.ctx, "shop");
  assert.ok(!isErr(src));
  const copied = await copyRepoFrom(b.ctx, src);
  assert.ok(!isErr(copied));
  // A push lands meanwhile
  const dir = artDir(a.companyId, "shop");
  git(dir, ["update-ref", "refs/heads/late", out(dir, ["rev-parse", "refs/heads/main"])]);
  const done = await repoMoveDone(a.ctx, { name: src.name, tokenId: src.tokenId, artifactName: src.artifactName, trash: true, refs: copied.refs, remote: src.remote, secret: src.secret });
  assert.ok(isErr(done) && (done as any).changed, JSON.stringify(done));
  assert.ok(rowOf(a.sql, "shop"), "the original stays");
  assert.ok(ART.repos.get(`${a.companyId}--shop`)!.tokens.every((t) => t.state !== "active"));
  assert.ok(!isErr(await dropRepoCopy(b.ctx, "shop")));
  assert.equal(rowOf(b.sql, "shop"), undefined);
  assert.ok(!ART.repos.has(`${b.companyId}--shop`), "the copy's storage goes");
});

await test("move: repoRefs reads every branch and tag of a repo (the same history in two companies reads the same; another one doesn't; an empty repo has none), its read token revoked; a copy under another name has the original's refs", async () => {
  const a = company();
  const b = company();
  const c = company();
  assert.ok(!isErr(await importRepo(a.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await importRepo(b.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  assert.ok(!isErr(await importRepo(c.ctx, { name: "shop", url: "https://git.example.com/acme/old" })));
  const [ra, rb, rc] = await Promise.all([a, b, c].map((x) => repoRefs(x.ctx, "shop")));
  assert.ok(!isErr(ra) && !isErr(rb) && !isErr(rc), JSON.stringify([ra, rb, rc]));
  const forEach = (dir: string) => Object.fromEntries(out(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").filter(Boolean).map((l) => l.split(" ")));
  assert.deepEqual(ra.refs, forEach(artDir(a.companyId, "shop")), "every branch and tag, at its commit");
  assert.deepEqual(rb.refs, ra.refs, "the same history reads the same");
  assert.notDeepEqual(rc.refs, ra.refs);
  assert.ok(ART.repos.get(`${a.companyId}--shop`)!.tokens.every((t) => t.state !== "active"), "its read token is revoked");
  assert.match((await repoRefs(a.ctx, "nope") as any).error, /No repo named "nope"/);
  assert.ok(!isErr(await createRepo(a.ctx, { name: "blank" })));
  assert.deepEqual(await repoRefs(a.ctx, "blank"), { refs: {}, head: null, public: false });
  assert.equal(ra.head, "refs/heads/main", "its default branch");
  assert.equal(ra.public, false);
  // Under another name: the same history there
  const src = await repoMoveSource(a.ctx, "shop");
  assert.ok(!isErr(src));
  const copied = await copyRepoFrom(c.ctx, { ...src, name: "shop-acme", folder: "repos/shop-acme" });
  assert.ok(!isErr(copied), JSON.stringify(copied));
  assert.equal(rowOf(c.sql, "shop-acme").folder, "repos/shop-acme");
  assert.deepEqual(await repoRefs(c.ctx, "shop-acme"), ra);
  assert.ok(!isErr(await repoMoveDone(a.ctx, { name: src.name, tokenId: src.tokenId, artifactName: src.artifactName, trash: false })));
});

await test("move: an empty repo whose copy (or the one there) is empty too goes to the trash only while it is still empty", async () => {
  const a = company();
  const b = company();
  assert.ok(!isErr(await createRepo(a.ctx, { name: "blank" })));
  assert.ok(!isErr(await createRepo(b.ctx, { name: "blank" })));
  const src = await repoMoveSource(a.ctx, "blank");
  assert.ok(!isErr(src) && src.empty);
  const done = await repoMoveDone(a.ctx, { name: src.name, tokenId: src.tokenId, artifactName: src.artifactName, trash: true, refs: {}, remote: src.remote, secret: src.secret });
  assert.ok(!isErr(done) && done.trashId, JSON.stringify(done));
  assert.equal(rowOf(a.sql, "blank"), undefined);
  // A commit meanwhile: it isn't empty anymore, so it stays
  assert.ok(!isErr(await importRepo(a.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  const full = await repoMoveSource(a.ctx, "shop");
  assert.ok(!isErr(full));
  const kept = await repoMoveDone(a.ctx, { name: full.name, tokenId: full.tokenId, artifactName: full.artifactName, trash: true, refs: {}, remote: full.remote, secret: full.secret });
  assert.ok(isErr(kept) && (kept as any).changed, JSON.stringify(kept));
  assert.ok(rowOf(a.sql, "shop"), "the original stays");
});

await test("move: an empty repo moves as an empty repo", async () => {
  const a = company();
  const b = company();
  assert.ok(!isErr(await createRepo(a.ctx, { name: "blank" })));
  const src = await repoMoveSource(a.ctx, "blank");
  assert.ok(!isErr(src) && src.empty, JSON.stringify(src));
  const copied = await copyRepoFrom(b.ctx, src);
  assert.ok(!isErr(copied), JSON.stringify(copied));
  assert.ok(rowOf(b.sql, "blank"));
});

// ---------- Large repos: the pages after a push ----------

/** A repo of `files` (path -> text) pushed by git, its push link in use */
async function pushedRepo(files: Record<string, string>) {
  const c = company();
  assert.ok(!isErr(await createRepo(c.ctx, { name: "big" })));
  const work = join(ROOT, "big-" + c.companyId);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  const push = (change: Record<string, string>) => {
    for (const [p, text] of Object.entries(change)) {
      mkdirSync(join(work, p, ".."), { recursive: true });
      writeFileSync(join(work, p), text);
    }
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", "Push"]);
    git(work, ["push", "-q", artDir(c.companyId, "big"), "main"]);
  };
  push(files);
  c.sql.exec("UPDATE repo SET push_until = ? WHERE name = 'big'", Date.now() + 3600_000);
  // Counts the folder reads; `hold` makes the ones of these folders wait
  const reads: string[] = [];
  const gets = { n: 0 };
  let atOnce = 0;
  const most = { n: 0 };
  let hold: (hash: string) => Promise<void> = async () => {};
  c.ctx.artifacts = {
    ...(ART.artifacts as any),
    get: async (name: string) => {
      gets.n++;
      const r = (await ART.artifacts.get(name)) as any;
      return {
        ...r,
        readTree: async (hash: string) => {
          reads.push(hash);
          most.n = Math.max(most.n, ++atOnce);
          try {
            await hold(hash);
            await new Promise((ok) => setTimeout(ok, 1));
            return await r.readTree(hash);
          } finally {
            atOnce--;
          }
        }
      };
    }
  } as any;
  const treeOf = (path: string) => out(work, ["rev-parse", `HEAD:${path}`]);
  return { ...c, work, push, reads, gets, most, treeOf, setHold: (f: typeof hold) => void (hold = f) };
}
const listed = async (sql: any) => {
  for (let i = 0; i < 2000 && rowOf(sql, "big").files === null; i++) await new Promise((ok) => setTimeout(ok, 5));
  return rowOf(sql, "big").files as string | null;
};
const namesOf = (p: any) => p.entries.map((e: any) => e.name + (e.dir ? "/" : "")).join(" ");

await test("a page after a push doesn't wait for the whole file list: it reads the folder it shows; the count comes with the list", async () => {
  const files: Record<string, string> = { "README.md": "# Big", "a/b/deep.txt": "deep" };
  for (let i = 0; i < 60; i++) files[`lib/d${i}/x.js`] = "x" + i;
  const r = await pushedRepo(files);
  let go!: () => void;
  const gate = new Promise<void>((ok) => (go = ok));
  const top = new Set([r.treeOf(""), r.treeOf("a"), r.treeOf("a/b")]);
  r.setHold((hash) => (top.has(hash) ? Promise.resolve() : gate));
  const page = (await hostRepoPage(r.ctx, "big", true)) as any;
  assert.equal(namesOf(page), "a/ lib/ README.md");
  assert.equal(page.readme.text, "# Big");
  assert.equal(page.commits.length, 1);
  assert.equal(page.repo.files, null, "not counted yet");
  assert.equal(rowOf(r.sql, "big").files, null);
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true, "a/b")), "deep.txt");
  // A file, a folder asked for as a file, a path that isn't there
  assert.equal(Buffer.from(((await hostBlobPage(r.ctx, "big", true, "a/b/deep.txt", true)) as any).content, "base64").toString(), "deep");
  assert.deepEqual(await hostBlobPage(r.ctx, "big", true, "a/b", true), { redirect: "tree", repo: "big" });
  assert.deepEqual(await hostRepoPage(r.ctx, "big", true, "README.md"), { redirect: "blob", repo: "big" });
  for (const gone of ["nope", "a/nope", "README.md/x", "a/b/deep.txt/x"]) {
    assert.equal(await hostRepoPage(r.ctx, "big", true, gone), null, gone);
    assert.equal(await hostBlobPage(r.ctx, "big", true, gone, true), null, gone);
    assert.equal(await hostRawFile(r.ctx, "big", true, gone), null, gone);
  }
  // A visitor sees nothing of a private repo
  assert.equal(await hostRepoPage(r.ctx, "big", false), null);
  go();
  assert.equal(Object.keys(JSON.parse((await listed(r.sql))!)).length, 62);
  assert.equal(((await hostRepoPage(r.ctx, "big", true)) as any).repo.files, 62);
  assert.ok(r.most.n > 4 && r.most.n <= 18, "folders are read side by side: " + r.most.n);
  // The next push: only the folders it changed
  r.reads.length = 0;
  r.push({ "lib/d7/x.js": "changed" });
  const ctx2 = { ...r.ctx };
  assert.ok(!isErr(await commitFolder(ctx2, { repo: "big", message: "Bring it in" })));
  assert.deepEqual(new Set(r.reads), new Set([r.treeOf(""), r.treeOf("lib"), r.treeOf("lib/d7")]));
});

await test("a repo with more files than the list holds: every folder is there, its files open, the page says 5,000+; a folder seen before needs no read", async () => {
  const files: Record<string, string> = { "zz/last.txt": "last", "zz/sub/more.txt": "more", "top.txt": "top" };
  for (let i = 0; i < 5100; i++) files[`many/d${i % 50}/f${i}.txt`] = String(i);
  const r = await pushedRepo(files);
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true)), "many/ zz/ top.txt");
  assert.equal(Object.keys(JSON.parse((await listed(r.sql))!)).length, 5001);
  const page = (await hostRepoPage(r.ctx, "big", true)) as any;
  assert.equal(namesOf(page), "many/ zz/ top.txt");
  assert.deepEqual([page.repo.files, page.repo.filesCut], [5000, true]);
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true, "zz")), "sub/ last.txt");
  assert.equal(((await hostRawFile(r.ctx, "big", true, "zz/sub/more.txt")) as any).text, true);
  r.gets.n = 0;
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true, "zz")), "sub/ last.txt");
  assert.equal(r.gets.n, 0, "from memory");
});

await test("Artifacts down while a page reads a folder: an answer to try again, not \"not found\"; a visitor isn't told the repo exists", async () => {
  const r = await pushedRepo({ "src/a.js": "a" });
  r.setHold(async () => {
    throw new Error("Artifacts is down");
  });
  const route = (path: string, owner: boolean) =>
    handleRepoHostRoute(r.ctx, new Request("https://do/repos-host/" + path, { headers: { "x-repos-owner": owner ? "1" : "0" } }), new URL("https://do/repos-host/" + path));
  assert.equal((await route("repo?name=big&path=src", true)).status, 503);
  assert.equal((await route("repo?name=big&path=src", false)).status, 404);
});

await test("a page doesn't wait for a commit that is running", async () => {
  const r = await pushedRepo({ "README.md": "# Big", "src/a.js": "a" });
  let go!: () => void;
  const gate = new Promise<void>((ok) => (go = ok));
  await hostRepoPage(r.ctx, "big", true);
  await listed(r.sql);
  r.push({ "src/b.js": "b" });
  const root = r.treeOf("");
  r.setHold((hash) => (hash === root ? Promise.resolve() : gate));
  const commit = commitFolder(r.ctx, { repo: "big", message: "Wait" });
  await new Promise((ok) => setTimeout(ok, 50));
  const page = await Promise.race([hostRepoPage(r.ctx, "big", true), new Promise((ok) => setTimeout(() => ok(null), 2000))]);
  assert.ok(page, "it waited");
  go();
  await commit;
});

await test("the last commit's files can't be read: no commit (its executable files would lose their mode)", async () => {
  const r = await pushedRepo({ "README.md": "# Big", "run.sh": "echo hi" });
  assert.ok(!isErr(await commitFolder(r.ctx, { repo: "big", message: "Merge" })));
  const head = rowOf(r.sql, "big").last_commit;
  // As after a page saw a push that went back to the documents' commit
  r.sql.exec("UPDATE repo SET files = NULL, exec = NULL WHERE name = 'big'");
  r.sql.exec("UPDATE document SET content = 'edited' WHERE title = 'README.md'");
  r.ctx.artifacts = { ...(r.ctx.artifacts as any), get: async () => { throw new Error("Artifacts is down"); } } as any;
  const res = await commitFolder(r.ctx, { repo: "big", message: "No" });
  assert.ok(isErr(res) && /try again/.test(res.error), JSON.stringify(res));
  assert.equal(rowOf(r.sql, "big").last_commit, head);
});

await test("a repo with exactly as many files as a commit may have isn't cut off", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 5000; i++) files[`d${i % 20}/f${i}`] = String(i);
  const r = await pushedRepo(files);
  await hostRepoPage(r.ctx, "big", true);
  await listed(r.sql);
  const page = (await hostRepoPage(r.ctx, "big", true)) as any;
  assert.deepEqual([page.repo.files, page.repo.filesCut], [5000, undefined]);
});

await test("a list the old code cut off at 5,000 is made again: every folder is back without a push", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 5040; i++) files[`d${String(Math.floor(i / 250)).padStart(2, "0")}/f${i}`] = String(i);
  const r = await pushedRepo(files);
  // As the old code left it: the first 5,000 (d00 to d19), nothing of the rest, no mark
  const tree = git(r.work, ["ls-tree", "-r", "HEAD"]).toString().trim().split("\n").map((l) => l.split(/[ \t]/));
  const cut = JSON.stringify(Object.fromEntries(tree.slice(0, 5000).map(([, , hash, path]) => [path, hash])));
  assert.ok(!cut.includes('"d20/'));
  r.sql.exec("UPDATE repo SET last_commit = ?, tree_sha = ?, files = ?, exec = '[]' WHERE name = 'big'", git(r.work, ["rev-parse", "HEAD"]).toString().trim(), r.treeOf(""), cut);
  assert.ok(namesOf(await hostRepoPage(r.ctx, "big", true)).includes("d20/"));
  assert.equal(Object.keys(JSON.parse((await listed(r.sql))!)).length, 5001);
});

await test("a list that never answers stops after its time, and doesn't hold up another company's", async () => {
  const limit = { ...READ_LIMIT };
  const stuck = await pushedRepo({ "a/b/deep.txt": "x", "README.md": "# Stuck" });
  const other = await pushedRepo({ "c/d.txt": "y" });
  stuck.setHold((hash) => (hash === stuck.treeOf("") ? Promise.resolve() : new Promise(() => {})));
  READ_LIMIT.listMs = 1500;
  try {
    await hostRepoPage(stuck.ctx, "big", true);
    await hostRepoPage(other.ctx, "big", true);
    const at = Date.now();
    assert.equal(Object.keys(JSON.parse((await listed(other.sql))!)).length, 1);
    assert.ok(Date.now() - at < 1000, "the other company waited");
    await new Promise((ok) => setTimeout(ok, 1600));
    assert.equal(rowOf(stuck.sql, "big").files, null);
    // Artifacts answers again: a commit makes the list itself, and goes on
    stuck.setHold(async () => {});
    const done = await commitFolder(stuck.ctx, { repo: "big", message: "After" });
    assert.ok(rowOf(stuck.sql, "big").files !== null, JSON.stringify(done).slice(0, 200));
  } finally {
    Object.assign(READ_LIMIT, limit);
  }
});

await test("a head read that never answers: the page shows the repo as it was", async () => {
  const limit = { ...READ_LIMIT };
  const r = await pushedRepo({ "a.txt": "a" });
  await hostRepoPage(r.ctx, "big", true);
  await listed(r.sql);
  const real = r.ctx.artifacts as any;
  r.ctx.artifacts = { ...real, get: () => new Promise(() => {}) };
  READ_LIMIT.headMs = 100;
  const now = Date.now;
  Date.now = () => now() + 11_000; // the head is due again
  try {
    assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true)), "a.txt");
  } finally {
    Date.now = now;
    Object.assign(READ_LIMIT, limit);
  }
});

await test("a folder with only a submodule opens as an empty folder, not as one that isn't there", async () => {
  const r = await pushedRepo({ "a.txt": "a" });
  git(r.work, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`]);
  git(r.work, ["commit", "-q", "-m", "Submodule"]);
  git(r.work, ["push", "-q", artDir(r.companyId, "big"), "main"]);
  r.setHold((hash) => (hash === r.treeOf("") || hash === r.treeOf("vendor") ? Promise.resolve() : new Promise(() => {})));
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true)), "vendor/ a.txt");
  // As while the list is still being made
  r.sql.exec("UPDATE repo SET files = NULL WHERE name = 'big'");
  const page = (await hostRepoPage(r.ctx, "big", true, "vendor")) as any;
  assert.deepEqual([page.path, page.entries, page.entryTotal], ["vendor", [], 0]);
  assert.equal(await hostRawFile(r.ctx, "big", true, "vendor"), null);
});

await test("a made-up tree with millions of places and no files: the list ends at once", async () => {
  const r = await pushedRepo({ "a.txt": "a" });
  const dir = artDir(r.companyId, "big");
  const tree = (lines: string) => git(dir, ["mktree", "--missing"], new TextEncoder().encode(lines)).toString().trim();
  let t = tree("");
  for (let depth = 0; depth < 24; depth++) t = tree(["a", "b", "c", "d"].map((n) => `040000 tree ${t}\t${n}\n`).join(""));
  const commit = git(dir, ["commit-tree", t, "-m", "Bomb"]).toString().trim();
  git(dir, ["update-ref", "refs/heads/main", commit]);
  const at = Date.now();
  assert.equal(namesOf(await hostRepoPage(r.ctx, "big", true)), "a/ b/ c/ d/");
  assert.equal(await listed(r.sql), "{}");
  assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
});

await test("a page opened while the repo list reads the head of a first push shows that push, not an empty repo", async () => {
  const r = await pushedRepo({ "README.md": "# Big" });
  const list = refreshRepos(r.ctx);
  const page = (await hostRepoPage(r.ctx, "big", true)) as any;
  assert.equal(namesOf(page), "README.md");
  await list;
});

await test("files git doesn't hold (over 1.4 MB, a zip, a video): createRepo, commitFolder and restoreFromRepo say so (notInRepo, a link to Files); git holds the rest; the repo page has them for the team", async () => {
  const { ctx, sql, bucket, companyId, files } = company();
  const tools = repoTools(ctx) as Record<string, any>;
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const put = (path: string, bytes: Uint8Array) => {
    const key = `${companyId}/files/${path}`;
    bucket.objects.set(key, bytes);
    files.rows(companyId).set({ key, size: bytes.byteLength, ver: "v" + path, updated_at: "2026-12-23" });
  };
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('i', 'site/index.html', '<h1>Hi</h1>', '2026-12-23')");
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('m', 'site/media/readme.md', '# Media', '2026-12-23')");
  put("site/logo.png", PNG);
  put("site/big.png", new Uint8Array(1_500_000).fill(1));
  put("site/pack.zip", new Uint8Array([0x50, 0x4b, 3, 4]));
  put("site/media/clip.mp4", new Uint8Array(3 * 1024 * 1024).fill(2));
  put("elsewhere/other.zip", new Uint8Array([1]));
  const made = await tools.createRepo.execute({ name: "site", folder: "site" }, {} as any);
  assert.ok(!isErr(made), JSON.stringify(made));
  const n = made.notInRepo;
  assert.equal(n?.files, 3, JSON.stringify(made));
  assert.equal(n.bytes, 1_500_000 + 4 + 3 * 1024 * 1024);
  assert.deepEqual(n.examples, ["site/big.png", "site/media/clip.mp4", "site/pack.zip"]);
  assert.match(n.note, /^Files over 1\.4 MB and other files \(zip, video, large CSV\) stay in Files \(https:\/\/openpolsia\.com\/repo\/acme\d+\/files\/tree\/site\), not in git\.$/, n.note);
  const c = await tools.commitFolder.execute({ repo: "site", message: "First" }, {} as any);
  assert.ok(!isErr(c) && c.files === 3 && c.notInRepo?.files === 3, JSON.stringify(c));
  assert.deepEqual(Object.keys(JSON.parse(rowOf(sql, "site").files)).sort(), ["index.html", "logo.png", "media/readme.md"], "git holds the documents and the small image only");
  const r = await tools.restoreFromRepo.execute({ repo: "site", commit: rowOf(sql, "site").last_commit }, {} as any);
  assert.ok(!isErr(r) && r.notInRepo?.files === 3 && /a restore leaves them as they are\.$/.test(r.notInRepo.note), JSON.stringify(r));
  assert.ok(bucket.objects.has(`${companyId}/files/site/big.png`) && bucket.objects.has(`${companyId}/files/site/media/clip.mp4`), "the restore left them alone");
  // The repo page: for the team only, on the top folder
  const page = (await hostRepoPage(ctx, "site", true)) as any;
  assert.deepEqual(page.inFilesOnly, { files: 3, bytes: n.bytes });
  sql.exec("UPDATE repo SET public = 1 WHERE name = 'site'");
  assert.equal(((await hostRepoPage(ctx, "site", false)) as any).inFilesOnly, undefined, "not for visitors of a public repo");
  const sub = (await hostRepoPage(ctx, "site", true, "media")) as any;
  assert.ok(sub && sub.path === "media" && sub.entries.length === 1, "the subfolder's page is there");
  assert.equal(sub.inFilesOnly, undefined, "not on a subfolder");
  // A folder with none: no field
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('t', 'text/a.md', '# A', '2026-12-23')");
  const plain = await tools.createRepo.execute({ name: "text", folder: "text" }, {} as any);
  assert.ok(!isErr(plain) && !("notInRepo" in plain), JSON.stringify(plain));
  const pc = await tools.commitFolder.execute({ repo: "text", message: "First" }, {} as any);
  assert.ok(!isErr(pc) && !("notInRepo" in pc), JSON.stringify(pc));
  // The index can't be read: the answer is as before, no error
  const broken = { ...ctx, env: { ...ctx.env, COMPANY_DO: undefined } } as RepoCtx;
  const quiet = await (repoTools(broken) as Record<string, any>).createRepo.execute({ name: "site2", folder: "site" }, {} as any);
  assert.ok(!isErr(quiet) && !("notInRepo" in quiet), JSON.stringify(quiet));
  // The index's range read fails: the same, the commit and the page still work
  const asked: string[] = [];
  const failing = { idFromName: (id: string) => id, get: () => ({ fileIndex: async (_c: string, op: { op: string }) => { asked.push(op.op); throw new Error("index down"); } }) };
  const down = { ...ctx, env: { ...ctx.env, COMPANY_DO: failing } } as unknown as RepoCtx;
  const dc = await (repoTools(down) as Record<string, any>).commitFolder.execute({ repo: "site", message: "Again" }, {} as any);
  assert.ok(!isErr(dc) && !("notInRepo" in dc), JSON.stringify(dc));
  const dp = (await hostRepoPage(down, "site", true)) as any;
  assert.ok(dp && dp.inFilesOnly === undefined, "the page without the line");
  assert.ok(asked.length >= 2 && asked.every((o) => o === "range"), `the range read was tried and failed: ${asked}`);
  // The scan's end: exactly `scan` rows is all of them; one more row past it: "more" or, with none found, unchecked
  const edge = (folder: string, names: string[]) => {
    for (const nm of names) put(`${folder}/${nm}`, nm.endsWith(".zip") ? new Uint8Array([0x50, 0x4b]) : PNG);
    return folder;
  };
  assert.equal(await filesNotInRepo(ctx, edge("e1", ["a.png", "b.png", "c.png"]), 3), null, "3 small images, scan 3: none, and not \"more\"");
  assert.deepEqual(await filesNotInRepo(ctx, edge("e2", ["a.png", "b.png", "c.zip"]), 3), { files: 1, bytes: 2, examples: ["e2/c.zip"] }, "scan 3 of 3 rows: exact");
  assert.deepEqual(await filesNotInRepo(ctx, edge("e3", ["a.zip", "b.png", "c.png", "d.png"]), 3), { files: 1, bytes: 2, examples: ["e3/a.zip"], more: true }, "a 4th row past the scan: more");
  assert.deepEqual(await filesNotInRepo(ctx, edge("e4", ["a.png", "b.png", "c.png", "d.zip"]), 3), { files: 0, bytes: 0, examples: [], unchecked: 1 }, "the scan's rows all in git, more after them: unchecked, not null");
  assert.equal(bytesLabel(0), "0 bytes");
  assert.equal(bytesLabel(1), "1 byte");
  assert.equal(bytesLabel(1536), "2 KB");
  assert.equal(bytesLabel(3.2 * 1024 ** 3), "3.2 GB");
});

// ---------- An EU company's repos (repo-store.ts) ----------

const euStore = () => repoStore({ ARTIFACTS: ART.artifacts, ARTIFACTS_EU: EU.artifacts }, "eu");
const refsOf = (dir: string) => out(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
/** Its next repo to the EU: the one answer */
const toEu = async (ctx: RepoCtx) => {
  const r = await transferToEu(ctx);
  assert.ok(r.done.length <= 1, JSON.stringify(r));
  return r.done[0] ?? null;
};
/** A company whose repo "shop" (5 commits, 2 branches, 2 tags) is in the namespace without a region, now an EU company */
async function euCompanyFromBefore(source = "shop") {
  const c = company();
  const made = await importRepo(c.ctx, { name: "shop", url: `https://git.example.com/acme/${source}` });
  assert.ok(!isErr(made), JSON.stringify(made));
  const before = { ...c.ctx };
  c.ctx.artifacts = euStore();
  const old = ART.repos.get(`${c.companyId}--shop`)!;
  return { ...c, before, old, id: `${c.companyId}--shop` };
}

await test("an EU company's new repos (made, imported, a move's copy, an app's live source) are only in the EU namespace; commits, pushes and clones go there", async () => {
  const c = company();
  c.ctx.artifacts = euStore();
  const made = await createRepo(c.ctx, { name: "docs", folder: "docs" });
  assert.ok(!isErr(made), JSON.stringify(made));
  const imported = await importRepo(c.ctx, { name: "shop", url: "https://git.example.com/acme/shop" });
  assert.ok(!isErr(imported), JSON.stringify(imported));
  const live = await createRepo(c.ctx, { name: "app", folder: "apps/app" }, "app");
  assert.ok(!isErr(live), JSON.stringify(live));
  const src = company();
  await importRepo(src.ctx, { name: "moved", url: "https://git.example.com/acme/shop" });
  const from = await repoMoveSource(src.ctx, "moved");
  assert.ok(!isErr(from));
  const copy = await copyRepoFrom(c.ctx, from);
  assert.ok(!isErr(copy), JSON.stringify(copy));
  for (const n of ["docs", "shop", "app", "moved"]) {
    assert.equal(rowOf(c.sql, n).artifact_name, `eu:${c.companyId}--${n}`);
    assert.match(rowOf(c.sql, n).remote, /\/git\/eu-ns\//);
    assert.ok(EU.repos.has(`${c.companyId}--${n}`) && !ART.repos.has(`${c.companyId}--${n}`), n);
  }
  c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d1', 'docs/a.md', 'hello', '2026-01-01')");
  const commit = await commitFolder(c.ctx, { repo: "docs", message: "First" });
  assert.ok(!isErr(commit) && "files" in commit && commit.files === 1, JSON.stringify(commit));
  const push = await pushLink(c.ctx, { repo: "docs" });
  assert.ok(!isErr(push) && push.pushUrl.includes("/git/eu-ns/"), JSON.stringify(push));
  const clone = await cloneLink(c.ctx, { repo: "docs" });
  assert.ok(!isErr(clone) && clone.cloneUrl.includes("/git/eu-ns/"), JSON.stringify(clone));
});

await test("without the EU binding an EU company's repo is refused, never made in the other namespace; its repos from before go on where they are", async () => {
  const c = await euCompanyFromBefore();
  c.ctx.artifacts = repoStore({ ARTIFACTS: ART.artifacts }, "eu");
  for (const r of [await createRepo(c.ctx, { name: "docs", folder: "docs" }), await importRepo(c.ctx, { name: "two", url: "https://git.example.com/acme/shop" })])
    assert.ok(isErr(r) && r.error.includes(NO_EU_STORE), JSON.stringify(r));
  assert.ok(!ART.repos.has(`${c.companyId}--docs`) && !ART.repos.has(`${c.companyId}--two`));
  assert.equal(rowOf(c.sql, "docs"), undefined);
  await assert.rejects(async () => c.ctx.artifacts!.create("x--y"), /only made in the EU/);
  const h = await repoHistory(c.ctx, { repo: "shop" });
  assert.ok(!isErr(h), JSON.stringify(h));
  const r = await toEu(c.ctx);
  assert.ok(r && "failed" in r, JSON.stringify(r));
  assert.equal(rowOf(c.sql, "shop").artifact_name, c.id);
});

await test("a repo from before, copied to the EU: every branch, tag and object the same, then the switch; the old copy kept without links; page, commits, pushes, clones and the public address go on", async () => {
  // (text only: a commit with a binary file can't become documents, below)
  const c = await euCompanyFromBefore("text");
  assert.ok(!isErr(await cloneLink(c.before, { repo: "shop" })));
  await setRepoPublic(c.before, "shop", true);
  const cred = await gitReadCredentials(c.before, "shop");
  assert.match(cred!.remote, /\/git\/ns\//);
  const refs = refsOf(c.old.dir);
  const quota = JSON.stringify([...c.sql.exec("SELECT * FROM mail_quota")]);
  const r = await toEu(c.ctx);
  assert.ok(r && "moved" in r, JSON.stringify(r));
  assert.deepEqual([r.branches, r.tags], [2, 2]);
  const now = EU.repos.get(c.id)!;
  assert.equal(refsOf(now.dir), refs);
  assert.equal(out(now.dir, ["fsck", "--full", "--strict"]), "");
  assert.equal(out(now.dir, ["rev-list", "--all", "--objects"]).split("\n").length, r.objects);
  const row = rowOf(c.sql, "shop");
  assert.equal(row.artifact_name, "eu:" + c.id);
  assert.match(row.remote, /\/git\/eu-ns\//);
  assert.equal(row.public, 1);
  // No token left on either: the old one's links stopped, the copy's own went
  assert.deepEqual([c.old, now].map((x) => x.tokens.filter((t) => t.state === "active").length), [0, 0]);
  assert.equal(JSON.stringify([...c.sql.exec("SELECT * FROM mail_quota")]), quota, "not counted against the company's day");
  assert.equal([...c.sql.exec("SELECT 1 FROM trash")].length, 0, "not in the founder's trash");
  // Again: nothing to do
  assert.deepEqual(await transferToEu(c.ctx), { done: [], left: 0 });
  // It goes on in the EU
  const page = await hostRepoPage(c.ctx, "shop", true, "");
  assert.ok(page && "entries" in page && page.entries.some((e: any) => e.name === "README.md"), JSON.stringify(page).slice(0, 200));
  assert.match((await gitReadCredentials(c.ctx, "shop"))!.remote, /\/git\/eu-ns\//);
  const restored = await restoreFromRepo(c.ctx, { repo: "shop", commit: row.last_commit });
  assert.ok(!isErr(restored), JSON.stringify(restored));
  c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('n1', 'repos/shop/new.md', 'new', '2026-01-01')");
  const commit = await commitFolder(c.ctx, { repo: "shop", message: "After" });
  assert.ok(!isErr(commit) && "files" in commit, JSON.stringify(commit));
  assert.equal(refsOf(c.old.dir), refs, "the old copy doesn't change");
  // The old copy: only by its name, after 7 days, while the EU one answers
  const { old } = outsideState(c.ctx);
  assert.deepEqual(old.map((o) => o.artifact_name), [c.id]);
  const day8 = Date.now() + 8 * 86400_000;
  assert.match((await deleteOldCopies(c.ctx, [c.id])).kept[0].why, /^kept until /);
  assert.equal((await deleteOldCopies(c.ctx, ["eu:" + c.id, "other--shop"], day8)).kept.length, 2);
  const kept = async (why: RegExp) => {
    const r = await deleteOldCopies(c.ctx, [c.id], day8);
    assert.ok(!r.deleted.length && why.test(r.kept[0].why), JSON.stringify(r));
    assert.ok(ART.repos.has(c.id));
  };
  const gone = EU.repos.get(c.id)!;
  EU.repos.delete(c.id);
  await kept(/not found/);
  EU.repos.set(c.id, gone);
  // A push that reached the old one after all; the EU one unreadable, or without what a branch was
  git(c.old.dir, ["update-ref", "refs/heads/late", "main"]);
  await kept(/changed after the transfer/);
  git(c.old.dir, ["update-ref", "-d", "refs/heads/late"]);
  onAnswer = async (ns, path, res) => (ns === "eu-ns" && path === "git-upload-pack" ? new Response((await res.arrayBuffer()).slice(0, 300), { headers: res.headers }) : res);
  await kept(/cut off/).finally(() => (onAnswer = null));
  const feature = out(gone.dir, ["rev-parse", "feature"]);
  git(gone.dir, ["update-ref", "-d", "refs/heads/feature"]);
  git(gone.dir, ["reflog", "expire", "--expire=now", "--all"]);
  git(gone.dir, ["gc", "-q", "--prune=now"]);
  await kept(/refs\/heads\/feature/);
  git(gone.dir, ["fetch", "-q", c.old.dir, `${feature}:refs/heads/other`]);
  assert.ok(ART.repos.has(c.id));
  assert.deepEqual(await deleteOldCopies(c.ctx, [c.id], day8), { deleted: [c.id], kept: [] });
  assert.ok(!ART.repos.has(c.id) && EU.repos.has(c.id));
  assert.deepEqual(outsideState(c.ctx), { repos: [], old: [], eu: ["eu:" + c.id] });
});

await test("a repo in the trash is moved too, and comes back from the EU; deleted for good, its old copy goes along", async () => {
  const c = await euCompanyFromBefore();
  const refs = refsOf(c.old.dir);
  const t = (await trashRepo(c.ctx, { repo: "shop" })) as any;
  assert.ok(!isErr(t), JSON.stringify(t));
  assert.equal(outsideState(c.ctx).repos[0].trashId, t.trashId);
  const r = await toEu(c.ctx);
  assert.ok(r && "moved" in r, JSON.stringify(r));
  assert.equal(refsOf(EU.repos.get(c.id)!.dir), refs);
  const entry = trashRow(c.sql, t.trashId)!;
  const back = await repoTrashHandler(c.ctx).restore(entry);
  assert.ok("restored" in back, JSON.stringify(back));
  assert.equal(rowOf(c.sql, "shop").artifact_name, "eu:" + c.id);
  assert.match(rowOf(c.sql, "shop").remote, /\/git\/eu-ns\//);
  assert.ok(!isErr(await repoHistory(c.ctx, { repo: "shop" })));
  c.sql.exec("DELETE FROM repo");
  await repoTrashHandler(c.ctx).purge(entry);
  c.sql.exec("DELETE FROM trash");
  assert.ok(!ART.repos.has(c.id) && !EU.repos.has(c.id));
  assert.deepEqual(outsideState(c.ctx), { repos: [], old: [], eu: [] });
});

await test("a push link: the copy waits until it has ended, so nothing pushed is lost; what was pushed goes along", async () => {
  const c = await euCompanyFromBefore();
  const link = await pushLink(c.before, { repo: "shop" });
  assert.ok(!isErr(link));
  for (const until of [null, Date.now() - 60_000]) {
    // The token still works (also when the row doesn't know), or a push begun just before its end may still run
    c.sql.exec("UPDATE repo SET push_until = ? WHERE name = 'shop'", until);
    if (until) c.old.tokens.forEach((t) => (t.state = "expired"));
    const r = await toEu(c.ctx);
    assert.deepEqual(r, { waits: "shop", why: "a push link works" });
  }
  assert.ok(!EU.repos.has(c.id));
  const work = join(ROOT, "pushed-" + c.companyId);
  git(ROOT, ["clone", "-q", c.old.dir, work]);
  writeFileSync(join(work, "pushed.txt"), "x");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "Pushed"]);
  git(work, ["push", "-q", "origin", "HEAD:main"]);
  c.sql.exec("UPDATE repo SET push_until = ? WHERE name = 'shop'", Date.now() - 16 * 60_000);
  const r = await toEu(c.ctx);
  assert.ok(r && "moved" in r, JSON.stringify(r));
  assert.equal(refsOf(EU.repos.get(c.id)!.dir), refsOf(c.old.dir));
  assert.match(JSON.stringify(await repoHistory(c.ctx, { repo: "shop" })), /Pushed/);
});

await test("anything that differs or fails: the repo stays as it was, and no copy is left in the EU", async () => {
  const same = async (what: string, hook: typeof onGit, why: RegExp) => {
    const c = await euCompanyFromBefore();
    const before = JSON.stringify(rowOf(c.sql, "shop"));
    onGit = hook && ((...a) => a[1] === c.id && hook(...a));
    const r = await toEu(c.ctx).finally(() => (onGit = null));
    assert.ok(r && "failed" in r && why.test(r.why), `${what}: ${JSON.stringify(r)}`);
    assert.equal(JSON.stringify(rowOf(c.sql, "shop")), before, what);
    assert.ok(ART.repos.has(c.id) && !EU.repos.has(c.id), what);
    assert.equal([...c.sql.exec("SELECT 1 FROM trash")].length, 0, what);
    assert.ok(c.old.tokens.every((t) => t.state !== "active"), what);
    const h = await repoHistory(c.ctx, { repo: "shop" });
    assert.ok(!isErr(h), what);
  };
  // The original changes once the copy was pushed
  await same("a branch moved", (ns, name, path, method) => ns === "eu-ns" && method === "POST" && path.startsWith("git-receive-pack") && git(ART.repos.get(name)!.dir, ["update-ref", "refs/heads/feature", "main"]), /changed during the copy/);
  // Read back only in part: a pack that stops, also at a packet's end; a wrong byte in it
  const upload = (change: (b: Uint8Array) => Uint8Array) => {
    onAnswer = async (ns, path, res) => (ns === "eu-ns" && path === "git-upload-pack" ? new Response(change(new Uint8Array(await res.arrayBuffer())) as any, { headers: res.headers }) : res);
  };
  try {
    upload((b) => b.subarray(0, b.length - 4));
    await same("no closing flush", null, /cut off/);
    upload((b) => {
      const at = 4 + parseInt(Buffer.from(b.subarray(0, 4)).toString(), 16) - 4;
      const body = b.subarray(at + 5, at + 45);
      return Buffer.concat([b.subarray(0, at), Buffer.from((body.length + 5).toString(16).padStart(4, "0")), Buffer.from([1]), body, Buffer.from("0000")]);
    });
    await same("40 bytes of the pack", null, /cut off/);
    upload((b) => {
      // (the last byte of the last packet with a part of the pack)
      const c = b.slice();
      let last = 0;
      for (let at = 0, n = 0; (n = parseInt(Buffer.from(c.subarray(at, at + 4)).toString(), 16)); at += n) if (at && c[at + 4] === 1) last = at + n - 1;
      c[last] ^= 1;
      return c;
    });
    await same("another checksum", null, /checksum/);
  } finally {
    onAnswer = null;
  }
  // The copy loses a branch before it is read back
  await same("a lost branch", (ns, name, path) => ns === "eu-ns" && path.includes("service=git-upload-pack") && git(EU.repos.get(name)!.dir, ["update-ref", "-d", "refs/heads/feature"]), /doesn't match/);
  try {
    await same("the push fails", (ns) => ns === "eu-ns" && (refuseReceive = true), /500/);
  } finally {
    refuseReceive = false;
  }
});

await test("an empty repo is made again in the EU; one that can't be copied doesn't hold up the others; what a cut-off copy left is replaced", async () => {
  const c = await euCompanyFromBefore();
  await pushLink(c.before, { repo: "shop" });
  assert.ok(!isErr(await createRepo(c.before, { name: "empty", folder: "e" })));
  await EU.artifacts.create(`${c.companyId}--empty`);
  const runs = [await transferToEu(c.ctx), await transferToEu(c.ctx)];
  assert.deepEqual(runs.map((x) => x.left), [1, 1]);
  assert.ok(runs.some((x) => x.done.some((d) => "moved" in d && d.moved === "empty")) && runs[1].done.some((d) => "waits" in d), JSON.stringify(runs));
  assert.equal(rowOf(c.sql, "empty").artifact_name, `eu:${c.companyId}--empty`);
  c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('e1', 'e/a.md', 'hello', '2026-01-01')");
  assert.ok(!isErr(await commitFolder(c.ctx, { repo: "empty", message: "First" })));
});

await test("the check: from the namespace's own names; repos in use, in the trash, in a deleted company, ones no row knows; ready only when none is left and every company answered", async () => {
  const c = await euCompanyFromBefore();
  const gone = await euCompanyFromBefore();
  const us = company();
  assert.ok(!isErr(await importRepo(us.ctx, { name: "shop", url: "https://git.example.com/acme/shop" })));
  await trashRepo(gone.ctx, { repo: "shop" });
  const names = [c.id, gone.id, `${us.companyId}--shop`, "left--shop"];
  let pages = 0;
  // (two pages)
  const inEu: string[] = [];
  const list = async (o: { cursor?: string }) => (pages++, o.cursor ? { repos: names.slice(2).map((name) => ({ name })), total: 4 } : { repos: names.slice(0, 2).map((name) => ({ name })), total: 4, cursor: "2" });
  const results = [{ id: c.companyId, region: "eu" }, { id: gone.companyId, region: "eu" }, { id: us.companyId, region: null }];
  const env = { ARTIFACTS: { list }, ARTIFACTS_EU: { list: async () => ({ repos: inEu.map((name) => ({ name })), total: inEu.length }) }, DB: { prepare: (q: string) => (assert.match(q, /company_trash/), { all: async () => ({ results }) }) } } as any;
  const by = new Map([c, gone].map((x) => [x.companyId, x.ctx]));
  const state = async (id: string) => outsideState(by.get(id)!);
  const first = await euReposReport(env, state);
  assert.equal(pages, 2);
  assert.equal(first.ready, false);
  assert.deepEqual(first.repos, [{ company: c.companyId, repo: "shop", trash: false, storage: c.id }, { company: gone.companyId, repo: "shop", trash: true, storage: gone.id }]);
  assert.deepEqual(first.noCompany, ["left--shop"]);
  for (const x of [c, gone]) await toEu(x.ctx);
  const after = await euReposReport(env, state);
  assert.ok(after.ready, JSON.stringify(after));
  assert.deepEqual(after.old.map((o) => o.copy), [c.id, gone.id]);
  assert.equal((await euReposReport(env, async (id) => (id === c.companyId ? { error: "down" } : state(id)))).ready, false);
  names.push(`${c.companyId}--stray`);
  const stray = await euReposReport(env, state);
  assert.deepEqual([stray.ready, stray.unknown], [false, [`${c.companyId}--stray`]]);
  // In the EU too: storage no repo or trash entry has, of a company that is there and of one that isn't
  names.length = 0;
  inEu.push(c.id, gone.id, `${c.companyId}--left`, "left--shop");
  const eu = await euReposReport(env, state);
  assert.equal(eu.asked, 2);
  assert.deepEqual([eu.ready, eu.strayInEu], [true, ["eu:left--shop", `eu:${c.companyId}--left`]]);
});

await test("deleted: a repo or a company takes the storage where it is, and what a cut-off copy left in the EU", async () => {
  const c = await euCompanyFromBefore();
  assert.ok(!isErr(await createRepo(c.ctx, { name: "docs", folder: "docs" })));
  await EU.artifacts.create(c.id);
  await deleteAllRepos(c.sql, c.ctx.artifacts, undefined, c.companyId);
  for (const n of ["shop", "docs"]) assert.ok(!ART.repos.has(`${c.companyId}--${n}`) && !EU.repos.has(`${c.companyId}--${n}`), n);
  // ... and a transferred one's old copy
  const e = await euCompanyFromBefore();
  await toEu(e.ctx);
  assert.ok(ART.repos.has(e.id));
  await deleteAllRepos(e.sql, e.ctx.artifacts, undefined, e.companyId);
  assert.ok(!ART.repos.has(e.id) && !EU.repos.has(e.id));
  const d = await euCompanyFromBefore();
  await EU.artifacts.create(d.id);
  assert.ok(!isErr(await deleteRepo(d.ctx, "shop", "shop")));
  assert.ok(!ART.repos.has(d.id) && !EU.repos.has(d.id));
});

await test("a delete whose answer was lost: tried again, the repo goes; a name that didn't resolve isn't \"not found\"", async () => {
  const c = await euCompanyFromBefore();
  await toEu(c.ctx);
  const del = EU.artifacts.delete;
  const fails = async (gone: boolean, message: string) => {
    (EU.artifacts as any).delete = async (name: string) => {
      if (gone) await del(name);
      throw new Error(message);
    };
    const r = await deleteRepo(c.ctx, "shop", "shop").finally(() => ((EU.artifacts as any).delete = del));
    assert.ok(isErr(r) && rowOf(c.sql, "shop"), JSON.stringify(r));
  };
  await fails(false, "getaddrinfo ENOTFOUND artifacts");
  assert.ok(EU.repos.has(c.id));
  await fails(true, "Network connection lost.");
  assert.ok(!EU.repos.has(c.id));
  assert.deepEqual(await deleteRepo(c.ctx, "shop", "shop"), { deleted: "shop" });
  assert.ok(!rowOf(c.sql, "shop"));
});

await test("what a cut-off copy left in the EU is deleted before a new repo gets that name; other storage of that name isn't", async () => {
  // Cut off: the copy fails, and so does its delete
  const cut = async () => {
    const c = await euCompanyFromBefore();
    const del = EU.artifacts.delete;
    refuseReceive = true;
    (EU.artifacts as any).delete = async (name: string) => {
      if (EU.repos.has(name)) throw new Error("Network connection lost.");
      return del(name);
    };
    const r = await toEu(c.ctx).finally(() => ((refuseReceive = false), ((EU.artifacts as any).delete = del)));
    assert.ok(r && "failed" in r && EU.repos.has(c.id), JSON.stringify(r));
    // A mark that nothing else cleared: the repo went another way
    c.sql.exec("DELETE FROM repo");
    git(EU.repos.get(c.id)!.dir, ["fetch", "-q", c.old.dir, "main:main"]);
    return c;
  };
  const a = await cut();
  assert.ok(!isErr(await createRepo(a.ctx, { name: "shop", folder: "s" })));
  assert.equal(refsOf(EU.repos.get(a.id)!.dir), "", "made new");
  const b = await cut();
  const made = await importRepo(b.ctx, { name: "shop", url: "https://git.example.com/acme/shop" });
  assert.ok(!isErr(made), JSON.stringify(made));
  // Not marked (a row that was lost): taken over as before, with its commits
  b.sql.exec("DELETE FROM repo");
  assert.ok(!isErr(await createRepo(b.ctx, { name: "shop", folder: "s" })));
  assert.match(refsOf(EU.repos.get(b.id)!.dir), /refs\/heads\/main/);
  // A copy that went well leaves no mark; a company's delete takes what is marked
  const d = await euCompanyFromBefore();
  await toEu(d.ctx);
  assert.equal([...d.sql.exec("SELECT * FROM repo_stray")].length, 0);
  const e = await cut();
  await deleteAllRepos(e.sql, e.ctx.artifacts, undefined, e.companyId);
  assert.ok(!EU.repos.has(e.id));
});

await test("companyFacts: what tells a throwaway company from a real one, against the migrations' tables", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "company" (id TEXT, name TEXT, region TEXT); INSERT INTO "company" VALUES ('c1', 'Throwaway', 'eu')`);
  const tables = ["custom_domain", "domain_alias", "domain_registration", "mail_domain", "stripe_account", "stripe_shared_company", "company_member", "company_invite"];
  for (const t of tables) db.exec(`CREATE TABLE ${t} (company_id TEXT, mode TEXT)`);
  const env = { DB: { prepare: (q: string) => ({ bind: (...a: any[]) => ({ first: async () => db.prepare(q).get(...a) ?? null }) }) } } as any;
  const facts = async (id = "c1") => JSON.parse(JSON.stringify(await companyFacts(env, id)));
  for (const t of tables) db.exec(`INSERT INTO ${t} VALUES ('other', 'live')`);
  db.exec("INSERT INTO stripe_account VALUES ('c1', 'test')");
  assert.deepEqual(await facts(), { name: "Throwaway", region: "eu", domains: 0, payments: 0, people: 0 });
  for (const t of tables) db.exec(`INSERT INTO ${t} VALUES ('c1', 'live')`);
  assert.deepEqual(await facts(), { name: "Throwaway", region: "eu", domains: 4, payments: 2, people: 2 });
  assert.equal(await facts("none"), null);
  // Its tables and columns are the migrations'
  const real = new DatabaseSync(":memory:");
  const dir = join(process.env.OP_ROOT || process.cwd(), "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) real.exec(readFileSync(join(dir, f), "utf8"));
  const d1 = { DB: { prepare: (q: string) => ({ bind: (...a: any[]) => ({ first: async () => real.prepare(q).get(...a) ?? null }) }) } } as any;
  assert.equal(await companyFacts(d1, "c1"), null);
});

/** Runs `then` while the copy is being pushed into the EU (it waits for the
 *  repo's lock); both answers */
async function during<T>(c: { id: string; ctx: RepoCtx }, then: () => Promise<T>) {
  let other: Promise<T> | null = null;
  onGit = (ns, name, path, method) => {
    if (ns === "eu-ns" && name === c.id && method === "POST" && path.startsWith("git-receive-pack")) other ??= then();
  };
  const moved = await toEu(c.ctx).finally(() => (onGit = null));
  assert.ok(other, "the copy was pushed");
  return { moved, other: await (other as Promise<T>) };
}
const nowhere = (id: string) => assert.deepEqual([ART.repos.has(id), EU.repos.has(id)], [false, false]);

await test("a delete for good, a purge and the company's delete that waited for the transfer: nothing of the repo is left in either place, and its name starts empty", async () => {
  const c = await euCompanyFromBefore();
  const d = await during(c, () => deleteRepo(c.ctx, "shop", "shop"));
  assert.ok(d.moved && "moved" in d.moved && !isErr(d.other), JSON.stringify(d));
  nowhere(c.id);
  assert.deepEqual(outsideState(c.ctx), { repos: [], old: [], eu: [] });
  assert.ok(!isErr(await createRepo(c.ctx, { name: "shop", folder: "s" })));
  assert.equal(refsOf(EU.repos.get(c.id)!.dir), "");

  const p = await euCompanyFromBefore();
  const t = (await trashRepo(p.ctx, { repo: "shop" })) as any;
  const e = await during(p, async () => repoTrashHandler(p.ctx).purge(trashRow(p.sql, t.trashId)!));
  assert.ok(e.moved && "moved" in e.moved);
  nowhere(p.id);

  const all = await euCompanyFromBefore();
  await during(all, () => deleteAllRepos(all.sql, all.ctx.artifacts, undefined, all.companyId));
  nowhere(all.id);
  // Also one in the trash that couldn't be purged
  const left = await euCompanyFromBefore();
  await trashRepo(left.ctx, { repo: "shop" });
  await deleteAllRepos(left.sql, left.ctx.artifacts, undefined, left.companyId);
  nowhere(left.id);
});

await test("a commit, a push link, a repo to the trash and a restore from it that waited for the transfer go on in the EU; out of the trash during the copy: not moved then", async () => {
  const c = await euCompanyFromBefore("text");
  assert.ok(!isErr(await restoreFromRepo(c.before, { repo: "shop", commit: rowOf(c.sql, "shop").last_commit })));
  c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('n1', 'repos/shop/new.md', 'new', '2026-01-01')");
  const before = refsOf(c.old.dir);
  const w = await during(c, () => commitFolder(c.ctx, { repo: "shop", message: "Waited" }));
  assert.ok(w.moved && "moved" in w.moved && !isErr(w.other), JSON.stringify(w));
  assert.equal(refsOf(c.old.dir), before);
  assert.equal(out(EU.repos.get(c.id)!.dir, ["log", "-1", "--format=%s", "main"]), "Waited");
  const l = await euCompanyFromBefore();
  const link = await during(l, () => pushLink(l.ctx, { repo: "shop" }));
  assert.ok(!isErr(link.other) && link.other.pushUrl.includes("/git/eu-ns/"), JSON.stringify(link));
  const t = await euCompanyFromBefore();
  const trashed = await during(t, () => trashRepo(t.ctx, { repo: "shop" }));
  assert.ok(!isErr(trashed.other), JSON.stringify(trashed));
  assert.equal(outsideState(t.ctx).repos.length, 0);
  const r = await euCompanyFromBefore();
  const id = ((await trashRepo(r.ctx, { repo: "shop" })) as any).trashId;
  const back = await during(r, async () => {
    const x = await repoTrashHandler(r.ctx).restore(trashRow(r.sql, id)!);
    r.sql.exec("DELETE FROM trash WHERE id = ?", id);
    return x;
  });
  assert.ok(back.moved && "failed" in back.moved, JSON.stringify(back));
  assert.ok(ART.repos.has(r.id) && !EU.repos.has(r.id));
  assert.ok("moved" in (await toEu(r.ctx))!);
});

await test("a delete whose other storage can't be deleted now fails whole and leaves nothing waiting: no later retry can hit a new repo of that name", async () => {
  const c = await euCompanyFromBefore();
  const del = EU.artifacts.delete;
  const queued: string[] = [];
  const db = c.ctx.db!;
  c.ctx.db = { ...db, prepare: (q: string) => (/delete_retry/.test(q) && queued.push(q), db.prepare(q)) } as any;
  (EU.artifacts as any).delete = async () => {
    throw new Error("internal error");
  };
  try {
    assert.ok(isErr(await deleteRepo(c.ctx, "shop", "shop")));
    const t = (await trashRepo(c.ctx, { repo: "shop" })) as any;
    await assert.rejects(async () => repoTrashHandler(c.ctx).purge(trashRow(c.sql, t.trashId)!), /internal error/);
    assert.ok(ART.repos.has(c.id));
    assert.match(((await createRepo(c.ctx, { name: "shop" })) as any).error, /in the trash/);
  } finally {
    (EU.artifacts as any).delete = del;
  }
  assert.deepEqual(queued, []);
});

await test("a repo from before goes on in its old place until it has moved: commits, an app's live source, push links of an hour at most; they go along", async () => {
  const c = await euCompanyFromBefore("text");
  assert.ok(!isErr(await restoreFromRepo(c.ctx, { repo: "shop", commit: rowOf(c.sql, "shop").last_commit })));
  c.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('n1', 'repos/shop/new.md', 'new', '2026-01-01')");
  assert.ok(!isErr(await commitFolder(c.ctx, { repo: "shop", message: "Before the move" })));
  assert.equal(out(c.old.dir, ["log", "-1", "--format=%s", "main"]), "Before the move");
  assert.ok(!isErr(await createRepo(c.before, { name: "app", folder: "apps/app" }, "app")));
  const live = await commitSourceFiles(c.ctx, "app", new Map([["a.js", new TextEncoder().encode("1")]]), "Live");
  assert.ok("commit" in live, JSON.stringify(live));
  const link = await pushLink(c.ctx, { repo: "shop", hours: 24 });
  assert.ok(!isErr(link) && Date.parse(link.expiresAt) < Date.now() + 61 * 60_000, JSON.stringify(link));
  c.old.tokens.forEach((t) => (t.state = "expired"));
  c.sql.exec("UPDATE repo SET push_until = ?", Date.now() - 16 * 60_000);
  while ((await transferToEu(c.ctx)).left);
  for (const n of ["shop", "app"]) assert.equal(refsOf(EU.repos.get(`${c.companyId}--${n}`)!.dir), refsOf(ART.repos.get(`${c.companyId}--${n}`)!.dir), n);
});

await test("empty is what its refs say: history the row and Artifacts don't tell of goes along; a repo whose branches were all deleted, tags only, notes, tags of a tree or file, HEAD at no branch", async () => {
  const same = async (what: string, change: (c: Awaited<ReturnType<typeof euCompanyFromBefore>>) => unknown) => {
    const c = await euCompanyFromBefore();
    change(c);
    const refs = refsOf(c.old.dir);
    const r = await toEu(c.ctx);
    assert.ok(r && "moved" in r, `${what}: ${JSON.stringify(r)}`);
    const dir = EU.repos.get(c.id)!.dir;
    assert.equal(refsOf(dir), refs, what);
    assert.equal(out(dir, ["symbolic-ref", "HEAD"]), out(c.old.dir, ["symbolic-ref", "HEAD"]), what);
  };
  const drop = (dir: string, which: RegExp) => refsOf(dir).split("\n").map((l) => l.split(" ")[0]).filter((n) => which.test(n)).forEach((n) => git(dir, ["update-ref", "-d", n]));
  await same("no last commit known", (c) => c.sql.exec("UPDATE repo SET last_commit = NULL"));
  await same("nothing left", (c) => drop(c.old.dir, /./));
  await same("tags only", (c) => drop(c.old.dir, /heads/));
  await same("notes", (c) => git(c.old.dir, ["update-ref", "refs/notes/commits", "main"]));
  await same("tags of a tree and a file", (c) => {
    git(c.old.dir, ["update-ref", "refs/tags/tree", out(c.old.dir, ["rev-parse", "main^{tree}"])]);
    git(c.old.dir, ["update-ref", "refs/tags/file", out(c.old.dir, ["rev-parse", "main:README.md"])]);
  });
  await same("HEAD at no branch", (c) => git(c.old.dir, ["symbolic-ref", "HEAD", "refs/heads/none"]));
});

await test("old clone links that couldn't be stopped after the switch (cut off there, or Artifacts fails): said until when, not ready; the next transfer, a team removal, Revoke links and the company's delete stop them", async () => {
  const get = ART.artifacts.get;
  // What Artifacts' list of a transferred repo's old links does
  let list: "fails" | "not all" | null = "fails";
  const stops: Record<string, (c: Awaited<ReturnType<typeof euCompanyFromBefore>>) => Promise<unknown>> = {
    transfer: async (c) => assert.deepEqual(await transferToEu(c.ctx), { done: [], left: 0 }),
    "a team removal": (c) => revokeTeamRepoLinks(c.sql, c.ctx.artifacts),
    "Revoke links": async (c) => {
      const r = await revokeCloneLinks(c.ctx, { repo: "shop" });
      if (isErr(r)) throw new Error(r.error);
      assert.equal(r.revoked, 1);
    },
    "the company's delete": (c) => revokeAllRepoLinks(c.sql, c.ctx.artifacts)
  };
  for (const [how, stop] of Object.entries(stops)) {
    const c = await euCompanyFromBefore();
    (ART.artifacts as any).get = async (name: string) => {
      const h: any = await get(name);
      if (name !== c.id || !rowOf(c.sql, "shop").artifact_name.startsWith("eu:")) return h;
      return { ...h, listTokens: async () => (assert.ok(list !== "fails", "Artifacts is down"), { ...(await h.listTokens()), ...(list ? { total: 300 } : {}) }) };
    };
    try {
      assert.ok(!isErr(await cloneLink(c.before, { repo: "shop", expiresInDays: 30 })));
      const active = () => c.old.tokens.filter((t) => t.state === "active").length;
      const until = () => outsideState(c.ctx).old[0].links_until;
      const report = () => euReposReport({ ARTIFACTS: { list: async () => ({ repos: [{ name: c.id }], total: 1 }) }, ARTIFACTS_EU: { list: async () => ({ repos: [], total: 0 }) }, DB: { prepare: () => ({ all: async () => ({ results: [{ id: c.companyId, region: "eu" }] }) }) } } as any, async () => outsideState(c.ctx));
      list = "fails";
      const r = await toEu(c.ctx);
      assert.ok(r && "moved" in r && r.linksUntil && Math.abs(Date.parse(r.linksUntil) - Date.now() - 30 * 86400_000) < 60_000, JSON.stringify(r));
      assert.equal(active(), 1);
      const now = await report();
      assert.deepEqual([now.ready, now.old[0].linksUntil], [false, r.linksUntil]);
      // Still down: it says so (a transfer goes on, and the state says it)
      if (how === "transfer") await stop(c);
      else await assert.rejects(stop(c), /Artifacts is down/, how);
      assert.ok(until());
      // Stopped, but Artifacts lists only some: another may still work
      list = "not all";
      await stop(c);
      assert.equal(active(), 0, how);
      assert.ok(until(), how);
      list = null;
      await transferToEu(c.ctx);
      assert.equal(until(), null);
      assert.equal((await report()).ready, true);
    } finally {
      (ART.artifacts as any).get = get;
    }
  }
  // The longest link has ended by itself
  const c = await euCompanyFromBefore();
  assert.ok("moved" in (await toEu(c.ctx))!);
  c.sql.exec("UPDATE repo_old_copy SET links_off = 0, moved_at = ?", new Date(Date.now() - 29 * 86400_000).toISOString());
  assert.ok(outsideState(c.ctx).old[0].links_until);
  c.sql.exec("UPDATE repo_old_copy SET moved_at = ?", new Date(Date.now() - 30 * 86400_000).toISOString());
  assert.equal(outsideState(c.ctx).old[0].links_until, null);
});

await test("links Artifacts doesn't list all: it waits a day, or until the last one made meanwhile has ended, and nobody can skip that", async () => {
  const c = await euCompanyFromBefore();
  const get = ART.artifacts.get;
  (ART.artifacts as any).get = async (name: string) => {
    const h: any = await get(name);
    return { ...h, listTokens: async () => ({ ...(await h.listTokens()), total: 300 }) };
  };
  try {
    const waits = async (until: number) => {
      const r = await toEu(c.ctx);
      const at = r && "waits" in r && /of its 300 links aren't in .* until (\S+)$/.exec(r.why)?.[1];
      assert.ok(at && Math.abs(Date.parse(at) - until) < 60_000, `${JSON.stringify(r)}, not ${new Date(until).toISOString()}`);
    };
    const now = Date.now();
    const QUARTER = 15 * 60_000;
    const DAY = 86400_000;
    // The check starts the day, whatever the row says of a last push link
    const check = await checkToEu(c.ctx, c.id);
    assert.ok(check && "waits" in check && /300/.test(check.waits!));
    await waits(now + DAY + QUARTER);
    // Asked again: the same moment. A link made meanwhile that ends later: then
    c.sql.exec("UPDATE repo SET links_until = ? WHERE name = 'shop'", now - DAY);
    assert.ok(!isErr(await pushLink(c.ctx, { repo: "shop" })));
    c.old.tokens.forEach((t) => (t.state = "expired"));
    c.sql.exec("UPDATE repo SET push_until = NULL");
    await waits(now + 3600_000 + QUARTER);
    // The same in the trash, which knows nothing of it after a restore
    const t = (await trashRepo(c.ctx, { repo: "shop" })) as any;
    await waits(now + 3600_000 + QUARTER);
    c.sql.exec("UPDATE trash SET data = json_remove(data, '$.row.links_until')");
    await waits(now + DAY + QUARTER);
    await waits(now + DAY + QUARTER);
    assert.ok("restored" in (await repoTrashHandler(c.ctx).restore(trashRow(c.sql, t.trashId)!)));
    c.sql.exec("DELETE FROM trash");
    await waits(now + DAY + QUARTER);
    c.sql.exec("UPDATE repo SET links_until = ? WHERE name = 'shop'", now - QUARTER - 1000);
    const r = await toEu(c.ctx);
    assert.ok(r && "moved" in r, JSON.stringify(r));
  } finally {
    (ART.artifacts as any).get = get;
  }
});

await test("more than one push takes: the check says in how many it goes, or why it can't, and changes nothing; then the same comparison", async () => {
  const limits = { ...PUSH_LIMITS };
  try {
    const c = await euCompanyFromBefore();
    // A side branch with more than one push's objects, merged
    const work = join(ROOT, "merge-" + c.companyId);
    git(ROOT, ["clone", "-q", c.old.dir, work]);
    git(work, ["checkout", "-q", "-b", "side"]);
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(work, `side-${i}.txt`), `${i}\n`.repeat(20));
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", `Side ${i}`]);
    }
    git(work, ["checkout", "-q", "main"]);
    git(work, ["merge", "-q", "--no-ff", "-m", "Merged", "side"]);
    git(work, ["push", "-q", "origin", "main"]);
    // Branches with the names the parts would have, or in their way
    for (const b of ["eu-transfer-part-0", "eu-transfer-part-1/x", "eu-transfer-partx"]) git(c.old.dir, ["update-ref", `refs/heads/${b}`, "main~1"]);
    const refs = refsOf(c.old.dir);
    Object.assign(PUSH_LIMITS, { objects: 9, refs: 2 });
    const check = await checkToEu(c.ctx, c.id);
    assert.ok(check && "pushes" in check && check.pushes > 3, JSON.stringify(check));
    assert.ok(check.bytes > 0 && check.waits === null);
    assert.equal(refsOf(c.old.dir), refs);
    assert.ok(!EU.repos.has(c.id) && c.old.tokens.every((t) => t.state !== "active"));
    assert.equal(rowOf(c.sql, "shop").artifact_name, c.id);
    const r = await toEu(c.ctx);
    assert.ok(r && "moved" in r && r.pushes === check.pushes, JSON.stringify(r));
    const dir = EU.repos.get(c.id)!.dir;
    assert.equal(refsOf(dir), refs, "and no ref of the parts is left");
    assert.equal(out(dir, ["fsck", "--full", "--strict"]), "");
    // One commit that is more than a push: not moved, with the reason
    const d = await euCompanyFromBefore();
    PUSH_LIMITS.objects = 2;
    const cant = await checkToEu(d.ctx, d.id);
    assert.ok(cant && "cant" in cant && /^Commit [0-9a-f]{10} brings more than one push takes/.test(cant.cant), JSON.stringify(cant));
    const no = await toEu(d.ctx);
    assert.ok(no && "failed" in no && no.why === cant.cant);
    assert.ok(!EU.repos.has(d.id) && !/later/.test(no.why));
  } finally {
    Object.assign(PUSH_LIMITS, limits);
  }
  assert.equal(await checkToEu((await euCompanyFromBefore()).ctx, "co0--none"), null);
});

/** Every step in a call of its own */
const oneStepACall = async (fn: () => Promise<void>) => {
  const [call, whole, push] = [{ ...CALL_LIMITS }, { ...WHOLE_LIMITS }, { ...PUSH_LIMITS }];
  Object.assign(CALL_LIMITS, { bytes: 1 });
  try {
    await fn();
  } finally {
    onGit = null;
    Object.assign(CALL_LIMITS, call);
    Object.assign(WHOLE_LIMITS, whole);
    Object.assign(PUSH_LIMITS, push);
  }
};
const progressOf = (sql: any) => ([...sql.exec("SELECT data FROM repo_transfer")] as any[]).map((r) => JSON.parse(r.data));
/** Calls until it says something else than "goes on"; at each: what it said */
const until = async (ctx: RepoCtx, stop: (far: string) => boolean = () => false) => {
  const said: string[] = [];
  for (;;) {
    const r = await toEu(ctx);
    if (!r || !("goesOn" in r)) return { r, said };
    said.push(r.far);
    assert.ok(said.length < 200, "it goes on and on: " + said.slice(-3));
    if (stop(r.far)) return { r, said };
  }
};

await test("a repo that is too much for one call: each reads or counts one pack, notes how far it is and the next goes on; the same comparison, and the repo works between them", async () => {
  await oneStepACall(async () => {
    PUSH_LIMITS.objects = 7;
    const c = await euCompanyFromBefore();
    const refs = refsOf(c.old.dir);
    const row = JSON.stringify(rowOf(c.sql, "shop"));
    // The check goes on over calls too, and changes nothing
    let check = await checkToEu(c.ctx, c.id);
    let calls = 1;
    for (; check && "goesOn" in check; calls++) check = await checkToEu(c.ctx, c.id);
    assert.ok(check && "pushes" in check && check.pushes > 2 && calls > check.pushes, `${calls} ${JSON.stringify(check)}`);
    assert.ok(!EU.repos.has(c.id) && JSON.stringify(rowOf(c.sql, "shop")) === row);
    c.sql.exec("DELETE FROM repo_transfer");
    // Packs asked for per call: one, but for the call that sends them
    let packs = 0;
    onGit = (_ns, name, path, method) => void (name === c.id && method === "POST" && path.startsWith("git-upload-pack") && packs++);
    const most: Record<string, number> = {};
    for (let n = 0; ; n++) {
      assert.ok(n < 200);
      packs = 0;
      const r = await toEu(c.ctx);
      assert.ok(r && !("failed" in r) && !("waits" in r), JSON.stringify(r));
      if ("moved" in r) {
        assert.ok(packs <= 3, `the last call read ${packs}: one, and the start of both wholes`);
        assert.equal(r.pushes, check.pushes);
        assert.equal(r.objects, check.objects);
        break;
      }
      const kind = r.far.replace(/ ?\d+/g, "");
      most[kind] = Math.max(most[kind] ?? 0, packs);
      assert.equal(JSON.stringify(rowOf(c.sql, "shop")), row, "between calls nothing changed");
      assert.ok(c.old.tokens.every((t) => t.state !== "active") && (EU.repos.get(c.id)?.tokens ?? []).every((t) => t.state !== "active"));
      assert.ok(!isErr(await repoHistory(c.ctx, { repo: "shop" })));
    }
    for (const [kind, n] of Object.entries(most)) if (kind.startsWith("read")) assert.ok(n <= 1, `${kind}: ${n}`);
    const dir = EU.repos.get(c.id)!.dir;
    assert.equal(refsOf(dir), refs);
    assert.equal(out(dir, ["fsck", "--full", "--strict"]), "");
    assert.deepEqual(progressOf(c.sql), []);
    // Deleting the old copy reads the EU one whole, over calls too
    const day8 = Date.now() + 8 * 86400_000;
    let d = await deleteOldCopies(c.ctx, [c.id], day8);
    for (let n = 0; d.kept.length; n++, d = await deleteOldCopies(c.ctx, [c.id], day8)) assert.ok(n < 200 && ART.repos.has(c.id) && /goes on where it stopped/.test(d.kept[0].why), JSON.stringify(d));
    assert.ok(!ART.repos.has(c.id) && EU.repos.has(c.id));
    assert.deepEqual(progressOf(c.sql), []);
  });
});

await test("between two calls: a change to the repo starts it again and goes along; a call that was cut off is done again, with nothing of its half copy", async () => {
  await oneStepACall(async () => {
    PUSH_LIMITS.objects = 7;
    for (const [when, at] of [["read in part", /^read 1 of/], ["copied", /^copied; compared 1 of/]] as const) {
      const c = await euCompanyFromBefore();
      const first = await until(c.ctx, (far) => at.test(far));
      assert.ok(first.r && "goesOn" in first.r, `${when}: ${first.said}`);
      git(c.old.dir, ["update-ref", "refs/heads/later", "main~1"]);
      const { r, said } = await until(c.ctx);
      assert.ok(r && "moved" in r && !at.test(said[0]), `${when}: ${JSON.stringify(r)} ${said}`);
      assert.equal(refsOf(EU.repos.get(c.id)!.dir), refsOf(c.old.dir), when);
      assert.match(refsOf(EU.repos.get(c.id)!.dir), /refs\/heads\/later/);
    }
    // Cut off while it sent: the copy is noted and has a part, nothing more was written
    const c = await euCompanyFromBefore();
    await until(c.ctx, (far) => far === "read" || /^copied/.test(far));
    const [p] = progressOf(c.sql);
    await until(c.ctx, (far) => /^copied/.test(far));
    const half = EU.repos.get(c.id)!.dir;
    git(half, ["update-ref", "refs/heads/eu-transfer-part-0", "main"]);
    git(half, ["update-ref", "-d", "refs/heads/feature"]);
    c.sql.exec("UPDATE repo_transfer SET data = ?", JSON.stringify({ ...p, remote: null, same: 0 }));
    // (Artifacts still has the name for a moment after the delete)
    const create = EU.artifacts.create;
    let busy = 2;
    (EU.artifacts as any).create = async (...x: Parameters<typeof create>) => {
      if (busy-- > 0) throw Object.assign(new Error("ALREADY_EXISTS: repo already exists"), { code: "ALREADY_EXISTS" });
      return create(...x);
    };
    const { r } = await until(c.ctx).finally(() => ((EU.artifacts as any).create = create));
    assert.ok(r && "moved" in r && busy < 0, JSON.stringify(r));
    assert.equal(refsOf(EU.repos.get(c.id)!.dir), refsOf(c.old.dir));
    // The copy went away or lost something between calls: not moved, nothing left, and again from the start
    const breaks: [string, (id: string) => unknown][] = [
      ["gone", (id) => EU.repos.delete(id)],
      ["a branch lost", (id) => git(EU.repos.get(id)!.dir, ["update-ref", "-d", "refs/heads/feature"])],
      ["another default branch", (id) => git(EU.repos.get(id)!.dir, ["symbolic-ref", "HEAD", "refs/heads/feature"])]
    ];
    for (const [what, change] of breaks) {
      const d = await euCompanyFromBefore();
      const row = JSON.stringify(rowOf(d.sql, "shop"));
      await until(d.ctx, (far) => /^copied; compared 1/.test(far));
      change(d.id);
      const no = await until(d.ctx);
      assert.ok(no.r && "failed" in no.r && !no.said.length, `${what}: ${JSON.stringify(no)}`);
      assert.equal(JSON.stringify(rowOf(d.sql, "shop")), row, what);
      assert.ok(!EU.repos.has(d.id) && progressOf(d.sql).every((p) => !p.remote && !p.was.length), what);
      if (what === "gone") rmSync(join(ROOT, `art-eu-ns-${d.id}`), { recursive: true, force: true });
      const yes = await until(d.ctx);
      assert.ok(yes.r && "moved" in yes.r, `${what}: ${JSON.stringify(yes.r)}`);
    }
    // Deleted for good between two calls: nothing of it is left
    const e = await euCompanyFromBefore();
    await until(e.ctx, (far) => /^copied/.test(far));
    assert.ok(EU.repos.has(e.id));
    assert.ok(!isErr(await deleteRepo(e.ctx, "shop", "shop")));
    assert.ok(!EU.repos.has(e.id) && !ART.repos.has(e.id));
    // The company's delete too, and what it noted
    const f = await euCompanyFromBefore();
    await until(f.ctx, (far) => /^copied/.test(far));
    await deleteAllRepos(f.sql, f.ctx.artifacts, undefined, f.companyId);
    assert.ok(!EU.repos.has(f.id) && !ART.repos.has(f.id));
    assert.equal([...f.sql.exec("SELECT 1 FROM sqlite_master WHERE name IN ('repo_transfer', 'repo_stray', 'repo_old_copy')")].length, 0);
  });
});

await test("an object the server leaves out of the packs asked with `have`, so out of both sides: seen in the number of the whole, not moved; the old copy isn't deleted on such an answer either", async () => {
  await oneStepACall(async () => {
    PUSH_LIMITS.objects = 7;
    const real = globalThis.fetch;
    let hidden = "";
    /** Git's answer made by hand: without `hidden` when asked with `have`, and with what isn't there left out */
    const leavesOut = (async (input: any, init: any) => {
      const m = String(input?.url ?? input).match(/git\/(eu-)?ns\/([^/]+)\.git\/git-upload-pack$/);
      if (!m) return real(input, init);
      const body = Buffer.from(await new Response(init.body).arrayBuffer()).toString();
      const ids = (word: string) => [...body.matchAll(new RegExp(`${word} ([0-9a-f]{40})`, "g"))].map((x) => x[1]);
      const have = ids("have");
      const dir = (m[1] ? EU : ART).repos.get(m[2])!.dir;
      const list = out(dir, ["rev-list", "--objects", "--no-object-names", "--missing=allow-any", ...ids("want"), "--not", ...have]).split("\n").filter((h) => h && !(have.length && h === hidden));
      const there = list.filter((h) => spawnSync("git", ["cat-file", "-e", h], { cwd: dir, env: GIT_ENV }).status === 0);
      const pack = git(dir, ["pack-objects", "--stdout", "-q"], Buffer.from(there.join("\n") + "\n"));
      const pkt = (b: Buffer) => Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);
      const parts = [pkt(Buffer.from("NAK\n"))];
      for (let i = 0; i < pack.length; i += 60_000) parts.push(pkt(Buffer.concat([Buffer.from([1]), pack.subarray(i, i + 60_000)])));
      return new Response(Buffer.concat([...parts, Buffer.from("0000")]), { headers: { "Content-Type": "application/x-git-upload-pack-result" } });
    }) as typeof fetch;
    /** The copy without that object, as if it never came */
    const lose = (dir: string) => {
      const keep = out(dir, ["rev-list", "--all", "--objects", "--no-object-names"]).split("\n").filter((h) => h !== hidden);
      const pack = git(dir, ["pack-objects", "--stdout", "-q"], Buffer.from(keep.join("\n") + "\n"));
      rmSync(join(dir, "objects"), { recursive: true, force: true });
      mkdirSync(join(dir, "objects/pack"), { recursive: true });
      git(dir, ["unpack-objects", "-q"], pack);
    };
    const c = await euCompanyFromBefore();
    const row = JSON.stringify(rowOf(c.sql, "shop"));
    hidden = out(c.old.dir, ["rev-parse", "feature:feature-2.txt"]);
    try {
      // Sent whole by the real server, so what it takes isn't in doubt
      await until(c.ctx, (far) => /^copied; compared 0/.test(far));
      lose(EU.repos.get(c.id)!.dir);
      const p = progressOf(c.sql)[0];
      c.sql.exec("DELETE FROM repo_transfer");
      globalThis.fetch = leavesOut;
      const check = async () => {
        let k = await checkToEu(c.ctx, c.id);
        while (k && "goesOn" in k) k = await checkToEu(c.ctx, c.id);
        return k;
      };
      assert.ok("repo" in (await check())!);
      const q = progressOf(c.sql)[0];
      c.sql.exec("UPDATE repo_transfer SET data = ?", JSON.stringify({ ...q, remote: p.remote }));
      const { r, said } = await until(c.ctx);
      assert.ok(said.length, "its packs are the same on both sides");
      assert.ok(r && "failed" in r && /doesn't match the original: \d+ objects in all, not \d+/.test(r.why), JSON.stringify(r));
      assert.equal(JSON.stringify(rowOf(c.sql, "shop")), row);
      assert.ok(!EU.repos.has(c.id) && ART.repos.has(c.id));
      // With a server that answers right it moves; then the old copy stays while an answer leaves something out
      globalThis.fetch = real;
      const ok = await until(c.ctx);
      assert.ok(ok.r && "moved" in ok.r, JSON.stringify(ok.r));
      globalThis.fetch = leavesOut;
      let d = await deleteOldCopies(c.ctx, [c.id], Date.now() + 8 * 86400_000);
      for (let n = 0; n < 100 && /goes on/.test(d.kept[0]?.why ?? ""); n++) d = await deleteOldCopies(c.ctx, [c.id], Date.now() + 8 * 86400_000);
      assert.ok(d.kept.length === 1 && /not all of the EU one could be read/.test(d.kept[0].why) && ART.repos.has(c.id), JSON.stringify(d));
    } finally {
      globalThis.fetch = real;
    }
  });
});

await test("a repo larger than a transfer takes: refused with the reason before anything is copied, and it works on where it is: read, cloned, pushed", async () => {
  await oneStepACall(async () => {
    PUSH_LIMITS.objects = 7;
    for (const limit of [{ packBytes: 600 }, { objects: 8 }]) {
      const c = await euCompanyFromBefore();
      const row = JSON.stringify(rowOf(c.sql, "shop"));
      const refs = refsOf(c.old.dir);
      Object.assign(WHOLE_LIMITS, { packBytes: 200 * 1024 * 1024, objects: 1_000_000 }, limit);
      let check = await checkToEu(c.ctx, c.id);
      while (check && "goesOn" in check) check = await checkToEu(c.ctx, c.id);
      assert.ok(check && "cant" in check && /^It is over .* more than a transfer to the EU takes\. It stays where it is and works as before\.$/.test(check.cant), JSON.stringify(check));
      onGit = (ns) => assert.notEqual(ns, "eu-ns", "nothing goes to the EU");
      const { r } = await until(c.ctx);
      onGit = null;
      assert.ok(r && "failed" in r && r.why === check.cant, JSON.stringify(r));
      assert.ok(!EU.repos.has(c.id) && c.old.tokens.every((t) => t.state !== "active"));
      assert.equal(JSON.stringify(rowOf(c.sql, "shop")), row);
      assert.equal(refsOf(c.old.dir), refs);
      // Asked again: the same answer without reading it again
      let packs = 0;
      onGit = (_ns, _name, path, method) => void (method === "POST" && path.startsWith("git-upload-pack") && packs++);
      const again = (await until(c.ctx)).r;
      onGit = null;
      assert.deepEqual([again, packs], [r, 0]);
      assert.equal(outsideState(c.ctx).repos.length, 1);
      assert.ok(!isErr(await repoHistory(c.ctx, { repo: "shop" })));
      assert.ok(!isErr(await cloneLink(c.ctx, { repo: "shop" } as any)));
      assert.ok(!isErr(await pushLink(c.ctx, { repo: "shop" })));
      const work = join(ROOT, "large-" + c.companyId);
      git(ROOT, ["clone", "-q", c.old.dir, work]);
      writeFileSync(join(work, "after.txt"), "x");
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", "Goes on"]);
      git(work, ["push", "-q", "origin", "HEAD:main"]);
      assert.match(JSON.stringify(await repoHistory(c.ctx, { repo: "shop" })), /Goes on/);
      assert.notEqual(refsOf(c.old.dir), refs, "the push is in the old storage");
    }
  });
});

await test("a repo that fails each time doesn't keep the company's others from going, also when each call can do only one step", async () => {
  await oneStepACall(async () => {
    PUSH_LIMITS.objects = 7;
    const c = await euCompanyFromBefore();
    assert.ok(!isErr(await importRepo(c.before, { name: "zoo", url: "https://git.example.com/acme/shop" })));
    onGit = (ns, name, path) => ns === "eu-ns" && name === c.id && path.startsWith("git-receive-pack") && (refuseReceive = true);
    const done: string[] = [];
    for (let n = 0; ; n++) {
      assert.ok(n < 200, "it never ends: " + done.slice(-3));
      const r = await transferToEu(c.ctx).finally(() => (refuseReceive = false));
      done.push(...r.done.map((d) => ("moved" in d ? `moved ${d.moved}` : "failed" in d ? `failed ${d.failed}` : "")));
      if (!r.done.some((d) => "moved" in d || "goesOn" in d)) break;
    }
    assert.ok(done.includes("moved zoo") && done.includes("failed shop") && !done.includes("moved shop"), done.join());
    assert.equal(rowOf(c.sql, "shop").artifact_name, c.id);
    onGit = null;
    const { r } = await until(c.ctx);
    assert.ok(r && "moved" in r && r.moved === "shop", JSON.stringify(r));

    // Two that fail each time, and a good one: it moves, and opadmin.sh's stop at a second failure comes after it
    const d = await euCompanyFromBefore();
    for (const name of ["ant", "zoo"]) assert.ok(!isErr(await importRepo(d.before, { name, url: "https://git.example.com/acme/shop" })));
    onGit = (ns, name, path) => ns === "eu-ns" && name !== `${d.companyId}--zoo` && path.startsWith("git-receive-pack") && (refuseReceive = true);
    const seen: string[] = [];
    let calls = 0;
    for (let twice = false; !twice; calls++) {
      assert.ok(calls < 100, "it never ends: " + seen);
      const t = await transferToEu(d.ctx).finally(() => (refuseReceive = false));
      for (const x of t.done) {
        const what = "moved" in x ? `moved ${x.moved}` : "failed" in x ? `failed ${x.failed}` : "";
        twice ||= what.startsWith("failed") && seen.includes(what);
        if (what) seen.push(what);
      }
    }
    assert.ok(seen.includes("moved zoo") && seen.includes("failed ant") && seen.includes("failed shop"), seen.join());
    assert.ok(seen.indexOf("moved zoo") < seen.length - 1);
  });
});

await test("countPack: the objects that are really in a pack (stored, fixed and dynamic codes, deltas), however it is cut in pieces; more, fewer, cut off or changed: an error", async () => {
  const dir = join(ROOT, "count");
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  let seed = 7;
  const noise = (n: number) => Buffer.from(Array.from({ length: n }, () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16 & 255));
  writeFileSync(join(dir, "noise.bin"), noise(150_000));
  writeFileSync(join(dir, "zero.bin"), Buffer.alloc(400_000));
  writeFileSync(join(dir, "empty"), "");
  for (let i = 0; i < 12; i++) {
    writeFileSync(join(dir, "text.txt"), Array.from({ length: 900 }, (_, k) => `line ${k} ${k % 12 === i ? "changed" : k * 7919}\n`).join(""));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", `c${i}`]);
  }
  const ids = git(dir, ["rev-list", "--all", "--objects", "--no-object-names"]);
  const n = ids.toString().trim().split("\n").length;
  const stream = (b: Uint8Array, piece = b.length) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < b.length; i += piece) c.enqueue(b.subarray(i, i + piece));
        c.close();
      }
    });
  let pack = new Uint8Array(0);
  for (const args of [[], ["--delta-base-offset"], ["--compression=0"], ["--compression=9", "--window=0"]]) {
    pack = new Uint8Array(git(dir, ["pack-objects", "--stdout", "-q", "--no-reuse-object", ...args], ids));
    for (const piece of [pack.length, 65_515, 1000, 7]) assert.deepEqual(await countPack(stream(pack, piece)), { objects: n, bytes: pack.length }, `${args} ${piece}`);
  }
  for (const at of [0, 11, 40, pack.length - 21, pack.length - 1]) await assert.rejects(countPack(stream(pack.subarray(0, at))), /cut off/, String(at));
  const says = (k: number) => {
    const b = pack.slice();
    new DataView(b.buffer).setUint32(8, k);
    return stream(b);
  };
  await assert.rejects(countPack(says(n - 1)), /more in it than it says/);
  await assert.rejects(countPack(says(n + 1)));
  const wrong = pack.slice();
  wrong[pack.length - 3] ^= 1;
  await assert.rejects(countPack(stream(wrong)), /checksum/);
});

globalThis.fetch = realFetch;
if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
