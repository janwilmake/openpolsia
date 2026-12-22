// A worker repo's own settings, read at deploy (apps.ts deploy) so the repo
// runs as it does on Cloudflare: from wrangler.toml / wrangler.json(c) and
// the same keys in openpolsia.json (which win):
//
// - assets (app-assets.ts): its folder's files are served before the code;
//   directory, run_worker_first, not_found_handling, binding.
// - durable_objects.bindings [{name, class_name}]: env.<name> is the
//   class's namespace (the same as env.OBJECTS.<class_name>).
//   openpolsia.json: "objects": {"COUNTER": "Counter"}.
// - vars: plain env values (env.DOMAIN). Secrets stay secrets
//   (uploadSecretLink, "secrets" in openpolsia.json).
// - "redirect" (openpolsia.json only): an app that sends every request on
//   to another address, path and query kept (301): an old domain put on
//   it with setupDomain needs no redirect worker.
// - "block" (openpolsia.json only): traffic rules, requests that get a 403
//   before the app runs (app-traffic.ts).
// - "redirects" (openpolsia.json only): 301s by path before the app runs,
//   [{"from": "/old", "to": "/new"}] (app-seo.ts).
// - "entry": "default" (openpolsia.json only): an app with class App and a
//   default export is answered by the default export, at the edge near the
//   visitor, as a Worker on Cloudflare is; class App is then a Durable
//   Object it reaches through env.OBJECTS.App (the same object and data
//   that answered before). See app-edge.ts run.
// - "open" (openpolsia.json only, worker apps): Open Access, free calls per
//   kind of caller and prepaid credit per call (app-open-config.ts).
// - "source" (openpolsia.json only): "public" publishes each live version's
//   files in the app's public repo with a statement the platform signs (App
//   Provenance, app-provenance.ts); "private" or none: not.
//
// - kv_namespaces [{binding}]: env.<binding> is a KV namespace (the Workers
//   KV API, app-runtime.ts KV_JS), kept in a Durable Object of the app per
//   namespace. openpolsia.json: "kv": ["CACHE"].
// - d1_databases [{binding, database_name, database_id}]: env.<binding> is
//   a D1 database (D1's Workers API, app-runtime.ts D1_CLIENT_JS) on a
//   Durable Object of the app per database, with its own SQLite (one
//   primary, no read replicas). openpolsia.json: "d1": ["DB"].
// - r2_buckets [{binding, bucket_name}]: env.<binding> is an R2 bucket on
//   env.FILES (its files under r2/<bucket_name>/; app-runtime.ts R2_JS).
// - [triggers] crons: the app's crons (app-crons.ts wranglerCrons), unless
//   openpolsia.json lists "crons".
// - queues.producers [{binding, queue, delivery_delay}] and
//   queues.consumers [{queue, max_batch_size, max_batch_timeout,
//   max_retries, dead_letter_queue, retry_delay}]: env.<binding> sends to
//   the queue, a Durable Object of the app per queue (app-runtime.ts
//   QUEUE_STORE_JS), which delivers batches to the app's own queue handler
//   (research/queues.md). Producer and consumer are in the same app.
// - cache {enabled, cross_version_cache}: Cloudflare's Workers Cache in front
//   of the app (app-front.ts). The same key in openpolsia.json.
//
// - limits {cpu_ms}: CPU time per request (app-serve.ts APP_LIMITS,
//   APP_CPU_MAX_MS). More than the default only for companies that have
//   paid (apps.ts cpuOf). The same key in openpolsia.json.
//
// "jurisdiction" on a D1 database or R2 bucket is refused (NO_JURISDICTION):
// an app can't pin its own data to a region. An EU company's apps keep their
// data in the EU anyway (research/eu-region.md); the others' nowhere yet.
//
// The result is stored with the version (app_version.config): a version
// deployed before this existed has none and is served as before. Other
// bindings of the wrangler config (services, ...) aren't set up here:
// deployApp names them.

import { parse as parseToml } from "smol-toml";
import { parseJsonc } from "./app-entry";
import type { AssetsSetting, NotFoundHandling } from "./app-assets";
import { wranglerCrons, type CronSpec } from "./app-crons";
import { QUEUE_LIMITS } from "./runtime-api";
import { APP_CPU_MAX_MS, APP_LIMITS } from "./app-serve";
import { parseBlock, type BlockRule } from "./app-traffic";
import { parseRedirects, type RedirectRule } from "./app-seo";
import { parseOpen, type OpenConfig } from "./app-open-config";

export const WRANGLER_FILES = ["wrangler.toml", "wrangler.json", "wrangler.jsonc"] as const;

/** "source": "public" (app-provenance.ts): whether a version's file goes in
 *  its public repo. Not the built modules (__openpolsia/, served but not in
 *  git) or the settings files (never served, can hold vars) */
export const SOURCE_SETTINGS = /^(openpolsia\.json|firmkit\.json|wrangler\.(toml|json|jsonc))$/i;
export const SOURCE_BUILT = "__openpolsia/";
export const isSourcePublished = (path: string) => !path.startsWith(SOURCE_BUILT) && !SOURCE_SETTINGS.test(path);

/** What a version's settings add (stored as JSON with the version). */
export interface AppConfig {
  assets?: AssetsSetting;
  /** env name -> Durable Object class */
  objects?: Record<string, string>;
  /** Plain env values */
  vars?: Record<string, unknown>;
  /** With assets: the code files the entry imports (app-build.ts
   *  moduleGraph), never served and the only .js of the folder loaded */
  server?: string[];
  /** Every request goes on to this address (https://host[/path], no query) */
  redirect?: string;
  /** Traffic rules: a request that matches one gets a 403 (app-traffic.ts) */
  block?: BlockRule[];
  /** Redirects by path: a 301 before the app runs (app-seo.ts) */
  redirects?: RedirectRule[];
  /** The assets folder's .assetsignore lines (never served, as on Cloudflare) */
  ignore?: string[];
  /** KV namespaces: their env names (one Durable Object of class KV_CLASS each) */
  kv?: string[];
  /** D1 databases: their env names (one Durable Object of class D1_CLASS each) */
  d1?: string[];
  /** R2 buckets: env name -> bucket name (a folder of env.FILES) */
  r2?: Record<string, string>;
  /** The wrangler config's cron triggers (used when openpolsia.json lists none) */
  crons?: CronSpec[];
  /** Queues: producers (env name -> queue) and consumers (queue -> settings);
   *  one Durable Object of class QUEUE_CLASS per queue */
  queues?: QueuesConfig;
  /** cache.enabled: the cache in front of the app (app-front.ts);
   *  crossVersion: cross_version_cache, a deploy keeps what is cached */
  cache?: { crossVersion?: true };
  /** limits.cpu_ms: CPU time per request, at most APP_CPU_MAX_MS */
  cpuMs?: number;
  /** "entry": "default": with class App, visitors' requests go to the
   *  default export (at the edge), not to App "main" (see the top) */
  entry?: "default";
  /** Deployed with "ai" since its libraries' keys exist (app-ai-api.ts): it
   *  gets them. A version from before doesn't, until it is deployed again:
   *  code that uses OpenAI when it finds a key would change by itself */
  aiKeys?: true;
  /** openpolsia.json "source": "public": each live version's files go to a
   *  public repo, with a statement signed by the platform (app-provenance.ts) */
  source?: "public";
  /** "open": Open Access (app-open-config.ts), worker apps only */
  open?: OpenConfig;
}

/** A queue producer binding: the queue, and its delivery_delay (seconds) */
export interface QueueProducer {
  queue: string;
  delay?: number;
}
/** A queue consumer's settings (wrangler's names: max_batch_size,
 *  max_batch_timeout in seconds, max_retries, dead_letter_queue,
 *  retry_delay in seconds) */
export interface QueueConsumer {
  batchSize: number;
  timeout: number;
  retries: number;
  dlq?: string;
  retryDelay?: number;
  /** max_concurrency: the most objects (shards) the queue spreads over
   *  under load (QUEUE_LIMITS.defaultShards when not set), at most
   *  QUEUE_LIMITS.maxShards */
  concurrency?: number;
}
export interface QueuesConfig {
  producers?: Record<string, QueueProducer>;
  consumers?: Record<string, QueueConsumer>;
}

/** KV namespaces and R2 buckets per app */
export const MAX_KV_NAMESPACES = 20;
export const MAX_R2_BUCKETS = 20;
export const MAX_D1_DATABASES = 20;
/** An R2 bucket's name (Cloudflare's rule): 3-63 lowercase letters, digits and -. */
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** The lines of an .assetsignore (gitignore-like): no comments, blanks or
 *  "!" lines (un-ignoring isn't done: those files stay unserved). */
export function assetsIgnoreLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("!"))
    .slice(0, 200);
}

/** Whether a path inside the assets folder (relative to it) is matched by
 *  an .assetsignore line: "name" anywhere (a file or a folder), "/name"
 *  from the folder's top, "dir/" a folder, * within a name, ** across. */
export function assetsIgnored(rel: string, lines: string[]): boolean {
  const parts = rel.split("/");
  for (const raw of lines) {
    let l = raw;
    const dirOnly = l.endsWith("/");
    if (dirOnly) l = l.replace(/\/+$/, "");
    const anchored = l.startsWith("/") || l.replace(/^\/+/, "").includes("/");
    l = l.replace(/^\/+/, "");
    if (!l) continue;
    const re = new RegExp(
      "^" +
        l
          .split("**")
          .map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
          .join(".*") +
        "$"
    );
    // A match on a folder ignores all under it; a file only when not "dir/"
    const upto = dirOnly ? parts.length - 1 : parts.length;
    for (let i = 1; i <= upto; i++) {
      const head = parts.slice(0, i).join("/");
      if (anchored ? re.test(head) : re.test(parts[i - 1])) return true;
    }
  }
  return false;
}

/** "redirect" of openpolsia.json: an https address to send every request
 *  to, without a query or fragment (the request's path and query are added). */
export function parseRedirect(raw: unknown, file: string): { value: string } | { error: string } {
  const example = `{"redirect": "https://www.example.com"}`;
  if (typeof raw !== "string") return { error: `"redirect" in ${file} is an address, like ${example}.` };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: `"redirect" in ${file} isn't an address; write it like ${example}.` };
  }
  if (u.protocol !== "https:" || !u.hostname.includes(".") || u.username || u.password) return { error: `"redirect" in ${file} must be an https address with a domain, like ${example}.` };
  if (u.search || u.hash) return { error: `"redirect" in ${file} can't have a query or #: the request's own path and query are added to it.` };
  return { value: u.origin + u.pathname.replace(/\/+$/, "") };
}

export const MAX_VARS = 64;
/** Cloudflare's limit for one var */
export const MAX_VAR_BYTES = 5 * 1024;
const ENV_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/** Bindings of a wrangler config that OpenPolsia doesn't set up: their key
 *  and what they are, for deployApp's note. */
const OTHER_BINDINGS: [string, string][] = [
  ["services", "service"],
  ["analytics_engine_datasets", "Analytics Engine dataset"],
  ["hyperdrive", "Hyperdrive"],
  ["vectorize", "Vectorize index"],
  ["workflows", "workflow"],
  ["send_email", "email binding"]
];

/** The wrangler config of an app folder: the first of wrangler.toml,
 *  wrangler.json, wrangler.jsonc. null: none; error: it doesn't parse. */
export function readWrangler(have: Map<string, string>): { file: string; data: Record<string, any> } | { file: string; error: string } | null {
  for (const file of WRANGLER_FILES) {
    const text = have.get(file);
    if (text === undefined) continue;
    try {
      const data = file.endsWith(".toml") ? parseToml(text) : parseJsonc(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) return { file, error: `${file} isn't a table of settings.` };
      return { file, data: data as Record<string, any> };
    } catch (e) {
      const why = String((e as Error)?.message || e).split("\n")[0].slice(0, 160);
      return { file, error: `${file} doesn't parse (${why}).` };
    }
  }
  return null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A folder path of the app ("./public/" is "public", "." is ""), or null
 *  when it leaves the folder. */
function folderPath(raw: string): string | null {
  const parts = raw.trim().replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  if (raw.trim().startsWith("/") || parts.some((s) => s === "..")) return null;
  return parts.join("/");
}

/** "assets" of a wrangler config or openpolsia.json, checked. */
export function parseAssets(raw: unknown, file: string): AssetsSetting | { error: string } {
  const example = `"assets": {"directory": "./public"}`;
  if (!isPlainObject(raw)) return { error: `"assets" in ${file} must be a table like ${example}.` };
  if (typeof raw.directory !== "string" || !raw.directory.trim()) return { error: `"assets" in ${file} needs "directory": the folder with the files, like ${example}.` };
  const dir = folderPath(raw.directory);
  if (dir === null) return { error: `assets.directory "${raw.directory}" in ${file} must be a folder inside the app folder.` };
  const out: AssetsSetting = { dir };
  const nf = raw.not_found_handling;
  if (nf !== undefined) {
    if (nf !== "none" && nf !== "404-page" && nf !== "single-page-application") return { error: `assets.not_found_handling in ${file} is "none", "404-page" or "single-page-application".` };
    if (nf !== "none") out.notFound = nf as NotFoundHandling;
  }
  const first = raw.run_worker_first;
  if (first !== undefined) {
    if (typeof first === "boolean") {
      if (first) out.first = true;
    } else if (Array.isArray(first) && first.every((p) => typeof p === "string" && /^!?\//.test(p))) {
      if (first.length) out.first = first.slice(0, 100) as string[];
    } else return { error: `assets.run_worker_first in ${file} is true, false or a list of paths like ["/api/*", "!/api/docs/*"].` };
  }
  if (raw.binding !== undefined) {
    if (typeof raw.binding !== "string" || !ENV_NAME.test(raw.binding)) return { error: `assets.binding in ${file} must be a name for env, like "ASSETS".` };
    out.binding = raw.binding;
  }
  return out;
}

/** "cache" of a wrangler config or openpolsia.json: undefined when off. */
export function parseCache(raw: unknown, file: string): { value?: AppConfig["cache"] } | { error: string } {
  const bad = (v: unknown) => v !== undefined && typeof v !== "boolean";
  if (!isPlainObject(raw) || bad(raw.enabled) || bad(raw.cross_version_cache)) return { error: `"cache" in ${file} is a table like "cache": {"enabled": true} (and "cross_version_cache": true to keep what is cached over a deploy).` };
  if (!raw.enabled) return {};
  return { value: raw.cross_version_cache ? { crossVersion: true } : {} };
}

/** "entry" of openpolsia.json: "default", or undefined for the platform's
 *  choice (class App when there is one). */
export function parseEntry(raw: unknown, file: string): { value?: "default" } | { error: string } {
  if (raw === "default") return { value: "default" };
  if (raw === undefined || raw === null) return {};
  return { error: `"entry" in ${file} is "default": requests go to the default export (export default { fetch }), near the visitor, and class App is reached through env.OBJECTS.App.` };
}

/** "limits" of a wrangler config or openpolsia.json: its cpu_ms (undefined
 *  when not set). subrequests is the platform's own (APP_LIMITS). A value
 *  that can't be used is left out, and said: it never stops a deploy. So is
 *  one under the default: it counted for nothing before, and an app that
 *  runs fine could start to fail. */
export function parseLimits(raw: unknown, file: string): { value?: number; notes: string[] } {
  const ms = isPlainObject(raw) ? raw.cpu_ms : null;
  if (ms === undefined) return { notes: [] };
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1) return { notes: [`"limits" in ${file} isn't used: it is a table like "limits": {"cpu_ms": 5000} (milliseconds of CPU time per request, up to ${APP_CPU_MAX_MS}).`] };
  if (ms < APP_LIMITS.cpuMs) return { notes: [`limits.cpu_ms in ${file} is ${ms}: that isn't used, under ${APP_LIMITS.cpuMs} (what every app has) it can't be set here.`] };
  if (ms > APP_CPU_MAX_MS) return { value: APP_CPU_MAX_MS, notes: [`limits.cpu_ms in ${file} is ${ms}: ${APP_CPU_MAX_MS} is the most here, so that is used.`] };
  return { value: ms, notes: [] };
}

/** Durable Object bindings: wrangler's [{name, class_name}] or
 *  openpolsia.json's {"NAME": "Class"}. */
export function parseObjects(raw: unknown, file: string, wrangler: boolean): { value: Record<string, string> } | { error: string } {
  const out: Record<string, string> = {};
  const add = (name: unknown, cls: unknown): string | null => {
    if (typeof name !== "string" || !ENV_NAME.test(name)) return `A Durable Object binding name in ${file} must be a name for env, like "COUNTER".`;
    if (typeof cls !== "string" || !CLASS_NAME.test(cls)) return `The Durable Object binding ${name} in ${file} needs the class it uses (class_name), like "Counter".`;
    out[name] = cls;
    return null;
  };
  if (wrangler) {
    if (!Array.isArray(raw)) return { error: `durable_objects.bindings in ${file} must be a list of {name, class_name}.` };
    for (const b of raw) {
      if (!isPlainObject(b)) return { error: `durable_objects.bindings in ${file} must be a list of {name, class_name}.` };
      if (typeof b.script_name === "string" && b.script_name) {
        return { error: `The Durable Object binding ${String(b.name)} in ${file} uses a class of another worker (script_name "${b.script_name}"). Here an app's objects are its own classes: move ${String(b.class_name)} into this app and remove script_name.` };
      }
      const err = add(b.name, b.class_name);
      if (err) return { error: err };
    }
  } else {
    if (!isPlainObject(raw)) return { error: `"objects" in ${file} maps env names to Durable Object classes, like {"objects": {"COUNTER": "Counter"}}.` };
    for (const [name, cls] of Object.entries(raw)) {
      const err = add(name, cls);
      if (err) return { error: err };
    }
  }
  return { value: out };
}

/** vars: plain env values (text, numbers, true/false, JSON). */
export function parseVars(raw: unknown, file: string): { value: Record<string, unknown> } | { error: string } {
  if (!isPlainObject(raw)) return { error: `"vars" in ${file} must be a table of names and values, like {"vars": {"DOMAIN": "example.com"}}.` };
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (!ENV_NAME.test(name)) return { error: `vars: ${JSON.stringify(name).slice(0, 70)} in ${file} isn't a name for env (letters, digits and _).` };
    if (v === null || v === undefined) continue;
    const json = JSON.stringify(v instanceof Date ? v.toISOString() : v);
    if (json === undefined) return { error: `vars: ${name} in ${file} isn't a value env can hold.` };
    if (new TextEncoder().encode(json).length > MAX_VAR_BYTES) return { error: `vars: ${name} in ${file} is over ${MAX_VAR_BYTES / 1024} KB. Put a large value in a file instead.` };
    out[name] = JSON.parse(json);
  }
  if (Object.keys(out).length > MAX_VARS) return { error: `${file} has ${Object.keys(out).length} vars; at most ${MAX_VARS}.` };
  return { value: out };
}

/** A binding name that is also an object name (no $): KV namespaces. */
const BINDING_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** KV namespaces: wrangler's [{binding, id}] or openpolsia.json's ["CACHE"]. */
export function parseKv(raw: unknown, file: string, wrangler: boolean): { value: string[] } | { error: string } {
  const example = wrangler ? `[[kv_namespaces]] binding = "CACHE"` : `"kv": ["CACHE"]`;
  if (!Array.isArray(raw)) return { error: `${wrangler ? "kv_namespaces" : '"kv"'} in ${file} must be a list, like ${example}.` };
  const out: string[] = [];
  for (const b of raw) {
    const name = wrangler ? (isPlainObject(b) ? b.binding : undefined) : b;
    if (typeof name !== "string" || !BINDING_NAME.test(name)) return { error: `A KV namespace in ${file} needs a binding name for env (a letter, then letters, digits and _), like ${example}.` };
    if (!out.includes(name)) out.push(name);
  }
  if (out.length > MAX_KV_NAMESPACES) return { error: `${file} binds ${out.length} KV namespaces; at most ${MAX_KV_NAMESPACES} per app.` };
  return { value: out };
}

/** Why a "jurisdiction" is refused: ignoring it would store data where the
 *  app asked not to. Said of D1 and R2 here, of Durable Objects by the
 *  runtime (app-runtime.ts __noJurisdiction). */
const NO_JURISDICTION = `In an EU company (made by a founder in Europe from 22 December 2026), apps' data is stored only in the EU already: "eu" is fine to remove. Other companies can't keep data in one region yet, so it would be stored without that guarantee: remove it only if the founder accepts that; otherwise keep this app where it is.`;
function jurisdictionError(b: unknown, what: string, file: string): string | null {
  const j = isPlainObject(b) ? b.jurisdiction : undefined;
  if (j === undefined || j === null || j === "") return null;
  return `The ${what} ${String((b as Record<string, unknown>).binding).slice(0, 64)} in ${file} asks for jurisdiction ${JSON.stringify(j).slice(0, 40)}. ${NO_JURISDICTION}`;
}

/** D1 databases: wrangler's [{binding, database_name, database_id}] or
 *  openpolsia.json's ["DB"]. The database's name and id are Cloudflare's:
 *  here a binding is its own database (one per app environment). */
export function parseD1(raw: unknown, file: string, wrangler: boolean): { value: string[] } | { error: string } {
  const example = wrangler ? `[[d1_databases]] binding = "DB" database_name = "my-db"` : `"d1": ["DB"]`;
  if (!Array.isArray(raw)) return { error: `${wrangler ? "d1_databases" : '"d1"'} in ${file} must be a list, like ${example}.` };
  const out: string[] = [];
  for (const b of raw) {
    const name = wrangler ? (isPlainObject(b) ? b.binding : undefined) : b;
    if (typeof name !== "string" || !BINDING_NAME.test(name)) return { error: `A D1 database in ${file} needs a binding name for env (a letter, then letters, digits and _), like ${example}.` };
    const pinned = jurisdictionError(b, "D1 database", file);
    if (pinned) return { error: pinned };
    if (!out.includes(name)) out.push(name);
  }
  if (out.length > MAX_D1_DATABASES) return { error: `${file} binds ${out.length} D1 databases; at most ${MAX_D1_DATABASES} per app.` };
  return { value: out };
}

/** R2 buckets of a wrangler config: [{binding, bucket_name}]. */
export function parseR2(raw: unknown, file: string): { value: Record<string, string> } | { error: string } {
  const example = `[[r2_buckets]] binding = "BUCKET" bucket_name = "my-bucket"`;
  if (!Array.isArray(raw)) return { error: `r2_buckets in ${file} must be a list, like ${example}.` };
  const out: Record<string, string> = {};
  for (const b of raw) {
    if (!isPlainObject(b) || typeof b.binding !== "string" || !ENV_NAME.test(b.binding)) return { error: `An R2 bucket in ${file} needs a binding name for env, like ${example}.` };
    const pinned = jurisdictionError(b, "R2 bucket", file);
    if (pinned) return { error: pinned };
    const bucket = typeof b.bucket_name === "string" && b.bucket_name ? b.bucket_name : b.binding.toLowerCase().replace(/_/g, "-");
    if (!BUCKET_NAME.test(bucket)) return { error: `The R2 bucket ${b.binding} in ${file}: "${bucket}" isn't a bucket name (3-63 lowercase letters, digits and -).` };
    out[b.binding] = bucket;
  }
  if (Object.keys(out).length > MAX_R2_BUCKETS) return { error: `${file} binds ${Object.keys(out).length} R2 buckets; at most ${MAX_R2_BUCKETS} per app.` };
  return { value: out };
}

/** A queue's name (also the name of its object): Cloudflare's letters,
 *  digits and -, and _ and . as object names allow; at most 63. */
const QUEUE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** The queues of a wrangler config: [[queues.producers]] {binding, queue,
 *  delivery_delay} and [[queues.consumers]] {queue, max_batch_size,
 *  max_batch_timeout, max_retries, dead_letter_queue, retry_delay}, with
 *  Cloudflare's defaults and limits (QUEUE_LIMITS). max_concurrency (1 to
 *  250, as on Cloudflare) is the most objects the queue spreads over under
 *  load (else QUEUE_LIMITS.defaultShards), at most QUEUE_LIMITS.maxShards; a pull consumer (type
 *  "http_pull") isn't set up (a note). */
export function parseQueues(raw: unknown, file: string): { value: QueuesConfig; notes: string[] } | { error: string } {
  const L = QUEUE_LIMITS;
  const example = `[[queues.producers]] binding = "JOBS" queue = "jobs" and [[queues.consumers]] queue = "jobs"`;
  if (!isPlainObject(raw)) return { error: `queues in ${file} has producers and consumers, like ${example}.` };
  const notes: string[] = [];
  const producers: Record<string, QueueProducer> = {};
  const consumers: Record<string, QueueConsumer> = {};
  const queueName = (v: unknown, what: string): string | { error: string } =>
    typeof v === "string" && QUEUE_NAME.test(v) ? v : { error: `${what} in ${file} needs the queue's name (queue = "jobs": letters, digits and -, at most 63).` };
  /** A whole number setting within limits, or its default */
  const num = (v: unknown, key: string, q: string, min: number, max: number, dflt: number, whole = true): number | { error: string } => {
    if (v === undefined || v === null) return dflt;
    const n = Number(v);
    if (typeof v === "boolean" || !Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) return { error: `${key} of queue ${q} in ${file} is ${whole ? "a whole number" : "a number"} from ${min} to ${max}.` };
    return n;
  };
  if (raw.producers !== undefined) {
    if (!Array.isArray(raw.producers)) return { error: `queues.producers in ${file} must be a list, like ${example}.` };
    for (const p of raw.producers) {
      if (!isPlainObject(p) || typeof p.binding !== "string" || !BINDING_NAME.test(p.binding)) return { error: `A queue producer in ${file} needs a binding name for env (a letter, then letters, digits and _), like ${example}.` };
      const queue = queueName(p.queue, `The queue producer ${p.binding}`);
      if (typeof queue !== "string") return queue;
      const delay = num(p.delivery_delay, "delivery_delay", queue, 0, L.maxDelaySeconds, 0);
      if (typeof delay !== "number") return delay;
      if (producers[p.binding]) return { error: `${file} has two queue producers named ${p.binding}: rename one.` };
      producers[p.binding] = delay ? { queue, delay } : { queue };
    }
  }
  if (raw.consumers !== undefined) {
    if (!Array.isArray(raw.consumers)) return { error: `queues.consumers in ${file} must be a list, like ${example}.` };
    for (const c of raw.consumers) {
      if (!isPlainObject(c)) return { error: `queues.consumers in ${file} must be a list, like ${example}.` };
      const queue = queueName(c.queue, "A queue consumer");
      if (typeof queue !== "string") return queue;
      if (c.type === "http_pull") {
        notes.push(`${file}: the pull consumer of queue ${queue} (type = "http_pull") isn't set up: here a queue delivers to the app's own queue handler.`);
        continue;
      }
      if (consumers[queue]) return { error: `${file} consumes queue ${queue} twice: keep one [[queues.consumers]] for it.` };
      const batchSize = num(c.max_batch_size, "max_batch_size", queue, 1, L.maxBatchSize, L.defaultBatchSize);
      if (typeof batchSize !== "number") return batchSize;
      const timeout = num(c.max_batch_timeout, "max_batch_timeout", queue, 0, L.maxBatchTimeout, L.defaultBatchTimeout, false);
      if (typeof timeout !== "number") return timeout;
      const retries = num(c.max_retries, "max_retries", queue, 0, L.maxRetries, L.defaultRetries);
      if (typeof retries !== "number") return retries;
      const retryDelay = num(c.retry_delay, "retry_delay", queue, 0, L.maxDelaySeconds, 0);
      if (typeof retryDelay !== "number") return retryDelay;
      const concurrency = num(c.max_concurrency, "max_concurrency", queue, 1, L.maxConcurrency, 0);
      if (typeof concurrency !== "number") return concurrency;
      const out: QueueConsumer = { batchSize, timeout, retries };
      if (retryDelay) out.retryDelay = retryDelay;
      if (concurrency) out.concurrency = Math.min(concurrency, L.maxShards);
      if (c.dead_letter_queue !== undefined && c.dead_letter_queue !== null && c.dead_letter_queue !== "") {
        const dlq = queueName(c.dead_letter_queue, `dead_letter_queue of queue ${queue}`);
        if (typeof dlq !== "string") return dlq;
        if (dlq === queue) return { error: `Queue ${queue} in ${file} is its own dead_letter_queue: name another queue.` };
        out.dlq = dlq;
      }
      consumers[queue] = out;
    }
  }
  // Dead-letter queues must end: a ring (a → b → a) would pass messages
  // round for ever, each delivery billed
  for (const start of Object.keys(consumers)) {
    const path = [start];
    for (let q = consumers[start].dlq; q; q = consumers[q]?.dlq) {
      if (path.includes(q)) return { error: `The dead-letter queues in ${file} go round in a circle (${[...path.slice(path.indexOf(q)), q].join(" → ")}): the last queue of a chain needs no dead_letter_queue.` };
      path.push(q);
    }
  }
  const all = new Set([...Object.values(producers).map((p) => p.queue), ...Object.keys(consumers), ...Object.values(consumers).flatMap((c) => (c.dlq ? [c.dlq] : []))]);
  if (all.size > L.perApp) return { error: `${file} uses ${all.size} queues; at most ${L.perApp} per app.` };
  const sent = new Set([...Object.values(producers).map((p) => p.queue), ...Object.values(consumers).flatMap((c) => (c.dlq ? [c.dlq] : []))]);
  const noConsumer = [...new Set(Object.values(producers).map((p) => p.queue))].filter((q) => !consumers[q]);
  if (noConsumer.length) notes.push(`${file}: no consumer here for queue ${noConsumer.join(", ")}: messages sent to it wait (at most 4 days) until this app consumes it ([[queues.consumers]] and a queue handler). Another app can't consume this app's queues yet.`);
  const noProducer = Object.keys(consumers).filter((q) => !sent.has(q));
  if (noProducer.length) notes.push(`${file}: nothing in this app sends to queue ${noProducer.join(", ")}. Another app can't send to this app's queues yet: put the producer in this app.`);
  const value: QueuesConfig = {};
  if (Object.keys(producers).length) value.producers = producers;
  if (Object.keys(consumers).length) value.consumers = consumers;
  return { value, notes };
}

/** Whether the code has a queue handler (export default { queue }, a
 *  method queue, queue: fn): a static look, like hasScheduledHandler
 *  (app-crons.ts), that skips a property read (batch.queue). */
export function hasQueueHandler(files: { path: string; content: string }[]): boolean {
  return files.some((f) => /\.m?[jt]sx?$/i.test(f.path) && /(?<![.\w$])queue\s*(\(|:|=[^=>]|,|\})/.test(f.content));
}

/** Whether the code calls jurisdiction() on something: a static look, for
 *  deployApp's note (a library can have the call without using it). */
export function callsJurisdiction(files: { path: string; content: string }[]): boolean {
  return files.some((f) => /\.m?[jt]sx?$/i.test(f.path) && /\.jurisdiction\s*\(/.test(f.content));
}

/** A dotted key of an object ("queues.producers"). */
function at(o: Record<string, any>, key: string): unknown {
  return key.split(".").reduce<any>((v, k) => (v && typeof v === "object" ? v[k] : undefined), o);
}

/** Everything the wrangler config and openpolsia.json say, merged
 *  (openpolsia.json wins), without `server`, and the wrangler config's
 *  settings that aren't used (notes for deployApp). `settings`: the parsed
 *  openpolsia.json (checked by parseAppSettings), or null. */
export function appConfigOf(
  have: Map<string, string>,
  settings: Record<string, unknown> | null,
  opts: { worker: boolean; settingsFile?: string }
): { config: AppConfig; notes: string[]; file: string | null } | { error: string } {
  // The settings file's name, for messages (openpolsia.json or firmkit.json)
  const sf = opts.settingsFile || "openpolsia.json";
  const notes: string[] = [];
  const config: AppConfig = {};
  const w = readWrangler(have);
  if (w && "error" in w) {
    // A static site with a broken wrangler file stays a static site (findEntry)
    if (!opts.worker && have.has("index.html")) return { config, notes: [`${w.error} It was left out.`], file: null };
    return { error: w.error };
  }
  if (w) {
    const d = w.data;
    if (d.assets !== undefined) {
      const a = parseAssets(d.assets, w.file);
      if ("error" in a) return a;
      config.assets = a;
    }
    const dob = at(d, "durable_objects.bindings");
    if (dob !== undefined) {
      const o = parseObjects(dob, w.file, true);
      if ("error" in o) return o;
      if (Object.keys(o.value).length) config.objects = o.value;
    }
    if (d.cache !== undefined) {
      const c = parseCache(d.cache, w.file);
      if ("error" in c) return c;
      if (c.value) config.cache = c.value;
    }
    if (d.limits !== undefined) {
      const l = parseLimits(d.limits, w.file);
      if (l.value) config.cpuMs = l.value;
      notes.push(...l.notes);
    }
    if (d.vars !== undefined) {
      const v = parseVars(d.vars, w.file);
      if ("error" in v) return v;
      if (Object.keys(v.value).length) config.vars = v.value;
    }
    if (d.kv_namespaces !== undefined) {
      const k = parseKv(d.kv_namespaces, w.file, true);
      if ("error" in k) return k;
      if (k.value.length) config.kv = k.value;
    }
    if (d.d1_databases !== undefined) {
      const r = parseD1(d.d1_databases, w.file, true);
      if ("error" in r) return r;
      if (r.value.length) config.d1 = r.value;
    }
    if (d.r2_buckets !== undefined) {
      const r = parseR2(d.r2_buckets, w.file);
      if ("error" in r) return r;
      if (Object.keys(r.value).length) config.r2 = r.value;
    }
    if (d.queues !== undefined) {
      const q = parseQueues(d.queues, w.file);
      if ("error" in q) return q;
      if (q.value.producers || q.value.consumers) config.queues = q.value;
      notes.push(...q.notes);
    }
    const other: string[] = [];
    for (const [key, what] of OTHER_BINDINGS) {
      const list = at(d, key);
      for (const b of Array.isArray(list) ? list : []) other.push(`${what} ${String(b?.binding || b?.name || b?.queue || "?")}`);
    }
    for (const key of ["ai", "browser"]) if (isPlainObject(d[key]) && d[key].binding) other.push(`${key} ${String(d[key].binding)} (use "${key}": true in ${sf}: env.${key.toUpperCase()})`);
    if (other.length) notes.push(`${w.file}: not set up here, so not in env: ${other.join(", ")}. Service bindings don't exist here yet.`);
    if (at(d, "triggers.crons") !== undefined) {
      const c = wranglerCrons(at(d, "triggers.crons"), w.file);
      if (c.crons.length) config.crons = c.crons;
      notes.push(...c.notes);
    }
    if (isPlainObject(d.env) && Object.keys(d.env).length) notes.push(`${w.file}: only the top-level settings are read, not [env.${Object.keys(d.env)[0]}].`);
  }
  if (settings) {
    if (settings.assets !== undefined) {
      const a = parseAssets(settings.assets, sf);
      if ("error" in a) return a;
      config.assets = a;
    }
    if (settings.objects !== undefined) {
      const o = parseObjects(settings.objects, sf, false);
      if ("error" in o) return o;
      config.objects = { ...config.objects, ...o.value };
    }
    if (settings.cache !== undefined) {
      const c = parseCache(settings.cache, sf);
      if ("error" in c) return c;
      if (c.value) config.cache = c.value;
      else delete config.cache;
    }
    if (settings.limits !== undefined) {
      const l = parseLimits(settings.limits, sf);
      if (l.value) config.cpuMs = l.value;
      notes.push(...l.notes);
    }
    if (settings.vars !== undefined) {
      const v = parseVars(settings.vars, sf);
      if ("error" in v) return v;
      config.vars = { ...config.vars, ...v.value };
    }
    if (settings.kv !== undefined) {
      const k = parseKv(settings.kv, sf, false);
      if ("error" in k) return k;
      config.kv = [...new Set([...(config.kv || []), ...k.value])];
      if (config.kv.length > MAX_KV_NAMESPACES) return { error: `The app binds ${config.kv.length} KV namespaces; at most ${MAX_KV_NAMESPACES}.` };
    }
    if (settings.d1 !== undefined) {
      const r = parseD1(settings.d1, sf, false);
      if ("error" in r) return r;
      config.d1 = [...new Set([...(config.d1 || []), ...r.value])];
      if (config.d1.length > MAX_D1_DATABASES) return { error: `The app binds ${config.d1.length} D1 databases; at most ${MAX_D1_DATABASES}.` };
    }
    // openpolsia.json's own crons replace the wrangler config's
    if (Array.isArray(settings.crons) && settings.crons.length) delete config.crons;
    if (settings.redirect !== undefined) {
      const r = parseRedirect(settings.redirect, sf);
      if ("error" in r) return r;
      config.redirect = r.value;
    }
    if (settings.entry !== undefined) {
      const e = parseEntry(settings.entry, sf);
      if ("error" in e) return e;
      if (e.value) config.entry = e.value;
    }
    if (settings.block !== undefined) {
      const b = parseBlock(settings.block, sf);
      if ("error" in b) return b;
      if (b.value.length) config.block = b.value;
    }
    if (settings.redirects !== undefined) {
      const r = parseRedirects(settings.redirects, sf);
      if ("error" in r) return r;
      if (r.value.length) config.redirects = r.value;
    }
    if (settings.open !== undefined) {
      const o = parseOpen(settings.open, sf, opts.worker);
      if ("error" in o) return o;
      if (o.value) config.open = o.value;
    }
  }
  if (config.objects && !Object.keys(config.objects).length) delete config.objects;
  if (config.vars && !Object.keys(config.vars).length) delete config.vars;
  if (config.kv && !config.kv.length) delete config.kv;
  if (config.d1 && !config.d1.length) delete config.d1;
  if (config.assets) {
    const dir = config.assets.dir;
    if (dir && ![...have.keys()].some((p) => p.startsWith(dir + "/"))) return { error: `assets.directory "${dir}" has no files in the app folder. Upload the folder's files too (the built ones, if a build makes them).` };
    const ignore = have.get(dir ? dir + "/.assetsignore" : ".assetsignore");
    if (ignore !== undefined && assetsIgnoreLines(ignore).length) config.ignore = assetsIgnoreLines(ignore);
    const rules = ["_headers", "_redirects"].filter((f) => have.has(dir ? `${dir}/${f}` : f));
    if (rules.length) notes.push(`${rules.join(" and ")} in the assets folder ${rules.length > 1 ? "are" : "is"} not applied here (served as plain files): set headers and redirects in the code.`);
  }
  return { config, notes, file: w ? w.file : null };
}

/** A stored config (app_version.config), read leniently: null when there
 *  is none or it doesn't parse. */
export function storedConfig(text: string | null | undefined): AppConfig | null {
  if (!text) return null;
  try {
    const c = JSON.parse(text);
    if (!isPlainObject(c)) return null;
    // Traffic rules that aren't a list are none (they never stop the app)
    if (c.block !== undefined && !Array.isArray(c.block)) delete c.block;
    if (c.redirects !== undefined && !Array.isArray(c.redirects)) delete c.redirects;
    return c as AppConfig;
  } catch {
    return null;
  }
}

/** Whether a file of a version with assets may be served as one: under the
 *  assets folder, or (the folder is the app folder itself) anything but
 *  the code, the settings and the built modules. `isPrivate`: the
 *  settings files (app-runtime.ts isPrivateFile). */
export function isPublicAsset(path: string, c: Pick<AppConfig, "assets" | "server" | "ignore">, isPrivate: (p: string) => boolean): boolean {
  const a = c.assets;
  if (!a) return false;
  if (a.dir && !path.startsWith(a.dir + "/")) return false;
  const rel = a.dir ? path.slice(a.dir.length + 1) : path;
  // As on Cloudflare: never .assetsignore, its lines, or a Pages worker
  if (rel === ".assetsignore" || rel === "_worker.js" || rel.startsWith("_worker.js/") || rel === "_routes.json") return false;
  if (c.ignore && assetsIgnored(rel, c.ignore)) return false;
  // Never the code the entry imports, the settings or the built modules
  if ((c.server || []).includes(path) || isPrivate(path) || path.startsWith("__openpolsia")) return false;
  return !!a.dir || !/\.(m?ts|tsx|jsx|cjs)$/i.test(path);
}
