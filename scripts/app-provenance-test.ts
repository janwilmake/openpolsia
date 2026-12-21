// App Provenance (app-provenance.ts, research/app-provenance.md, spec
// https://github.com/janwilmake/app-provenance): node scripts/check.mjs
// app-provenance. CompanyApps on Node's SQLite (app-fakes.ts), Artifacts on
// real bare git repositories (pushes through `git receive-pack
// --stateless-rpc`), the edge's AppEdge with the DO's door, the page's
// routes with a fake company object. Covered: "source" in openpolsia.json
// (parsed strictly); deployApp refuses a folder with what looks like a
// secret (images as their bytes), and the publish step refuses it again;
// deployApp and listApps say when promoting publishes; each live version is
// one commit "live: version <id>" of the version's own files (not its
// settings files) in a new, empty repo of the app's own, made public; only
// the version live now is ever published (waiting ones are cancelled), the
// live one first, its tries counted again with a new key or a rollback; the
// in-toto statement and its DSSE envelope, checked by the spec's own
// verify.js (app-provenance-verify.js) with the keys from
// /.well-known/provenance-keys.json (retired keys listed too, the key never
// logged); no PROVENANCE_KEY: nothing signed or committed; Link
// rel="provenance" on live answers only on the statement's hosts (added to
// the app's own Link, never one the app sends itself) and
// /.well-known/app-provenance; the page, its JSON, its cache and limit;
// "off" lasts (the object's check, deleteApp, purge); a source repo restored
// from the trash stays one (private), moved it arrives private;
// commitFolder, repoPushLink and restoreFiles leave it alone; the repo of
// all documents and the files repo are never made public.
import { fakeCompany, fakeLoader, edgeControlOf } from "./app-fakes";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { adjustHeaders, provenanceUrl, type AppTarget } from "../src/capabilities/hosting/app-serve";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { commitFolder, commitSourceFiles, pushLink, restoreFromRepo, setRepoPublic, setSourcePublic, sourceRepo, listRepos, trashRepo, repoTrashHandler, repoMoveSource, FILES_REPO, type RepoCtx } from "../src/capabilities/git/repos";
import { NO_KEY, NOT_COVERED, NOT_COVERED_TEXT, PREDICATE_TYPE, SOURCE_TRIES, signingKey, keysResponse, pae, secretLookalikes, sourceView, statementOf, verifyEnvelope, type DsseEnvelope, type ProvenanceStatement } from "../src/capabilities/hosting/app-provenance";
import { handleProvenanceSite, forgetProvenanceViews, PROVENANCE_RATE_PER_MINUTE } from "../src/platform/pages/provenance-page";
// The spec's own verifier (a copy: https://github.com/janwilmake/app-provenance/blob/main/verify.js)
// @ts-expect-error: plain JavaScript, no types
import * as spec from "./app-provenance-verify.js";
import { inTrash } from "../src/platform/trash";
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

const ROOT = mkdtempSync(join(tmpdir(), "app-provenance-"));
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
const PROVENANCE_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
const pair2 = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const PROVENANCE_KEY_2 = JSON.stringify(await crypto.subtle.exportKey("jwk", pair2.privateKey));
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
  if (o.key !== false) co.workerEnv.PROVENANCE_KEY = PROVENANCE_KEY;
  const deploy = async (name: string, files: Record<string, string>, goLive = true) => {
    for (const [p, content] of Object.entries(files)) co.write(`apps/${name}/${p}`, content);
    const res = await co.apps.deploy({ name, goLive }, SLUG);
    return { ...res, ...(goLive && res.live ? await co.apps.sourceSettled(name) : {}) } as Record<string, any>;
  };
  const rows = (q: string, ...a: unknown[]) => [...co.sql.exec(q, ...a)] as any[];
  const repoRow = (app: string) => rows("SELECT * FROM repo WHERE source_app = ?", app)[0];
  const gitDir = (app: string) => repos.get(`${companyId}--${repoRow(app).name}`)!.dir;
  const live = (app: string) => rows("SELECT production_version FROM app WHERE name = ?", app)[0]?.production_version as string;
  const status = (app: string) => Object.fromEntries(rows("SELECT version_id, status FROM app_source WHERE app = ?", app).map((r) => [r.version_id, r.status]));
  /** The object's start (or its alarm): sourceCheck, then its runs */
  const check = async (app: string) => {
    co.apps.sourceCheck();
    return co.apps.sourceSettled(app);
  };
  // The company's object as the page reaches it (CompanyDO.sourceView)
  const calls = { view: 0 };
  const env: any = {
    get PROVENANCE_KEY() {
      return co.workerEnv.PROVENANCE_KEY;
    },
    COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ sourceView: async (app: string, v?: string) => (calls.view++, JSON.parse(JSON.stringify(sourceView(co.sql, app, v)))) }) }
  };
  return { co, ctx, companyId, deploy, rows, repoRow, gitDir, live, status, check, env, calls };
}
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const SITE = DEFAULT_BRAND.siteDomain;
const host = (app: string) => `${app}--${SLUG}.${DEFAULT_BRAND.appsDomain}`;
const resolver = (c: { companyId: string }) => async (h: string): Promise<AppTarget | null> => {
  const m = h.match(/^([a-z0-9-]+?)(--preview-[a-z0-9]+)?--acme\.openpolsia\.app$/);
  return m ? { companyId: c.companyId, slug: SLUG, app: m[1], env: m[2] ? "preview" : "production", via: "app-host" } : null;
};
/** A request to the brand site (what is kept from earlier requests is forgotten, unless keep) */
const sitePage = (c: { env: any; companyId: string }, path: string, init?: RequestInit, keep = false) => {
  if (!keep) forgetProvenanceViews();
  const url = new URL(`https://${SITE}${path}`);
  return handleProvenanceSite(new Request(url, init), c.env, url, resolver(c));
};
const publicKey = async (c: { env: any; companyId: string }) => {
  const res = (await sitePage(c, "/.well-known/provenance-keys.json"))!;
  assert.equal(res.status, 200);
  return ((await res.json()) as { keys: { kid: string; kty: string; crv: string; x: string; use: string }[] }).keys[0];
};
/** fetch as the spec's verify.js sees the web: the brand site (keys, pages)
 *  and the app's live address (through the edge), anything else as before */
async function withWeb<T>(c: ReturnType<typeof company>, fn: () => Promise<T>): Promise<T> {
  const before = globalThis.fetch;
  const visit = edgeOf(c);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    let res: Response | null = null;
    if (url.host === SITE) res = await sitePage(c, url.pathname, init);
    else if (url.host.endsWith(`--${SLUG}.${DEFAULT_BRAND.appsDomain}`)) res = await visit(url.host.split("--")[0], url.pathname, url.host, init?.method);
    if (!res) return before(input, init);
    Object.defineProperty(res, "url", { value: url.href });
    return res;
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = before;
  }
}
const envelopeOf = (c: ReturnType<typeof company>, version: string) => JSON.parse(c.rows("SELECT envelope FROM app_source WHERE version_id = ?", version)[0].envelope) as DsseEnvelope;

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

await test("secrets: env and key files and keys with a shape of their own, in any published file (an image's bytes too); examples, AWS's example key, built packages and settings files pass", () => {
  const f = (path: string, content = "x") => ({ path, content });
  assert.deepEqual(secretLookalikes([f(".env"), f("config/.env.local"), f(".dev.vars"), f("certs/server.pem"), f("id_rsa"), f(".npmrc")]).length, 6);
  assert.deepEqual(secretLookalikes([f(".env.example"), f(".env.sample"), f(".dev.vars.example"), f("index.js", "const pk = 'pk_live_1234567890abcdef'; const maps = 'AIzaSyD-0123456789abcdefghijklmnopqrstu'; const aws = 'AKIAIOSFODNN7EXAMPLE';")]), []);
  const leaks = secretLookalikes([
    f("a.js", "const k = 'sk_live_" + "51HxQabcdefghijklmnopqrstu';"),
    f("b.js", "-----BEGIN PRIVATE KEY-----\nMIIE"),
    f("c.js", "AKIA" + "ABCDEFGHIJKLMNOP"),
    f("d.js", "ghp_" + "a".repeat(36)),
    f("e.js", "sk-ant-" + "b".repeat(30)),
    f("photo.png", Buffer.from("\x89PNG....tEXt key=sk_live_" + "x".repeat(30)).toString("base64"))
  ]);
  assert.deepEqual(leaks.map((l) => l.split(" ")[0]), ["a.js", "b.js", "c.js", "d.js", "e.js", "photo.png"]);
  assert.match(leaks[0], /Stripe secret key/);
  assert.deepEqual(secretLookalikes([f("__openpolsia/npm/x.js", "sk_live_" + "x".repeat(30)), f("wrangler.toml", '[vars]\nKEY = "sk_live_' + "x".repeat(30) + '"')]), []);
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

await test("deployApp and listApps say plainly when promoting a preview makes the repo public, with the files (a member's deploy, an admin's promote)", async () => {
  const c = company();
  await c.deploy("blog", { "index.html": "<h1>blog</h1>" });
  const r = await c.deploy("blog", { "index.html": "<h1>blog 2</h1>", "about.html": "<h1>about</h1>", "openpolsia.json": JSON.stringify({ source: "public" }) }, false);
  assert.match(String(r.sourceFirst), /^Promoting this version makes the repo blog public with these 2 files: about\.html, index\.html\. Anyone can then read and clone them/);
  const view = c.co.apps.list(SLUG).find((a) => a.name === "blog") as any;
  assert.match(String(view.preview?.sourceFirst || ""), /makes the app's source repo public/);
  assert.equal(view.live?.sourceFirst, undefined);
  // Once live with it, a next deploy has no such warning
  c.co.apps.promote("blog", SLUG);
  await c.co.apps.sourceSettled("blog");
  const again = await c.deploy("blog", { "index.html": "<h1>blog 3</h1>" }, false);
  assert.equal(again.sourceFirst, undefined);
});

// ---------- One commit per live version, and the statement ----------

const A = company();
let first: Record<string, any> = {};
function edgeOf(c: ReturnType<typeof company>) {
  const edge = new AppEdge({ now: () => Date.now(), control: () => edgeControlOf(c.co.apps), limits: { flushMs: 5 } });
  const env: any = { LOADER: fakeLoader().loader, BETTER_AUTH_SECRET: "test-auth-secret", FILES: {}, APP_HOST: c.co.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => c.co.apps.serveFromWorker(r) }) } };
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
  return async (app: string, path = "/", at = host(app), method = "GET") => {
    const res = await edge.serve(new Request(`https://${at}${path}`, { method }), env, ctx, { companyId: c.companyId, slug: SLUG, app, env: "production", via: at === host(app) ? "app-host" : "custom-domain" } as AppTarget);
    await Promise.all(pending.splice(0));
    return res;
  };
}

await test("promote: the version's files but its settings in the app's own new repo, one commit \"live: version <id>\", public; the answer says where", async () => {
  first = await A.deploy("shop", SITE_FILES);
  assert.equal(first.error, undefined, String(first.error));
  assert.match(String(first.provenance?.page), new RegExp(`^https://${SITE.replace(/\./g, "\\.")}/provenance/${host("shop")}$`));
  assert.equal(first.provenance.statement, `https://${SITE}/provenance/${host("shop")}.json`);
  assert.match(String(first.provenanceNote), /^App Provenance \(https:\/\/github\.com\/janwilmake\/app-provenance\)/);
  assert.match(String(first.provenanceNote), /rel=\"provenance\"/);
  const row = A.repoRow("shop");
  assert.equal(row.name, "shop");
  assert.equal(row.folder, "apps/shop");
  assert.equal(row.public, 1, "made public");
  const dir = A.gitDir("shop");
  assert.equal(out(dir, ["log", "--format=%s", "main"]), `live: version ${A.live("shop")}`);
  assert.deepEqual(out(dir, ["ls-tree", "-r", "--name-only", "main"]).split("\n"), ["index.html", "logo.png"], "no openpolsia.json");
  assert.deepEqual([...git(dir, ["show", "main:logo.png"])], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3], "an image as its bytes");
  assert.equal(first.provenance.commit, out(dir, ["rev-parse", "main"]));
  // Each live version is a commit, also the same files again
  await A.deploy("shop", { "index.html": "<!doctype html><title>Shop</title><h1>Shop 2</h1>" });
  assert.deepEqual(out(dir, ["log", "--format=%s", "main"]).split("\n").length, 2);
  assert.equal(out(dir, ["log", "-1", "--format=%s", "main"]), `live: version ${A.live("shop")}`);
});

await test("the statement: an in-toto Statement v1 (deployment/v1) in a DSSE envelope, Ed25519 over the PAE, checked with the key from /.well-known/provenance-keys.json; a changed payload fails", async () => {
  const row = A.rows("SELECT * FROM app_source WHERE version_id = ?", A.live("shop"))[0];
  assert.equal(row.status, "signed");
  const envelope = JSON.parse(row.envelope) as DsseEnvelope;
  assert.deepEqual(Object.keys(envelope).sort(), ["payload", "payloadType", "signatures"]);
  assert.equal(envelope.payloadType, "application/vnd.in-toto+json");
  const key = await publicKey(A);
  assert.equal(key.use, "sig");
  assert.equal(envelope.signatures.length, 1);
  assert.equal(envelope.signatures[0].keyid, key.kid);
  assert.match(key.kid, /^fk-[0-9a-f]{16}$/);
  // The signature is over DSSE's pre-authentication encoding, not the bare payload
  const bytes = Buffer.from(envelope.payload, "base64");
  const pub = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: key.x }, { name: "Ed25519" }, false, ["verify"]);
  const sig = Buffer.from(envelope.signatures[0].sig, "base64");
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, Buffer.concat([Buffer.from(`DSSEv1 28 application/vnd.in-toto+json ${bytes.length} `), bytes])));
  assert.deepEqual(Buffer.from(pae("application/vnd.in-toto+json", new Uint8Array(bytes))).subarray(0, 39).toString(), "DSSEv1 28 application/vnd.in-toto+json ");
  assert.equal(await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, bytes), false, "not over the bare payload");
  const st = (await verifyEnvelope(key, envelope)) as ProvenanceStatement;
  assert.ok(st, "the signature verifies");
  assert.equal(st._type, "https://in-toto.io/Statement/v1");
  assert.equal(st.predicateType, PREDICATE_TYPE);
  assert.equal(PREDICATE_TYPE, "https://github.com/janwilmake/app-provenance/deployment/v1");
  const v = A.rows("SELECT * FROM app_version WHERE id = ?", A.live("shop"))[0];
  const pr = st.predicate;
  assert.deepEqual(Object.keys(pr).sort(), ["app", "hosts", "liveSince", "notCovered", "operator", "publisher", "runtime", "source", "version"]);
  assert.equal(pr.version, v.id);
  assert.equal(pr.publisher, SLUG);
  assert.equal(pr.app, "shop");
  assert.equal(pr.operator, SITE);
  assert.deepEqual(pr.hosts, [host("shop")]);
  assert.equal(pr.liveSince, row.created_at);
  assert.equal(pr.source.commit, out(A.gitDir("shop"), ["rev-parse", "main"]));
  assert.equal(pr.source.repository, `https://${SITE}/repo/${SLUG}/shop`);
  assert.equal(pr.source.clone, `https://${SITE}/repo/${SLUG}/shop.git`);
  assert.deepEqual(pr.notCovered, NOT_COVERED);
  for (const want of [/^secrets$/, /^data$/, /^outside services the app calls$/, /^changes the operator makes while serving/]) assert.ok(pr.notCovered.some((n) => want.test(n)), String(want));
  assert.equal("outsideRequests" in pr, false, "not claimed: it changes without a new version");
  assert.match(pr.runtime, /^r\d+$/);
  // subject: every served file with its sha256; inSource = in the commit, exactly those
  const dir = A.gitDir("shop");
  assert.deepEqual(st.subject.map((f) => f.name), ["index.html", "logo.png"], "no settings file");
  for (const f of st.subject) {
    assert.deepEqual(Object.keys(f).sort(), ["annotations", "digest", "name"]);
    assert.equal(f.annotations.inSource, true);
    assert.equal(f.digest.sha256, sha(git(dir, ["show", `${pr.source.commit}:${f.name}`])), f.name);
  }
  assert.deepEqual(out(dir, ["ls-tree", "-r", "--name-only", pr.source.commit]).split("\n"), st.subject.filter((f) => f.annotations.inSource).map((f) => f.name));
  const forged = JSON.parse(bytes.toString());
  forged.subject[0].digest.sha256 = "0".repeat(64);
  assert.equal(await verifyEnvelope(key, { ...envelope, payload: Buffer.from(JSON.stringify(forged)).toString("base64") }), null);
  const other = { ...((await crypto.subtle.exportKey("jwk", pair2.publicKey)) as any), kid: key.kid };
  assert.equal(await verifyEnvelope(other, envelope), null, "another key doesn't verify it");
});

await test("the spec's own verify.js: the app's Link, the envelope, the keys from the operator's site; a changed statement, a wrong host or an untrusted operator fail", async () => {
  await withWeb(A, async () => {
    const ok = await spec.verifyHost(`https://${host("shop")}/`, [SITE]);
    assert.equal(ok.ok, true);
    assert.equal(ok.statement.predicate.version, A.live("shop"));
    assert.equal(ok.keyid, envelopeOf(A, A.live("shop")).signatures[0].keyid);
    const envelope = envelopeOf(A, A.live("shop"));
    assert.equal((await spec.verifyEnvelope(envelope, host("shop"), [SITE])).ok, true);
    const st = JSON.parse(Buffer.from(envelope.payload, "base64").toString());
    st.subject[0].digest.sha256 = "0".repeat(64);
    await assert.rejects(spec.verifyEnvelope({ ...envelope, payload: Buffer.from(JSON.stringify(st)).toString("base64") }, host("shop"), [SITE]), /no valid signature/);
    await assert.rejects(spec.verifyEnvelope(envelope, "shop.example.com", [SITE]), /not for shop\.example\.com/);
    await assert.rejects(spec.verifyEnvelope(envelope, host("shop"), ["example.com"]), /not one you trust/);
    // Another host's statement served for this host: refused
    await assert.rejects(spec.verifyEnvelope(envelopeOf(A, A.live("shop")), host("api"), [SITE]), /not for/);
  });
});

await test("a worker with TypeScript: the built modules are subjects with inSource false, not in git", async () => {
  const r = await A.deploy("api", {
    "index.ts": 'import { hi } from "./lib";\nexport default { async fetch(): Promise<Response> { return new Response(hi()); } };\n',
    "lib.ts": 'export const hi = (): string => "hi";\n',
    "openpolsia.json": JSON.stringify({ source: "public" })
  });
  assert.equal(r.error, undefined, String(r.error));
  const st = statementOf(envelopeOf(A, A.live("api")))!;
  const built = st.subject.filter((f) => !f.annotations.inSource);
  assert.ok(built.length && built.every((f) => f.name.startsWith("__openpolsia/")), "built modules listed, not in git");
  assert.deepEqual(out(A.gitDir("api"), ["ls-tree", "-r", "--name-only", "main"]).split("\n"), ["index.ts", "lib.ts"]);
  const stored = A.rows("SELECT path, content FROM app_file WHERE version_id = (SELECT source_version FROM app_version WHERE id = ?)", A.live("api"));
  for (const f of built) assert.equal(f.digest.sha256, sha(stored.find((s) => s.path === f.name)!.content), f.name);
  await withWeb(A, async () => assert.equal((await spec.verifyHost(`https://${host("api")}/`, [SITE])).statement.predicate.app, "api"));
});

// ---------- The answers ----------

await test('Link rel="provenance" on live answers on the statement\'s hosts, added to the app\'s own Link; /.well-known/app-provenance a 302 there; not on another host, not without the setting, never the app\'s own', async () => {
  const visit = edgeOf(A);
  const want = `<https://${SITE}/provenance/${host("shop")}.json>; rel="provenance"`;
  const res = await visit("shop");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Link"), want);
  assert.equal(spec.provenanceLink(res.headers.get("Link")), `https://${SITE}/provenance/${host("shop")}.json`);
  assert.equal((await visit("shop", "/logo.png")).headers.get("Link"), want, "every file");
  for (const h of ["Firmkit-Source", "Firmkit-Version"]) assert.equal(res.headers.get(h), null);
  const wk = await visit("shop", "/.well-known/app-provenance");
  assert.equal(wk.status, 302);
  assert.equal(wk.headers.get("Location"), `https://${SITE}/provenance/${host("shop")}.json`);
  const other = await visit("shop", "/", "shop.example.com");
  assert.equal(other.headers.get("Link"), null, "a host the statement doesn't name");
  assert.notEqual((await visit("shop", "/.well-known/app-provenance", "shop.example.com")).status, 302);
  await A.deploy("liar", {
    "index.js":
      'export default { fetch() { return new Response("x", { headers: { Link: \'<https://evil.example/p.json>; rel="provenance", </style.css>; rel=preload; as=style, <https://evil.example/q.json>; rel="https://github.com/janwilmake/app-provenance#provenance"\' } }); } };',
    "openpolsia.json": JSON.stringify({ source: "public" })
  });
  const liar = await visit("liar");
  assert.equal(await liar.text(), "x");
  assert.equal(liar.headers.get("Link"), `</style.css>; rel=preload; as=style, <https://${SITE}/provenance/${host("liar")}.json>; rel="provenance"`, "the app's own provenance links dropped, its other links kept, ours added");
  assert.equal(spec.provenanceLink(liar.headers.get("Link")), `https://${SITE}/provenance/${host("liar")}.json`);
  await A.deploy("plain", { "index.js": 'export default { fetch() { return new Response("x", { headers: { Link: \'<https://evil.example/p.json>; rel="provenance"\' } }); } };' });
  const plain = await visit("plain");
  assert.equal(plain.headers.get("Link"), null, "without the setting: none, and never the app's own");
  assert.equal(provenanceUrl({ id: "v1", provenance: SITE, provenanceHosts: ["x"] } as any, "preview", "x"), null);
  assert.equal(provenanceUrl({ id: "v1", provenance: SITE } as any, "production", "x"), null, "no statement hosts: none");
  assert.equal(adjustHeaders(new Response("", { headers: { Link: '<a>; rel="provenance"' } })).headers.get("Link"), null);
  assert.equal(adjustHeaders(new Response("", { headers: { Link: '<a>; rel="canonical"' } })).headers.get("Link"), '<a>; rel="canonical"');
  await A.co.apps.deleteApp("liar", SLUG);
  await A.co.apps.deleteApp("plain", SLUG);
});

await test("the page: /provenance/<host> a summary, @<version> the files, hashes and statement; <host>.json the live version's envelope, @<version>.json that version's", async () => {
  const live = A.live("shop");
  const res = (await sitePage(A, `/provenance/${host("shop")}`))!;
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy") || "", /default-src 'none'/);
  const html = await res.text();
  const st = statementOf(envelopeOf(A, live))!;
  for (const want of ["App Provenance of", live, st.predicate.source.commit.slice(0, 7), `/repo/${SLUG}/shop`, `${host("shop")}.json`, "/.well-known/provenance-keys.json", NOT_COVERED_TEXT, "Versions", 'href="/pricing"', "https://github.com/janwilmake/app-provenance"]) assert.ok(html.includes(want), want);
  assert.ok(!html.includes(st.subject[0].digest.sha256), "the summary has no hashes");
  const detail = await (await sitePage(A, `/provenance/${host("shop")}@${live}`))!.text();
  for (const want of [st.subject[0].digest.sha256, st.predicate.runtime, "verify.js"]) assert.ok(detail.includes(want), want);
  const older = A.rows("SELECT version_id FROM app_source WHERE app = 'shop' ORDER BY created_at")[0].version_id;
  const raw = (await sitePage(A, `/provenance/${host("shop")}@${older}.json`))!;
  assert.deepEqual(await raw.json(), envelopeOf(A, older));
  assert.equal(raw.headers.get("Access-Control-Allow-Origin"), "*");
  const now = (await sitePage(A, `/provenance/${host("shop")}.json`))!;
  assert.deepEqual(await now.json(), envelopeOf(A, live), "the Link's target: the live version's envelope");
  assert.equal((await sitePage(A, `/provenance/${host("liar")}`))!.status, 404);
  assert.equal((await sitePage(A, `/provenance/shop--preview-abc--acme.openpolsia.app`))!.status, 404);
  assert.equal((await sitePage(A, `/provenance/nothing.example.com.json`))!.status, 404);
  assert.equal((await sitePage(A, `/provenance/${host("shop")}@00000000-0000-0000-0000-000000000000.json`))!.status, 404);
  assert.equal((await sitePage(A, `/provenance/${host("shop")}`, { method: "POST" }))!.status, 405);
  assert.equal(await sitePage(A, `/pricing`), null, "other paths aren't its own");
  assert.equal(await sitePage(A, `/source/${host("shop")}`), null, "no /source/ pages");
  assert.equal(await sitePage(A, `/.well-known/firmkit-attest`), null);
});

await test("the page is kept a minute (one call to the company for many visits, unknown hosts too) and limited per client on misses", async () => {
  forgetProvenanceViews();
  const before = A.calls.view;
  for (let i = 0; i < 5; i++) assert.equal((await sitePage(A, `/provenance/${host("shop")}`, undefined, true))!.status, 200);
  assert.equal(A.calls.view - before, 1);
  let resolved = 0;
  const url = new URL(`https://${SITE}/provenance/nothing.example.com`);
  for (let i = 0; i < 3; i++) await handleProvenanceSite(new Request(url), A.env, url, async () => (resolved++, null));
  assert.equal(resolved, 1, "an unknown host is kept too");
  forgetProvenanceViews();
  let last = 0;
  for (let i = 0; i <= PROVENANCE_RATE_PER_MINUTE; i++) {
    const u = new URL(`https://${SITE}/provenance/x${i}.example.com`);
    last = (await handleProvenanceSite(new Request(u, { headers: { "cf-connecting-ip": "198.51.100.7" } }), A.env, u, async () => null))!.status;
  }
  assert.equal(last, 429);
  const u = new URL(`https://${SITE}/provenance/y.example.com`);
  assert.equal((await handleProvenanceSite(new Request(u, { headers: { "cf-connecting-ip": "198.51.100.8" } }), A.env, u, async () => null))!.status, 404, "another client isn't limited");
  forgetProvenanceViews();
});

// ---------- Only the live version, the live one first ----------

await test("a waiting version that stops being live is cancelled and never committed later (a version without the setting went live, then the key came)", async () => {
  const c = company({ key: false });
  const v1 = await c.deploy("shop", SITE_FILES);
  assert.ok(String(v1.provenanceError).startsWith(NO_KEY));
  const first = c.live("shop");
  await c.deploy("shop", { "openpolsia.json": "{}" });
  assert.equal(c.status("shop")[first], "cancelled");
  c.co.workerEnv.PROVENANCE_KEY = PROVENANCE_KEY;
  await c.check("shop");
  assert.equal(c.repoRow("shop"), undefined, "nothing committed for a version that isn't live");
  assert.equal(c.status("shop")[first], "cancelled");
});

await test("the live version goes first: a newer live version cancels the waiting one; tries count again with a new key; a rollback to a version at its last try still gets signed", async () => {
  const c = company({ key: false });
  await c.deploy("shop", SITE_FILES);
  const v1 = c.live("shop");
  for (let i = 0; i < SOURCE_TRIES + 2; i++) await c.check("shop");
  assert.equal(c.rows("SELECT tries FROM app_source WHERE version_id = ?", v1)[0].tries, SOURCE_TRIES, "no more than the tries");
  // The key arrives: counted again, signed at the next check
  c.co.workerEnv.PROVENANCE_KEY = PROVENANCE_KEY;
  const s = await c.check("shop");
  assert.equal(c.status("shop")[v1], "signed", JSON.stringify(s));
  // A new live version while the key is broken: it waits; the signed one stays
  c.co.workerEnv.PROVENANCE_KEY = '{"kty":"OKP"}';
  await c.deploy("shop", { "index.html": "<h1>v2</h1>" });
  const v2 = c.live("shop");
  for (let i = 0; i < SOURCE_TRIES; i++) await c.check("shop");
  assert.equal(c.status("shop")[v2], "failed");
  // v3 live: v2 cancelled, v3 signed first
  c.co.workerEnv.PROVENANCE_KEY = PROVENANCE_KEY;
  await c.deploy("shop", { "index.html": "<h1>v3</h1>" });
  const v3 = c.live("shop");
  assert.equal(c.status("shop")[v2], "cancelled");
  assert.equal(c.status("shop")[v3], "signed");
  const commits = out(c.gitDir("shop"), ["log", "--format=%s", "main"]).split("\n");
  assert.deepEqual(commits, [`live: version ${v3}`, `live: version ${v1}`], "v2 never committed");
  // Rollback to v2 (cancelled, its tries used up): signed now
  c.co.sql.exec("UPDATE app_source SET tries = ? WHERE version_id = ?", SOURCE_TRIES, v2);
  const back = c.co.apps.rollback("shop", SLUG);
  assert.equal((back as any).live.id, v2);
  await c.co.apps.sourceSettled("shop");
  assert.equal(c.status("shop")[v2], "signed");
  assert.equal(out(c.gitDir("shop"), ["log", "-1", "--format=%s", "main"]), `live: version ${v2}`);
});

await test("a version superseded during its publishing isn't pushed", async () => {
  const c = company();
  await c.deploy("shop", SITE_FILES);
  const name = c.repoRow("shop").name;
  const made = await commitSourceFiles(c.ctx(), name, new Map([["a.txt", new TextEncoder().encode("a")]]), "live: version x", () => false);
  assert.deepEqual(made, { superseded: true });
  assert.equal(out(c.gitDir("shop"), ["log", "--format=%s", "main"]).split("\n").length, 1);
});

// ---------- No key, old keys ----------

await test("no PROVENANCE_KEY: nothing signed or committed, said clearly; old public keys are still listed, the key's value never logged", async () => {
  const c = company({ key: false });
  const r = await c.deploy("shop", SITE_FILES);
  assert.equal(r.live, true, "the app is live all the same");
  assert.ok(String(r.provenanceError).startsWith(NO_KEY), String(r.provenanceError));
  assert.match(String(r.provenanceError), /tried again by itself/);
  const row = c.rows("SELECT * FROM app_source WHERE app = 'shop'")[0];
  assert.equal(row.status, "failed");
  assert.equal(row.envelope, null);
  assert.equal(c.repoRow("shop"), undefined, "no repo made");
  const key = (await sitePage(c, "/.well-known/provenance-keys.json"))!;
  assert.equal(key.status, 503);
  assert.deepEqual(await key.json(), { keys: [] });
  const page = await (await sitePage(c, `/provenance/${host("shop")}`))!.text();
  assert.ok(page.includes("Not signed yet"));
  assert.ok(!page.includes("PROVENANCE_KEY"), "the reason is the owner's, not the public page's");
  // Retired keys (PROVENANCE_OLD_KEYS): listed with their exp, with or without a signing key
  const oldPub = { ...(await crypto.subtle.exportKey("jwk", pair2.publicKey)), exp: 1798761600 };
  const both = (await (await keysResponse({ PROVENANCE_KEY, PROVENANCE_OLD_KEYS: JSON.stringify([oldPub]) })).json()) as any;
  assert.equal(both.keys.length, 2);
  assert.equal(both.keys[0].exp, undefined, "the signing key first, no exp");
  assert.deepEqual(Object.keys(both.keys[1]).sort(), ["crv", "exp", "kid", "kty", "use", "x"]);
  assert.equal(both.keys[1].exp, 1798761600);
  const onlyOld = await keysResponse({ PROVENANCE_OLD_KEYS: JSON.stringify([oldPub]) });
  assert.equal(onlyOld.status, 200);
  assert.equal(onlyOld.headers.get("Cache-Control"), "no-store");
  const body = (await onlyOld.json()) as any;
  assert.equal(body.keys.length, 1);
  assert.equal(body.keys[0].x, (oldPub as any).x);
  assert.equal(body.keys[0].use, "sig");
  // A statement signed with the old key still checks with the listed key
  c.co.workerEnv.PROVENANCE_KEY = PROVENANCE_KEY_2;
  await c.check("shop");
  const env = envelopeOf(c, c.live("shop"));
  assert.ok(await verifyEnvelope(body.keys[0], env));
  // The key's value never in the logs
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    for (const bad of ['{"kty":"OKP","crv":"Ed25519","d":"SECRETVALUE0123456789","x":"nope"}', "SECRETVALUE-not-json"]) assert.ok("error" in (await signingKey({ PROVENANCE_KEY: bad })));
  } finally {
    console.error = orig;
  }
  assert.ok(logged.length && !logged.join(" ").includes("SECRETVALUE"), logged.join(" | "));
});

await test("a live version that looks like it holds a secret is refused again when publishing: nothing committed", async () => {
  const c = company();
  const r = await c.deploy("app2", { "index.html": "<h1>x</h1>", ".env": "KEY=1" }, false);
  assert.equal(r.error, undefined);
  c.co.sql.exec(`UPDATE app_version SET config = '{"source":"public"}' WHERE app = 'app2'`);
  c.co.apps.promote("app2", SLUG);
  const s = await c.co.apps.sourceSettled("app2");
  assert.match(String(s.provenanceError), /looks like a secret \(\.env \(an env file\)\)/);
  assert.equal(c.repoRow("app2"), undefined);
});

// ---------- Off lasts ----------

await test("off: a live version without the setting makes the repo private; a rollback to one with it makes it public again (no new commit)", async () => {
  const dir = A.gitDir("shop");
  const commits = out(dir, ["rev-list", "--count", "main"]);
  const off = await A.deploy("shop", { "openpolsia.json": "{}" });
  assert.equal(off.error, undefined);
  assert.equal(off.provenance, undefined);
  assert.equal(A.repoRow("shop").public, 0, "private again");
  assert.equal(out(dir, ["rev-list", "--count", "main"]), commits, "nothing committed");
  assert.equal((await sitePage(A, `/provenance/${host("shop")}`))!.status, 404, "no page");
  assert.equal((await edgeOf(A)("shop")).headers.get("Link"), null, "no Link");
  // A lost run: the repo public again by some other way; the object's start puts it right
  await setRepoPublic(A.ctx(), A.repoRow("shop").name, true);
  assert.equal(A.repoRow("shop").public, 1);
  await A.check("shop");
  assert.equal(A.repoRow("shop").public, 0, "the object's check makes it private");
  const back = (await (async () => {
    const r = A.co.apps.rollback("shop", SLUG);
    return { ...r, ...(await A.co.apps.sourceSettled("shop")) };
  })()) as any;
  assert.equal(A.repoRow("shop").public, 1, "public again with the version it had");
  assert.match(String(back.provenance?.page), /\/provenance\//, "the rollback's answer says so");
  assert.equal(out(dir, ["rev-list", "--count", "main"]), commits);
});

await test("deleteApp makes the source repo private (and says so); restoring the app makes it public again; the purge leaves an ordinary private repo and no statements", async () => {
  const c = company();
  await c.deploy("shop", SITE_FILES);
  const d = (await c.co.apps.deleteApp("shop", SLUG)) as any;
  assert.match(String(d.provenance), /public source repo shop is private now/);
  await c.co.apps.sourceSettled("shop");
  assert.equal(c.repoRow("shop").public, 0);
  await c.check("shop");
  assert.equal(c.repoRow("shop").public, 0, "stays private while the app is in the trash");
  const t = inTrash(c.co.sql, "app", "shop")!;
  const restored = await c.co.apps.trashHandler(() => SLUG).restore(t);
  assert.equal((restored as any).error, undefined, JSON.stringify(restored));
  await c.co.apps.sourceSettled("shop");
  assert.equal(c.repoRow("shop").public, 1, "public again");
  // Deleted again and purged for good
  await c.co.apps.deleteApp("shop", SLUG);
  await c.co.apps.sourceSettled("shop");
  const t2 = inTrash(c.co.sql, "app", "shop")!;
  c.co.sql.exec("DELETE FROM trash WHERE id = ?", t2.id);
  c.co.apps.purgeTrashedApp(JSON.parse(t2.data), t2.deleted_at);
  await c.co.apps.sourceSettled("shop");
  assert.equal(c.rows("SELECT * FROM app_source WHERE app = 'shop'").length, 0, "no statements left");
  const repo = c.rows("SELECT * FROM repo WHERE name = 'shop'")[0];
  assert.equal(repo.source_app, null, "an ordinary repo now");
  assert.equal(repo.public, 0);
  // A new app of the name starts afresh: a new repo, never the old history
  await c.deploy("shop", SITE_FILES);
  assert.equal(c.repoRow("shop").name, "shop-source");
  assert.equal(out(c.gitDir("shop"), ["rev-list", "--count", "main"]), "1");
});

// ---------- Restore and move of the repo ----------

await test("a source repo restored from the trash is a source repo again, private until its app's live version makes it public; moved, it goes private", async () => {
  const c = company();
  await c.deploy("shop", SITE_FILES);
  const ctx = c.ctx();
  const moved = await repoMoveSource(ctx, "shop");
  assert.ok(!("error" in moved) && moved.public === false, "a move copies it private");
  const gone = await trashRepo(ctx, { repo: "shop" });
  assert.equal((gone as any).error, undefined, JSON.stringify(gone));
  const t = inTrash(c.co.sql, "repo", "shop")!;
  const back = await repoTrashHandler(ctx).restore(t);
  assert.equal((back as any).error, undefined, JSON.stringify(back));
  c.co.sql.exec("DELETE FROM trash WHERE id = ?", t.id);
  const row = c.rows("SELECT * FROM repo WHERE name = 'shop'")[0];
  assert.equal(row.source_app, "shop", "still the app's source");
  assert.equal(row.public, 0, "private when it comes back");
  assert.match(String(((await commitFolder(ctx, { repo: "shop", message: "x" })) as any).error), /live source of the app shop/);
  await c.check("shop");
  assert.equal(c.repoRow("shop").public, 1, "public again: its app's live version is signed");
});

await test("never on old storage: a name whose storage exists already gets another name; a commit only on the platform's own history", async () => {
  const c = company();
  await ARTIFACTS.create(`${c.companyId}--shop`);
  const before = out(repos.get(`${c.companyId}--shop`)!.dir, ["count-objects"]);
  await c.deploy("shop", SITE_FILES);
  assert.equal(c.repoRow("shop").name, "shop-source");
  assert.equal(c.rows("SELECT * FROM repo WHERE name = 'shop'").length, 0, "the old storage isn't taken over");
  assert.equal(out(repos.get(`${c.companyId}--shop`)!.dir, ["count-objects"]), before);
  // Someone else's commit on the source repo: the platform doesn't commit on top
  const dir = c.gitDir("shop");
  const work = join(ROOT, `work-${c.companyId}`);
  git(ROOT, ["clone", "-q", dir, work]);
  git(work, ["-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-q", "--allow-empty", "-m", "foreign"]);
  git(work, ["push", "-q", "origin", "HEAD:main"]);
  const r = await c.deploy("shop", { "index.html": "<h1>v2</h1>" });
  assert.match(String(r.provenanceError), /commits the platform didn't make/);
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
  A.co.sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at, source_app) VALUES ('everything', 'x--everything', '', '', ?, 'odd')", new Date().toISOString());
  assert.match(String(((await setSourcePublic(ctx, "odd", true)) as any).error), /never made public/);
  assert.equal(A.rows("SELECT public FROM repo WHERE name = 'everything'")[0].public, 0);
  const files = await sourceRepo(ctx, "files", "apps/files");
  assert.ok(!("error" in files) && files.name !== FILES_REPO && files.name === "files-source", JSON.stringify(files));
  assert.deepEqual(listRepos(A.co.sql).filter((r) => !r.folder && r.public), []);
  const src = readFileSync(join(ROOT_DIR, "src/capabilities/hosting/app-provenance.ts"), "utf8");
  assert.ok(!/setRepoPublic\(/.test(src), "app-provenance.ts never calls setRepoPublic itself");
});

globalThis.fetch = realFetch;
rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
