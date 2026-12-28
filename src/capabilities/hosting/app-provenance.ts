// App Provenance (https://github.com/janwilmake/app-provenance, design note
// research/app-provenance.md): an app whose openpolsia.json (or
// firmkit.json) says "source": "public" shows anyone the exact code that
// runs live, and the platform, as its operator, signs that.
//
//   promoteApp / deployApp goLive / upgradeRuntime / rollback (apps.ts)
//        │ the live version's row in app_source: pending (tries from 0)
//        ▼
//   publishSource (here, in the company's object, after the live switch;
//   again at the object's start and in its daily alarm: sourceCheck)
//        ├─ only the version live now: waiting rows of other versions are
//        │  cancelled and never committed later
//        ├─ secretLookalikes: nothing that looks like a secret (deployApp refused it already)
//        ├─ PROVENANCE_KEY: no key, no statement (never an unsigned one)
//        ├─ the app's source repo (repos.ts sourceRepo): a new, empty one;
//        │  one commit per live version, "live: version <id>", the version's
//        │  own files but its settings files (they can hold vars)
//        ├─ the repo public (never the repo of all documents, never "files")
//        └─ the statement: an in-toto Statement v1, predicate type
//           deployment/v1 (subject: every file the version serves or runs
//           with its sha256, inSource false for what was built at deploy;
//           predicate: operator, hosts, app, publisher, version, liveSince,
//           runtime, source, notCovered), in a DSSE envelope signed with
//           Ed25519 over DSSE's pre-authentication encoding
//
// The live app's answers on the statement's hosts carry
// Link: <https://<site>/provenance/<host>.json>; rel="provenance", and the
// host answers /.well-known/app-provenance with a 302 there (app-serve.ts,
// app-edge.ts); the brand's site has /provenance/<host> (a page), its .json
// (the live version's envelope), @<version> of both
// (pages/provenance-page.ts), and the keys at
// /.well-known/provenance-keys.json. A live version without the setting, or
// the app deleted, makes the repo private again (also checked at the
// object's start: sourceCheck).
//
// In the second part (late-part.ts): a visit never loads this.
import { ARTIFACTS_TOKEN, URL_CREDENTIALS, commitSourceFiles, repoCloneUrl, repoPageUrl, setSourcePublic, sourceRepo, sourceRepoName, type RepoCtx } from "../git/repos";
import { imageBytes, isBase64Title } from "../files/images";
import { SOURCE_BUILT as BUILT, SOURCE_SETTINGS as SETTINGS, isSourcePublished as published, storedConfig } from "./app-config";
import { platformAppUrl } from "./app-address";
import { RUNTIMES, runtimeFor } from "./runtimes/index";
import { companyBrand } from "../../platform/brand";
import { fromB64url } from "../../platform/encode";
import { inTrash } from "../../platform/trash";
import { isOutsideEuRefusal } from "../../platform/outside-eu";

/** The operator's keys (a JWK Set), on every brand site */
export const KEYS_PATH = "/.well-known/provenance-keys.json";
/** The pages: /provenance/<host>, /provenance/<host>@<version> (.json: the envelope) */
export const PROVENANCE_PATH = "/provenance";
/** The spec */
export const SPEC_URL = "https://github.com/janwilmake/app-provenance";
export const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const PREDICATE_TYPE = "https://github.com/janwilmake/app-provenance/deployment/v1";
export const PAYLOAD_TYPE = "application/vnd.in-toto+json";
/** What a statement never promises: the spec's (0.2) five, word for word,
 *  then this platform's own */
export const NOT_COVERED = [
  "secrets",
  "data",
  "outside services the app calls",
  "changes the operator makes while serving (for example canonical links)",
  "the operator's runtime around the code (named in runtime) and its own routes",
  "forms the operator saves for the app (saved forms)",
  "settings files (openpolsia.json, firmkit.json, the wrangler config): not published, they can hold vars"
];
/** The same for people (the page) */
export const NOT_COVERED_TEXT =
  "This covers the code. It doesn't cover the app's secrets (the keys it is given), its settings files, its data, the outside services it calls, what the platform changes while serving (such as canonical links and saved forms), or the platform's runtime around the code and its own routes.";
/** Tries per live version, counted again when the key or the live version
 *  changes, and a day after the last try */
export const SOURCE_TRIES = 5;
export const SOURCE_RETRY_MS = 24 * 3600_000;
/** Statements kept per app (the page's history) */
export const SOURCE_KEEP = 200;
/** What the answer says while a live version has no statement */
const RETRY_TEXT = "The app is live without a statement for now: it is tried again by itself (within a day, and as soon as the platform's signing key changes). Nothing unsigned is published.";

/** One file the version serves or runs */
export interface ProvenanceSubject {
  name: string;
  digest: { sha256: string };
  /** false: built or fetched at deploy (npm packages from esm.sh, TypeScript), not in the repository */
  annotations: { inSource: boolean };
}

/** An in-toto Statement v1 with the deployment predicate */
export interface ProvenanceStatement {
  _type: typeof STATEMENT_TYPE;
  subject: ProvenanceSubject[];
  predicateType: typeof PREDICATE_TYPE;
  predicate: {
    /** The brand site whose keys signed it */
    operator: string;
    /** The app's live addresses when it was signed */
    hosts: string[];
    app: string;
    /** The company (its slug) */
    publisher: string;
    /** The live version (app_version id) */
    version: string;
    liveSince: string;
    /** The app runtime it runs on (runtimes/index.ts) */
    runtime: string;
    source: { repository: string; commit: string; clone: string };
    notCovered: string[];
  };
}

/** A DSSE envelope: payload is the statement's bytes (base64); each sig is
 *  Ed25519 over DSSE's pre-authentication encoding of the payload */
export interface DsseEnvelope {
  payloadType: typeof PAYLOAD_TYPE;
  payload: string;
  signatures: { keyid: string; sig: string }[];
}

/** promoteApp's, rollbackApp's and deployApp's answer about it ({} without "source") */
export interface SourceAnswer {
  provenance?: { page: string; statement: string; repo: string; commit: string; keyid: string };
  provenanceError?: string;
}

// ---------- The key ----------

interface SigningKey {
  kid: string;
  sign: CryptoKey;
  /** The public half as a JWK (kty, crv, x) */
  jwk: { kty: "OKP"; crv: "Ed25519"; x: string };
}
/** A key in the JWK Set */
export interface PublicKey {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  use: "sig";
  /** A retired key: when it stopped signing new statements (seconds) */
  exp?: number;
}
type KeyEnv = { PROVENANCE_KEY?: string; PROVENANCE_OLD_KEYS?: string };

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
/** A key's id: "fk-" and the first 16 hex of its public key's SHA-256 */
const kidOf = async (x: string) => "fk-" + (await sha256Hex(fromB64url(x))).slice(0, 16);

/** DSSE's pre-authentication encoding: "DSSEv1" SP len(type) SP type SP len(payload) SP payload */
export function pae(type: string, payload: Uint8Array): Uint8Array {
  const enc = new TextEncoder();
  const head = enc.encode(`DSSEv1 ${enc.encode(type).length} ${type} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** "No key" in words: what the founder's AI says */
export const NO_KEY = "The platform's signing key (PROVENANCE_KEY) isn't set on this server, so no statement is signed. The live version waits for it; nothing unsigned is published.";
const BAD_KEY = "The platform's signing key (PROVENANCE_KEY) can't be used, so no statement is signed. The live version waits for it; nothing unsigned is published.";

let keyCache: { raw: string; key: Promise<SigningKey | { error: string }> } | null = null;

/** PROVENANCE_KEY: an Ed25519 private key as a JWK ({"kty":"OKP","crv":"Ed25519","d":...,"x":...}).
 *  Checked once per isolate by a signature it verifies (x must be d's).
 *  Nothing of the value is logged. */
export function signingKey(env: KeyEnv): Promise<SigningKey | { error: string }> {
  const raw = String(env.PROVENANCE_KEY || "").trim();
  if (!raw) return Promise.resolve({ error: NO_KEY });
  if (keyCache?.raw === raw) return keyCache.key;
  const key = (async (): Promise<SigningKey | { error: string }> => {
    try {
      const j = JSON.parse(raw);
      if (j?.kty !== "OKP" || j?.crv !== "Ed25519" || typeof j.d !== "string" || typeof j.x !== "string") throw 0;
      const sign = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", d: j.d, x: j.x }, { name: "Ed25519" }, false, ["sign"]);
      const jwk = { kty: "OKP" as const, crv: "Ed25519" as const, x: String(j.x) };
      const verify = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
      const probe = new TextEncoder().encode("app-provenance probe");
      if (!(await crypto.subtle.verify({ name: "Ed25519" }, verify, await crypto.subtle.sign({ name: "Ed25519" }, sign, probe), probe))) throw 0;
      return { kid: await kidOf(jwk.x), sign, jwk };
    } catch {
      // A fixed text: an error's message can echo part of the value
      console.error("provenance: PROVENANCE_KEY unusable (not an Ed25519 private JWK whose x matches its d)");
      return { error: BAD_KEY };
    }
  })();
  keyCache = { raw, key };
  return key;
}

/** PROVENANCE_OLD_KEYS (a plain var, not a secret): retired public keys, a
 *  JSON list of {kty, crv, x, exp} (exp: when it stopped signing, seconds;
 *  a kid in it is ignored: it is computed), listed so statements signed
 *  with them still check */
export async function oldKeys(env: KeyEnv): Promise<PublicKey[]> {
  const raw = String(env.PROVENANCE_OLD_KEYS || "").trim();
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) throw 0;
    const out: PublicKey[] = [];
    for (const k of list) {
      if (k?.kty !== "OKP" || k?.crv !== "Ed25519" || typeof k.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(k.x)) continue;
      out.push({ kty: "OKP", crv: "Ed25519", x: k.x, kid: await kidOf(k.x), use: "sig", ...(Number.isFinite(k.exp) ? { exp: Math.floor(k.exp) } : {}) });
    }
    return out;
  } catch {
    console.error("provenance: PROVENANCE_OLD_KEYS isn't a JSON list of public keys");
    return [];
  }
}

/** /.well-known/provenance-keys.json: a JWK Set of the signing key and the
 *  retired ones, also when the signing key is missing or broken (old
 *  statements still check); 503 only with no key at all */
export async function keysResponse(env: KeyEnv): Promise<Response> {
  const k = await signingKey(env);
  const now: PublicKey[] = "error" in k ? [] : [{ ...k.jwk, kid: k.kid, use: "sig" }];
  const keys = [...now, ...(await oldKeys(env)).filter((o) => !now.some((n) => n.kid === o.kid))];
  const headers = { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "error" in k ? "no-store" : "public, max-age=300" };
  return new Response(JSON.stringify({ keys }, null, 2), { status: keys.length ? 200 : 503, headers });
}

/** The DSSE envelope of a statement, signed */
export async function signStatement(key: SigningKey, statement: ProvenanceStatement): Promise<DsseEnvelope> {
  const bytes = new TextEncoder().encode(JSON.stringify(statement));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.sign, pae(PAYLOAD_TYPE, bytes) as BufferSource));
  return { payloadType: PAYLOAD_TYPE, payload: b64(bytes), signatures: [{ keyid: key.kid, sig: b64(sig) }] };
}

/** An envelope checked with a public JWK (its kid names the signature): its statement, or null */
export async function verifyEnvelope(jwk: { kid: string; kty: string; crv: string; x: string }, env: DsseEnvelope): Promise<ProvenanceStatement | null> {
  try {
    if (env.payloadType !== PAYLOAD_TYPE) return null;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    const bytes = fromB64(env.payload);
    for (const s of env.signatures || []) {
      if (s.keyid !== jwk.kid) continue;
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, fromB64(s.sig) as BufferSource, pae(env.payloadType, bytes) as BufferSource)) return JSON.parse(new TextDecoder().decode(bytes)) as ProvenanceStatement;
    }
    return null;
  } catch {
    return null;
  }
}

/** The statement in an envelope, unchecked (the page shows it; anyone checks it) */
export function statementOf(env: DsseEnvelope | null | undefined): ProvenanceStatement | null {
  try {
    return env ? (JSON.parse(new TextDecoder().decode(fromB64(env.payload))) as ProvenanceStatement) : null;
  } catch {
    return null;
  }
}

// ---------- What is published, and secrets ----------

/** Env and key files, by name (an example or a template is fine) */
const SECRET_NAMES: [RegExp, string][] = [
  [/(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/i, "an env file"],
  [/(^|\/)\.dev\.vars(\.(?!example$|sample$)[^/]+)?$/i, "a wrangler secrets file"],
  [/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i, "a key file"],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i, "an SSH key"],
  [/(^|\/)\.npmrc$/i, "an npm config (it can hold a token)"],
  [/(^|\/)\.envrc$/i, "a direnv file"],
  [/(^|\/)_?\.netrc$/i, "a netrc file (passwords)"],
  [/(^|\/)\.git-credentials$/i, "a git credentials file"],
  [/(^|\/)credentials\.json$/i, "a credentials file"],
  [/(^|\/)service-account[^/]*\.json$/i, "a service account key"]
];
/** A JWT whose payload says role service_role (Supabase's secret key) */
const supabaseServiceRole = (t: string) => {
  for (const m of t.matchAll(/\beyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g)) {
    try {
      if (/"role"\s*:\s*"service_role"/.test(new TextDecoder().decode(fromB64url(m[1])))) return true;
    } catch {}
  }
  return false;
};
/** A pattern without its g flag (test() with g keeps a position) */
const once = (re: RegExp) => new RegExp(re.source, re.flags.replace("g", ""));
/** Keys with a shape of their own (not a browser's public keys), or a name
 *  next to them */
const SECRET_TEXT: [RegExp | ((t: string) => boolean), string][] = [
  [/-----BEGIN ((RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY( BLOCK)?-----/, "a private key"],
  [/\b(sk|rk)_(live|test)_[0-9a-zA-Z]{16,}/, "a Stripe secret key"],
  [/\bwhsec_[0-9a-zA-Z+/=]{20,}/, "a Stripe webhook secret"],
  // (AWS's documentation example passes)
  [/\bAKIA(?!IOSFODNN7EXAMPLE\b)[0-9A-Z]{16}\b/, "an AWS key"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "a GitHub token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, "an Anthropic key"],
  [/\bsk-(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/, "an OpenAI key"],
  [/\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}/, "a Resend key"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/, "a SendGrid key"],
  [/\bAC[0-9a-f]{32}\b[\s\S]{0,200}\b[0-9a-f]{32}\b/, "a Twilio account and token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"],
  [/\b_authToken\s*=/, "an npm token"],
  // The platform's own: Artifacts tokens, a clone URL with its token (repos.ts redactSecrets)
  [once(ARTIFACTS_TOKEN), "an Artifacts token"],
  [once(URL_CREDENTIALS), "a URL with a password or token in it"],
  [supabaseServiceRole, "a Supabase service role key"],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/, "a Telegram bot token"],
  [/\b(CLOUDFLARE|CF)_?(API_?)?(TOKEN|KEY)["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{37,}/i, "a Cloudflare API token"],
  [/\b(TWILIO_?)?AUTH_?TOKEN["']?\s*[:=]\s*["']?[0-9a-f]{32}\b/i, "a Twilio auth token"]
];

/** Whether a version's file goes to the repo: not the platform's built
 *  modules (listed in the statement, not in git), not its settings files */

/** The paths a live version commits (deployApp's note) */
export const sourcePaths = (files: { path: string }[]) => files.map((f) => f.path).filter(published).sort();

/** A file's text for the secrets check: an image (or other base64 file) as
 *  its bytes, one character per byte */
function textOf(f: { path: string; content: string }): string {
  if (!isBase64Title(f.path)) return f.content;
  const bytes = imageBytes(f.content);
  if (!bytes) return f.content;
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

/** The files to publish that look like a secret: "path (why)", at most 10.
 *  Every published file, whatever its kind (images as their bytes); not
 *  the built modules or settings files, which aren't published. */
export function secretLookalikes(files: { path: string; content: string }[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (out.length >= 10) break;
    const named = SECRET_NAMES.find(([re]) => re.test(f.path));
    if (named) {
      out.push(`${f.path} (${named[1]})`);
      continue;
    }
    if (!published(f.path)) continue;
    const t = textOf(f);
    const text = SECRET_TEXT.find(([re]) => (typeof re === "function" ? re(t) : re.test(t)));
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
  "App Provenance (https://github.com/janwilmake/app-provenance): each live version's files go to the app's public repo, one commit per version, with a statement the platform signs (every file's sha256, the commit, the hosts): https://<site>/provenance/<live host>. Its answers carry Link: <https://<site>/provenance/<host>@<version>.json>; rel=\"provenance\" (the platform's; the app's own provenance links are dropped), and /.well-known/app-provenance on its host leads there. Its settings files (openpolsia.json, firmkit.json, the wrangler config) aren't published: they can hold vars. The repo refuses commitFolder, repoPushLink and restoreFiles: only live versions write to it. Not covered: secrets, settings, data, the outside services it calls, what the platform changes while serving, its runtime around the code. Promoting a version that makes files public needs an admin's or the owner's deploy of it.";

/** deployApp's warning when this version would make the source public for
 *  the first time (the live version doesn't): a member can deploy it, an
 *  admin's promote publishes it */
export function sourceFirst(sql: any, app: string, files: { path: string }[], o: { adds?: boolean; member?: boolean } = {}): string {
  let repo = app;
  try {
    repo = o.adds ? String(rows<{ name: string }>(sql, "SELECT name FROM repo WHERE source_app = ? LIMIT 1", app)[0]?.name || app) : sourceRepoName(sql, app);
  } catch {}
  const paths = sourcePaths(files);
  const shown = paths.slice(0, 30).join(", ") + (paths.length > 30 ? `, and ${paths.length - 30} more` : "");
  const what = o.adds ? `adds these ${paths.length} files to the public repo ${repo}` : `makes the repo ${repo} public with these ${paths.length} files`;
  const member = o.member ? " You deployed it as a member: promoteApp refuses it until an admin or the owner deploys it." : "";
  return `Promoting this version ${what}: ${shown}. Anyone can then read and clone them. Ask the founder before promoteApp.${member}`;
}

// ---------- Publishing ----------

export interface SourcePort {
  sql: any;
  env: KeyEnv & { DB?: D1Database };
  app: string;
  repo: RepoCtx;
  companyId: string;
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
    own = (results || []).map((r) => r.hostname.toLowerCase());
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
  tried_key: string | null;
  tried_at: string | null;
  stale: number;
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
 *  statement lists them (built modules too; settings files not at all) */
async function versionFiles(sql: any, filesId: string): Promise<{ git: Map<string, Uint8Array>; listed: ProvenanceSubject[]; unpublished: string[]; all: { path: string; content: string }[] }> {
  const all = rows<{ path: string; content: string }>(sql, "SELECT path, content FROM app_file WHERE version_id = ? ORDER BY path", filesId);
  const enc = new TextEncoder();
  const git = new Map<string, Uint8Array>();
  const listed: ProvenanceSubject[] = [];
  const unpublished: string[] = [];
  for (const f of all) {
    if (SETTINGS.test(f.path)) {
      unpublished.push(f.path);
      continue;
    }
    const built = f.path.startsWith(BUILT);
    const bytes = !built && isBase64Title(f.path) ? imageBytes(f.content) || enc.encode(f.content) : enc.encode(f.content);
    if (!built) git.set(f.path, bytes);
    listed.push({ name: f.path, digest: { sha256: await sha256Hex(bytes) }, annotations: { inSource: !built } });
  }
  return { git, listed, unpublished, all };
}

/** An app gone for good (not in the trash): its statements go and its repo
 *  (private by then) is an ordinary one, so a later app of the name starts
 *  afresh */
function forgetSource(sql: any, app: string): void {
  sql.exec("DELETE FROM app_source WHERE app = ?", app);
  try {
    sql.exec("UPDATE repo SET source_app = NULL WHERE source_app = ? AND public = 0", app);
  } catch {}
}

/** Marks a version the publishing gave up on because it isn't live any more */
const SUPERSEDED = "\u0000superseded";

/** After the live version of p.app changed, and at the object's start and
 *  daily (sourceCheck): only the version live now is published, and only
 *  while it has "source": "public": its commit and signed statement, the
 *  repo public. Waiting rows of other versions are cancelled. Without the
 *  setting (or without the app) the repo goes private. What happened to the
 *  live version, for the tool's answer; signed: a statement was made now. */
export async function publishSource(p: SourcePort): Promise<SourceAnswer & { signed?: true }> {
  const a = rows<{ name: string; folder: string; production_version: string | null }>(p.sql, "SELECT name, folder, production_version FROM app WHERE name = ?", p.app)[0];
  const live = a?.production_version ? rows<Version>(p.sql, "SELECT * FROM app_version WHERE id = ?", a.production_version)[0] : undefined;
  const on = !!live && storedConfig(live.config)?.source === "public";
  // Never a version that isn't live now, also not later
  p.sql.exec("UPDATE app_source SET status = 'cancelled' WHERE app = ? AND status IN ('pending', 'failed') AND version_id != ?", p.app, on ? live!.id : "");
  if (!on || !a || !live) {
    const off = await setSourcePublic(p.repo, p.app, false);
    if (off && "error" in off) console.error("source: repo not made private", p.app, off.error);
    if (!a && !inTrash(p.sql, "app", p.app)) forgetSource(p.sql, p.app);
    return {};
  }
  // The live row (made when missing: an app moved here, a rollback to a
  // version whose row was pruned or cancelled: tries from 0 again)
  p.sql.exec(
    "INSERT INTO app_source (version_id, app, created_at) VALUES (?, ?, ?) ON CONFLICT (version_id) DO UPDATE SET status = 'pending', tries = 0, error = NULL WHERE status = 'cancelled'",
    live.id,
    p.app,
    new Date().toISOString()
  );
  const rowOf = () => rows<Row>(p.sql, "SELECT * FROM app_source WHERE version_id = ?", live.id)[0];
  let row = rowOf();
  let signed = false;
  // Not signed yet, or live again (a rollback): signed now with today's
  // hosts and liveSince; a statement signed before is served meanwhile
  const again = row.status === "signed" && Number(row.stale) === 1;
  if (row.status !== "signed" || again) {
    const key = await signingKey(p.env);
    const tag = "error" in key ? "" : key.kid;
    // Counted again with another key, and a day after the last try
    const old = row.tried_at ? Date.now() - Date.parse(row.tried_at) > SOURCE_RETRY_MS : false;
    if ((row.tried_key ?? "") !== tag || old) p.sql.exec("UPDATE app_source SET tries = 0 WHERE version_id = ?", live.id);
    if (rowOf().tries < SOURCE_TRIES) {
      p.sql.exec("UPDATE app_source SET tries = tries + 1, tried_key = ?, tried_at = ? WHERE version_id = ?", tag, new Date().toISOString(), live.id);
      const error = await publishOne(p, a.folder, rowOf(), key).catch((e) => "The statement couldn't be made: " + String((e as Error)?.message || e).slice(0, 200));
      // A repo of an EU company not stored in the EU yet, without the founder's yes (outside-eu.ts): not a try, so it goes once copied or allowed
      if (error && isOutsideEuRefusal(error)) p.sql.exec("UPDATE app_source SET tries = MAX(tries - 1, 0) WHERE version_id = ?", live.id);
      if (error === SUPERSEDED) p.sql.exec("UPDATE app_source SET status = 'cancelled' WHERE version_id = ? AND status != 'signed'", live.id);
      else if (!error) p.sql.exec("UPDATE app_source SET status = 'signed', error = NULL, stale = 0 WHERE version_id = ?", live.id);
      else p.sql.exec("UPDATE app_source SET status = ?, error = ? WHERE version_id = ?", again ? "signed" : "failed", error, live.id);
      signed = !error;
      if (error === SUPERSEDED) return {};
    }
    row = rowOf();
  }
  // Older statements beyond SOURCE_KEEP go (the newest and the live one stay)
  p.sql.exec(
    "DELETE FROM app_source WHERE app = ? AND version_id != ? AND version_id NOT IN (SELECT version_id FROM app_source WHERE app = ? ORDER BY created_at DESC LIMIT ?)",
    p.app,
    live.id,
    p.app,
    SOURCE_KEEP
  );
  if (row.status !== "signed" || !row.envelope) return { provenanceError: `${row.error || "The statement waits."} ${RETRY_TEXT}` };
  // A version signed before (a rollback to it): its repo public again
  const pub = await setSourcePublic(p.repo, p.app, true);
  if (pub && "error" in pub) return { provenanceError: pub.error };
  const env = JSON.parse(row.envelope) as DsseEnvelope;
  const pr = statementOf(env)?.predicate;
  const page = `https://${pr?.operator}${PROVENANCE_PATH}/${pr?.hosts[0]}`;
  return {
    provenance: { page, statement: `${page}.json`, repo: pr?.source.repository || "", commit: row.commit_sha || "", keyid: env.signatures[0]?.keyid || "" },
    ...(signed ? { signed: true as const } : {})
  };
}

/** One live version: null when it is signed, SUPERSEDED when it stopped
 *  being live meanwhile (nothing pushed then), else why not (for the owner) */
async function publishOne(p: SourcePort, folder: string, r: Row, key: SigningKey | { error: string }): Promise<string | null> {
  if ("error" in key) return key.error;
  const stillLive = () => rows<{ v: string | null }>(p.sql, "SELECT production_version AS v FROM app WHERE name = ?", p.app)[0]?.v === r.version_id;
  const v = rows<Version>(p.sql, "SELECT * FROM app_version WHERE id = ?", r.version_id)[0];
  if (!v) return "This version is no longer kept, so its files can't be published.";
  const files = await versionFiles(p.sql, v.source_version || v.id);
  if (!files.all.length) return "This version's files are no longer kept, so they can't be published.";
  const leaks = secretLookalikes(files.all);
  if (leaks.length) return `Not published: it has what looks like a secret (${leaks.join("; ")}). Delete it from the folder (secrets: uploadSecretLink), deploy and promote again.`;
  const live = await liveFacts(p);
  if (!live.slug) return "The company couldn't be read just now.";
  if (!stillLive()) return SUPERSEDED;
  const repo = await sourceRepo(p.repo, p.app, folder);
  if ("error" in repo) return repo.error;
  let commit = r.commit_sha;
  if (!commit || r.repo !== repo.name) {
    const made = await commitSourceFiles(p.repo, repo.name, files.git, `live: version ${v.id}`, stillLive);
    if ("superseded" in made) return SUPERSEDED;
    if ("error" in made) return made.error;
    commit = made.commit;
    p.sql.exec("UPDATE app_source SET repo = ?, commit_sha = ? WHERE version_id = ?", repo.name, commit, r.version_id);
  }
  if (!stillLive()) return SUPERSEDED;
  const pub = await setSourcePublic(p.repo, p.app, true);
  if (!pub) return "The source repo is gone.";
  if ("error" in pub) return pub.error;
  const statement: ProvenanceStatement = {
    _type: STATEMENT_TYPE,
    subject: files.listed,
    predicateType: PREDICATE_TYPE,
    predicate: {
      operator: live.site,
      hosts: live.hosts,
      app: p.app,
      publisher: live.slug,
      version: v.id,
      liveSince: r.created_at,
      runtime: runtimeFor(RUNTIMES, v.runtime).id,
      source: { repository: repoPageUrl(live.slug, repo.name, live.site), commit, clone: repoCloneUrl(live.slug, repo.name, live.site) },
      notCovered: NOT_COVERED
    }
  };
  // hosts: where the live answers carry the Link (apps.ts record)
  p.sql.exec("UPDATE app_source SET envelope = ?, hosts = ? WHERE version_id = ?", JSON.stringify(await signStatement(key, statement)), JSON.stringify({ site: live.site, hosts: live.hosts }), r.version_id);
  return null;
}

// ---------- What the page shows ----------

export interface SourceVersionView {
  version: string;
  liveSince: string;
  /** No reasons here: they are for the owner (the tool's answer), not the public page */
  status: "signed" | "waiting";
  commit: string | null;
  /** The repo its statement names (where its commit is), for a signed one */
  repo: string | null;
}
export interface SourceView {
  app: string;
  /** The live version and whether it publishes its source */
  live: string | null;
  on: boolean;
  repo: { name: string; public: boolean } | null;
  /** Signed versions and the live one, newest first (50), without envelopes */
  versions: SourceVersionView[];
  /** The version asked for, with its envelope (only a signed one, or the live one) */
  one?: SourceVersionView & { envelope: DsseEnvelope | null };
}

/** An app's source as its page shows it (company-do.ts sourceView): only
 *  while the live version has "source": "public". version: the one whose
 *  envelope is wanted ("live": the live one) */
export function sourceView(sql: any, app: string, version?: string): SourceView | null {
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
  const view = (r: Row): SourceVersionView => {
    const signed = r.status === "signed" && !!r.envelope;
    const st = signed ? statementOf(JSON.parse(r.envelope!) as DsseEnvelope) : null;
    return { version: r.version_id, liveSince: st?.predicate.liveSince || r.created_at, status: signed ? "signed" : "waiting", commit: st?.predicate.source.commit || r.commit_sha, repo: st?.predicate.source.repository || null };
  };
  const shown = rows<Row>(sql, "SELECT * FROM app_source WHERE app = ? AND (status = 'signed' OR version_id = ?) ORDER BY created_at DESC LIMIT 50", app, a.production_version);
  const want = version === "live" ? a.production_version : version;
  const r = want ? rows<Row>(sql, "SELECT * FROM app_source WHERE version_id = ? AND app = ? AND (status = 'signed' OR version_id = ?)", want, app, a.production_version)[0] : undefined;
  return {
    app,
    live: a.production_version,
    on,
    repo,
    versions: shown.map(view),
    ...(r ? { one: { ...view(r), envelope: r.status === "signed" && r.envelope ? (JSON.parse(r.envelope) as DsseEnvelope) : null } } : {})
  };
}
