// Verified source (app-source.ts, research/verified-source.md):
// node scripts/check.mjs verified-source. CompanyApps on Node's SQLite
// (app-fakes.ts), Artifacts on real bare git repositories (pushes through
// `git receive-pack --stateless-rpc`), the edge's AppEdge with the DO's door,
// the page's routes with a fake company object. Covered: "source" in
// openpolsia.json (parsed strictly); deployApp refuses a folder with what
// looks like a secret, and the publish step refuses it again; each live
// version is one commit "live: version <id>" of the version's own files in
// the app's own repo, made public; the statement's contents and its
// Ed25519 signature checked with the key from /.well-known/firmkit-attest
// (and a changed payload fails); no ATTEST_KEY: nothing signed, nothing
// committed, said clearly; Firmkit-Source on live answers only with the
// setting (never one the app sends itself); the page and its JSON; the
// repo private again when a live version is without the setting, public
// again after a rollback to one with it; commitFolder, repoPushLink and
// restoreFiles leave the source repo alone; the repo of all documents and
// the files repo are never made public.
import { fakeCompany, fakeLoader, edgeControlOf } from "./app-fakes";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { adjustHeaders, sourceHeaders, type AppTarget } from "../src/capabilities/hosting/app-serve";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { commitFolder, pushLink, restoreFromRepo, setSourcePublic, sourceRepo, listRepos, FILES_REPO, type RepoCtx } from "../src/capabilities/git/repos";
import { NO_KEY, NOT_COVERED, NOT_COVERED_TEXT, secretLookalikes, sourceView, statementOf, verifyEnvelope, type SourceEnvelope, type SourceStatement } from "../src/capabilities/hosting/app-source";
import { handleSourceSite } from "../src/platform/pages/source-page";
import { DEFAULT_BRAND } from "../src/platform/brand";

const ROOT_DIR = process.env.OP_ROOT || process.cwd();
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

// ---------- Git and Artifacts (bare repositories) ----------

const ROOT = mkdtempSync(join(tmpdir(), "verified-source-"));
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_PROTOCOL: "" };
function git(cwd: string, args: string[], input?: Uint8Array): Buffer {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr).slice(0, 400)}`);
  return r.stdout;
}
const repos = new Map<string, { dir: string; tokens: { id: string; plaintext: string; scope: string; state: string }[] }>();
let tok = 0;
const remoteOf = (name: string) => `https://art.example.net/git/ns/${name}.git`;
const mint = (name: string, scope: string, ttl: number) => {
  const t = { id: "tok" + ++tok, plaintext: `art_v1_secret${tok}?expires=${Math.floor(Date.now() / 1000) + ttl}`, scope, state: "active", expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  repos.get(name)!.tokens.push(t);
  return t;
};
const ARTIFACTS = {
  create: async (name: string, opts: { setDefaultBranch?: string } = {}) => {
    if (repos.has(name)) throw Object.assign(new Error("exists"), { code: "ALREADY_EXISTS" });
    const dir = join(ROOT, "art-" + name);
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "--bare", "-b", opts.setDefaultBranch || "main"]);
    repos.set(name, { dir, tokens: [] });
    return { id: name, name, remote: remoteOf(name), token: mint(name, "write", 86400).plaintext, defaultBranch: "main" };
  },
  get: async (name: string) => {
    const r = repos.get(name);
    if (!r) throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
    return {
      info: async () => ({ remote: remoteOf(name) }),
      createToken: async (scope = "write", ttl = 86400) => mint(name, scope, ttl),
      revokeToken: async (idOrToken: string) => {
        const t = r.tokens.find((x) => x.id === idOrToken || x.plaintext === idOrToken);
        if (!t || t.state !== "active") return false;
        t.state = "revoked";
        return true;
      },
      listTokens: async () => ({ tokens: r.tokens.map(({ plaintext, ...t }) => t), total: r.tokens.length }),
      log: async () => [],
      [Symbol.dispose]() {}
    };
  },
  delete: async () => true
} as unknown as Artifacts;
async function serveGit(dir: string, url: URL, init?: RequestInit): Promise<Response> {
  const service = url.searchParams.get("service") || (url.pathname.endsWith("/git-receive-pack") ? "git-receive-pack" : "git-upload-pack");
  const cmd = service.slice(4);
  if (url.pathname.endsWith("/info/refs")) {
    const adv = git(dir, [cmd, "--stateless-rpc", "--advertise-refs", "."]);
    const head = `# service=${service}\n`;
    return new Response(Buffer.concat([Buffer.from((head.length + 4).toString(16).padStart(4, "0") + head + "0000"), adv]), { headers: { "Content-Type": `application/x-${service}-advertisement` } });
  }
  const body = new Uint8Array(await new Response(init?.body as any).arrayBuffer());
  const r = spawnSync("git", [cmd, "--stateless-rpc", "."], { cwd: dir, env: GIT_ENV, input: body, maxBuffer: 64 * 1024 * 1024 });
  return new Response(r.stdout, { headers: { "Content-Type": `application/x-${service}-result` } });
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname !== "art.example.net") return new Response("no network in this test", { status: 599 });
  const name = url.pathname.match(/^\/git\/ns\/([^/]+)\.git\//)?.[1] || "";
  const repo = repos.get(name);
  if (!repo) return new Response("not found", { status: 404 });
  const auth = req.headers.get("authorization") || "";
  const secret = auth.startsWith("Bearer ") ? auth.slice(7).split("?")[0] : Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":")[1];
  if (!repo.tokens.some((t) => t.state === "active" && t.plaintext.split("?")[0] === secret)) return new Response("unauthorized", { status: 401 });
  return serveGit(repo.dir, url, init);
}) as typeof fetch;
const out = (dir: string, args: string[]) => git(dir, args).toString().trim();

// ---------- The platform's key, a company ----------

const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const ATTEST_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
const SLUG = "acme";
let companies = 0;
function company(o: { key?: boolean; paid?: boolean } = {}) {
  const companyId = `vs${++companies}`;
  // eslint-disable-next-line prefer-const
  let co: ReturnType<typeof fakeCompany>;
  const ctx = (): RepoCtx => ({ sql: co.sql, artifacts: ARTIFACTS, companyId, companySlug: SLUG, authSecret: "test-secret" });
  co = fakeCompany({ companyId, paid: o.paid, repoCtx: async () => ctx() });
  co.sql.exec(REPO_TABLE_SQL);
  co.sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
  if (o.key !== false) co.workerEnv.ATTEST_KEY = ATTEST_KEY;
  const deploy = async (name: string, files: Record<string, string>, goLive = true) => {
    for (const [p, content] of Object.entries(files)) co.write(`apps/${name}/${p}`, content);
    const res = await co.apps.deploy({ name, goLive }, SLUG);
    return { ...res, ...(goLive && res.live ? await co.apps.sourceSettled(name) : {}) } as Record<string, any>;
  };
  const rows = (q: string, ...a: unknown[]) => [...co.sql.exec(q, ...a)] as any[];
  const repoRow = (app: string) => rows("SELECT * FROM repo WHERE source_app = ?", app)[0];
  const gitDir = (app: string) => repos.get(`${companyId}--${repoRow(app).name}`)!.dir;
  const live = (app: string) => rows("SELECT production_version FROM app WHERE name = ?", app)[0]?.production_version as string;
  // The company's object as the page reaches it (CompanyDO.sourceView)
  const env: any = { ATTEST_KEY: co.workerEnv.ATTEST_KEY, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ sourceView: async (app: string) => JSON.parse(JSON.stringify(sourceView(co.sql, app))) }) } };
  return { co, ctx, companyId, deploy, rows, repoRow, gitDir, live, env };
}
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const SITE = DEFAULT_BRAND.siteDomain;
const host = (app: string) => `${app}--${SLUG}.${DEFAULT_BRAND.appsDomain}`;
const resolver = (c: { companyId: string }) => async (h: string): Promise<AppTarget | null> => {
  const m = h.match(/^([a-z0-9-]+?)(--preview-[a-z0-9]+)?--acme\.openpolsia\.app$/);
  return m ? { companyId: c.companyId, slug: SLUG, app: m[1], env: m[2] ? "preview" : "production", via: "app-host" } : null;
};
const sitePage = (c: { env: any; companyId: string }, path: string, init?: RequestInit) => {
  const url = new URL(`https://${SITE}${path}`);
  return handleSourceSite(new Request(url, init), c.env, url, resolver(c));
};
const publicKey = async (c: { env: any; companyId: string }) => {
  const res = (await sitePage(c, "/.well-known/firmkit-attest"))!;
  assert.equal(res.status, 200);
  return ((await res.json()) as { keys: { kid: string; kty: string; crv: string; x: string }[] }).keys[0];
};

const SITE_FILES = {
  "index.html": "<!doctype html><title>Shop</title><h1>Shop</h1>",
  "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64"),
  "openpolsia.json": JSON.stringify({ source: "public" })
};

// ---------- The setting ----------

await test('"source" in openpolsia.json: "public" or "private", nothing else', () => {
  assert.equal((parseAppSettings(JSON.stringify({ source: "public" })) as any).source, "public");
  assert.equal((parseAppSettings(JSON.stringify({ source: "private" })) as any).source, undefined);
  assert.equal((parseAppSettings(JSON.stringify({})) as any).source, undefined);
  for (const bad of [true, "Public", "yes", 1, { on: true }]) assert.match(String((parseAppSettings(JSON.stringify({ source: bad })) as any).error), /"source" in openpolsia\.json is "public"/);
  assert.match(String((parseAppSettings(JSON.stringify({ source: 1 }), "firmkit.json") as any).error), /firmkit\.json/);
});

await test("secrets: env and key files and keys with a shape of their own; examples, images and built packages pass", () => {
  const f = (path: string, content = "x") => ({ path, content });
  assert.deepEqual(secretLookalikes([f(".env"), f("config/.env.local"), f(".dev.vars"), f("certs/server.pem"), f("id_rsa"), f(".npmrc")]).length, 6);
  assert.deepEqual(secretLookalikes([f(".env.example"), f(".env.sample"), f(".dev.vars.example"), f("index.js", "const pk = 'pk_live_1234567890abcdef'; const maps = 'AIzaSyD-0123456789abcdefghijklmnopqrstu';")]), []);
  const leaks = secretLookalikes([
    f("a.js", "const k = 'sk_live_" + "51HxQabcdefghijklmnopqrstu';"),
    f("b.js", "-----BEGIN PRIVATE KEY-----\nMIIE"),
    f("c.js", "AKIA" + "ABCDEFGHIJKLMNOP"),
    f("d.js", "ghp_" + "a".repeat(36)),
    f("e.js", "sk-ant-" + "b".repeat(30))
  ]);
  assert.deepEqual(leaks.map((l) => l.split(" ")[0]), ["a.js", "b.js", "c.js", "d.js", "e.js"]);
  assert.match(leaks[0], /Stripe secret key/);
  assert.deepEqual(secretLookalikes([f("__openpolsia/npm/x.js", "sk_live_" + "x".repeat(30)), f("photo.png", "sk_live_" + "x".repeat(30))]), []);
});

await test('deployApp with "source": "public" refuses a folder with what looks like a secret (and says how); without it, deploys as before', async () => {
  const c = company();
  const env = await c.deploy("leaky", { ...SITE_FILES, ".env": "STRIPE_KEY=whatever" }, false);
  assert.match(String(env.error), /apps\/leaky\/openpolsia\.json says "source": "public".*\.env \(an env file\).*uploadSecretLink/);
  c.co.sql.exec("DELETE FROM document WHERE title = 'apps/leaky/.env'");
  const key = await c.deploy("leaky", { "index.html": "<script>const k = 'sk_live_" + "51HxQabcdefghijklmnopqrstu'</script>" }, false);
  assert.match(String(key.error), /index\.html \(a Stripe secret key\)/);
  assert.equal(c.rows("SELECT * FROM app WHERE name = 'leaky'").length, 0, "nothing deployed");
  const plain = await c.deploy("plain", { "index.html": "<h1>hi</h1>", ".env": "X=1" }, false);
  assert.equal(plain.error, undefined, "without the setting the folder deploys as before");
});

// ---------- One commit per live version, and the statement ----------

const A = company();
let first: Record<string, any> = {};
await test("promote: the version's files in the app's own repo, one commit \"live: version <id>\", public; the answer says where", async () => {
  first = await A.deploy("shop", SITE_FILES);
  assert.equal(first.error, undefined, String(first.error));
  assert.match(String(first.source?.page), new RegExp(`^https://${SITE.replace(/\./g, "\\.")}/source/${host("shop")}$`));
  const row = A.repoRow("shop");
  assert.equal(row.name, "shop");
  assert.equal(row.folder, "apps/shop");
  assert.equal(row.public, 1, "made public");
  const dir = A.gitDir("shop");
  assert.equal(out(dir, ["log", "--format=%s", "main"]), `live: version ${A.live("shop")}`);
  assert.deepEqual(out(dir, ["ls-tree", "-r", "--name-only", "main"]).split("\n"), ["index.html", "logo.png", "openpolsia.json"]);
  assert.deepEqual([...git(dir, ["show", "main:logo.png"])], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3], "an image as its bytes");
  assert.equal(first.source.commit, out(dir, ["rev-parse", "main"]));
  // Each live version is a commit, also the same files again
  await A.deploy("shop", { "index.html": "<!doctype html><title>Shop</title><h1>Shop 2</h1>" });
  assert.deepEqual(out(dir, ["log", "--format=%s", "main"]).split("\n").length, 2);
  assert.equal(out(dir, ["log", "-1", "--format=%s", "main"]), `live: version ${A.live("shop")}`);
});

await test("the statement: what it says, signed with Ed25519, checked with the public key from /.well-known/firmkit-attest; a changed payload fails", async () => {
  const row = A.rows("SELECT * FROM app_source WHERE version_id = ?", A.live("shop"))[0];
  assert.equal(row.status, "signed");
  const envelope = JSON.parse(row.envelope) as SourceEnvelope;
  const key = await publicKey(A);
  assert.equal(envelope.keyId, key.kid);
  assert.match(key.kid, /^fk-[0-9a-f]{16}$/);
  assert.equal(envelope.key, `https://${SITE}/.well-known/firmkit-attest`);
  const st = (await verifyEnvelope(key, envelope)) as SourceStatement;
  assert.ok(st, "the signature verifies");
  const v = A.rows("SELECT * FROM app_version WHERE id = ?", A.live("shop"))[0];
  assert.equal(st.version, v.id);
  assert.equal(st.preview, v.source_version);
  assert.equal(st.company, SLUG);
  assert.equal(st.app, "shop");
  assert.equal(st.signer, SITE);
  assert.deepEqual(st.host, [host("shop")]);
  assert.equal(st.liveSince, v.created_at);
  assert.equal(st.repo.commit, out(A.gitDir("shop"), ["rev-parse", "main"]));
  assert.equal(st.repo.url, `https://${SITE}/repo/${SLUG}/shop`);
  assert.equal(st.repo.clone, `https://${SITE}/repo/${SLUG}/shop.git`);
  assert.equal(st.notCovered, NOT_COVERED);
  assert.equal(NOT_COVERED, "secrets, data, the outside services it calls");
  assert.equal(st.outsideRequests, false, "a static app calls nothing");
  assert.match(st.runtime, /^r\d+$/);
  // Every file's sha256 is git's file's
  const dir = A.gitDir("shop");
  for (const f of st.files) {
    assert.equal(f.git, true);
    assert.equal(f.sha256, sha(git(dir, ["show", `${st.repo.commit}:${f.path}`])), f.path);
  }
  // Changed: not verified
  const forged = JSON.parse(Buffer.from(envelope.payload, "base64").toString());
  forged.files[0].sha256 = "0".repeat(64);
  assert.equal(await verifyEnvelope(key, { ...envelope, payload: Buffer.from(JSON.stringify(forged)).toString("base64") }), null);
  const other = (await crypto.subtle.exportKey("jwk", ((await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair).publicKey)) as any;
  assert.equal(await verifyEnvelope(other, envelope), null, "another key doesn't verify it");
});

await test("a worker with TypeScript: the built modules are listed with their hash but not in git; a paid worker may call out", async () => {
  const r = await A.deploy("api", {
    "index.ts": 'import { hi } from "./lib";\nexport default { async fetch(): Promise<Response> { return new Response(hi()); } };\n',
    "lib.ts": 'export const hi = (): string => "hi";\n',
    "openpolsia.json": JSON.stringify({ source: "public" })
  });
  assert.equal(r.error, undefined, String(r.error));
  const st = statementOf(JSON.parse(A.rows("SELECT envelope FROM app_source WHERE version_id = ?", A.live("api"))[0].envelope))!;
  const built = st.files.filter((f) => !f.git);
  assert.ok(built.length && built.every((f) => f.path.startsWith("__openpolsia/")), "built modules listed, not in git");
  const tree = out(A.gitDir("api"), ["ls-tree", "-r", "--name-only", "main"]).split("\n");
  assert.deepEqual(tree, ["index.ts", "lib.ts", "openpolsia.json"]);
  const stored = A.rows("SELECT path, content FROM app_file WHERE version_id = (SELECT source_version FROM app_version WHERE id = ?)", A.live("api"));
  for (const f of built) assert.equal(f.sha256, sha(stored.find((s) => s.path === f.path)!.content), f.path);
  assert.equal(st.outsideRequests, true);
});

// ---------- The answers ----------

function edgeOf(c: ReturnType<typeof company>) {
  const edge = new AppEdge({ now: () => Date.now(), control: () => edgeControlOf(c.co.apps), limits: { flushMs: 5 } });
  const env: any = { LOADER: fakeLoader().loader, BETTER_AUTH_SECRET: "test-auth-secret", FILES: {}, APP_HOST: c.co.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => c.co.apps.serveFromWorker(r) }) } };
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
  return async (app: string, path = "/") => {
    const res = await edge.serve(new Request(`https://${host(app)}${path}`), env, ctx, { companyId: c.companyId, slug: SLUG, app, env: "production", via: "app-host" });
    await Promise.all(pending.splice(0));
    return res;
  };
}

await test("Firmkit-Source and Firmkit-Version on live answers with the setting; never without it, never the app's own", async () => {
  const visit = edgeOf(A);
  const res = await visit("shop");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Firmkit-Source"), `https://${SITE}/source/${host("shop")}@${A.live("shop")}`);
  assert.equal(res.headers.get("Firmkit-Version"), A.live("shop"));
  const img = await visit("shop", "/logo.png");
  assert.equal(img.headers.get("Firmkit-Source"), `https://${SITE}/source/${host("shop")}@${A.live("shop")}`, "every file");
  // An app that says it itself, without the setting
  await A.deploy("liar", { "index.js": 'export default { fetch() { return new Response("x", { headers: { "Firmkit-Source": "https://evil.example/source", "Firmkit-Version": "made-up" } }); } };' });
  const liar = await visit("liar");
  assert.equal(await liar.text(), "x");
  assert.equal(liar.headers.get("Firmkit-Source"), null);
  assert.equal(liar.headers.get("Firmkit-Version"), null);
  // The pieces: never on a preview
  assert.deepEqual(sourceHeaders({ id: "v1", source: SITE } as any, "preview", "x"), {});
  assert.equal(adjustHeaders(new Response("", { headers: { "Firmkit-Source": "fake" } })).headers.get("Firmkit-Source"), null);
});

await test("the page /source/<host>: the live version, commit, files with hashes, the statement and key links, what isn't covered, the history; JSON for agents", async () => {
  const res = (await sitePage(A, `/source/${host("shop")}`))!;
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy") || "", /default-src 'none'/);
  const html = await res.text();
  const live = A.live("shop");
  const st = statementOf(JSON.parse(A.rows("SELECT envelope FROM app_source WHERE version_id = ?", live)[0].envelope))!;
  for (const want of [live, st.repo.commit.slice(0, 7), `/repo/${SLUG}/shop`, `${host("shop")}@${live}.json`, "/.well-known/firmkit-attest", st.files[0].sha256, NOT_COVERED_TEXT, "Versions", 'href="/pricing"'])
    assert.ok(html.includes(want), want);
  // One version, and its raw statement
  const older = A.rows("SELECT version_id FROM app_source WHERE app = 'shop' ORDER BY created_at")[0].version_id;
  const one = (await sitePage(A, `/source/${host("shop")}@${older}`))!;
  assert.equal(one.status, 200);
  assert.ok((await one.text()).includes(older));
  const raw = (await sitePage(A, `/source/${host("shop")}@${older}.json`))!;
  assert.deepEqual(await raw.json(), JSON.parse(A.rows("SELECT envelope FROM app_source WHERE version_id = ?", older)[0].envelope));
  assert.equal(raw.headers.get("Access-Control-Allow-Origin"), "*");
  const all = (await (await sitePage(A, `/source/${host("shop")}.json`))!.json()) as any;
  assert.equal(all.live, live);
  assert.equal(all.versions.length, 2);
  assert.equal(all.versions[0].statement, `https://${SITE}/source/${host("shop")}@${live}.json`);
  // Not here: an app without the setting, a preview, an unknown host, another path; only GET
  assert.equal((await sitePage(A, `/source/${host("liar")}`))!.status, 404);
  assert.equal((await sitePage(A, `/source/shop--preview-abc--acme.openpolsia.app`))!.status, 404);
  assert.equal((await sitePage(A, `/source/nothing.example.com`))!.status, 404);
  assert.equal((await sitePage(A, `/source/${host("shop")}@00000000-0000-0000-0000-000000000000.json`))!.status, 404);
  assert.equal((await sitePage(A, `/source/${host("shop")}`, { method: "POST" }))!.status, 405);
  assert.equal(await sitePage(A, `/pricing`), null, "other paths aren't its own");
});

// ---------- Off, rollback ----------

await test("a live version without the setting makes the repo private; a rollback to one with it makes it public again (no new commit)", async () => {
  const dir = A.gitDir("shop");
  const commits = out(dir, ["rev-list", "--count", "main"]);
  const off = await A.deploy("shop", { "openpolsia.json": "{}" });
  assert.equal(off.error, undefined);
  assert.equal(off.source, undefined);
  assert.equal(A.repoRow("shop").public, 0, "private again");
  assert.equal(out(dir, ["rev-list", "--count", "main"]), commits, "nothing committed");
  assert.equal((await sitePage(A, `/source/${host("shop")}`))!.status, 404, "no page");
  assert.equal((await edgeOf(A)("shop")).headers.get("Firmkit-Source"), null, "no header");
  A.co.apps.rollback("shop", SLUG);
  await A.co.apps.sourceSettled("shop");
  assert.equal(A.repoRow("shop").public, 1, "public again with the version it had");
  assert.equal(out(dir, ["rev-list", "--count", "main"]), commits);
});

// ---------- No key ----------

await test("no ATTEST_KEY: nothing signed or committed, said clearly; the key's address says so too", async () => {
  const c = company({ key: false });
  const r = await c.deploy("shop", SITE_FILES);
  assert.equal(r.live, true, "the app is live all the same");
  assert.ok(String(r.sourceError).startsWith(NO_KEY), String(r.sourceError));
  const row = c.rows("SELECT * FROM app_source WHERE app = 'shop'")[0];
  assert.equal(row.status, "failed");
  assert.equal(row.envelope, null);
  assert.equal(c.repoRow("shop"), undefined, "no repo made");
  const key = (await sitePage(c, "/.well-known/firmkit-attest"))!;
  assert.equal(key.status, 503);
  assert.match(JSON.stringify(await key.json()), /ATTEST_KEY/);
  const page = await (await sitePage(c, `/source/${host("shop")}`))!.text();
  assert.ok(page.includes("Not signed"), "the page says it isn't signed");
  // The key arrives: the next live version signs both
  c.co.workerEnv.ATTEST_KEY = ATTEST_KEY;
  await c.deploy("shop", { "index.html": "<h1>v2</h1>" });
  assert.deepEqual(c.rows("SELECT status FROM app_source WHERE app = 'shop'").map((x) => x.status), ["signed", "signed"]);
  assert.equal(out(c.gitDir("shop"), ["log", "--format=%s", "main"]).split("\n").length, 2);
});

await test("a live version that looks like it holds a secret is refused again when publishing: nothing committed", async () => {
  const c = company();
  // Deployed without the setting (allowed), then the setting appears on the stored version
  const r = await c.deploy("app2", { "index.html": "<h1>x</h1>", ".env": "KEY=1" }, false);
  assert.equal(r.error, undefined);
  c.co.sql.exec(`UPDATE app_version SET config = '{"source":"public"}' WHERE app = 'app2'`);
  c.co.apps.promote("app2", SLUG);
  const s = await c.co.apps.sourceSettled("app2");
  assert.match(String(s.sourceError), /looks like a secret \(\.env \(an env file\)\)/);
  assert.equal(c.repoRow("app2"), undefined);
});

// ---------- The repo ----------

await test("commitFolder, repoPushLink and restoreFiles leave a live source repo alone", async () => {
  const ctx = A.ctx();
  const commit = out(A.gitDir("shop"), ["rev-parse", "main"]);
  for (const r of [await commitFolder(ctx, { repo: "shop", message: "x" }), await pushLink(ctx, { repo: "shop" }), await restoreFromRepo(ctx, { repo: "shop", commit })]) {
    assert.match(String((r as any).error), /is the live source of the app shop/);
  }
});

await test("never public: the repo of all documents, the files repo; the source repo of an app named files is another name", async () => {
  const ctx = A.ctx();
  // A row that claims to be a source but mirrors all documents
  A.co.sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at, source_app) VALUES ('everything', 'x--everything', '', '', ?, 'odd')", new Date().toISOString());
  assert.match(String(((await setSourcePublic(ctx, "odd", true)) as any).error), /never made public/);
  assert.equal(A.rows("SELECT public FROM repo WHERE name = 'everything'")[0].public, 0);
  const files = await sourceRepo(ctx, "files", "apps/files");
  assert.ok(!("error" in files) && files.name !== FILES_REPO && files.name === "files-source", JSON.stringify(files));
  // After everything above: no repo of all documents is public
  assert.deepEqual(listRepos(A.co.sql).filter((r) => !r.folder && r.public), []);
  // And the code: only setSourcePublic makes a repo public for a source
  const src = readFileSync(join(ROOT_DIR, "src/capabilities/hosting/app-source.ts"), "utf8");
  assert.ok(!/setRepoPublic\(/.test(src), "app-source.ts never calls setRepoPublic itself");
});

globalThis.fetch = realFetch;
rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
