// Copies of apps' files and code in Workers KV (APP_COPIES), so a visit far
// from the company's object doesn't wait for it. Only for companies APP_NEAR
// names (nearOn); off, nothing here runs. Never for an EU company
// (company-region.ts): KV and APP_REGION objects are worldwide, and its data
// stays in the EU (research/eu-region.md). nearOn takes the region, so no
// caller can forget it: not known (undefined) is no copies too.
//
// A copy can't be out of date: its key holds what it is. A file's key has
// the version's filesId and the path (a version's files never change). The
// code's has codeId: the sandbox id, which changes with the code, the plan,
// each secret and key, and RecordVersion.copy for the rest of its env.
// Which version is live never goes through KV, whose writes take a minute or
// more to be seen: app-region.ts has that.
//
// Code holds decrypted secrets, so its copy is encrypted: AES-GCM, with a
// key of its own derived from BETTER_AUTH_SECRET, and whose it is (company,
// app, environment, codeId) as additional data: a copy under another key
// doesn't open. Code that was replaced (a secret may have been) is deleted,
// and once more later for whoever was just writing it (app-region.ts
// app_code_old); one that slips through stays, encrypted, for ttlS at most.
// Copies go by themselves after ttlS unless they are read.
//
// In front of a file's KV copy: Cloudflare's cache in the visitor's own data
// centre, under the same key, for live apps only. The visit's record is
// checked first as always (which version, disabled, gone), so nothing asks
// for a file that is no longer to be seen; what is left goes after cacheS.
// There too: which company an address was last (hintOf, host-near.ts).
// Whatever goes wrong here, the caller asks the company's object, as without
// copies.

import type { Env } from "../../platform/types";
import type { CompanyRegion } from "../../platform/company-region";
import { sha256Hex } from "../../platform/encode";
import type { AppEnv, RecordVersion, SandboxCode } from "./app-serve";

declare module "../../platform/types" {
  interface Env {
    /** Copies of apps' files and code (app-copies.ts) */
    APP_COPIES?: KVNamespace;
    /** Which companies' apps answer from near the visitor (app-copies.ts,
     *  app-region.ts): "" none, "on" all, or their ids with commas */
    APP_NEAR?: string;
  }
}

export const COPY_LIMITS = {
  /** A copy nobody reads goes after this ... */
  ttlS: 7 * 86_400,
  /** ... one that is read is written again once it is this old */
  renewMs: 3.5 * 86_400_000,
  /** Kept by Cloudflare near the reader this long. Not longer: it keeps "no
   *  such copy" as long */
  cacheTtlS: 300,
  /** KV has this long, then the company's object is asked */
  readMs: 1_000,
  /** A live app's file stays in a data centre's cache at most this long ... */
  cacheS: 86_400,
  /** ... which has this long to answer, then KV is asked */
  cacheMs: 250,
  /** Files of one version copied at its deploy (the others when first read) */
  files: 500,
  /** Copies deleted at once with an app or company (the rest expire) */
  drop: 5_000
};

/** Raise it when sandboxCode (apps.ts) builds other env strings from the
 *  same version and secrets: older copies are then never read again. */
const CODE_FORMAT = "2"; // 2: env.APP_ENV

/** Copies near visitors for this company? region: the company's (null: the
 *  default; from its object's own id, a HostSpec, or D1's row); undefined:
 *  not known, so no. An EU company never, whatever APP_NEAR says. */
export function nearOn(env: Pick<Env, "APP_NEAR">, companyId: string, region: CompanyRegion | null | undefined): boolean {
  if (region !== null) return false;
  const near = (env.APP_NEAR || "").trim();
  if (!near) return false;
  return near === "on" || near.split(",").some((id) => id.trim() === companyId);
}

/** RecordVersion.copy: what the env strings also depend on (origins: the
 *  platform's addresses in them). */
export const copyTag = (origins: string): string => CODE_FORMAT + (origins ? "|" + origins : "");

/** What the code's copy is of; null: this version has no copy. */
export function codeId(v: Pick<RecordVersion, "loaderId" | "copy">): string | null {
  return v.loaderId && v.copy ? `${v.loaderId}|${v.copy}` : null;
}

/** p, or an error after ms. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

type Hold = (p: Promise<unknown>) => void;
interface CodeOf {
  companyId: string;
  app: string;
  env: AppEnv;
  id: string;
}

const enc = new TextEncoder();
const codePrefix = (companyId: string, app?: string) => `c/${companyId}/${app ? app + "/" : ""}`;
const filePrefix = (companyId: string, filesId?: string) => `f/${companyId}/${filesId ? filesId + "/" : ""}`;
const fileKey = async (companyId: string, filesId: string, path: string) => filePrefix(companyId, filesId) + (await sha256Hex(path));
const codeKey = async (c: CodeOf) => `${codePrefix(c.companyId, c.app)}${c.env}/${await sha256Hex(c.id)}`;

let sealKey: { secret: string; key: Promise<CryptoKey> } | null = null;
function keyOf(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("no BETTER_AUTH_SECRET");
  if (sealKey?.secret !== secret) {
    const key = crypto.subtle
      .importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"])
      .then((base) =>
        crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("openpolsia-app-copies"), info: enc.encode("app-code") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
      );
    sealKey = { secret, key };
  }
  return sealKey.key;
}
const aad = (c: CodeOf) => enc.encode(JSON.stringify([c.companyId, c.app, c.env, c.id]));

const put = (kv: KVNamespace, key: string, value: string | ArrayBuffer | Uint8Array) =>
  kv.put(key, value, { expirationTtl: COPY_LIMITS.ttlS, metadata: { at: Date.now() } });

/** Never throws and never says what it was about: for a wait nobody needs. */
const quietly = (what: string, p: Promise<unknown>) => p.catch((e) => console.error(`app copies: ${what}`, String((e as Error)?.name || "error").slice(0, 60)));

/** A copy as KV has it, or null (none, or KV fails or is slow). */
async function read<T extends string | ArrayBuffer>(kv: KVNamespace, key: string, type: "text" | "arrayBuffer", hold?: Hold): Promise<T | null> {
  try {
    const got = await within(kv.getWithMetadata<{ at?: number }>(key, { type: type as "text", cacheTtl: COPY_LIMITS.cacheTtlS }), COPY_LIMITS.readMs);
    const value = got.value as T | null;
    if (value === null) return null;
    if (Date.now() - (Number(got.metadata?.at) || 0) > COPY_LIMITS.renewMs) hold?.(quietly("not renewed", put(kv, key, value)));
    return value;
  } catch {
    return null;
  }
}

const FILE_CACHE = "app-files-v1";
const cacheUrl = (key: string) => `https://app-files.openpolsia.com/${key}`;
const cacheHere = () => typeof caches !== "undefined";
/** (async: also what it throws at once is only a miss) */
const here = async () => caches.open(FILE_CACHE);
const fromCache = (key: string): Promise<string | undefined> => within(here().then(async (c) => (await c.match(cacheUrl(key)))?.text()), COPY_LIMITS.cacheMs).catch(() => undefined);
const toCache = (key: string, content: string) =>
  quietly("not cached", here().then((c) => c.put(cacheUrl(key), new Response(content, { headers: { "Cache-Control": `public, max-age=${COPY_LIMITS.cacheS}` } }))));

/** One file of a version: from this data centre's cache (live apps), its
 *  copy, or from the company's object (far), and then kept nearer. */
export async function nearFile(env: Env, appEnv: AppEnv | undefined, companyId: string, filesId: string, path: string, far: () => Promise<string | null>, hold?: Hold): Promise<string | null> {
  const key = await fileKey(companyId, filesId, path);
  const live = appEnv === "production" && cacheHere();
  const hit = live ? await fromCache(key) : undefined;
  if (hit !== undefined) return hit;
  const content = await copiedFile(env, key, far, hold);
  if (live && content !== null) hold?.(toCache(key, content));
  return content;
}

/** The company an address (a slug or an own domain) was last: only whom to
 *  ask first, never an answer. From this data centre's cache, else KV (not
 *  renewed there: D1's next answer writes it again). */
export async function hintOf(env: Env, address: string, hold: Hold): Promise<string | null> {
  const key = `h/${address}`;
  const hit = cacheHere() ? await fromCache(key) : undefined;
  if (hit !== undefined) return hit;
  const copy = env.APP_COPIES ? await read<string>(env.APP_COPIES, key, "text") : null;
  if (copy !== null && cacheHere()) hold(toCache(key, copy));
  return copy;
}

export async function keepHint(env: Env, address: string, companyId: string): Promise<void> {
  const key = `h/${address}`;
  await Promise.all([cacheHere() ? toCache(key, companyId) : null, env.APP_COPIES ? quietly("hint not kept", put(env.APP_COPIES, key, companyId)) : null]);
}

async function copiedFile(env: Env, key: string, far: () => Promise<string | null>, hold?: Hold): Promise<string | null> {
  const kv = env.APP_COPIES;
  if (!kv) return far();
  const copy = await read<string>(kv, key, "text", hold);
  if (copy !== null) return copy;
  const content = await far();
  if (typeof content === "string") hold?.(quietly("file not copied", put(kv, key, content)));
  return content;
}

/** The code with the id it was built as (CompanyApps.nearCode), null when
 *  that isn't sure. */
export interface BuiltCode {
  code: SandboxCode;
  id: string | null;
}

/** A version's code: its copy, or from the company's object (far), and then
 *  copied when it is what was asked for. */
export async function nearCode(env: Env, c: CodeOf, far: () => Promise<BuiltCode>, hold?: Hold): Promise<SandboxCode> {
  const copy = await readCode(env, c, hold);
  if (copy) return copy;
  const built = await far();
  if (built.id === c.id) hold?.(quietly("code not copied", writeCode(env, c, built.code)));
  return built.code;
}

async function readCode(env: Env, c: CodeOf, hold?: Hold): Promise<SandboxCode | null> {
  const kv = env.APP_COPIES;
  if (!kv) return null;
  try {
    const sealed = await read<ArrayBuffer>(kv, await codeKey(c), "arrayBuffer", hold);
    if (!sealed) return null;
    const bytes = new Uint8Array(sealed);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad(c) }, await keyOf(env.BETTER_AUTH_SECRET), bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain)) as SandboxCode;
  } catch {
    // (nothing of the copy in a log)
    console.error("app copies: a copy of code didn't open");
    return null;
  }
}

export async function writeCode(env: Env, c: CodeOf, code: SandboxCode): Promise<void> {
  if (!env.APP_COPIES) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(c) }, await keyOf(env.BETTER_AUTH_SECRET), enc.encode(JSON.stringify(code))));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv);
  out.set(sealed, 12);
  await put(env.APP_COPIES, await codeKey(c), out);
}

export async function dropCode(env: Env, c: CodeOf): Promise<void> {
  await env.APP_COPIES?.delete(await codeKey(c));
}

/** The files of a version, a few at a time. */
export async function writeFiles(env: Env, companyId: string, filesId: string, paths: string[], content: (path: string) => string | null): Promise<void> {
  const kv = env.APP_COPIES;
  if (!kv) return;
  const rest = paths.slice(0, COPY_LIMITS.files);
  const one = async () => {
    for (let path = rest.shift(); path !== undefined; path = rest.shift()) {
      const text = content(path);
      if (text !== null) await put(kv, await fileKey(companyId, filesId, path), text);
    }
  };
  await Promise.all([one(), one(), one(), one()]);
}

/** Every copy of a company, or of one of its apps (filesIds: its versions). */
export async function dropCopies(env: Env, companyId: string, of?: { app: string; filesIds: string[] }): Promise<void> {
  const kv = env.APP_COPIES;
  if (!kv) return;
  let left = COPY_LIMITS.drop;
  const prefixes = of ? [codePrefix(companyId, of.app), ...of.filesIds.map((id) => filePrefix(companyId, id))] : [codePrefix(companyId), filePrefix(companyId)];
  for (const prefix of prefixes) {
    let cursor: string | undefined;
    do {
      const page: KVNamespaceListResult<unknown> = await kv.list({ prefix, cursor, limit: Math.min(1_000, left) });
      const names = page.keys.map((k) => k.name);
      while (names.length) await Promise.all(names.splice(0, 5).map((name) => kv.delete(name)));
      left -= page.keys.length;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && left > 0);
    if (left <= 0) return;
  }
}
