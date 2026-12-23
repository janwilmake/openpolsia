// Checks for large uploads (src/mcp/mcp-upload-large.ts, src/platform/
// r2-presign.ts): node scripts/check.mjs large-upload. The signer against
// AWS's published SigV4 query-string example; the real worker (src/worker.ts)
// with D1 on Node's SQLite, a fake R2, an S3 endpoint that checks each
// signature as R2 does (signed headers, expiry), and a fake company DO that
// runs the real /sign and /done; then the one shell command of uploadLink's
// answer, run for real with this machine's sh and zsh (macOS: BSD find, wc,
// xargs, tar; the same flags work with GNU's) against a local server. Also:
// paying lifts the per-file cap of a file put and the daily byte caps of
// the upload routes, and the answer texts of uploadLink's upload.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { pruneMcpUploads, receiveUpload } from "../src/mcp/mcp-upload";
import { DOC_REASON, MAX_SESSION_FILES, SESSION_MS, SWEEP_AFTER_MS, finishLargeUpload, parseFileList, signLargeUpload, sweepLargeUploads } from "../src/mcp/mcp-upload-large";
import { objectUrl, presignUrl } from "../src/platform/r2-presign";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { MCP_UPLOAD_BYTES_PER_DAY, capDay } from "../src/platform/caps";
import { FILE_FREE_BYTES, MAX_FILE_BYTES, R2_PUT_MAX_BYTES, ScopedFiles, forgetBlocked } from "../src/capabilities/files/files";
import { forgetPaidAccounts } from "../src/platform/paid-limits";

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
const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
for (const k of ["warn", "error", "info"] as const) console[k] = () => {};
const MB = 1024 * 1024;

// ---------- The signer ----------

await test("the signer: AWS's published SigV4 query-string example (GET examplebucket/test.txt, 24 May 2013)", async () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = await presignUrl({
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    expires: 86400,
    region: "us-east-1",
    now: new Date("2013-05-24T00:00:00Z")
  });
  assert.equal(
    url,
    "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
  );
  await assert.rejects(presignUrl({ method: "PUT", url: "https://x.test/a", accessKeyId: "a", secretAccessKey: "b", expires: 7 * 86400 + 1 }), /604800/);
});

const R2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "files-test", R2_BUCKET_EU: "files-eu-test", R2_ACCESS_KEY_ID: "AKTEST", R2_SECRET_ACCESS_KEY: "test-secret-not-real" };

await test("R2's addresses: the default endpoint, the EU jurisdiction's for EU companies, keys with spaces encoded once", () => {
  assert.equal(objectUrl(R2, null, "c1/files/a b/c.mp4"), "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/files-test/c1/files/a%20b/c.mp4");
  assert.equal(objectUrl(R2, "eu", "c1/files/x.mp4"), "https://0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com/files-eu-test/c1/files/x.mp4");
  assert.throws(() => objectUrl({ ...R2, R2_SECRET_ACCESS_KEY: "" }, null, "k"), /isn't set up/);
  const w = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8"));
  // The bucket names next to their bindings, in each environment
  for (const e of [w, w.env.prod]) {
    const byBinding = Object.fromEntries(e.r2_buckets.map((b: any) => [b.binding, b.bucket_name]));
    assert.equal(e.vars.R2_BUCKET, byBinding.FILES);
    assert.equal(e.vars.R2_BUCKET_EU, byBinding.FILES_EU);
    assert.match(e.vars.R2_ACCOUNT_ID, /^[0-9a-f]{32}$/);
  }
});

await test("the file list: GNU and BSD wc, the total lines, paths with spaces", () => {
  const { files, bad } = parseFileList("     123 ./a b.mp4\n4567 ./sub/c.mov\n    4690 total\n12 ./total\r\nnonsense\n");
  assert.deepEqual(files, [
    { path: "./a b.mp4", size: 123 },
    { path: "./sub/c.mov", size: 4567 },
    { path: "./total", size: 12 }
  ]);
  assert.deepEqual(bad, ["nonsense"]);
});

// ---------- D1, the worker, R2 and its S3 endpoint ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    },
    _exec: () => (/\bRETURNING\b/i.test(q) ? { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })) } : (db.prepare(q).run(...args), { results: [] }))
  });
  return {
    prepare: (q: string) => stmt(q),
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
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT, trial_ends_at TEXT);
`);
for (const m of [
  "0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref", "0051_onboarding",
  "0044_routine_triggers", "0027_stripe_connect", "0065_domain_sales", "0055_wallet", "0070_company_identity", "0105_session_sign_in",
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0146_app_user_domains",
  "0093_domain_import", "0096_company_repo", "0106_company_app", "0107_dashboard_links", "0072_members", "0085_company_audit", "0108_company_parent",
  "0022_files", "0030_company_usage", "0120_file_total", "0091_mcp_call_error", "0125_mcp_file_transfer", "0188_company_region", "0192_mcp_upload_large"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
for (const [id, email] of [["u1", "free@example.com"], ["u2", "paid@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, nowIso, nowIso);
}
// c1: no card (tier free), never paid; c2: a card and a wallet top-up
for (const [id, owner, slug] of [["c1", "u1", "free-co"], ["c2", "u2", "paid-co"]]) {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`).run(id, owner, slug, slug, nowIso);
}
main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u2', 'topup', 20000000, 'pi:pi_1', 'pi_1', ?)`).run(nowIso);
const PAID: Record<string, boolean> = { c1: false, c2: true };

let PORT = 0;
const ORIGIN = "https://openpolsia.com";
function connect(userId: string) {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude Code', ?)`).run(grant, userId, nowIso);
  return { userId, grantId: grant, client: "Claude Code", origin: ORIGIN } as McpCaller;
}

/** R2: objects with their bytes, or a size only (a large one, never read) */
class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array | null; size: number; type?: string; at: number }>();
  gets = 0;
  async get(key: string) {
    this.gets++;
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.size, uploaded: new Date(o.at), httpMetadata: { contentType: o.type }, body: new Response((o.bytes ?? new Uint8Array(o.size)) as any).body! };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.size, uploaded: new Date(o.at), httpMetadata: { contentType: o.type } } : null;
  }
  async put(key: string, value: any, opts: any = {}) {
    const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, { bytes, size: bytes.byteLength, type: opts?.httpMetadata?.contentType, at: Date.now() });
    return { key, size: bytes.byteLength };
  }
  async list(o: { prefix?: string } = {}) {
    return { objects: [...this.objects.entries()].filter(([k]) => k.startsWith(o.prefix || "")).map(([key, v]) => ({ key, size: v.size, uploaded: new Date(v.at) })), truncated: false, delimitedPrefixes: [] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
}
const r2 = new FakeR2();
const fileIdx = fileObjects(DB);

/** R2's S3 API as it checks a presigned request: the signature over the
 *  signed headers as sent, the expiry. null: accepted */
async function s3Refusal(method: string, raw: string, headers: Headers): Promise<string | null> {
  const u = new URL(raw);
  const p = u.searchParams;
  const date = p.get("X-Amz-Date") || "";
  const expires = Number(p.get("X-Amz-Expires"));
  const at = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
  if (!(Date.now() <= at + expires * 1000)) return "AccessDenied: Request has expired";
  if (!String(p.get("X-Amz-Credential")).startsWith(R2.R2_ACCESS_KEY_ID + "/")) return "InvalidAccessKeyId";
  const names = String(p.get("X-Amz-SignedHeaders")).split(";").filter((n) => n !== "host");
  const again = await presignUrl({ method: method as "PUT", url: u.origin + u.pathname, accessKeyId: R2.R2_ACCESS_KEY_ID, secretAccessKey: R2.R2_SECRET_ACCESS_KEY, expires, headers: Object.fromEntries(names.map((n) => [n, headers.get(n) ?? ""])), now: new Date(at) });
  return new URL(again).searchParams.get("X-Amz-Signature") === p.get("X-Amz-Signature") ? null : "SignatureDoesNotMatch";
}
const keyOf = (raw: string) => {
  const parts = decodeURIComponent(new URL(raw).pathname).split("/").slice(1);
  assert.ok(parts[0] === R2.R2_BUCKET || parts[0] === R2.R2_BUCKET_EU, "a files bucket");
  return parts.slice(1).join("/");
};
/** A PUT to a signed link, as curl -T or a browser sends it */
async function s3Put(url: string, bytes: Uint8Array | { size: number }, type: string, length?: number): Promise<number> {
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
  const h = new Headers({ "content-type": type, "content-length": String(length ?? size) });
  if (await s3Refusal("PUT", url, h)) return 403;
  r2.objects.set(keyOf(url), { bytes: bytes instanceof Uint8Array ? bytes : null, size, type, at: Date.now() });
  return 200;
}
let copies = 0;
// Our own requests to R2 (CopyObject for the trash of a large file), checked the same way
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (/\.r2\.cloudflarestorage\.com\//.test(url) && init.method === "PUT" && init.headers?.["x-amz-copy-source"]) {
    const h = new Headers(init.headers);
    const no = await s3Refusal("PUT", url, h);
    if (no) return new Response(`<Error><Code>${no}</Code></Error>`, { status: 403 });
    const from = decodeURIComponent(h.get("x-amz-copy-source")!).split("/").slice(2).join("/");
    const o = r2.objects.get(from);
    if (!o) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    r2.objects.set(keyOf(url), { ...o, at: Date.now() });
    copies++;
    return new Response("<CopyObjectResult></CopyObjectResult>");
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

// ---------- The company DO ----------

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
const billed: Record<string, number[]> = { c1: [], c2: [] };
const metered: Record<string, number> = { c1: 0, c2: 0 };
function companyOf(id: string) {
  if (!fakes[id]) {
    const co = fakeCompany({ companyId: id });
    co.sql.exec(DOC_REV_SQL);
    co.sql.exec("CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)");
    fakes[id] = co;
  }
  return fakes[id];
}
const appsOf = (id: string) => {
  const apps: any = companyOf(id).apps;
  return new Proxy(apps, {
    get(t, k) {
      if (k === "noteFilesDelta") return (n: number) => billed[id].push(n);
      if (k === "edgeReport") return async (r: any) => (metered[id] += Number(r.usage?.[0]?.m?.r2_class_a) || 0);
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
};
let env: any;
const depsOf = (id: string) => {
  const row = q(`SELECT slug, name FROM "company" WHERE id = ?`, id)[0];
  return { sql: companyOf(id).sql, db: DB, env, apps: appsOf(id), companyId: id, companySlug: row.slug, companyName: row.name, paid: PAID[id], mailDryRun: true } as any;
};
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    ...fileIdx.door(id),
    mcpUpload: async (caller: McpCaller, u: any, body: ReadableStream<Uint8Array>) => receiveUpload(depsOf(id), caller, u, body),
    mcpUploadSign: async (caller: McpCaller, x: any) => signLargeUpload(depsOf(id), caller, structuredClone(x)),
    mcpUploadDone: async (x: any) => finishLargeUpload(depsOf(id), structuredClone(x)),
    fetch: async () => Response.json({ ok: true })
  })
};
env = { DB, COMPANY_DO, FILES: r2, ...R2, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(new URL(path, ORIGIN), { redirect: "manual", ...init } as RequestInit);
  req.headers.set("cf-connecting-ip", "203.0.113.7");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
const free = connect("u1");
const paid = connect("u2");
const ownerOf = (id: string) => (id === "c1" ? free : paid);
async function uploadLink(id: string, args: Record<string, unknown>) {
  const out: any = await mcpRunTool(mcpContext(depsOf(id), ownerOf(id)), "uploadLink", args);
  const data = JSON.parse(out.content[0].text);
  assert.ok(data.url, JSON.stringify(data).slice(0, 300));
  return data;
}
const linkPath = (url: string) => new URL(url).pathname;
const sign = async (link: string, list: string) => {
  const res = await call(linkPath(link) + "/sign", { method: "POST", body: list });
  const text = await res.text();
  const lines = text.trim().split("\n").map((l) => l.split("\t"));
  return { status: res.status, text, lines, put: lines.filter((l) => l[0] === "put"), doc: lines.filter((l) => l[0] === "doc"), no: lines.filter((l) => l[0] === "no") };
};
const done = async (link: string) => {
  const res = await call(linkPath(link) + "/done", { method: "POST" });
  return { status: res.status, text: await res.text() };
};
const linkRow = (link: string) => {
  const token = new URL(link).pathname.split("/").pop()!;
  return q(`SELECT * FROM mcp_upload WHERE token_hash = ?`, createHash("sha256").update("mcp-upload:" + token).digest("hex"))[0];
};
const notes = (id: string) => ([...companyOf(id).sql.exec("SELECT content FROM chat_message ORDER BY created_at")] as any[]).map((r) => String(r.content));
const total = (id: string) => fileIdx.door(id).fileIndex(id, { op: "total" }).then(Number);
const fresh = () => {
  main.prepare(`DELETE FROM daily_cap`).run();
  forgetPaidAccounts();
  forgetBlocked();
};

// ---------- uploadLink's answer ----------

await test("uploadLink's answer: the one command for large files, for company folders only; not with replace, not for apps/, not without R2's keys", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "videos" });
  assert.match(a.largeFiles, /\/sign"/);
  assert.match(a.largeFiles, /xargs -0 -n 3 -P 4/);
  assert.match(a.largeFiles, /\/done"$/);
  assert.match(a.largeNote, /5 GB a file with a card, 100 MB without/);
  assert.equal((await uploadLink("c2", { folder: "apps/blog" })).largeFiles, undefined);
  assert.equal((await uploadLink("c2", { folder: "videos", replace: true })).largeFiles, undefined);
  assert.match((await uploadLink("c2", { folder: "videos", path: "a.mp4" })).note, /Over 25 MB: get a link without path/);
  const keep = env.R2_SECRET_ACCESS_KEY;
  env.R2_SECRET_ACCESS_KEY = "";
  try {
    assert.equal((await uploadLink("c2", { folder: "videos" })).largeFiles, undefined);
  } finally {
    env.R2_SECRET_ACCESS_KEY = keep;
  }
});

// ---------- /sign ----------

await test("/sign, paid company: a 3 GB file signed (its type and size in the signature, the link until the session's end); small files to the normal upload; apps/, .. and the 5 GB limit refused", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "" });
  const s = await sign(a.url, ["3221225472 ./videos/launch day.mp4", "1200 ./notes.md", `${R2_PUT_MAX_BYTES + 1} ./huge.mov`, "5000000 ./apps/blog/hero.mp4", "5000000 ./../x.mp4", "  3226425472 total", ""].join("\n"));
  assert.equal(s.status, 200, s.text);
  assert.equal(s.put.length, 1, s.text);
  const [, path, type, url] = s.put[0];
  assert.equal(path, "videos/launch day.mp4");
  assert.equal(type, "video/mp4");
  assert.match(url, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\/files-test\/c2\/files\/videos\/launch%20day\.mp4\?/);
  const p = new URL(url).searchParams;
  assert.equal(p.get("X-Amz-SignedHeaders"), "content-length;content-type;host");
  assert.ok(Number(p.get("X-Amz-Expires")) <= SESSION_MS / 1000 && Number(p.get("X-Amz-Expires")) > SESSION_MS / 1000 - 60);
  assert.deepEqual(s.doc, [["doc", "notes.md", DOC_REASON]]);
  const why = Object.fromEntries(s.no.map((l) => [l[1], l[2]]));
  assert.match(why["huge.mov"], /at most 5 GB/);
  assert.match(why["apps/blog/hero.mp4"], /app folders take the normal upload/);
  assert.match(why["../x.mp4"], /\.\./);
  // The session: the link works 6 hours now, for its one normal upload too
  const row = linkRow(a.url);
  assert.ok(row.session_until > Date.now() + SESSION_MS - 60_000);
  assert.equal(row.expires_at, row.session_until);
  // R2 refuses another size or type than signed (as SigV4 does for signed headers)
  assert.equal(await s3Put(url, { size: 3221225472 }, "video/mp4", 3221225473), 403);
  assert.equal(await s3Put(url, { size: 3221225472 }, "text/html"), 403);
  assert.equal(await later(SESSION_MS + 1000, () => s3Put(url, { size: 3221225472 }, "video/mp4")), 403, "expired");
});

await test("/sign without a card: 100 MB a file, the 100 MB of all files and 50 MB a day, counted on the declared sizes", async () => {
  fresh();
  const a = await uploadLink("c1", { folder: "media" });
  const s = await sign(a.url, ["150000000 ./big.mp4", "30000000 ./one.mp4", "30000000 ./two.mp4"].join("\n"));
  assert.equal(s.put.length, 0, "all refused once the day's 50 MB would pass: " + s.text);
  const why = Object.fromEntries(s.no.map((l) => [l[1], l[2]]));
  assert.match(why["big.mp4"], /at most 100 MB for a company without a card \(with one: 5 GB\)/);
  assert.match(why["one.mp4"], /would pass 50 MB today/);
  assert.equal(linkRow(a.url).session_until, null, "nothing signed: no session");
  const s2 = await sign(a.url, "30000000 ./one.mp4\n");
  assert.equal(s2.put.length, 1, s2.text);
  // The quota: 100 MB in all, the session's signed ones counted
  main.prepare(`DELETE FROM daily_cap`).run();
  const s3 = await sign(a.url, "80000000 ./three.mp4\n");
  assert.match(s3.no[0]?.[2] ?? "", /over 100 MB \(without a card/, s3.text);
});

await test("a refused /sign leaves the link as it was: an app folder's link, a replace link; the normal upload still works", async () => {
  fresh();
  const app = await uploadLink("c2", { folder: "apps/blog" });
  const r = await call(linkPath(app.url) + "/sign", { method: "POST", body: "5000000 ./hero.mp4\n" });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /company files, not an app's folder/);
  const rep = await uploadLink("c2", { folder: "videos", replace: true });
  assert.equal((await call(linkPath(rep.url) + "/sign", { method: "POST", body: "5000000 ./a.mp4\n" })).status, 400);
  // Only documents: nothing signed, the link untouched
  const docs = await uploadLink("c2", { folder: "notes" });
  const s = await sign(docs.url, "12 ./a.md\n");
  assert.equal(s.doc.length, 1);
  assert.equal(linkRow(docs.url).session_until, null);
  for (const l of [app, docs]) {
    const put = await call(linkPath(l.url) + "?path=a.md", { method: "PUT", body: "# hello" });
    assert.equal(put.status, 200, await put.text());
  }
  // Garbage, and the wrong method
  assert.equal((await call(linkPath(rep.url) + "/sign", { method: "POST", body: "hello\n" })).status, 400);
  assert.equal((await call(linkPath(rep.url) + "/sign", { method: "GET" })).status, 405);
  assert.equal((await call("/mcp/upload/opup_" + "A".repeat(43) + "/sign", { method: "POST", body: "1 ./a" })).status, 404);
});

await test("/sign needs the grant as an upload does: a revoked connection is refused", async () => {
  fresh();
  const who = connect("u2");
  const out: any = await mcpRunTool(mcpContext(depsOf("c2"), who), "uploadLink", { folder: "x" });
  const url = JSON.parse(out.content[0].text).url;
  main.prepare(`UPDATE mcp_grant SET revoked_at = ? WHERE id = ?`).run(nowIso, who.grantId);
  const r = await call(linkPath(url) + "/sign", { method: "POST", body: "5000000 ./a.mp4\n" });
  assert.equal(r.status, 403);
});

// ---------- PUT, /done ----------

await test("/done: what landed is indexed and billed as a put (+ one class A write each), the company chat hears once; again: nothing twice", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "videos" });
  const bytes = randomBytes(3 * MB);
  const s = await sign(a.url, `${bytes.byteLength} ./a.mp4\n${6 * MB} ./b.mp4\n`);
  assert.equal(s.put.length, 2, s.text);
  const before = await total("c2");
  billed.c2.length = 0;
  metered.c2 = 0;
  assert.equal(await s3Put(s.put[0][3], bytes, "video/mp4"), 200);
  const d1 = await done(a.url);
  assert.equal(d1.status, 200);
  assert.match(d1.text, /^Saved 1 file \(3 MB\) in videos\//);
  assert.match(d1.text, /Not here yet \(1\): b\.mp4/);
  assert.equal((await total("c2")) - before, bytes.byteLength, "indexed");
  assert.deepEqual(billed.c2, [bytes.byteLength], "billed from its size at once");
  assert.equal(metered.c2, 1, "one class A write");
  assert.deepEqual(notes("c2").filter((n) => /uploaded.*videos/.test(n)), ["(Note: An outside agent (MCP) uploaded 1 file to `videos/`.)"]);
  // Again: the same answer, nothing counted twice
  const d2 = await done(a.url);
  assert.match(d2.text, /^Saved 1 file/);
  assert.deepEqual(billed.c2, [bytes.byteLength]);
  assert.equal(metered.c2, 1);
  assert.equal(notes("c2").filter((n) => /uploaded.*videos/.test(n)).length, 1);
  assert.equal(r2.objects.get("c2/files/videos/a.mp4")?.type, "video/mp4");
});

await test("/done: an object larger than signed for (R2 not keeping the length) is deleted and said; one over the free quota too", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "big" });
  const s = await sign(a.url, `${3 * MB} ./a.bin\n`);
  // As if R2 had taken more than the signed length
  r2.objects.set("c2/files/big/a.bin", { bytes: null, size: 3 * MB + 1, at: Date.now() });
  const d = await done(a.url);
  assert.match(d.text, /Not saved: a\.bin: 3 MB arrived, more than the 3 MB signed for: deleted/);
  assert.ok(!r2.objects.has("c2/files/big/a.bin"));
  assert.ok(s.put.length === 1);
  // Free: 100 MB in all, checked again when it lands
  const f = await uploadLink("c1", { folder: "q" });
  const fs = await sign(f.url, `${40 * MB} ./x.bin\n`);
  assert.equal(fs.put.length, 1, fs.text);
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c1", tier: "free", scope: { kind: "company" } });
  await files.put("filler.bin", new Uint8Array(FILE_FREE_BYTES - (await total("c1")) - 10 * MB));
  assert.equal(await s3Put(fs.put[0][3], { size: 40 * MB }, fs.put[0][2]), 200);
  const fd = await done(f.url);
  assert.match(fd.text, /Not saved: x\.bin: The files of this company would be over 100 MB.*: deleted/);
  assert.ok(!r2.objects.has("c1/files/q/x.bin"));
  await files.delete("filler.bin");
});

await test("a file already at the path goes to the trash before its link is given (a large one copied by R2 itself, never streamed here)", async () => {
  fresh();
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  await files.put("tr/small.mp4", randomBytes(3 * MB));
  // A large one: its row, and R2 holding it (bytes never read)
  r2.objects.set("c2/files/tr/large.mp4", { bytes: null, size: 2 * MAX_FILE_BYTES, type: "video/mp4", at: Date.now() });
  await fileIdx.door("c2").fileIndex("c2", { op: "put", rows: [{ key: "c2/files/tr/large.mp4", size: 2 * MAX_FILE_BYTES, ver: "v1" }], at: nowIso });
  const gets = r2.gets;
  const a = await uploadLink("c2", { folder: "tr" });
  const s = await sign(a.url, `${4 * MB} ./small.mp4\n${3 * MAX_FILE_BYTES} ./large.mp4\n`);
  assert.equal(s.put.length, 2, s.text);
  assert.equal(copies, 1, "the large one copied by R2");
  assert.equal(r2.gets - gets, 1, "only the small one read here");
  assert.ok(!r2.objects.has("c2/files/tr/large.mp4") && !r2.objects.has("c2/files/tr/small.mp4"));
  const trash = [...companyOf("c2").sql.exec("SELECT id, kind, name, data FROM trash ORDER BY name")] as any[];
  const names = trash.map((t) => t.name);
  assert.ok(names.includes("tr/large.mp4") && names.includes("tr/small.mp4"), JSON.stringify(names));
  for (const t of trash.filter((t) => t.name.startsWith("tr/"))) assert.ok(r2.objects.has(JSON.parse(t.data).key), "kept under its trash key");
  assert.equal(await s3Put(s.put.find((l) => l[1] === "large.mp4")![3], { size: 3 * MAX_FILE_BYTES }, "video/mp4"), 200);
  const d = await done(a.url);
  assert.match(d.text, /What these paths held before is in the trash/);
  assert.match(notes("c2").at(-1)!, /uploaded 1 file to `tr\/` and moved 1 earlier version to the trash/);
});

// ---------- The cron ----------

await test("the cron: a session nobody finished with /done is indexed and billed after its end, the rest marked missing, then closed; prune keeps open sessions", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "forgot" });
  const s = await sign(a.url, `${5 * MB} ./a.mp4\n${5 * MB} ./b.mp4\n`);
  await s3Put(s.put[0][3], { size: 5 * MB }, "video/mp4");
  // (the other tests' sessions out of the way)
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(a.url).token_hash);
  billed.c2.length = 0;
  metered.c2 = 0;
  const before = await total("c2");
  assert.equal(await sweepLargeUploads(env), 0, "not before the session's end and the margin");
  await later(SESSION_MS + 60_000, async () => {
    await pruneMcpUploads(DB);
    assert.equal(await sweepLargeUploads(env), 0, "the margin: a PUT may still be sending");
  });
  await later(25 * 3600_000, async () => {
    // prune (a day after expiry) never takes a session that isn't closed
    await pruneMcpUploads(DB);
    assert.ok(linkRow(a.url), "kept while open");
    assert.equal(await sweepLargeUploads(env), 1);
  });
  assert.equal((await total("c2")) - before, 5 * MB);
  assert.deepEqual(billed.c2, [5 * MB]);
  assert.equal(metered.c2, 1);
  const row = linkRow(a.url);
  assert.ok(row.closed_at);
  const parts = q(`SELECT rel, state FROM mcp_upload_part WHERE token_hash = ? ORDER BY rel`, row.token_hash);
  assert.deepEqual(parts, [{ rel: "a.mp4", state: "saved" }, { rel: "b.mp4", state: "missing" }]);
  // Closed: /done only tells; /sign refused
  assert.match((await done(a.url)).text, /Never sent \(1\): b\.mp4/);
  assert.equal((await sign(a.url, `${5 * MB} ./c.mp4\n`)).status, 410);
  await later(25 * 3600_000 + SESSION_MS, () => pruneMcpUploads(DB));
  assert.equal(linkRow(a.url), undefined, "pruned once closed");
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_upload_part WHERE token_hash = ?`, row.token_hash)[0].n, 0);
});

await test("the cron gives back what /sign took of the day's limits for a file that never came (without a card: the 50 MB and the file writes)", async () => {
  fresh();
  const a = await uploadLink("c1", { folder: "half" });
  const s = await sign(a.url, `${5 * MB} ./a.mp4\n${7 * MB} ./b.mp4\n`);
  assert.equal(s.put.length, 2, s.text);
  const cap = (kind: string) => Number(q(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`, capDay(), kind)[0]?.n ?? 0);
  assert.equal(cap("mcp_upload:c1"), 12 * MB);
  assert.equal(cap("files_write:c1"), 2);
  await s3Put(s.put.find((l) => l[1] === "a.mp4")![3], { size: 5 * MB }, "video/mp4");
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(a.url).token_hash);
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env), 1));
  assert.equal(cap("mcp_upload:c1"), 5 * MB, "b.mp4's 7 MB given back");
  assert.equal(cap("files_write:c1"), 1);
});

await test("the cron's pass looks again at what was saved: a second PUT that grew a file within its signed size is billed by the difference", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "again" });
  const s = await sign(a.url, `${4 * MB} ./a.mp4\n`);
  r2.objects.set("c2/files/again/a.mp4", { bytes: null, size: 3 * MB, at: Date.now() });
  await done(a.url);
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(a.url).token_hash);
  billed.c2.length = 0;
  r2.objects.set("c2/files/again/a.mp4", { bytes: null, size: 4 * MB, at: Date.now() });
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, () => sweepLargeUploads(env));
  assert.deepEqual(billed.c2, [1 * MB]);
  assert.ok(s.put.length === 1);
});

await test("a session takes at most 1000 files", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "many" });
  const list = Array.from({ length: MAX_SESSION_FILES + 2 }, (_, i) => `${3 * MB} ./f${i}.bin`).join("\n");
  const s = await sign(a.url, list);
  assert.equal(s.put.length, MAX_SESSION_FILES);
  assert.equal(s.no.length, 2);
  assert.match(s.no[0][2], /at most 1000 files/);
});

// ---------- Paying lifts the limits on the other routes ----------

await test("paid: a file put takes up to 5 GB (an app's env.FILES, a server copy), without a card 100 MB; R2's 5 GB for everyone", async () => {
  const of = (tier: "free" | "paid") => new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: tier === "paid" ? "c2" : "c1", tier, scope: { kind: "company" } });
  const stream = () => new Response(new Uint8Array(10) as any).body!;
  // (the cap is checked before a byte is read: a short stream then fails its length)
  await assert.rejects(of("free").put("x.bin", stream(), { size: MAX_FILE_BYTES + 1 }), /at most 100 MB/);
  await assert.rejects(of("paid").put("x.bin", stream(), { size: MAX_FILE_BYTES + 1 }), (e: any) => !/at most/.test(e.message) && /10 bytes, not the size given/.test(e.message));
  await assert.rejects(of("paid").put("x.bin", stream(), { size: R2_PUT_MAX_BYTES + 1 }), /at most 5 GB/);
});

await test("paid: no daily byte cap on uploadLink's upload and the drop zone (receiveUpload); without a card the 50 MB stay", async () => {
  fresh();
  for (const id of ["c1", "c2"]) main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(capDay(), `mcp_upload:${id}`, MCP_UPLOAD_BYTES_PER_DAY);
  const up = (id: string, dropZone?: { noteId: string }) => receiveUpload(depsOf(id), ownerOf(id), { folder: "cap", replace: false, path: `n${Math.random()}.md`, ...(dropZone ? { dropZone } : {}) }, new Response("# note" as any).body!);
  assert.equal((await up("c2")).status, 200);
  assert.equal((await up("c2", { noteId: "z1" })).status, 200);
  assert.equal((await up("c1")).status, 429);
  assert.equal((await up("c1", { noteId: "z2" })).status, 429);
});

await test("uploadLink's answer texts: a large binary file is \"binary\", and only text is offered to readFile", async () => {
  fresh();
  const big = randomBytes(2 * MB);
  const out = await receiveUpload(depsOf("c2"), paid, { folder: "texts", replace: false, path: "data.zip" }, new Response(big as any).body!);
  const saved: any = (out.body.saved as any[])[0];
  assert.match(saved.line, /company file \((binary|a \.zip file)\)/, saved.line);
  assert.doesNotMatch(saved.where, /readFile/);
  const raw = await receiveUpload(depsOf("c2"), paid, { folder: "texts", replace: false, path: "blob.dat" }, new Response(randomBytes(2 * MB) as any).body!);
  assert.match((raw.body.saved as any[])[0].line, /company file \(binary\)/);
  assert.match((raw.body.saved as any[])[0].where, /listFiles with path gives a download link/);
  const text = await receiveUpload(depsOf("c2"), paid, { folder: "texts", replace: false, path: "log.txt" }, new Response(new Uint8Array(2 * MB).fill(97) as any).body!);
  assert.match((text.body.saved as any[])[0].where, /readFile reads it as text/);
});

// ---------- The one shell command, for real ----------

await test("the one shell command of uploadLink's answer, run with this machine's sh and zsh: large files to their links, small ones by the normal upload, then /done", async () => {
  // The worker and the S3 endpoint on one local server
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = `http://127.0.0.1:${PORT}${req.url}`;
    const headers = new Headers(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    if (req.url!.startsWith("/" + R2.R2_BUCKET + "/")) {
      const no = await s3Refusal(req.method!, url, headers);
      if (no || Number(headers.get("content-length")) !== body.byteLength) {
        res.writeHead(403).end(`<Error><Code>${no || "BadDigest"}</Code></Error>`);
        return;
      }
      r2.objects.set(keyOf(url), { bytes: new Uint8Array(body), size: body.byteLength, type: headers.get("content-type") || undefined, at: Date.now() });
      res.writeHead(200).end();
      return;
    }
    const r = await call(req.url!, { method: req.method, headers, ...(body.byteLength ? { body } : {}) });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "text/plain" }).end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  PORT = (server.address() as any).port;
  env.R2_S3_ORIGIN = `http://127.0.0.1:${PORT}`;
  const dir = mkdtempSync(join(tmpdir(), "op-large-"));
  try {
    for (const shell of ["/bin/sh", "/bin/zsh"]) {
      if (spawnSync(shell, ["-c", "true"]).status !== 0) continue;
      fresh();
      const folder = join(dir, shell.split("/").pop()!);
      mkdirSync(join(folder, "sub dir"), { recursive: true });
      const a = randomBytes(2 * MB + 5);
      const b = randomBytes(3 * MB);
      writeFileSync(join(folder, "big video.mp4"), a);
      writeFileSync(join(folder, "sub dir", "clip 2.mov"), b);
      writeFileSync(join(folder, "notes.md"), "# Notes\nhello");
      writeFileSync(join(folder, "sub dir", "it's.txt"), "quote in the name");
      writeFileSync(join(folder, ".DS_Store"), "x");
      const out: any = await mcpRunTool(mcpContext(depsOf("c2"), { ...paid, origin: `http://127.0.0.1:${PORT}` }), "uploadLink", { folder: `shell-${shell.split("/").pop()}` });
      const answer = JSON.parse(out.content[0].text);
      const command = answer.largeFiles.replace("cd <your folder>", `cd '${folder}'`);
      // (not spawnSync: the server answering it runs in this process)
      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((ok) => {
        const c = spawn(shell, ["-c", command]);
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (x) => (stdout += x));
        c.stderr.on("data", (x) => (stderr += x));
        const t = setTimeout(() => c.kill(), 60_000);
        c.on("close", (status) => (clearTimeout(t), ok({ status, stdout, stderr })));
      });
      await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
      const said = run.stdout + run.stderr;
      assert.equal(run.status, 0, said);
      const top = `c2/files/shell-${shell.split("/").pop()}`;
      assert.deepEqual(r2.objects.get(`${top}/big video.mp4`)?.bytes && Buffer.from(r2.objects.get(`${top}/big video.mp4`)!.bytes!).equals(a), true, said);
      assert.ok(Buffer.from(r2.objects.get(`${top}/sub dir/clip 2.mov`)!.bytes!).equals(b), said);
      assert.equal(r2.objects.get(`${top}/sub dir/clip 2.mov`)?.type, "video/quicktime");
      assert.match(said, /Saved 2 files \(5 MB\) in shell-/, said);
      assert.doesNotMatch(said, /failed:/, said);
      const docs = ([...companyOf("c2").sql.exec("SELECT title, content FROM document WHERE title LIKE ?", `shell-${shell.split("/").pop()}/%`)] as any[]).map((r) => [r.title, r.content]).sort();
      assert.deepEqual(docs, [
        [`shell-${shell.split("/").pop()}/notes.md`, "# Notes\nhello"],
        [`shell-${shell.split("/").pop()}/sub dir/it's.txt`, "quote in the name"]
      ], said);
      assert.ok(![...r2.objects.keys()].some((k) => k.includes(".DS_Store")));
    }
  } finally {
    delete env.R2_S3_ORIGIN;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  ahead += ms;
  try {
    return await fn();
  } finally {
    ahead -= ms;
  }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
