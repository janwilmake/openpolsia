// Verified source (research/verified-source.md): an app whose openpolsia.json
// (or firmkit.json) says "source": "public" shows anyone the exact code that
// runs live, and the platform, as its host, vouches for it.
//
//   promoteApp / deployApp goLive / upgradeRuntime (apps.ts makeLive)
//        │ a row in app_source: pending
//        ▼
//   publishSource (here, in the company's object, after the live switch)
//        ├─ secretLookalikes: nothing that looks like a secret (deployApp refused it already)
//        ├─ ATTEST_KEY: no key, no statement (never an unsigned one)
//        ├─ the app's source repo (repos.ts sourceRepo): one commit per live
//        │  version, "live: version <id>", the version's own files
//        ├─ the repo public (never the repo of all documents, never "files")
//        └─ the statement, signed with Ed25519: hosts, company, app, version,
//           times, repo and commit, the sha256 of every file the version has
//           (also the npm packages built at deploy, which git doesn't have),
//           the runtime, outside requests, and what it doesn't cover
//
// The live app's answers carry Firmkit-Source (app-serve.ts sourceHeaders);
// the brand's site has /source/<host> (pages/source-page.ts) and the public
// key at /.well-known/firmkit-attest. A live version without the setting
// (a deploy without it, a rollback) makes the repo private again.
//
// In the second part (late-part.ts): a visit never loads this.
import { commitSourceFiles, repoCloneUrl, repoPageUrl, setSourcePublic, sourceRepo, type RepoCtx } from "../git/repos";
import { imageBytes, isBase64Title } from "../files/images";
import { storedConfig } from "./app-config";
import { platformAppUrl } from "./app-address";
import { RUNTIMES, runtimeFor } from "./runtimes/index";
import { companyBrand } from "../../platform/brand";
import { fromB64url } from "../../platform/encode";

/** The public key(s), on every brand site */
export const ATTEST_PATH = "/.well-known/firmkit-attest";
/** The source pages: /source/<host>, /source/<host>@<version> (.json each) */
export const SOURCE_PATH = "/source";
/** The statement's type */
export const STATEMENT_TYPE = "https://firmkit.ai/attest/source/v1";
/** What a statement never covers, in its own words */
export const NOT_COVERED = "secrets, data, the outside services it calls";
/** The same for people (the page) */
export const NOT_COVERED_TEXT = "This covers the code. It doesn't cover the app's secrets (the keys it is given), its data, or the outside services it calls.";
/** Tries per live version (each live version of the app tries the waiting ones again) */
export const SOURCE_TRIES = 5;
/** Statements kept per app (the page's history) */
export const SOURCE_KEEP = 200;
/** Where the platform keeps an app's built modules (app-build.ts): served, not in git */
const BUILT = "__openpolsia/";

export interface SourceFile {
  path: string;
  sha256: string;
  bytes: number;
  /** In the repo's commit; false: built at deploy (npm packages from esm.sh, TypeScript), not in git */
  git: boolean;
}

export interface SourceStatement {
  type: typeof STATEMENT_TYPE;
  /** The brand site that signed it */
  signer: string;
  /** The app's live addresses when it was signed */
  host: string[];
  company: string;
  app: string;
  /** The live version (app_version id) */
  version: string;
  /** The preview it was made from, and when that was deployed */
  preview: string;
  created: string;
  liveSince: string;
  repo: { url: string; clone: string; commit: string };
  files: SourceFile[];
  /** The app runtime it runs on (runtimes/index.ts) */
  runtime: string;
  /** May its code call other hosts (fetch) as signed: a worker of a company
   *  with a saved card; a static app or a free worker can't */
  outsideRequests: boolean;
  notCovered: typeof NOT_COVERED;
  signedAt: string;
}

/** What is published and checked: payload is the statement's JSON (base64),
 *  signature is Ed25519 over exactly those bytes */
export interface SourceEnvelope {
  alg: "Ed25519";
  keyId: string;
  key: string;
  payload: string;
  signature: string;
}

/** promoteApp's and deployApp's answer about it ({} without "source") */
export interface SourceAnswer {
  source?: { page: string; repo: string; commit: string; keyId: string };
  sourceError?: string;
}

// ---------- The key ----------

interface AttestKey {
  kid: string;
  sign: CryptoKey;
  /** The public half as a JWK (kty, crv, x) */
  jwk: { kty: "OKP"; crv: "Ed25519"; x: string };
}

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));

/** "No key" in words: what the founder's AI and the page say */
export const NO_KEY = "The platform's signing key (ATTEST_KEY) isn't set on this server, so no statement is signed. The live version waits for it; nothing unsigned is published.";

let keyCache: { raw: string; key: Promise<AttestKey | { error: string }> } | null = null;

/** ATTEST_KEY: an Ed25519 private key as a JWK ({"kty":"OKP","crv":"Ed25519","d":...,"x":...}).
 *  Its key id: "fk-" and the first 16 hex of the public key's SHA-256. Checked
 *  once per isolate by a signature it verifies (x must be d's). */
export function attestKey(env: { ATTEST_KEY?: string }): Promise<AttestKey | { error: string }> {
  const raw = String(env.ATTEST_KEY || "").trim();
  if (!raw) return Promise.resolve({ error: NO_KEY });
  if (keyCache?.raw === raw) return keyCache.key;
  const key = (async (): Promise<AttestKey | { error: string }> => {
    try {
      const j = JSON.parse(raw);
      if (j?.kty !== "OKP" || j?.crv !== "Ed25519" || typeof j.d !== "string" || typeof j.x !== "string") throw new Error("not an Ed25519 private JWK");
      const sign = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", d: j.d, x: j.x }, { name: "Ed25519" }, false, ["sign"]);
      const jwk = { kty: "OKP" as const, crv: "Ed25519" as const, x: String(j.x) };
      const verify = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
      const probe = new TextEncoder().encode("firmkit-attest probe");
      if (!(await crypto.subtle.verify({ name: "Ed25519" }, verify, await crypto.subtle.sign({ name: "Ed25519" }, sign, probe), probe))) throw new Error("its x isn't the public key of its d");
      return { kid: "fk-" + (await sha256Hex(fromB64url(jwk.x))).slice(0, 16), sign, jwk };
    } catch (e) {
      console.error("attest: ATTEST_KEY unusable", String((e as Error)?.message || e).slice(0, 120));
      return { error: "The platform's signing key (ATTEST_KEY) can't be used, so no statement is signed. The live version waits for it." };
    }
  })();
  keyCache = { raw, key };
  return key;
}

/** /.well-known/firmkit-attest: the public key and how to check */
export async function attestKeysResponse(env: { ATTEST_KEY?: string }, site: string): Promise<Response> {
  const k = await attestKey(env);
  const headers = { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" };
  if ("error" in k) return new Response(JSON.stringify({ error: NO_KEY, keys: [] }), { status: 503, headers: { ...headers, "Cache-Control": "no-store" } });
  return new Response(
    JSON.stringify(
      {
        issuer: site,
        keys: [{ kid: k.kid, alg: "Ed25519", use: "sig", ...k.jwk }],
        statements: `https://${site}${SOURCE_PATH}/<host>.json`,
        verify: "Ed25519 over the base64-decoded payload, with the key whose kid is the envelope's keyId; the payload is the statement (JSON).",
        notCovered: NOT_COVERED
      },
      null,
      2
    ),
    { headers }
  );
}

/** The envelope of a statement, signed */
export async function signStatement(key: AttestKey, site: string, statement: SourceStatement): Promise<SourceEnvelope> {
  const bytes = new TextEncoder().encode(JSON.stringify(statement));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.sign, bytes));
  return { alg: "Ed25519", keyId: key.kid, key: `https://${site}${ATTEST_PATH}`, payload: b64(bytes), signature: b64(sig) };
}

/** An envelope checked with a public JWK: its statement, or null */
export async function verifyEnvelope(jwk: { kty: string; crv: string; x: string }, env: SourceEnvelope): Promise<SourceStatement | null> {
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    const bytes = fromB64(env.payload);
    if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, fromB64(env.signature), bytes))) return null;
    return JSON.parse(new TextDecoder().decode(bytes)) as SourceStatement;
  } catch {
    return null;
  }
}

/** The statement in an envelope, unchecked (the page shows it; anyone checks it) */
export function statementOf(env: SourceEnvelope | null | undefined): SourceStatement | null {
  try {
    return env ? (JSON.parse(new TextDecoder().decode(fromB64(env.payload))) as SourceStatement) : null;
  } catch {
    return null;
  }
}

// ---------- Secrets ----------

/** Env and key files, by name (an example or a template is fine) */
const SECRET_NAMES: [RegExp, string][] = [
  [/(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/i, "an env file"],
  [/(^|\/)\.dev\.vars(\.(?!example$|sample$)[^/]+)?$/i, "a wrangler secrets file"],
  [/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i, "a key file"],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i, "an SSH key"],
  [/(^|\/)\.npmrc$/i, "an npm config (it can hold a token)"]
];
/** Keys with a shape of their own (not a browser's public keys) */
const SECRET_TEXT: [RegExp, string][] = [
  [/-----BEGIN ((RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY( BLOCK)?-----/, "a private key"],
  [/\b(sk|rk)_(live|test)_[0-9a-zA-Z]{16,}/, "a Stripe secret key"],
  [/\bwhsec_[0-9a-zA-Z+/=]{20,}/, "a Stripe webhook secret"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "a GitHub token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, "an Anthropic key"],
  [/\bsk-(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/, "an OpenAI key"],
  [/\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}/, "a Resend key"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/, "a SendGrid key"],
  [/\bAC[0-9a-f]{32}\b[\s\S]{0,200}\b[0-9a-f]{32}\b/, "a Twilio account and token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"],
  [/\b_authToken\s*=/, "an npm token"]
];

/** The folder's files that look like a secret: "path (why)", at most 10.
 *  The platform's built modules aren't looked at (packages, not the app's
 *  own), nor images (base64). */
export function secretLookalikes(files: { path: string; content: string }[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (out.length >= 10) break;
    if (f.path.startsWith(BUILT)) continue;
    const named = SECRET_NAMES.find(([re]) => re.test(f.path));
    if (named) {
      out.push(`${f.path} (${named[1]})`);
      continue;
    }
    if (isBase64Title(f.path)) continue;
    const text = SECRET_TEXT.find(([re]) => re.test(f.content));
    if (text) out.push(`${f.path} (${text[1]})`);
  }
  return out;
}

/** deployApp's refusal of a folder with "source": "public" and what looks
 *  like a secret, or null */
export function sourceLeakError(file: string, files: { path: string; content: string }[]): string | null {
  const leaks = secretLookalikes(files);
  return leaks.length
    ? `${file} says "source": "public", which publishes this folder, and it has what looks like a secret: ${leaks.join("; ")}. Secrets belong in the platform's secret store (uploadSecretLink; env.NAME in the code), never in the folder: delete those files or lines (and replace a key that was in them), then deploy again. Or remove "source".`
    : null;
}
/** deployApp's note for an app with "source": "public" */
export const SOURCE_DEPLOY_NOTE =
  "Each live version's files go to the app's public repo, one commit per version, with a statement signed by the platform (file hashes, commit, runtime): https://<site>/source/<live host>. Its answers carry Firmkit-Source. Not covered: secrets, data, the outside services it calls.";

// ---------- Publishing ----------

export interface SourcePort {
  sql: any;
  env: { ATTEST_KEY?: string; DB?: D1Database };
  app: string;
  repo: RepoCtx;
  companyId: string;
  /** The company has a saved card: its workers may call other hosts (AppGateway) */
  paid: boolean;
}

/** What a statement says about the live app besides its files: its
 *  addresses (its own domains, then its address on the brand's apps
 *  domain), the brand's site and the company's slug */
async function liveFacts(p: SourcePort): Promise<{ hosts: string[]; site: string; slug: string }> {
  const brand = await companyBrand(p.env.DB, p.companyId);
  const slug = p.repo.companySlug && p.repo.companySlug !== "unknown" ? p.repo.companySlug : "";
  let own: string[] = [];
  try {
    const { results } = await p.env
      .DB!.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND COALESCE(app_name, 'site') = ? AND COALESCE(env, 'production') = 'production' AND status IN ('active', 'active_redeploying') AND added_by IS NULL ORDER BY hostname`)
      .bind(p.companyId, p.app)
      .all<{ hostname: string }>();
    own = (results || []).map((r) => r.hostname);
  } catch {}
  const platform = slug ? new URL(platformAppUrl(p.app, slug, "production", null, brand.appsDomain)).hostname : null;
  return { hosts: [...new Set([...own, ...(platform ? [platform] : [])])], site: brand.siteDomain, slug };
}

interface Row {
  version_id: string;
  app: string;
  created_at: string;
  status: string;
  repo: string | null;
  commit_sha: string | null;
  envelope: string | null;
  error: string | null;
  tries: number;
}
interface Version {
  id: string;
  kind: string;
  source_version: string | null;
  created_at: string;
  config: string | null;
  runtime: string | null;
}

const rows = <T>(sql: any, q: string, ...a: unknown[]) => [...sql.exec(q, ...a)] as T[];

/** The version's files as git has them (images as their bytes) and as the
 *  statement lists them (every file, built modules too) */
async function versionFiles(sql: any, filesId: string): Promise<{ git: Map<string, Uint8Array>; listed: SourceFile[]; all: { path: string; content: string }[] }> {
  const all = rows<{ path: string; content: string }>(sql, "SELECT path, content FROM app_file WHERE version_id = ? ORDER BY path", filesId);
  const enc = new TextEncoder();
  const git = new Map<string, Uint8Array>();
  const listed: SourceFile[] = [];
  for (const f of all) {
    const built = f.path.startsWith(BUILT);
    const bytes = !built && isBase64Title(f.path) ? imageBytes(f.content) || enc.encode(f.content) : enc.encode(f.content);
    if (!built) git.set(f.path, bytes);
    listed.push({ path: f.path, sha256: await sha256Hex(bytes), bytes: bytes.length, git: !built });
  }
  return { git, listed, all };
}

/** After the live version of p.app changed: a live version with "source":
 *  "public" gets its commit and signed statement (the ones still waiting
 *  first, oldest first), the repo public; one without it makes the repo
 *  private again. What happened to the live version, for the tool's answer. */
export async function publishSource(p: SourcePort): Promise<SourceAnswer> {
  const a = rows<{ name: string; folder: string; production_version: string | null }>(p.sql, "SELECT name, folder, production_version FROM app WHERE name = ?", p.app)[0];
  if (!a) return {};
  const live = a.production_version ? rows<Version>(p.sql, "SELECT * FROM app_version WHERE id = ?", a.production_version)[0] : undefined;
  if (!live || storedConfig(live.config)?.source !== "public") {
    const off = await setSourcePublic(p.repo, p.app, false);
    if (off && "error" in off) console.error("source: repo not made private", p.app, off.error);
    return {};
  }
  const waiting = rows<Row>(p.sql, "SELECT * FROM app_source WHERE app = ? AND status != 'signed' AND tries < ? ORDER BY created_at LIMIT 5", p.app, SOURCE_TRIES);
  for (const r of waiting) {
    p.sql.exec("UPDATE app_source SET tries = tries + 1 WHERE version_id = ?", r.version_id);
    const error = await publishOne(p, a.folder, r).catch((e) => "The statement couldn't be made: " + String((e as Error)?.message || e).slice(0, 200));
    p.sql.exec("UPDATE app_source SET status = ?, error = ? WHERE version_id = ?", error ? "failed" : "signed", error, r.version_id);
  }
  // Older statements beyond SOURCE_KEEP go (the newest stay)
  p.sql.exec("DELETE FROM app_source WHERE app = ? AND version_id NOT IN (SELECT version_id FROM app_source WHERE app = ? ORDER BY created_at DESC LIMIT ?)", p.app, p.app, SOURCE_KEEP);
  const now = rows<Row>(p.sql, "SELECT * FROM app_source WHERE version_id = ?", live.id)[0];
  if (!now) return { sourceError: "This live version has no statement: it went live before its source was published (promoteApp again makes one)." };
  if (now.status !== "signed" || !now.envelope) return { sourceError: `${now.error || "The statement waits."} The app is live; its statement is made again at the next live version.` };
  // A version signed before (a rollback to it): its repo public again
  const pub = await setSourcePublic(p.repo, p.app, true);
  if (pub && "error" in pub) return { sourceError: pub.error };
  const env = JSON.parse(now.envelope) as SourceEnvelope;
  const st = statementOf(env);
  return { source: { page: `https://${st?.signer}${SOURCE_PATH}/${st?.host[0]}`, repo: st?.repo.url || "", commit: now.commit_sha || "", keyId: env.keyId } };
}

/** One live version: null when it is signed, else why not */
async function publishOne(p: SourcePort, folder: string, r: Row): Promise<string | null> {
  const key = await attestKey(p.env);
  if ("error" in key) return key.error;
  const v = rows<Version>(p.sql, "SELECT * FROM app_version WHERE id = ?", r.version_id)[0];
  if (!v) return "This version is no longer kept, so its files can't be published.";
  const files = await versionFiles(p.sql, v.source_version || v.id);
  if (!files.all.length) return "This version's files are no longer kept, so they can't be published.";
  const leaks = secretLookalikes(files.all);
  if (leaks.length) return `Not published: it has what looks like a secret (${leaks.join("; ")}). Delete it from the folder (secrets: uploadSecretLink), deploy and promote again.`;
  const live = await liveFacts(p);
  if (!live.slug) return "The company couldn't be read just now.";
  const repo = await sourceRepo(p.repo, p.app, folder);
  if ("error" in repo) return repo.error;
  let commit = r.commit_sha;
  if (!commit || r.repo !== repo.name) {
    const made = await commitSourceFiles(p.repo, repo.name, files.git, `live: version ${v.id}`);
    if ("error" in made) return made.error;
    commit = made.commit;
    p.sql.exec("UPDATE app_source SET repo = ?, commit_sha = ? WHERE version_id = ?", repo.name, commit, r.version_id);
  }
  const pub = await setSourcePublic(p.repo, p.app, true);
  if (!pub) return "The source repo is gone.";
  if ("error" in pub) return pub.error;
  const preview = v.source_version ? rows<Version>(p.sql, "SELECT * FROM app_version WHERE id = ?", v.source_version)[0] : undefined;
  const statement: SourceStatement = {
    type: STATEMENT_TYPE,
    signer: live.site,
    host: live.hosts,
    company: live.slug,
    app: p.app,
    version: v.id,
    preview: v.source_version || v.id,
    created: preview?.created_at || v.created_at,
    liveSince: r.created_at,
    repo: { url: repoPageUrl(live.slug, repo.name, live.site), clone: repoCloneUrl(live.slug, repo.name, live.site), commit },
    files: files.listed,
    runtime: runtimeFor(RUNTIMES, v.runtime).id,
    outsideRequests: v.kind === "worker" && p.paid,
    notCovered: NOT_COVERED,
    signedAt: new Date().toISOString()
  };
  p.sql.exec("UPDATE app_source SET envelope = ? WHERE version_id = ?", JSON.stringify(await signStatement(key, live.site, statement)), r.version_id);
  return null;
}

// ---------- What the page shows ----------

export interface SourceVersionView {
  version: string;
  liveSince: string;
  status: "signed" | "pending" | "failed";
  error?: string;
  repo: string | null;
  commit: string | null;
  envelope: SourceEnvelope | null;
}
export interface SourceView {
  app: string;
  /** The live version and whether it publishes its source */
  live: string | null;
  on: boolean;
  repo: { name: string; public: boolean } | null;
  versions: SourceVersionView[];
}

/** An app's source as its page shows it (company-do.ts sourceView): only
 *  while the live version has "source": "public"; the newest 50 */
export function sourceView(sql: any, app: string): SourceView | null {
  const a = rows<{ production_version: string | null }>(sql, "SELECT production_version FROM app WHERE name = ?", app)[0];
  if (!a?.production_version) return null;
  const live = rows<Version>(sql, "SELECT * FROM app_version WHERE id = ?", a.production_version)[0];
  const on = !!live && storedConfig(live.config)?.source === "public";
  if (!on) return { app, live: a.production_version, on: false, repo: null, versions: [] };
  let repo: SourceView["repo"] = null;
  try {
    const r = rows<{ name: string; public: number }>(sql, "SELECT name, public FROM repo WHERE source_app = ? ORDER BY created_at LIMIT 1", app)[0];
    repo = r ? { name: r.name, public: Number(r.public) === 1 } : null;
  } catch {}
  const versions = rows<Row>(sql, "SELECT * FROM app_source WHERE app = ? ORDER BY created_at DESC LIMIT 50", app).map(
    (r): SourceVersionView => ({
      version: r.version_id,
      liveSince: r.created_at,
      status: r.status === "signed" && r.envelope ? "signed" : r.status === "failed" ? "failed" : "pending",
      ...(r.error && r.status !== "signed" ? { error: r.error } : {}),
      repo: r.repo,
      commit: r.commit_sha,
      envelope: r.envelope ? (JSON.parse(r.envelope) as SourceEnvelope) : null
    })
  );
  return { app, live: a.production_version, on, repo, versions };
}

