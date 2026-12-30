// Checks for large uploads (src/mcp/mcp-upload-large.ts, src/platform/
// r2-presign.ts): node scripts/check.mjs large-upload. The signer against
// AWS's published SigV4 query-string example and an independent vector for
// a PUT with signed headers; the real worker (src/worker.ts)
// with D1 on Node's SQLite, a fake R2, an S3 endpoint that checks each
// signature as R2 does (signed headers, expiry), and a fake company DO that
// runs the real /sign and /done (links to staging, adopt: what others write
// at a path never touched; the cron's order, revoked links, late PUTs, two
// at once); then the one shell command of uploadLink's
// answer, run for real with this machine's sh and zsh (macOS: BSD find, wc,
// xargs, tar; the same flags work with GNU's) against a local server. Also:
// paying lifts the per-file cap of a file put and the daily byte caps of
// the upload routes, and the answer texts of uploadLink's upload. The drop
// zone's /sign and /done (mcp-upload-files.ts), and its view in headless
// Chrome (when there is one) under the host's CSP, against an S3 endpoint
// that answers preflights by the CORS rule the buckets get.
import { s3Parts } from "./s3-fakes";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { beginDropZone, onePathAtATime, pruneMcpUploads, receiveUpload } from "../src/mcp/mcp-upload";
import { APP_URL_SECONDS, APP_URLS_PER_HOUR, DOC_REASON, MAX_SESSION_FILES, PASS_HEADS, PATH_WAIT_MS, PENDING_LINE, SESSION_MS, SWEEP_AFTER_MS, TAR_MAX_BYTES, asRefusal, confirmAppUpload, doneText, finishLargeUpload, parseFileList, signAppUpload, signLargeUpload, sweepLargeUploads } from "../src/mcp/mcp-upload-large";
import { AppFiles } from "../src/capabilities/hosting/app-files";
import { R2CopyRefused, R2_COPY_TIMEOUT_MS, objectUrl, presignUrl, r2CopyObject, r2S3Origins } from "../src/platform/r2-presign";
import { resetCompanyRegions } from "../src/platform/company-region";
import { regionEnv } from "../src/platform/region-files";
import { UPLOAD_FILES_PATH, UPLOAD_META, UPLOAD_URI, uploadFilesCall } from "../src/mcp/mcp-upload-files";
import { appResources, readAppResource } from "../src/mcp/mcp-apps";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { MCP_UPLOAD_BYTES_PER_DAY, capDay } from "../src/platform/caps";
import { FILE_FREE_BYTES, MAX_FILE_BYTES, R2_PUT_MAX_BYTES, ScopedFiles, forgetBlocked } from "../src/capabilities/files/files";
import { forgetPaidAccounts } from "../src/platform/paid-limits";
import { RUNTIME_VERSION } from "../src/capabilities/hosting/app-runtime";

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

await test("the signer: a PUT with its Content-Type and Content-Length signed, a key with CJK, a space, +,=@~() and %41, against an independent SigV4 implementation (Python's hmac and quote, AWS's algorithm)", async () => {
  const url = await presignUrl({
    method: "PUT",
    url: objectUrl({ R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "files-test", R2_BUCKET_EU: "x", R2_ACCESS_KEY_ID: "AKTEST", R2_SECRET_ACCESS_KEY: "x" }, null, "c1/files/日本 語/a+b,=@~()%41.mp4"),
    accessKeyId: "AKTEST",
    secretAccessKey: "test-secret-not-real",
    expires: 3600,
    headers: { "Content-Type": "video/mp4", "content-length": "10" },
    now: new Date("2026-12-01T12:00:00Z")
  });
  assert.equal(
    url,
    "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/files-test/c1/files/%E6%97%A5%E6%9C%AC%20%E8%AA%9E/a%2Bb%2C%3D%40~%28%29%2541.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKTEST%2F20261201%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261201T120000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost&X-Amz-Signature=a4adaf86af0ae40c455bb55fbfa3946131da34938492482ff02fdc001a40ad79"
  );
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
/** Each read of one row takes this long */
let slowMs = 0;
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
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
  "0022_files", "0030_company_usage", "0120_file_total", "0091_mcp_call_error", "0125_mcp_file_transfer", "0188_company_region", "0192_mcp_upload_large", "0049_mcp_upload_files", "0193_upload_files_large", "0194_app_upload_url"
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
/** An object's ETag as R2 gives it: the MD5 of its bytes (one PUT; a
 *  copy keeps it); a size-only object gets one of its own */
function etagOf(o: { bytes: Uint8Array | null; etag?: string }) {
  o.etag ??= o.bytes ? createHash("md5").update(o.bytes).digest("hex") : crypto.randomUUID().replace(/-/g, "");
  return o.etag;
}
/** Which file it is: a copy in parts has an ETag of its own */
const contentOf = (o: { bytes: Uint8Array | null; etag?: string; content?: string }) => o.content ?? etagOf(o);
class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array | null; size: number; type?: string; at: number; etag?: string; content?: string; meta?: Record<string, string> }>();
  gets = 0;
  async get(key: string) {
    this.gets++;
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.size, etag: etagOf(o), uploaded: new Date(o.at), httpMetadata: { contentType: o.type }, customMetadata: o.meta, body: new Response((o.bytes ?? new Uint8Array(o.size)) as any).body! };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.size, etag: etagOf(o), uploaded: new Date(o.at), httpMetadata: { contentType: o.type }, customMetadata: o.meta } : null;
  }
  async put(key: string, value: any, opts: any = {}) {
    const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, { bytes, size: bytes.byteLength, type: opts?.httpMetadata?.contentType, meta: opts?.customMetadata, at: Date.now() });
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
  const own = [...p].filter(([k]) => !k.startsWith("X-Amz-"));
  const again = await presignUrl({ method: method as "PUT", url: u.origin + u.pathname + (own.length ? "?" + new URLSearchParams(own) : ""), accessKeyId: R2.R2_ACCESS_KEY_ID, secretAccessKey: R2.R2_SECRET_ACCESS_KEY, expires, headers: Object.fromEntries(names.map((n) => [n, headers.get(n) ?? ""])), now: new Date(at) });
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
/** CopyObject's time (a 5 GB copy takes a while): the object is at its key only after it */
let copyDelayMs = 0;
/** CopyObject to these keys fails (R2 not answering), once each */
const failCopyTo = new Set<string>();
/** CopyObject to these keys times out here, once each, while R2 still
 *  makes the copy a little later (the answer lost, not the copy) */
const timeOutCopyTo = new Set<string>();
/** Copies R2 finishes after their request was given up */
const landing: Promise<void>[] = [];
const realFetch = globalThis.fetch.bind(globalThis);
// Our own requests to R2 (CopyObject for the trash of a large file), checked the same way
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if ((/\.r2\.cloudflarestorage\.com\//.test(url) || (env?.R2_S3_ORIGIN && url.startsWith(env.R2_S3_ORIGIN + "/"))) && (init.method !== "PUT" || init.headers?.["x-amz-copy-source"])) {
    const h = new Headers(init.headers);
    const no = await s3Refusal(init.method, url, h);
    if (no) return new Response(`<Error><Code>${no}</Code></Error>`, { status: 403 });
    // (what a path holds, to the trash and back: a copy in parts)
    const parts = s3Parts(
      {
        get: (k) => (r2.objects.has(k) ? { size: r2.objects.get(k)!.size, etag: etagOf(r2.objects.get(k)!) } : undefined),
        set: (k, c) => {
          const o = r2.objects.get(c.from)!;
          r2.objects.set(k, { ...o, etag: c.etag, content: contentOf(o), type: c.contentType, meta: c.customMetadata, at: Date.now() });
          copies++;
        }
      },
      keyOf(url),
      init.method,
      new URL(url),
      h,
      init.body
    );
    if (parts) return parts;
    const from = decodeURIComponent(h.get("x-amz-copy-source")!).split("/").slice(2).join("/");
    if (copyDelayMs) await new Promise((r) => setTimeout(r, copyDelayMs));
    const o = r2.objects.get(from);
    if (!o) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    assert.ok(init.signal instanceof AbortSignal, "every copy has a timeout");
    if (failCopyTo.delete(keyOf(url))) return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
    if (timeOutCopyTo.delete(keyOf(url))) {
      const to = keyOf(url);
      landing.push(new Promise((r) => setTimeout(r, 30)).then(() => void r2.objects.set(to, { ...o, etag: etagOf(o), at: Date.now() })));
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    r2.objects.set(keyOf(url), { ...o, etag: etagOf(o), at: Date.now() });
    copies++;
    return new Response("<CopyObjectResult></CopyObjectResult>");
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

// ---------- The company DO ----------

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
const billed: Record<string, number[]> = { c1: [], c2: [] };
const metered: Record<string, number> = { c1: 0, c2: 0 };
/** The app each class A write was metered for ("" company files) */
const meteredFor: string[] = [];
/** Apps deleted or moved away (the company's apps.hasApp) */
const goneApps = new Set<string>();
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
      if (k === "hasApp") return (n: string) => !goneApps.has(n);
      if (k === "edgeReport") return async (r: any) => ((metered[id] += Number(r.usage?.[0]?.m?.r2_class_a) || 0), meteredFor.push(`${r.usage?.[0]?.app}/${r.usage?.[0]?.env}`));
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
    mcpUploadBegin: async (caller: McpCaller, folder: string) => beginDropZone(depsOf(id), caller, folder),
    appUploadUrl: async (x: any) => signAppUpload(depsOf(id), structuredClone(x)).catch(asRefusal),
    appUploadConfirm: async (x: any) => confirmAppUpload(depsOf(id), structuredClone(x)).catch(asRefusal),
    mcpUploadSign: async (caller: McpCaller, x: any) => signLargeUpload(depsOf(id), caller, structuredClone(x)),
    mcpUploadDone: async (x: any) => finishLargeUpload(depsOf(id), structuredClone(x)),
    fetch: async () => Response.json({ ok: true })
  })
};
env = regionEnv({ DB, COMPANY_DO, FILES: r2, FILES_EU: new FakeR2(), ...R2, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" });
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
/** Where a signed link writes: its staging key, never the file's path */
const stagingOf = (url: string) => keyOf(url);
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
  assert.match(a.largeFiles, /xargs -0 -r -n 3 -P 4/);
  assert.match(a.largeFiles, /^cd '<your folder>' && \{ /);
  assert.match(a.largeFiles, /while :; do R=\$\(curl -sS -X POST "\$L\/done"\).*Still saving:.*fi; \}$/);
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
  // (to a staging key of the company's: never the file's path)
  assert.match(url, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\/files-test\/mcp-large\/c2\/[0-9a-f]{16}\/[0-9a-f-]{36}\?/);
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

await test("/sign: photos and other binary files signed at any size, text of a document's size to the normal upload until its .tar.gz would be too big; the key length; a list over 2000 files says no for each extra one", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "phone" });
  const photos = Array.from({ length: 20 }, (_, i) => `${1.5 * MB} ./IMG_${i}.jpg`);
  const texts = Array.from({ length: 12 }, (_, i) => `${Math.round(1.8 * MB)} ./log${i}.txt`);
  const long = "日".repeat(140) + "/" + "日".repeat(140) + ".bin"; // (291 characters; 862 bytes as a key)
  const s = await sign(a.url, [...photos, "1000 ./a.pdf", "900 ./notes.md", ...texts, `${3 * MB} ./${long}`].join("\n"));
  assert.equal(s.status, 200, s.text);
  const put = new Set(s.put.map((l) => l[1]));
  for (let i = 0; i < 20; i++) assert.ok(put.has(`IMG_${i}.jpg`), "a photo is signed: " + s.text.slice(0, 300));
  assert.ok(put.has("a.pdf"));
  const docs = s.doc.map((l) => l[1]);
  assert.ok(docs.includes("notes.md"));
  // (the .tar.gz stays under TAR_MAX_BYTES: the rest of the text is signed)
  const tarred = texts.length - texts.filter((_, i) => put.has(`log${i}.txt`)).length;
  assert.equal(tarred, Math.floor((TAR_MAX_BYTES - 900) / Math.round(1.8 * MB)), s.text.slice(0, 400));
  assert.match(s.no.find((l) => l[1] === long)?.[2] ?? "", /path is too long/);
  // A list over 2000: each extra file said
  const b = await uploadLink("c2", { folder: "lots" });
  const many = await sign(b.url, Array.from({ length: MAX_SESSION_FILES * 2 + 3 }, (_, i) => `10 ./n${i}.md`).join("\n"));
  assert.equal(many.no.filter((l) => /at most 2000 files/.test(l[2])).length, 3, many.text.slice(-300));
});

await test("/sign: two at once can't pass the limits together; a file not signed after all gives its share back; nothing signed starts no session; a file saved in this session isn't signed again", async () => {
  fresh();
  const a = await uploadLink("c1", { folder: "two" });
  const [x, y] = await Promise.all([sign(a.url, `${30 * MB} ./x.mp4\n`), sign(a.url, `${30 * MB} ./y.mp4\n`)]);
  assert.equal(x.put.length + y.put.length, 1, x.text + y.text);
  assert.match((x.no[0] ?? y.no[0])[2], /would pass 50 MB today/);
  const cap = (kind: string) => Number(q(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`, capDay(), kind)[0]?.n ?? 0);
  assert.equal(cap("mcp_upload:c1"), 30 * MB);
  // A signing error: its share back, no session
  fresh();
  const b = await uploadLink("c1", { folder: "err" });
  const keep = env.R2_ACCESS_KEY_ID;
  env.R2_ACCESS_KEY_ID = undefined;
  try {
    const s = await sign(b.url, `${5 * MB} ./e.mp4\n`);
    assert.equal(s.put.length, 0, s.text);
  } finally {
    env.R2_ACCESS_KEY_ID = keep;
  }
  assert.equal(cap("mcp_upload:c1"), 0);
  assert.equal(cap("files_write:c1"), 0);
  assert.equal(linkRow(b.url).session_until, null);
  // Saved: not signed again (nor counted again)
  fresh();
  const c = await uploadLink("c2", { folder: "once" });
  const s1 = await sign(c.url, `${3 * MB} ./o.mp4\n`);
  await s3Put(s1.put[0][3], { size: 3 * MB }, "video/mp4");
  await done(c.url);
  const s2 = await sign(c.url, `${3 * MB} ./o.mp4\n`);
  assert.match(s2.no[0]?.[2] ?? "", /already saved in this session/, s2.text);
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
  assert.equal(metered.c2, 2, "R2's class A writes: its PUT and the copy to its path");
  assert.deepEqual(notes("c2").filter((n) => /uploaded.*videos/.test(n)), ["(Note: An outside agent (MCP) uploaded 1 file to `videos/`.)"]);
  // Again: the same answer, nothing counted twice
  const d2 = await done(a.url);
  assert.match(d2.text, /^Saved 1 file/);
  assert.deepEqual(billed.c2, [bytes.byteLength]);
  assert.equal(metered.c2, 2);
  assert.equal(notes("c2").filter((n) => /uploaded.*videos/.test(n)).length, 1);
  assert.equal(r2.objects.get("c2/files/videos/a.mp4")?.type, "video/mp4");
});

await test("/done: staging of another size than signed (not its link's PUT) is deleted, the path's own file never touched; one over the free quota too", async () => {
  fresh();
  const files2 = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  const own = randomBytes(5 * MB);
  await files2.put("big/a.bin", own);
  const a = await uploadLink("c2", { folder: "big" });
  const s = await sign(a.url, `${3 * MB} ./a.bin\n`);
  // As if something else than the link had written its staging
  r2.objects.set(stagingOf(s.put[0][3]), { bytes: null, size: 3 * MB + 1, at: Date.now() });
  const d = await done(a.url);
  assert.match(d.text, /Not saved: a\.bin: 3 MB arrived, not the 3 MB signed for/);
  assert.ok(!r2.objects.has(stagingOf(s.put[0][3])), "staging deleted");
  assert.ok(Buffer.from(r2.objects.get("c2/files/big/a.bin")!.bytes!).equals(own), "the path's file as it was");
  // Free: 100 MB in all, checked again when it lands
  const f = await uploadLink("c1", { folder: "q" });
  const fs = await sign(f.url, `${40 * MB} ./x.bin\n`);
  assert.equal(fs.put.length, 1, fs.text);
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c1", tier: "free", scope: { kind: "company" } });
  await files.put("filler.bin", new Uint8Array(FILE_FREE_BYTES - (await total("c1")) - 10 * MB));
  assert.equal(await s3Put(fs.put[0][3], { size: 40 * MB }, fs.put[0][2]), 200);
  const fd = await done(f.url);
  assert.match(fd.text, /Not saved: x\.bin: the files of this company would be over 100 MB: deleted/);
  assert.ok(!r2.objects.has("c1/files/q/x.bin") && !r2.objects.has(stagingOf(fs.put[0][3])));
  await files.delete("filler.bin");
  await files2.delete("big/a.bin");
});

await test("what the path holds goes to the trash only when its new file is saved (a large one copied by R2 itself, never streamed here): a copy first, the new file copied over it, the path never empty; a copy that fails leaves all as it was; a file never sent leaves it in place", async () => {
  fresh();
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  const small = randomBytes(3 * MB);
  await files.put("tr/small.mp4", small);
  // A large one: its row, and R2 holding it (bytes never read)
  r2.objects.set("c2/files/tr/large.mp4", { bytes: null, size: 2 * MAX_FILE_BYTES, type: "video/mp4", at: Date.now() });
  await fileIdx.door("c2").fileIndex("c2", { op: "put", rows: [{ key: "c2/files/tr/large.mp4", size: 2 * MAX_FILE_BYTES, ver: "v1" }], at: nowIso });
  const gets = r2.gets;
  const copied = copies;
  const a = await uploadLink("c2", { folder: "tr" });
  const s = await sign(a.url, `${4 * MB} ./small.mp4\n${3 * MAX_FILE_BYTES} ./large.mp4\n`);
  assert.equal(s.put.length, 2, s.text);
  assert.equal(copies, copied, "nothing moved at /sign");
  assert.equal(await s3Put(s.put.find((l) => l[1] === "large.mp4")![3], { size: 3 * MAX_FILE_BYTES }, "video/mp4"), 200);
  const trashRows = () => ([...companyOf("c2").sql.exec("SELECT id, kind, name, data FROM trash WHERE name LIKE 'tr/%'")] as any[]);
  const trashKeys = () => [...r2.objects.keys()].filter((k) => k.startsWith("c2/trash/"));
  const before = trashKeys().length;
  const total0 = await total("c2");
  // R2 fails the copy over the path: the path as it was, no trash entry, no trash copy left, nothing counted
  failCopyTo.add("c2/files/tr/large.mp4");
  const d0 = await done(a.url);
  assert.match(d0.text, /Not here yet \(2\)/, d0.text);
  assert.equal(r2.objects.get("c2/files/tr/large.mp4")?.size, 2 * MAX_FILE_BYTES, "the path's file still there");
  assert.equal(trashRows().length, 0);
  assert.equal(trashKeys().length, before, "the trash copy gone again");
  assert.equal(await total("c2"), total0);
  // Again: saved
  const d = await done(a.url);
  assert.match(d.text, /What these paths held before is in the trash/);
  assert.equal(r2.gets - gets, 0, "no bytes read here");
  assert.equal(r2.objects.get("c2/files/tr/large.mp4")?.size, 3 * MAX_FILE_BYTES);
  const trash = trashRows();
  assert.deepEqual(trash.map((t) => t.name), ["tr/large.mp4"]);
  assert.equal(r2.objects.get(JSON.parse(trash[0].data).key)?.size, 2 * MAX_FILE_BYTES, "kept under its trash key");
  assert.equal((await total("c2")) - total0, 3 * MAX_FILE_BYTES, "the new one counted, the old one still (in the trash)");
  assert.match(notes("c2").at(-1)!, /uploaded 1 file to `tr\/` and moved 1 earlier version to the trash/);
  // small.mp4 never sent: the cron leaves the founder's file as it was
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(a.url).token_hash);
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, () => sweepLargeUploads(env));
  assert.ok(Buffer.from(r2.objects.get("c2/files/tr/small.mp4")!.bytes!).equals(small));
});

await test("two links for one path, both /done at once (the CLI and the drop zone, R2's copies slow): never two saved without the first in the trash; the path's file is never lost", async () => {
  fresh();
  const trashOf = () => ([...companyOf("c2").sql.exec("SELECT data FROM trash WHERE name = 'race/max.bin'")] as any[]).map((t) => JSON.parse(t.data).key as string);
  const size = 2 * MAX_FILE_BYTES;
  const a = await uploadLink("c2", { folder: "race" });
  const sa = await sign(a.url, `${size} ./max.bin\n`);
  const b = await uploadLink("c2", { folder: "race" });
  const sb = await sign(b.url, `${size} ./max.bin\n`);
  assert.equal(await s3Put(sa.put[0][3], { size }, "application/octet-stream"), 200);
  assert.equal(await s3Put(sb.put[0][3], { size }, "application/octet-stream"), 200);
  const etagA = (await r2.head(stagingOf(sa.put[0][3])))!.etag;
  const etagB = (await r2.head(stagingOf(sb.put[0][3])))!.etag;
  copyDelayMs = 50;
  try {
    await Promise.all([done(a.url), done(b.url)]);
  } finally {
    copyDelayMs = 0;
  }
  const state = (url: string) => q(`SELECT state FROM mcp_upload_part WHERE token_hash = ?`, linkRow(url).token_hash)[0].state;
  const at = r2.objects.get("c2/files/race/max.bin");
  assert.equal(contentOf(at!), etagB, "the newer upload is the path's");
  const kept = trashOf();
  if (state(a.url) === "saved") {
    // (the older one saved first: it is in the trash, restorable)
    assert.equal(kept.length, 1, "the replaced file is in the trash");
    assert.equal(contentOf(r2.objects.get(kept[0])!), etagA);
  } else assert.equal(kept.length, 0, "the older one never saved: nothing replaced");
  assert.equal(state(b.url), "saved");
});

await test("a copy over the path that times out (R2 still makes it later): the part is tried again, the old file ends up in the trash, never lost; the copy has a timeout of its own", async () => {
  fresh();
  // r2CopyObject gives up a copy that hangs, as an error that isn't R2's refusal
  const hang = ((_u: any, init: any) => new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)))) as typeof fetch;
  // (Node's AbortSignal.timeout doesn't keep the process alive: this does)
  const keep = setTimeout(() => {}, 5000);
  const err = await r2CopyObject(R2, null, "c2/a", "c2/b", hang, 20).catch((e) => e);
  clearTimeout(keep);
  assert.equal(err?.name, "TimeoutError");
  assert.ok(!(err instanceof R2CopyRefused));
  assert.ok(R2_COPY_TIMEOUT_MS >= 5 * 60_000, "generous for 5 GB");
  const size = 2 * MAX_FILE_BYTES;
  r2.objects.set("c2/files/to/old.bin", { bytes: null, size, type: "application/octet-stream", at: Date.now() });
  await fileIdx.door("c2").fileIndex("c2", { op: "put", rows: [{ key: "c2/files/to/old.bin", size, ver: "v1" }], at: nowIso });
  const oldEtag = contentOf(r2.objects.get("c2/files/to/old.bin")!);
  const a = await uploadLink("c2", { folder: "to" });
  const s = await sign(a.url, `${size + 1} ./old.bin\n`);
  assert.equal(await s3Put(s.put[0][3], { size: size + 1 }, "application/octet-stream"), 200);
  const newEtag = (await r2.head(stagingOf(s.put[0][3])))!.etag;
  timeOutCopyTo.add("c2/files/to/old.bin");
  const d0 = await done(a.url);
  assert.equal(d0.status, 200, d0.text);
  const part = () => q(`SELECT state, trash_id FROM mcp_upload_part WHERE token_hash = ?`, linkRow(a.url).token_hash)[0];
  assert.equal(part().state, "signed", "retryable");
  assert.match(String(part().trash_id), /^!./, "the mark and the old file's trash copy stay");
  const trashKey = "c2/trash/" + String(part().trash_id).slice(1);
  assert.equal(contentOf(r2.objects.get(trashKey)!), oldEtag, "the old file kept under its trash key");
  await Promise.all(landing.splice(0));
  assert.equal(contentOf(r2.objects.get("c2/files/to/old.bin")!), newEtag, "R2 finished the copy after all");
  const d1 = await done(a.url);
  assert.match(d1.text, /What these paths held before is in the trash/, d1.text);
  assert.equal(part().state, "saved");
  const trash = ([...companyOf("c2").sql.exec("SELECT data FROM trash WHERE name = 'to/old.bin'")] as any[]).map((t) => JSON.parse(t.data).key as string);
  assert.equal(trash.length, 1, "one trash entry");
  assert.equal(contentOf(r2.objects.get(trash[0])!), oldEtag, "it is the old file, restorable");
});

/** The queue's waits (20 seconds, a pass's 2) as 100 ms */
const soon = async <T>(work: () => Promise<T>): Promise<T> => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((f: any, ms: any, ...x: any[]) => real(f, ms === 20_000 || ms === PATH_WAIT_MS ? 100 : ms, ...x)) as any;
  try {
    return await work();
  } finally {
    globalThis.setTimeout = real;
  }
};

await test("one path's lock whatever its Unicode form: an NFD name waits for the NFC one's pass", async () => {
  const nfc = "lock/caf\u00e9.bin";
  const nfd = nfc.normalize("NFD");
  assert.notEqual(nfc, nfd);
  const order: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const first = onePathAtATime("c2", nfc, async () => {
    order.push("nfc start");
    await gate;
    order.push("nfc end");
  });
  const second = onePathAtATime("c2", nfd, async () => void order.push("nfd"));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["nfc start"], "the NFD one waits");
  open();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["nfc start", "nfc end", "nfd"]);
});

await test("a busy path doesn't end the pass: the others are saved, it is \"pending\" for the next /done", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "held" });
  const s = await sign(a.url, `${2 * MB} ./a.bin\n${2 * MB} ./b.bin\n${2 * MB} ./c.bin\n`);
  for (const l of s.put) await s3Put(l[3], { size: 2 * MB }, l[2]);
  const hash = linkRow(a.url).token_hash;
  let go!: () => void;
  const held = onePathAtATime("c2", "held/a.bin", () => new Promise<void>((r) => (go = r)));
  const first = await soon(() => finishLargeUpload(depsOf("c2"), { linkHash: hash, final: true }));
  assert.deepEqual([first.saved.map((p) => p.path), first.pending, first.closed], [["b.bin", "c.bin"], ["a.bin"], undefined], JSON.stringify(first));
  go();
  await held;
  const next = await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false });
  assert.equal(next.saved.length, 3);
});

await test("a pass that copied over the path and then failed, then the link let go (revoked, discarded): the path as it was, no copy left anywhere; a copy that failed on an empty path leaves no mark, so a file put there later goes to the trash", async () => {
  fresh();
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  const original = randomBytes(3 * MB);
  await files.put("undo/a.bin", original);
  const a = await uploadLink("c2", { folder: "undo" });
  const s = await sign(a.url, `${4 * MB} ./a.bin\n${2 * MB} ./b.bin\n`);
  for (const l of s.put) await s3Put(l[3], { size: l[1] === "a.bin" ? 4 * MB : 2 * MB }, l[2]);
  const trashKeys = () => [...r2.objects.keys()].filter((k) => k.startsWith("c2/trash/")).length;
  const keys0 = trashKeys();
  const total0 = await total("c2");
  const hash = linkRow(a.url).token_hash;
  // The index doesn't answer once, after the copy over the path; R2 fails the copy to the empty b.bin
  const adopt = ScopedFiles.prototype.adopt;
  let threw = 0;
  ScopedFiles.prototype.adopt = async function (this: any, ...args: any[]) {
    if (!threw++) throw new Error("index down");
    return (adopt as any).apply(this, args);
  } as any;
  failCopyTo.add("c2/files/undo/b.bin");
  try {
    const d = await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false });
    assert.equal(d.saved.length, 0, JSON.stringify(d));
  } finally {
    ScopedFiles.prototype.adopt = adopt;
  }
  assert.equal(r2.objects.get("c2/files/undo/a.bin")?.size, 4 * MB, "the copy over the path was made");
  assert.match(String(q(`SELECT trash_id FROM mcp_upload_part WHERE token_hash = ? AND title = 'undo/a.bin'`, hash)[0].trash_id), /^!/);
  assert.equal(q(`SELECT trash_id FROM mcp_upload_part WHERE token_hash = ? AND title = 'undo/b.bin'`, hash)[0].trash_id, null, "no mark: the path never changed");
  // Let go (as the cron does for a revoked connection): a.bin as it was
  await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: true, discard: "the connection that signed it may no longer upload: not saved" });
  assert.ok(Buffer.from(r2.objects.get("c2/files/undo/a.bin")!.bytes!).equals(original), "the original bytes at the path");
  assert.equal(trashKeys(), keys0, "no copy left in the trash's keys");
  assert.equal(([...companyOf("c2").sql.exec("SELECT id FROM trash WHERE name LIKE 'undo/%'")] as any[]).length, 0);
  assert.equal(await total("c2"), total0, "nothing counted");
  assert.equal(r2.objects.has("c2/files/undo/b.bin"), false);
  // b.bin, signed again by a new link, after someone put a file there: that file goes to the trash
  const b2 = await uploadLink("c2", { folder: "undo" });
  const s2 = await sign(b2.url, `${2 * MB} ./b.bin\n`);
  await s3Put(s2.put[0][3], { size: 2 * MB }, s2.put[0][2]);
  failCopyTo.add("c2/files/undo/b.bin");
  await done(b2.url);
  await files.put("undo/b.bin", randomBytes(1 * MB));
  const d2 = await done(b2.url);
  assert.match(d2.text, /What these paths held before is in the trash/, d2.text);
  assert.equal(([...companyOf("c2").sql.exec("SELECT id FROM trash WHERE name = 'undo/b.bin'")] as any[]).length, 1, "the file put there is in the trash");
});

/** The index fails once, at the next adopt (after the copy over the path) */
function adoptFailsOnce(times = 1) {
  const adopt = ScopedFiles.prototype.adopt;
  ScopedFiles.prototype.adopt = async function (this: any) {
    if (--times <= 0) ScopedFiles.prototype.adopt = adopt;
    throw new Error("index down");
  } as any;
}
const trashOf = (id: string, name: string) => ([...companyOf(id).sql.exec("SELECT id, data FROM trash WHERE name = ?", name)] as any[]).map((t) => JSON.parse(t.data).key as string);

await test("a file written at the path between a failed pass and the next is never lost: of the same size (told apart by its ETag) it stays when the link is let go; any file is put in the trash before a retry copies over it", async () => {
  fresh();
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  const original = randomBytes(3 * MB);
  await files.put("etag/a.bin", original);
  const a = await uploadLink("c2", { folder: "etag" });
  const s = await sign(a.url, `${4 * MB} ./a.bin\n${2 * MB} ./b.bin\n`);
  const ours = { "a.bin": randomBytes(4 * MB), "b.bin": randomBytes(2 * MB) } as Record<string, Uint8Array>;
  for (const l of s.put) assert.equal(await s3Put(l[3], ours[l[1]], l[2]), 200);
  const hash = linkRow(a.url).token_hash;
  // a.bin: copied over, then the index fails; b.bin (an empty path) likewise
  adoptFailsOnce(2);
  await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false });
  assert.deepEqual(q(`SELECT title, substr(trash_id, 1, 1) AS m FROM mcp_upload_part WHERE token_hash = ? ORDER BY title`, hash).map((r: any) => [r.title, r.m]), [["etag/a.bin", "!"], ["etag/b.bin", "!"]]);
  // The founder writes files of the very same sizes there
  const theirsA = randomBytes(4 * MB);
  const theirsB = randomBytes(2 * MB);
  await files.put("etag/a.bin", theirsA);
  await files.put("etag/b.bin", theirsB);
  // The link let go: their files stay; the original of a.bin is kept in the trash
  await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: true, discard: "the connection that signed it may no longer upload: not saved" });
  assert.ok(Buffer.from(r2.objects.get("c2/files/etag/a.bin")!.bytes!).equals(theirsA), "their a.bin");
  assert.ok(Buffer.from(r2.objects.get("c2/files/etag/b.bin")!.bytes!).equals(theirsB), "their b.bin");
  const kept = trashOf("c2", "etag/a.bin");
  assert.ok(kept.some((k) => r2.objects.get(k)?.bytes && Buffer.from(r2.objects.get(k)!.bytes!).equals(original)), "the original of a.bin in the trash");

  // A retry after the founder wrote there: their file to the trash first, then ours
  fresh();
  await files.put("etag2/c.bin", original);
  const c = await uploadLink("c2", { folder: "etag2" });
  const sc = await sign(c.url, `${4 * MB} ./c.bin\n`);
  const mine = randomBytes(4 * MB);
  await s3Put(sc.put[0][3], mine, sc.put[0][2]);
  adoptFailsOnce();
  await done(c.url);
  const theirs = randomBytes(1 * MB);
  await files.put("etag2/c.bin", theirs);
  const d = await done(c.url);
  assert.match(d.text, /Saved 1 file/, d.text);
  assert.ok(Buffer.from(r2.objects.get("c2/files/etag2/c.bin")!.bytes!).equals(mine), "ours at the path");
  const inTrash = trashOf("c2", "etag2/c.bin").map((k) => r2.objects.get(k)?.bytes).filter(Boolean).map((b) => Buffer.from(b!));
  assert.ok(inTrash.some((b) => b.equals(theirs)), "their file in the trash");
  assert.ok(inTrash.some((b) => b.equals(original)), "the original in the trash");
});

await test("what a link's PUTs wrote goes when its session closes: also a late PUT to a URL signed again (its old staging key)", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "leak" });
  const first = await sign(a.url, `${2 * MB} ./c.bin\n`);
  const again = await sign(a.url, `${2 * MB} ./c.bin\n`);
  assert.notEqual(stagingOf(first.put[0][3]), stagingOf(again.put[0][3]));
  await s3Put(again.put[0][3], { size: 2 * MB }, again.put[0][2]);
  // The old URL still works: a late PUT
  assert.equal(await s3Put(first.put[0][3], { size: 2 * MB }, first.put[0][2]), 200);
  const hash = linkRow(a.url).token_hash;
  const folder = `mcp-large/c2/${hash.slice(0, 16)}/`;
  assert.ok([...r2.objects.keys()].some((k) => k.startsWith(folder)));
  const d = await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: true });
  assert.ok(d.closed && d.saved.length === 1, JSON.stringify(d));
  assert.deepEqual([...r2.objects.keys()].filter((k) => k.startsWith(folder)), [], "nothing left under the link's staging folder");
});

await test("/done's time: one pass does what fits (at least one file), the rest is \"pending\" for the next /done; a part a dead pass left is taken by one pass only", async () => {
  fresh();
  const a = await uploadLink("c2", { folder: "slow" });
  const s = await sign(a.url, `${2 * MB} ./a.bin\n${2 * MB} ./b.bin\n${2 * MB} ./c.bin\n`);
  for (const l of s.put) await s3Put(l[3], { size: 2 * MB }, l[2]);
  const hash = linkRow(a.url).token_hash;
  const first = await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false, budgetMs: 0 });
  assert.equal(first.saved.length, 1);
  assert.equal(first.pending?.length, 2);
  assert.equal(first.waiting.length, 0, "pending, not \"not here yet\"");
  assert.ok(doneText(first).startsWith(PENDING_LINE), doneText(first));
  // A pass that died mid-adopt: its part taken again, by one of two passes
  main.prepare(`UPDATE mcp_upload_part SET state = 'adopting', claimed_at = ? WHERE token_hash = ? AND title = 'slow/b.bin'`).run(Date.now() - 3600_000, hash);
  metered.c2 = 0;
  await Promise.all([finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false }), finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false })]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_upload_part WHERE token_hash = ? AND state = 'saved'`, hash)[0].n, 3);
  assert.equal(metered.c2, 4, "b and c once each");
  assert.doesNotMatch(doneText(await finishLargeUpload(depsOf("c2"), { linkHash: hash, final: false })), /Still saving/);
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
  assert.equal(metered.c2, 2);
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

await test("what others write at a path is never touched: the founder's own upload after a saved one, a bigger file put there while a link waits, a file restored from the trash", async () => {
  fresh();
  const files = new ScopedFiles({ bucket: r2 as any, db: DB, companies: COMPANY_DO as any, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  const a = await uploadLink("c2", { folder: "others" });
  const s = await sign(a.url, `${4 * MB} ./saved.mp4\n${4 * MB} ./waits.mp4\n`);
  await s3Put(s.put.find((l) => l[1] === "saved.mp4")![3], { size: 4 * MB }, "video/mp4");
  await done(a.url);
  // The founder replaces both, another way (bigger than signed)
  const mine = randomBytes(6 * MB);
  await files.put("others/saved.mp4", mine);
  await files.put("others/waits.mp4", mine);
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(a.url).token_hash);
  billed.c2.length = 0;
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env), 1));
  for (const p of ["others/saved.mp4", "others/waits.mp4"]) assert.ok(Buffer.from(r2.objects.get(`c2/files/${p}`)!.bytes!).equals(mine), p);
  assert.deepEqual(billed.c2, [], "nothing billed or taken off");
  assert.match((await done(a.url)).text, /Never sent \(1\): waits\.mp4/);
  await files.delete("others/saved.mp4");
  await files.delete("others/waits.mp4");
});

await test("the cron: a link whose connection was revoked saves nothing (staging deleted, the day's share back, the reason said); a PUT that lands after the last look goes with the link's rows, in every bucket, never indexed", async () => {
  fresh();
  const who = connect("u1");
  const out: any = await mcpRunTool(mcpContext(depsOf("c1"), who), "uploadLink", { folder: "rev" });
  const url = JSON.parse(out.content[0].text).url;
  const s = await sign(url, `${5 * MB} ./r.mp4\n${6 * MB} ./late.mp4\n`);
  assert.equal(s.put.length, 2, s.text);
  await s3Put(s.put[0][3], { size: 5 * MB }, "video/mp4");
  main.prepare(`UPDATE mcp_grant SET revoked_at = ? WHERE id = ?`).run(nowIso, who.grantId);
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(linkRow(url).token_hash);
  const before = await total("c1");
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env), 1));
  assert.equal(await total("c1"), before);
  assert.ok(!r2.objects.has(stagingOf(s.put[0][3])) && !r2.objects.has("c1/files/rev/r.mp4"));
  assert.equal(Number(q(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`, capDay(), "mcp_upload:c1")[0]?.n ?? 0), 0);
  const told = doneText(await finishLargeUpload(depsOf("c1"), { linkHash: linkRow(url).token_hash, final: true }));
  assert.match(told, /Not saved: r\.mp4: the connection that signed it may no longer upload/, told);
  assert.doesNotMatch(told, /Never sent[^\n]*r\.mp4/);
  // Late: it lands in staging after the session closed; it goes when the link's rows go
  const late = stagingOf(s.put[1][3]);
  r2.objects.set(late, { bytes: null, size: 6 * MB, at: Date.now() });
  await later(SESSION_MS + 2 * 86400_000, () => pruneMcpUploads(DB, r2 as any));
  assert.ok(!r2.objects.has(late));
  assert.equal(await total("c1"), before, "never indexed");
});

await test("a card ready to charge lifts the 50 MB a day on the upload routes (not only a first payment); without one they stay", async () => {
  fresh();
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(capDay(), "mcp_upload:c1", MCP_UPLOAD_BYTES_PER_DAY);
  const up = () => receiveUpload(depsOf("c1"), free, { folder: "card", replace: false, path: `n${Math.random()}.md` }, new Response("# note" as any).body!);
  assert.equal((await up()).status, 429, "no card: the cap");
  PAID.c1 = true;
  try {
    assert.equal((await up()).status, 200, "a card: lifted");
    const a = await uploadLink("c1", { folder: "card2" });
    const s = await sign(a.url, `${30 * MB} ./v.mp4\n`);
    assert.equal(s.put.length, 1, s.text);
  } finally {
    PAID.c1 = false;
  }
});

await test("the cron: one session that doesn't close doesn't hold up the others; a big one goes PASS_HEADS files a pass; two /done at once save and meter a file once", async () => {
  fresh();
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL`).run();
  const stuck = await uploadLink("c2", { folder: "stuck" });
  const ss = await sign(stuck.url, `${3 * MB} ./s.mp4\n`);
  const ok = await uploadLink("c2", { folder: "fine" });
  const so = await sign(ok.url, `${3 * MB} ./f.mp4\n`);
  await s3Put(so.put[0][3], { size: 3 * MB }, "video/mp4");
  // R2 doesn't answer for the stuck one's staging
  const head = r2.head.bind(r2);
  const bad = stagingOf(ss.put[0][3]);
  r2.head = (async (k: string) => (k === bad ? Promise.reject(new Error("R2 down")) : head(k))) as any;
  try {
    await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => {
      assert.equal(await sweepLargeUploads(env, 1, 0), 0, "the stuck one first: not closed");
      assert.equal(await sweepLargeUploads(env, 1, 0), 1, "then the other");
    });
  } finally {
    r2.head = head as any;
  }
  assert.ok(linkRow(ok.url).closed_at && !linkRow(stuck.url).closed_at);
  // The run's time is checked per session, not per batch: none left, one done
  fresh();
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL`).run();
  for (const f of ["t1", "t2", "t3"]) await sign((await uploadLink("c2", { folder: f })).url, `${2 * MB} ./x.bin\n`);
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env, 50, 0), 1, "one session, then the time is up"));
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_upload WHERE closed_at IS NULL AND folder IN ('t1', 't2', 't3')`)[0].n, 2);
  // A big session: PASS_HEADS a pass, the rest at the next
  fresh();
  const big = await uploadLink("c2", { folder: "big-session" });
  const sb = await sign(big.url, Array.from({ length: PASS_HEADS + 5 }, (_, i) => `${2 * MB} ./b${i}.bin`).join("\n"));
  assert.equal(sb.put.length, PASS_HEADS + 5, sb.text.slice(0, 200));
  for (const l of sb.put) await s3Put(l[3], { size: 2 * MB }, l[2]);
  metered.c2 = 0;
  const [d1, d2] = await Promise.all([done(big.url), done(big.url)]);
  const saved = q(`SELECT COUNT(*) AS n FROM mcp_upload_part WHERE token_hash = ? AND state = 'saved'`, linkRow(big.url).token_hash)[0].n;
  assert.ok(saved >= PASS_HEADS && saved <= PASS_HEADS + 5, String(saved));
  assert.equal(metered.c2, 2 * saved, "each saved file metered once (its PUT and its copy)");
  await done(big.url);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_upload_part WHERE token_hash = ? AND state = 'saved'`, linkRow(big.url).token_hash)[0].n, PASS_HEADS + 5);
  assert.equal(metered.c2, 2 * (PASS_HEADS + 5));
  assert.ok(d1.status === 200 && d2.status === 200);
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

// ---------- The drop zone (PR: large files straight from the browser) ----------

async function dropZone(id: string, args: Record<string, unknown>, large = true) {
  const out: any = await uploadFilesCall({ db: DB, grantId: ownerOf(id).grantId, origin: ORIGIN, companyId: id, large }, args);
  assert.equal(out.isError, false, JSON.stringify(out.content));
  return out._meta[UPLOAD_META] as { token: string; uploadUrl: string; large?: boolean; folder: string };
}
const dz = (token: string, what: "sign" | "done" | "begin", body?: unknown) =>
  call(UPLOAD_FILES_PATH + "/" + what, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", origin: "https://abc.claudemcpcontent.com" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const dzRowOf = (token: string) => q(`SELECT * FROM mcp_upload_files WHERE token_hash = ?`, createHash("sha256").update("mcp-upload-files:" + token).digest("hex"))[0];

await test("the drop zone: large: true for company folders when R2's keys are set (not apps/); its CSP lets the view reach R2's two endpoints, no other view", async () => {
  fresh();
  assert.equal((await dropZone("c2", { folder: "videos" })).large, true);
  const said: any = await uploadFilesCall({ db: DB, grantId: paid.grantId, origin: ORIGIN, companyId: "c2", large: true }, { folder: "videos" });
  assert.match(said.content[0].text, /Files over 25 MB go straight to storage/);
  const app: any = await uploadFilesCall({ db: DB, grantId: paid.grantId, origin: ORIGIN, companyId: "c2", large: true }, { folder: "apps/blog" });
  assert.doesNotMatch(app.content[0].text, /straight to storage/);
  assert.equal((await dropZone("c2", { folder: "apps/blog" })).large, undefined);
  assert.equal((await dropZone("c2", { folder: "videos" }, false)).large, undefined);
  const origins = r2S3Origins(env);
  assert.deepEqual(origins, [`https://${R2.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, `https://${R2.R2_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`]);
  assert.deepEqual(r2S3Origins({ ...env, R2_SECRET_ACCESS_KEY: "" }), origins, "from the account id alone: a CSP read before the keys were set still has R2");
  assert.deepEqual(r2S3Origins({ R2_ACCOUNT_ID: "" }), []);
  const list = appResources(ORIGIN, false, origins);
  for (const r of list) {
    const want = r.uri === UPLOAD_URI ? [ORIGIN, ...origins] : [];
    assert.deepEqual(r._meta.ui.csp.connectDomains, want, r.uri);
    assert.deepEqual(r._meta["openai/widgetCSP"].connect_domains, want, r.uri);
  }
  const read = readAppResource("ui://openpolsia/upload-3.html", ORIGIN, undefined, false, origins)!;
  assert.deepEqual(read.contents[0]._meta.ui.csp.connectDomains, [ORIGIN, ...origins], "the old address reads the new view");
  assert.match(read.contents[0].text, /\/sign"/);
});

await test("the drop zone's /sign and /done: its large files signed and saved as uploadLink's (indexed, billed, R2's class A writes per operation); the small ones the usual way; one link for the drop zone", async () => {
  fresh();
  const z = await dropZone("c2", { folder: "drops" });
  const big = randomBytes(3 * MB);
  const s = await dz(z.token, "sign", { files: [{ path: "clip one.mp4", size: big.byteLength }, { path: "notes.md", size: 12 }, { path: "../x", size: 5 }] });
  const a = (await s.json()) as any;
  assert.equal(s.status, 200, JSON.stringify(a));
  assert.equal(s.headers.get("access-control-allow-origin"), "*", "the view reads the answer");
  assert.deepEqual(a.lines.map((l: any) => `${l.path} ${l.kind}`).sort(), ["../x no", "clip one.mp4 put", "notes.md doc"]);
  const put = a.lines.find((l: any) => l.kind === "put");
  assert.equal(put.type, "video/mp4");
  const link = dzRowOf(z.token).large_hash;
  assert.ok(link, "its link of uploadLink's kind");
  const linkRow0 = q(`SELECT * FROM mcp_upload WHERE token_hash = ?`, link)[0];
  assert.equal(linkRow0.grant_id, paid.grantId);
  assert.equal(linkRow0.folder, "drops");
  assert.ok(linkRow0.session_until > Date.now() + SESSION_MS - 60_000, "a 6-hour session");
  // A second /sign: the same link
  const s2 = (await (await dz(z.token, "sign", { files: [{ path: "two.mov", size: 4 * MB }] })).json()) as any;
  assert.equal(s2.lines[0].kind, "put");
  assert.equal(dzRowOf(z.token).large_hash, link);
  assert.equal(await s3Put(put.url, big, "video/mp4"), 200);
  billed.c2.length = 0;
  metered.c2 = 0;
  const d = await dz(z.token, "done");
  const out = (await d.json()) as any;
  assert.equal(d.status, 200, JSON.stringify(out));
  assert.deepEqual(out.saved, [{ path: "clip one.mp4", bytes: big.byteLength }]);
  assert.deepEqual(out.waiting.map((w: any) => w.path), ["two.mov"]);
  assert.deepEqual(billed.c2, [big.byteLength]);
  assert.equal(metered.c2, 2, "its PUT and its copy");
  assert.ok(Buffer.from(r2.objects.get("c2/files/drops/clip one.mp4")!.bytes!).equals(big));
  // After the drop zone's hour: /done still answers while its session runs; /sign doesn't
  await later(2 * 3600_000, async () => {
    assert.equal((await dz(z.token, "done")).status, 200);
    assert.equal((await dz(z.token, "sign", { files: [{ path: "three.mov", size: 4 * MB }] })).status, 401);
  });
  // The cron closes it like uploadLink's
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(link);
  await later(SESSION_MS + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env), 1));
  assert.deepEqual(q(`SELECT rel, state FROM mcp_upload_part WHERE token_hash = ? ORDER BY rel`, link), [{ rel: "clip one.mp4", state: "saved" }, { rel: "two.mov", state: "missing" }]);
});

await test("the drop zone's /sign: not for an app folder, not before replace cleared the folder, not without the token; /done before any /sign says so; the free limits count", async () => {
  fresh();
  const app = await dropZone("c2", { folder: "apps/blog" });
  assert.equal((await dz(app.token, "sign", { files: [{ path: "v.mp4", size: 30 * MB }] })).status, 400);
  const rep = await dropZone("c2", { folder: "replaced", replace: true });
  assert.equal((await dz(rep.token, "sign", { files: [{ path: "v.mp4", size: 30 * MB }] })).status, 409);
  assert.equal((await dz(rep.token, "begin")).status, 200);
  assert.equal((await dz(rep.token, "sign", { files: [{ path: "v.mp4", size: 30 * MB }] })).status, 200);
  const z = await dropZone("c2", { folder: "x" });
  assert.equal((await dz(z.token, "done")).status, 400);
  assert.equal((await dz(z.token, "sign", { nope: 1 })).status, 400);
  assert.equal((await call(UPLOAD_FILES_PATH + "/sign", { method: "POST", body: "{}" })).status, 401);
  // Without a card: 100 MB a file
  const f = await dropZone("c1", { folder: "videos" });
  const a = (await (await dz(f.token, "sign", { files: [{ path: "big.mp4", size: 101 * MB }, { path: "ok.mp4", size: 20 * MB }] })).json()) as any;
  assert.deepEqual(a.lines.map((l: any) => l.kind).sort(), ["no", "put"]);
  assert.match(a.lines.find((l: any) => l.kind === "no").reason, /100 MB/);
});

await test("the one shell command of uploadLink's answer, run with this machine's sh and zsh: large files to their links, small ones by the normal upload, then /done until nothing is pending", async () => {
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
    // The first /done of each run: as if its time ran out (the command asks again)
    if (req.url!.endsWith("/done") && !donesSeen.has(req.url!)) {
      donesSeen.add(req.url!);
      res.writeHead(200, { "content-type": "text/plain" }).end(`${PENDING_LINE} 2 files to look at: POST /done again.\nSaved 0 files (0 B) in x/.\n`);
      return;
    }
    const r = await call(req.url!, { method: req.method, headers, ...(body.byteLength ? { body } : {}) });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "text/plain" }).end(Buffer.from(await r.arrayBuffer()));
  });
  const donesSeen = new Set<string>();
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
      const command = answer.largeFiles.replace("cd '<your folder>'", `cd '${folder}'`);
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
      assert.doesNotMatch(said, /Still saving/, "asked /done again until nothing was pending, then said only that");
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

// ---------- Apps: env.FILES.uploadUrl and confirm ----------

/** An app's env.FILES as the sandbox gets it (app-files.ts AppFiles) */
function appFiles(companyId: string, app = "shop", appEnv = "production") {
  const a = new AppFiles() as any;
  Object.assign(a, { env, ctx: { props: { companyId, app, env: appEnv, tier: PAID[companyId] ? "paid" : "free" }, waitUntil: (p: Promise<unknown>) => pending.push(p) } });
  return a;
}
const rejects = async (p: Promise<unknown>, re: RegExp) => {
  const e = await p.then(() => null, (x) => x);
  assert.ok(e, "refused");
  assert.match(String(e.message), re);
};

await test("env.FILES.uploadUrl, paid: a 3 GB file signed for the app's own folder (type and size in the signature, an hour); the PUT from anywhere; confirm indexes and bills it as a put (+ two class A writes, its PUT and its copy, for the app); again: nothing twice", async () => {
  fresh();
  const f = appFiles("c2");
  const u = await f.uploadUrl("media/big video.mp4", { size: 3 * 1024 * MB, contentType: "video/mp4" });
  assert.equal(u.method, "PUT");
  assert.deepEqual(u.headers, { "Content-Type": "video/mp4" });
  assert.equal(u.path, "media/big video.mp4");
  // (to a staging key of the company's; confirm copies it to the app's folder)
  assert.match(u.url, new RegExp(`^https://${R2.R2_ACCOUNT_ID}\\.r2\\.cloudflarestorage\\.com/${R2.R2_BUCKET}/mcp-large/c2/[0-9a-f]{16}/[0-9a-f-]{36}\\?`), u.url);
  const p = new URL(u.url).searchParams;
  assert.equal(p.get("X-Amz-SignedHeaders"), "content-length;content-type;host");
  assert.ok(Number(p.get("X-Amz-Expires")) <= APP_URL_SECONDS);
  assert.equal(await s3Put(u.url, { size: 3 * 1024 * MB }, "video/webm"), 403, "another type: refused");
  assert.equal(await s3Put(u.url, { size: 3 * 1024 * MB }, "video/mp4", 5), 403, "another length: refused");
  billed.c2.length = 0;
  metered.c2 = 0;
  meteredFor.length = 0;
  await rejects(f.confirm("media/big video.mp4"), /hasn't arrived yet/);
  assert.equal(await s3Put(u.url, { size: 3 * 1024 * MB }, "video/mp4"), 200);
  const before = await total("c2");
  assert.deepEqual(await f.confirm("media/big video.mp4"), { path: "media/big video.mp4", size: 3 * 1024 * MB });
  assert.equal((await total("c2")) - before, 3 * 1024 * MB, "indexed");
  assert.deepEqual(billed.c2, [3 * 1024 * MB]);
  assert.equal(metered.c2, 2, "its PUT and its copy");
  assert.deepEqual(meteredFor, ["shop/production"], "metered for the app");
  assert.deepEqual(await f.confirm("media/big video.mp4"), { path: "media/big video.mp4", size: 3 * 1024 * MB });
  assert.deepEqual(billed.c2, [3 * 1024 * MB], "not twice");
  assert.equal(metered.c2, 2);
  assert.equal((await f.head("media/big video.mp4")).size, 3 * 1024 * MB, "the app reads it as its own file");
  // A PUT to the link after confirm changes nothing
  assert.equal(await s3Put(u.url, { size: 3 * 1024 * MB }, "video/mp4"), 200);
  await f.confirm("media/big video.mp4");
  assert.deepEqual(billed.c2, [3 * 1024 * MB]);
  assert.ok(!notes("c2").some((n) => /big video/.test(n)), "no chat note for a visitor's upload");
  // Over 5 GB, a bad path, no size: refused
  await rejects(f.uploadUrl("media/huge.mp4", { size: 5 * 1024 * MB + 1 }), /at most 5 GB/);
  await rejects(f.uploadUrl("../preview/x.mp4", { size: 10 }), /path|"\."/i);
  await rejects(f.uploadUrl("media/x.mp4", {}), /size in bytes/);
  await rejects(f.confirm("media/never.mp4"), /No upload link was made/);
  // Another app sees none of it
  await rejects(appFiles("c2", "blog").confirm("media/big video.mp4"), /No upload link was made/);
});

await test("env.FILES.uploadUrl without a card: 100 MB a file, the 100 MB of all files counted with the links not saved yet (each path once, across hours); staging of another size is refused at confirm; a refused link takes no file write", async () => {
  fresh();
  const f = appFiles("c1");
  const writes = () => Number(q(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`, capDay(), "files_write:c1")[0]?.n ?? 0);
  await rejects(f.uploadUrl("v/big.mp4", { size: 101 * MB }), /at most 100 MB/);
  const used = await total("c1");
  await f.uploadUrl("v/a.mp4", { size: 60 * MB });
  const w = writes();
  await rejects(f.uploadUrl("v/b.mp4", { size: Math.max(1, 100 * MB - used - 60 * MB + 1) }), /would be over 100 MB/);
  assert.equal(writes(), w, "the refused one took no write");
  // Signed again for the same path, this hour and the next: counted once
  await f.uploadUrl("v/a.mp4", { size: 60 * MB });
  const b = await later(3600_000, () => f.uploadUrl("v/a.mp4", { size: 60 * MB }));
  await later(3600_000, () => f.uploadUrl("v/c.mp4", { size: Math.max(1, 100 * MB - used - 60 * MB - 1) }));
  // Something else than the link wrote its staging: refused, nothing saved
  r2.objects.set(stagingOf(b.url), { bytes: null, size: 61 * MB, type: "video/mp4", at: Date.now() });
  await later(3600_000, () => rejects(f.confirm("v/a.mp4"), /61 MB arrived, not the 60 MB signed for/));
  assert.equal(r2.objects.has("c1/apps/shop/production/v/a.mp4"), false);
  assert.equal(r2.objects.has(stagingOf(b.url)), false);
});

await test("env.FILES.uploadUrl: a path signed again the next hour is the new link's (the old one, PUT late, never saved over it); the app's own put after confirm is never touched; a confirm after expiry says so", async () => {
  fresh();
  const f = appFiles("c2", "again");
  const old = await f.uploadUrl("p/x.mp4", { size: 5 * MB, contentType: "video/mp4" });
  const fresh8 = randomBytes(8 * MB);
  await later(3600_000, async () => {
    const u = await f.uploadUrl("p/x.mp4", { size: 8 * MB, contentType: "video/mp4" });
    assert.equal(await s3Put(u.url, fresh8, "video/mp4"), 200);
    assert.equal((await f.confirm("p/x.mp4")).size, 8 * MB);
  });
  // The old link, still valid at the end of its hour, PUT late
  await later(3500_000, async () => assert.equal(await s3Put(old.url, { size: 5 * MB }, "video/mp4"), 200));
  // The app puts a new version of a confirmed file
  const v = await f.uploadUrl("p/y.mp4", { size: 4 * MB, contentType: "video/mp4" });
  assert.equal(await s3Put(v.url, { size: 4 * MB }, "video/mp4"), 200);
  await f.confirm("p/y.mp4");
  const mine = randomBytes(3 * MB);
  await f.put("p/y.mp4", mine);
  // Every session's last pass
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND (scope IS NULL OR scope != 'app:again:production')`).run();
  await later(3 * 3600_000 + SWEEP_AFTER_MS + 60_000, () => sweepLargeUploads(env));
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_upload WHERE scope = 'app:again:production' AND closed_at IS NULL`)[0].n, 0, "all closed");
  assert.ok(Buffer.from(r2.objects.get("c2/apps/again/production/p/x.mp4")!.bytes!).equals(fresh8), "the newer link's file");
  assert.ok(Buffer.from(r2.objects.get("c2/apps/again/production/p/y.mp4")!.bytes!).equals(mine), "the app's own put");
  // Expired
  const e = await f.uploadUrl("p/z.mp4", { size: 1 * MB });
  assert.ok(e.url);
  await later(APP_URL_SECONDS * 1000 + 120_000, () => rejects(f.confirm("p/z.mp4"), /expired/));
});

await test("env.FILES.uploadUrl: an older link that landed is saved while the newer one isn't used (it replaces it if it lands); a replace has no trash, its copy over the path never leaves it empty", async () => {
  fresh();
  const f = appFiles("c2", "older");
  const trashKeys = () => [...r2.objects.keys()].filter((k) => k.startsWith("c2/trash/")).length;
  const kept = trashKeys();
  const first = randomBytes(2 * MB);
  await f.put("q/v.bin", first);
  const old = await f.uploadUrl("q/v.bin", { size: 5 * MB });
  assert.equal(await s3Put(old.url, { size: 5 * MB }, old.headers["Content-Type"]), 200);
  await later(3600_000, async () => {
    const newer = await f.uploadUrl("q/v.bin", { size: 6 * MB });
    assert.ok(newer.url);
    // R2 fails the copy over the path: the app's file as it was
    failCopyTo.add("c2/apps/older/production/q/v.bin");
    main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND (scope IS NULL OR scope != 'app:older:production')`).run();
    await later(3600_000 + SWEEP_AFTER_MS + 60_000, () => sweepLargeUploads(env));
    assert.ok(Buffer.from(r2.objects.get("c2/apps/older/production/q/v.bin")!.bytes!).equals(first), "never empty, as it was");
    // The next pass: the older link's file (the newer one never used)
    metered.c2 = 0;
    const left = q(`SELECT token_hash FROM mcp_upload WHERE scope = 'app:older:production' AND closed_at IS NULL ORDER BY session_until`);
    for (const l of left) await finishLargeUpload(depsOf("c2"), { linkHash: l.token_hash, final: true });
    assert.equal(r2.objects.get("c2/apps/older/production/q/v.bin")?.size, 5 * MB, "the older link's file");
    assert.equal(metered.c2, 3, "its PUT, the copy aside and its copy");
    assert.equal(([...companyOf("c2").sql.exec("SELECT id FROM trash WHERE name LIKE '%q/v.bin%'")] as any[]).length, 0, "an app's files have no trash");
    assert.equal(trashKeys(), kept, "the copy aside gone");
  });
});

await test("env.FILES.uploadUrl without a card: a link not used before it expired no longer counts; a replace counts only what it adds", async () => {
  fresh();
  const f = appFiles("c1", "quota");
  const used = await total("c1");
  const room = 100 * MB - used;
  await f.uploadUrl("r/a.bin", { size: room - 10 * MB });
  await rejects(f.uploadUrl("r/b.bin", { size: 20 * MB }), /would be over 100 MB/);
  // Expired, never sent: room again (the same hour's session still open)
  await later(APP_URL_SECONDS * 1000 + 1000, async () => {
    const b = await f.uploadUrl("r/b.bin", { size: 20 * MB });
    assert.ok(b.url);
  });
  // A file of 30 MB replaced by a larger one: only what it adds
  fresh();
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE scope = 'app:quota:production'`).run();
  const g = appFiles("c1", "quota2");
  await g.put("r/c.bin", randomBytes(30 * MB));
  const left = 100 * MB - (await total("c1"));
  assert.ok(left > 5 * MB && 30 * MB + left + 1024 < 100 * MB, String(left));
  const c = await g.uploadUrl("r/c.bin", { size: 30 * MB + left - 1024 });
  assert.ok(c.url, "only the difference counts");
  await rejects(g.uploadUrl("r/c.bin", { size: 30 * MB + left + 1024 }), /would be over 100 MB/);
});

await test("env.FILES.uploadUrl: preview and production apart; an EU company's links at the EU endpoint; an app deleted or moved away keeps nothing; at most APP_URLS_PER_HOUR links an hour, whatever became of them", async () => {
  fresh();
  const prod = appFiles("c2", "two");
  const prev = appFiles("c2", "two", "preview");
  const u = await prev.uploadUrl("a.mp4", { size: 2 * MB, contentType: "video/mp4" });
  assert.equal(await s3Put(u.url, { size: 2 * MB }, "video/mp4"), 200);
  await rejects(prod.confirm("a.mp4"), /No upload link was made/);
  await prev.confirm("a.mp4");
  assert.ok(r2.objects.has("c2/apps/two/preview/a.mp4") && !r2.objects.has("c2/apps/two/production/a.mp4"));
  // EU
  main.prepare(`UPDATE "company" SET region = 'eu' WHERE id = 'c2'`).run();
  resetCompanyRegions();
  try {
    const eu = await prod.uploadUrl("eu.mp4", { size: 2 * MB });
    assert.match(eu.url, new RegExp(`^https://${R2.R2_ACCOUNT_ID}\\.eu\\.r2\\.cloudflarestorage\\.com/${R2.R2_BUCKET_EU}/mcp-large/c2/`), eu.url);
  } finally {
    main.prepare(`UPDATE "company" SET region = NULL WHERE id = 'c2'`).run();
    resetCompanyRegions();
  }
  // Gone
  const g = await prod.uploadUrl("gone.mp4", { size: 2 * MB, contentType: "video/mp4" });
  assert.equal(await s3Put(g.url, { size: 2 * MB }, "video/mp4"), 200);
  goneApps.add("two");
  try {
    await rejects(prod.confirm("gone.mp4"), /no longer in this company/);
  } finally {
    goneApps.delete("two");
  }
  assert.ok(!r2.objects.has("c2/apps/two/production/gone.mp4") && !r2.objects.has(stagingOf(g.url)));
  // The hour's links, saved or not, all count
  const h = await appFiles("c2", "many").uploadUrl("0.bin", { size: 1 });
  const session = q(`SELECT token_hash FROM mcp_upload WHERE scope = 'app:many:production'`)[0].token_hash;
  const ins = main.prepare(`INSERT INTO mcp_upload_part (token_hash, title, rel, r2_key, staging_key, declared, signed_at, valid_until, state) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`);
  for (let i = 1; i < APP_URLS_PER_HOUR; i++) ins.run(session, `${i}.bin`, `${i}.bin`, `c2/apps/many/production/${i}.bin`, `mcp-large/c2/x/${i}`, Date.now(), Date.now() + 1000, i % 2 ? "saved" : "missing");
  await rejects(appFiles("c2", "many").uploadUrl("late.bin", { size: 1 }), /at most 1000 upload links an hour/);
  assert.ok(h.url);
  // Room for two, asked for by six at once
  main.prepare(`DELETE FROM mcp_upload_part WHERE token_hash = ? AND title IN ('5.bin', '6.bin')`).run(session);
  slowMs = 5;
  try {
    const got = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => appFiles("c2", "many").uploadUrl(`more${i}.bin`, { size: 1 })));
    assert.equal(got.filter((r) => r.status === "fulfilled").length, 2, "exactly the hour's limit");
    for (const r of got) if (r.status === "rejected") assert.match(String(r.reason.message), /at most 1000 upload links an hour/);
  } finally {
    slowMs = 0;
  }
});

await test("many links at once: 200 visitors each get theirs, and 20 lists of 20 links; without a card never more than the 100 MB", async () => {
  fresh();
  const links = [];
  for (let i = 0; i < 20; i++) links.push(await uploadLink("c2", { folder: `burst${i}` }));
  slowMs = 5;
  try {
    const urls = await soon(() => Promise.all(Array.from({ length: 200 }, (_, i) => appFiles("c2", "burst").uploadUrl(`v/${i}.bin`, { size: 5 }))));
    assert.equal(new Set(urls.map((u) => u.url)).size, 200);
    const lists = await soon(() => Promise.all(links.map((l) => sign(l.url, `${2 * MB} ./a.bin\n`))));
    assert.ok(lists.every((s) => s.put.length === 1), JSON.stringify(lists.find((s) => s.put.length !== 1)));
    // The free company: room for three of ten
    main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE company_id = 'c1' AND scope IS NOT NULL`).run();
    const size = Math.floor((100 * MB - (await total("c1"))) / 3);
    const got = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => appFiles("c1", "burst").uploadUrl(`v/${i}.bin`, { size })));
    assert.equal(got.filter((r) => r.status === "fulfilled").length, 3);
    for (const r of got) if (r.status === "rejected") assert.match(String(r.reason.message), /would be over 100 MB/);
  } finally {
    slowMs = 0;
  }
});

await test("env.FILES.uploadUrl: a link nobody confirmed is indexed and billed by the cron after its session (the app's hour + margin), then closed; without R2's keys: refused", async () => {
  fresh();
  const f = appFiles("c2", "forgetful");
  const u = await f.uploadUrl("in/clip.mov", { size: 7 * MB });
  assert.equal(await s3Put(u.url, { size: 7 * MB }, "video/quicktime"), 200);
  const session = q(`SELECT u.token_hash FROM mcp_upload u WHERE u.scope = 'app:forgetful:production'`)[0].token_hash;
  main.prepare(`UPDATE mcp_upload SET closed_at = 1 WHERE closed_at IS NULL AND token_hash != ?`).run(session);
  billed.c2.length = 0;
  metered.c2 = 0;
  assert.equal(await sweepLargeUploads(env), 0);
  await later(2 * 3600_000 + SWEEP_AFTER_MS + 60_000, async () => assert.equal(await sweepLargeUploads(env), 1));
  assert.deepEqual(billed.c2, [7 * MB]);
  assert.equal(metered.c2, 2);
  assert.equal(q(`SELECT state FROM mcp_upload_part WHERE token_hash = ?`, session)[0].state, "saved");
  assert.ok(q(`SELECT closed_at FROM mcp_upload WHERE token_hash = ?`, session)[0].closed_at);
  const keep = env.R2_SECRET_ACCESS_KEY;
  env.R2_SECRET_ACCESS_KEY = "";
  try {
    await rejects(f.uploadUrl("in/x.mov", { size: 5 }), /Upload links aren't available here/);
  } finally {
    env.R2_SECRET_ACCESS_KEY = keep;
  }
});

await test("the runtime: env.FILES passes uploadUrl and confirm on (counted as file operations)", () => {
  const src = readFileSync(join(ROOT, `src/capabilities/hosting/runtimes/${RUNTIME_VERSION}.js`), "utf8");
  assert.match(src, /uploadUrl: wrap\("uploadUrl"\), confirm: wrap\("confirm"\)/);
});

// ---------- The drop zone's view in a real browser ----------

/** Chrome or Chromium on this machine (CHROME_PATH first), or null */
function chromePath(): string | null {
  for (const p of [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

// R2's CORS rule for the buckets, as the PR says to apply it (the fake
// S3 endpoint answers preflights by it): PUT from any origin, the
// Content-Type header, ETag readable
const CORS_RULE = { AllowedOrigins: ["*"], AllowedMethods: ["PUT"], AllowedHeaders: ["content-type"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 };

// The view in Chrome: the host page (the chat, the MCP Apps bridge) and the
// view on http://localhost:<port>, the platform host on http://127.0.0.1:
// <port> (another origin: its CORS is used), R2 on a third. Each case: its
// drop zone, the files set on the view's input over CDP, what the chat heard.
interface ViewCase {
  folder: string;
  /** Files to create: name (may hold folders) → bytes */
  files: Record<string, Uint8Array | string>;
  /** Set on the folder picker (one folder) instead of the files picker */
  folderPick?: string;
  /** The first /done answers these as pending (its time ran out), nothing saved */
  pendingOnce?: string[];
  /** The view's CSP without R2's origins */
  noR2Csp?: boolean;
  /** The drop zone ends this many ms after the view gets it */
  expiresInMs?: number;
  /** Per path in the folder: the platform host waits, or answers this status itself */
  delay?: Record<string, number>;
  status?: Record<string, number>;
  /** R2: answer the first PUT of these paths with a 500; these with a 403 without CORS headers (an expired link) */
  failOnce?: string[];
  expiredLink?: string[];
  /** /sign's answer: the session already over */
  sessionOver?: boolean;
  /** After the first files: more, this many ms later */
  more?: { afterMs: number; files: Record<string, Uint8Array | string> };
}
interface ViewRun {
  status: string;
  message: string;
  said: { method: string; text: string }[];
  r2Puts: string[];
  preflights: string[];
  rows: { path: string; state: string; note: string }[];
  timeline: { path: string; at: number }[];
}

await test("the drop zone's view in headless Chrome: files over 25 MB straight to their signed R2 links (CORS preflight by the rule, one retry after a 500), up to 25 MB the usual way, apps/ paths too; /done even after a failure; files added during a round; the drop zone's end; R2 left out of the CSP fails", async () => {
  const chrome = chromePath();
  if (!chrome) {
    console.log("  (no Chrome here: the view's browser checks skipped; set CHROME_PATH)");
    return;
  }
  const html = readFileSync(join(ROOT, "src/mcp/mcp-apps/upload.html"), "utf8");
  const cases = new Map<string, ViewCase & { meta?: any; started?: number; puts: string[]; preflights: string[]; failed: Set<string>; landed: { path: string; at: number }[]; dones?: number }>();
  const caseOf = (url: string) => cases.get(new URL(url, "http://x").searchParams.get("case") || "") ?? [...cases.values()].pop()!;
  let current = "";
  const s3 = createServer(async (req, res) => {
    const c = cases.get(current)!;
    const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": CORS_RULE.ExposeHeaders.join(", ") };
    if (req.method === "OPTIONS") {
      const method = String(req.headers["access-control-request-method"] || "");
      const asked = String(req.headers["access-control-request-headers"] || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
      c.preflights.push(method + " " + asked.join(","));
      const ok = req.headers.origin && CORS_RULE.AllowedMethods.includes(method) && asked.every((h) => CORS_RULE.AllowedHeaders.includes(h));
      res.writeHead(ok ? 204 : 403, ok ? { ...cors, "access-control-allow-methods": CORS_RULE.AllowedMethods.join(", "), "access-control-allow-headers": CORS_RULE.AllowedHeaders.join(", "), "access-control-max-age": String(CORS_RULE.MaxAgeSeconds) } : {}).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const x of req) chunks.push(x as Buffer);
    const body = Buffer.concat(chunks);
    const url = `http://127.0.0.1:${(s3.address() as any).port}${req.url}`;
    const headers = new Headers(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    // (a link writes its staging key: the part's row says which file)
    const rel = String(q(`SELECT rel FROM mcp_upload_part WHERE staging_key = ?`, keyOf(url))[0]?.rel ?? keyOf(url));
    c.puts.push(rel);
    if (c.expiredLink?.includes(rel)) return void res.writeHead(403).end("<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>");
    if (c.failOnce?.includes(rel) && !c.failed.has(rel)) {
      c.failed.add(rel);
      return void res.writeHead(500, cors).end("<Error><Code>InternalError</Code></Error>");
    }
    const no = await s3Refusal(req.method!, url, headers);
    if (no || Number(headers.get("content-length")) !== body.byteLength) return void res.writeHead(403, cors).end(`<Error><Code>${no || "BadDigest"}</Code></Error>`);
    r2.objects.set(keyOf(url), { bytes: new Uint8Array(body), size: body.byteLength, type: headers.get("content-type") || undefined, at: Date.now() });
    res.writeHead(200, { ...cors, etag: '"e1"' }).end();
  });
  await new Promise<void>((ok) => s3.listen(0, "127.0.0.1", ok));
  env.R2_S3_ORIGIN = `http://127.0.0.1:${(s3.address() as any).port}`;
  const host = createServer(async (req, res) => {
    const port = (host.address() as any).port;
    const c = caseOf(req.url!);
    if (req.url!.startsWith("/view.html")) {
      // The view under the CSP a host makes from its _meta (connectDomains)
      const csp = appResources(`http://127.0.0.1:${port}`, false, c.noR2Csp ? [] : r2S3Origins(env)).find((r) => r.uri === UPLOAD_URI)!._meta.ui.csp;
      return void res.writeHead(200, { "content-type": "text/html", "content-security-policy": `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src ${csp.connectDomains.join(" ")}` }).end(html);
    }
    if (req.url!.startsWith("/host.html")) {
      const meta = { ...c.meta, uploadUrl: `http://127.0.0.1:${port}${UPLOAD_FILES_PATH}`, ...(c.expiresInMs ? { expiresAt: new Date(Date.now() + c.expiresInMs).toISOString() } : {}) };
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!DOCTYPE html><iframe id="v" src="/view.html?case=${encodeURIComponent(current)}" style="width:600px;height:600px"></iframe><script>
        window.__said = [];
        var meta = ${JSON.stringify(meta)};
        var v = document.getElementById("v");
        window.addEventListener("message", function (e) {
          var m = e.data;
          if (!m || m.jsonrpc !== "2.0") return;
          var reply = function (result) { v.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result: result }, "*"); };
          if (m.method === "ui/initialize") reply({ protocolVersion: "2026-01-26", hostInfo: { name: "check" }, hostContext: {} });
          else if (m.method === "ui/notifications/initialized") v.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "ok" }], structuredContent: { limits: { files: 1000, bytes: ${25 * MB} } }, _meta: { "${UPLOAD_META}": meta } } }, "*");
          else if (m.method === "ui/message" || m.method === "ui/update-model-context") { window.__said.push({ method: m.method, text: m.params.content[0].text }); reply({}); }
        });
      </script>`);
    }
    const cors = { "access-control-allow-origin": "*" };
    const rel = req.url!.startsWith(UPLOAD_FILES_PATH + "/") ? decodeURIComponent(req.url!.slice(UPLOAD_FILES_PATH.length + 1)) : "";
    const chunks: Buffer[] = [];
    for await (const x of req) chunks.push(x as Buffer);
    const body = Buffer.concat(chunks);
    if (req.method === "PUT" && c.delay?.[rel]) await new Promise((ok) => setTimeout(ok, c.delay![rel]));
    if (req.method === "PUT" && c.status?.[rel]) return void res.writeHead(c.status[rel], { ...cors, "content-type": "application/json" }).end(JSON.stringify({ error: "This connection was revoked." }));
    const headers = new Headers(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    if (req.method === "POST" && rel === "done" && c.pendingOnce && !c.failed.has("done")) {
      c.failed.add("done");
      c.dones = (c.dones || 0) + 1;
      return void res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify({ status: 200, saved: [], refused: [], waiting: [], missing: [], pending: c.pendingOnce, text: "Still saving:" }));
    }
    if (req.method === "POST" && rel === "done") c.dones = (c.dones || 0) + 1;
    const r = await call(req.url!, { method: req.method, headers, ...(body.byteLength ? { body } : {}) });
    let out = Buffer.from(await r.arrayBuffer());
    if (rel === "sign" && c.sessionOver && r.status === 200) out = Buffer.from(JSON.stringify({ ...JSON.parse(out.toString()), sessionUntil: Date.now() - 1000 }));
    if (req.method === "PUT" && r.status === 200) c.landed.push({ path: rel, at: Date.now() - (c.started || 0) });
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k !== "content-length"))).end(out);
  });
  await new Promise<void>((ok) => host.listen(0, "127.0.0.1", ok));
  const dir = mkdtempSync(join(tmpdir(), "op-dz-"));
  const profile = join(dir, "profile");
  const proc = spawn(chrome, ["--headless=new", "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank"], { stdio: "ignore" });
  let ws: WebSocket | null = null;
  try {
    let port = "";
    // (up to 30 s: a busy CI runner can take more than 10)
    for (let i = 0; i < 300 && !port; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      if (existsSync(join(profile, "DevToolsActivePort"))) port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    }
    assert.ok(port, "Chrome started");
    const page = ((await (await realFetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[]).find((t) => t.type === "page");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, no) => ((ws!.onopen = ok), (ws!.onerror = no)));
    let id = 0;
    const waiting = new Map<number, (r: any) => void>();
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && waiting.has(m.id)) waiting.get(m.id)!(m);
    };
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((ok, no) => {
        const n = ++id;
        waiting.set(n, (m) => (m.error ? no(new Error(method + ": " + m.error.message)) : ok(m.result)));
        ws!.send(JSON.stringify({ id: n, method, params }));
      });
    const evalTop = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, returnByValue: true })).result.value;
    const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
    const doc = `document.getElementById("v").contentDocument`;
    const statusText = `(${doc} && ${doc}.getElementById("status") ? ${doc}.getElementById("status").textContent : "")`;
    const rowsOf = `Array.from(${doc}.querySelectorAll("#list .row")).map(function (r) { var w = r.nextElementSibling; return { path: r.querySelector(".path").textContent, state: r.querySelector(".state").textContent, note: w && w.className === "why" ? w.textContent : "" }; })`;
    const write = (root: string, files: Record<string, Uint8Array | string>) => {
      for (const [name, bytes] of Object.entries(files)) {
        mkdirSync(join(root, name, ".."), { recursive: true });
        writeFileSync(join(root, name), bytes);
      }
      return Object.keys(files).map((n) => join(root, n));
    };
    const pick = async (inputId: string, paths: string[]) => {
      const { root } = await cdp("DOM.getDocument", { depth: -1, pierce: true });
      const find = (n: any): any => {
        if (n.nodeName === "INPUT" && (n.attributes || []).join(" ").includes("id " + inputId)) return n;
        for (const c of [...(n.children || []), ...(n.contentDocument ? [n.contentDocument] : [])]) {
          const f = find(c);
          if (f) return f;
        }
        return null;
      };
      const input = find(root);
      assert.ok(input, "the view's input #" + inputId);
      await cdp("DOM.setFileInputFiles", { files: paths, backendNodeId: input.backendNodeId });
    };
    let n = 0;
    const run = async (c: ViewCase): Promise<ViewRun> => {
      fresh();
      current = "case" + ++n;
      const z = await dropZone("c2", { folder: c.folder });
      const entry = { ...c, meta: z, puts: [] as string[], preflights: [] as string[], failed: new Set<string>(), landed: [] as { path: string; at: number }[], started: 0 };
      cases.set(current, entry);
      const root = join(dir, current);
      const paths = write(root, c.files);
      await cdp("Page.navigate", { url: `http://localhost:${(host.address() as any).port}/host.html?case=${current}` });
      for (let i = 0; i < 100 && (await evalTop(statusText)) !== "Ready."; i++) await sleep(100);
      assert.equal(await evalTop(statusText), "Ready.", current);
      entry.started = Date.now();
      await pick(c.folderPick ? "folder" : "files", c.folderPick ? [join(root, c.folderPick)] : paths);
      if (c.more) {
        await sleep(c.more.afterMs);
        await pick("files", write(join(root, "more"), c.more.files));
      }
      let said: { method: string; text: string }[] = [];
      // (up to 2 minutes: a busy CI runner)
      for (let i = 0; i < 1200 && !said.some((x) => x.method === "ui/message"); i++) {
        await sleep(100);
        await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
        said = await evalTop("window.__said");
      }
      // (the rows are drawn on the next animation frame, which a busy
      // headless Chrome may hold back: read them once they settled)
      let rows: { path: string; state: string; note: string }[] = await evalTop(rowsOf);
      for (let i = 0; i < 50 && rows.some((r) => r.state === "checking" || /%$/.test(r.state)); i++) {
        await sleep(100);
        rows = await evalTop(rowsOf);
      }
      return { status: await evalTop(statusText), message: said.find((x) => x.method === "ui/message")?.text || "", said, r2Puts: entry.puts, preflights: entry.preflights, rows, timeline: entry.landed };
    };
    const big = randomBytes(26 * MB);
    const mid = randomBytes(3 * MB);

    // 1. Over 25 MB to R2 (a 500 first: sent again); 3 MB and a note the usual way
    // (and the first /done's time runs out: pending, asked again)
    const a = await run({ folder: "dz-browser", files: { "big clip.mp4": big, "photo.bin": mid, "notes.md": "# Notes from the browser" }, failOnce: ["big clip.mp4"], pendingOnce: ["big clip.mp4"] });
    assert.equal(a.status, "Done: 3 saved.", a.message || JSON.stringify(a.rows));
    assert.equal(cases.get(current)!.dones, 2, "asked /done again while a file was pending");
    assert.match(a.message, /dz-browser\/big clip\.mp4 \(26\.0 MB, company file\)/);
    assert.deepEqual(a.r2Puts, ["big clip.mp4", "big clip.mp4"], "only the file over 25 MB went to R2, sent again after the 500");
    assert.ok(a.preflights.length >= 1 && a.preflights.every((p) => p === "PUT content-type"), a.preflights.join("; "));
    assert.ok(Buffer.from(r2.objects.get("c2/files/dz-browser/big clip.mp4")!.bytes!).equals(big), "the bytes, straight to R2");
    assert.ok(Buffer.from(r2.objects.get("c2/files/dz-browser/photo.bin")!.bytes!).equals(mid), "3 MB: the usual route");
    assert.equal(([...companyOf("c2").sql.exec("SELECT content FROM document WHERE title = 'dz-browser/notes.md'")] as any[])[0]?.content, "# Notes from the browser");

    // 2. The top of the documents, a project folder with apps/ in it: the
    // usual route (a large one refused by it, with its reason), never /sign
    const b = await run({ folder: "", folderPick: "proj", files: { "proj/apps/site/index.html": "<h1>hi</h1>", "proj/apps/site/hero.mp4": big } });
    assert.deepEqual(b.r2Puts, [], "nothing under apps/ to R2");
    assert.match(b.message, /1 saved, 1 not saved/, b.message);
    assert.match(b.message, /apps\/site\/hero\.mp4 \(26\.0 MB\): A file can be at most 25 MB/);
    assert.equal(([...companyOf("c2").sql.exec("SELECT content FROM document WHERE title = 'apps/site/index.html'")] as any[])[0]?.content, "<h1>hi</h1>");

    // 3. The usual route fails (401) while a large file reached R2: /done still runs, the chat hears both
    const c = await run({ folder: "dz-c", files: { "a.md": "# a", "big.mp4": big }, delay: { "a.md": 1500 }, status: { "a.md": 401 } });
    assert.match(c.message, /1 saved, 1 not saved/, c.message);
    assert.match(c.message, /dz-c\/big\.mp4 \(26\.0 MB, company file\)/);
    assert.ok(r2.objects.get("c2/files/dz-c/big.mp4"));
    assert.ok(!c.rows.some((r) => r.state === "checking"), JSON.stringify(c.rows));

    // 4. Files added while a round runs go at once, not after it
    const d = await run({ folder: "dz-d", files: { "slow.md": "# slow" }, delay: { "slow.md": 3000 }, more: { afterMs: 500, files: { "quick.md": "# quick" } } });
    assert.match(d.message, /2 saved/, d.message);
    const at = (p: string) => d.timeline.find((x) => x.path === p)?.at ?? -1;
    assert.ok(at("quick.md") >= 0 && at("quick.md") < at("slow.md"), JSON.stringify(d.timeline));

    // 5. The drop zone ends while files wait: they fail as expired, and the chat still hears
    const e = await run({ folder: "dz-e", files: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`f${i}.md`, `# ${i}`])), delay: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`f${i}.md`, 3000])), expiresInMs: 2500 });
    assert.match(e.message, /3 saved, 2 not saved/, e.message);
    assert.match(e.message, /This drop zone expired/);

    // 6. A signed link that ended: R2's 403 has no CORS headers (no answer
    // to the view): not sent again, said as expired
    const f = await run({ folder: "dz-f", files: { "late.mp4": big }, sessionOver: true, expiredLink: ["late.mp4"] });
    assert.deepEqual(f.r2Puts, ["late.mp4"], "not sent twice");
    assert.match(f.message, /late\.mp4 \(26\.0 MB\): its upload link expired: drop it again/, f.message);

    // 7. Without R2's origins in the CSP the large file can't go (so the CSP part matters)
    const g = await run({ folder: "dz-g", files: { "big.mp4": big }, noR2Csp: true });
    assert.deepEqual(g.r2Puts, []);
    assert.match(g.message, /0 saved, 1 not saved/, g.message);
    assert.match(g.message, /no answer from storage/);
  } finally {
    ws?.close();
    const gone = new Promise((ok) => (proc.exitCode !== null ? ok(null) : proc.once("exit", ok)));
    proc.kill();
    await Promise.race([gone, new Promise((ok) => setTimeout(ok, 5000))]);
    delete env.R2_S3_ORIGIN;
    host.close();
    s3.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
