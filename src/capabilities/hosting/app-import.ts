// importAppData: a worker repo's data copied in, one page per call, into
// the app's KV namespaces (app-runtime.ts KV_STORE_JS) and R2 buckets
// (env.FILES under r2/<bucket>/):
//
// - from "cloudflare": the founder's own Cloudflare account, with an API
//   token they paste with uploadSecretLink (never in chat; read-only:
//   "Workers KV Storage Read" and/or "Workers R2 Storage Read"). KV: one
//   page of keys (up to 1,000, with metadata and expiration), their values
//   by bulk get (100 a request, as text: Cloudflare's bulk get has no
//   binary). R2: one page of objects (IMPORT_LIMITS.r2Objects), each
//   copied as it streams.
// - from "file" (KV only): a JSON file in wrangler's `kv bulk put` format
//   ([{key, value, expiration?, expiration_ttl?, metadata?, base64?}]), as a
//   document or a company file; IMPORT_LIMITS.fileEntries entries a call.
//
// - from "durable-object": do-import.ts (the old worker runs the move kit,
//   packages/firmkit-move, since Durable Object storage isn't readable from outside).
// - from "move-kit" (bulk jobs, import-jobs.ts): R2 and KV through the old
//   worker's own bindings, by the kit's r2 and kv routes (kit 1.2): no API
//   token, no API rate limit (kitR2List, kitR2Get, importKvFromKit).
//
// Each answer has `cursor` while there is more: call again with it. Writes
// go through the namespace's object (its write guard, limits and metering)
// or ScopedFiles (the files' quota and daily limits); nothing is deleted.
// No platform imports beyond the move kit's constants, so tests can fake fetch.

import { KitWithoutMany, MOVE_KIT_MAJOR, MOVE_KIT_STORE_MINOR, MOVE_KIT_VERSION_HEADER, moveKitHasMany, moveKitIs15, moveKitStoreError } from "./move-kit";

export const IMPORT_LIMITS = {
  /** KV keys per call (one list page of Cloudflare's API) */
  kvKeys: 1000,
  /** Keys per bulk get (Cloudflare's limit) */
  bulkKeys: 100,
  /** KV keys per page from the move kit: a job's step copies a whole page,
   *  and big values (350 keys of ~300 KB) made one page more than a step
   *  can do, so the step was stopped every time and the job never moved */
  kitKvKeys: 50,
  /** Kit 1.5: a KV value larger than this isn't in a get answer but comes
   *  by itself as a stream, in parts of this size (KV_LIMITS.chunk), so a
   *  value of 20 MB never sits in memory whole; a get answer at most
   *  kitKvAnswer; parts per stage call */
  kitKvInline: 1_000_000,
  kitKvAnswer: 4_000_000,
  kitKvPartsPerCall: 4,
  /** A KV page stops after a large value past these (a job's step has
   *  20 s), and goes on from there in the next step */
  kitKvPageBytes: 100_000_000,
  kitKvPageMs: 10_000,
  /** Entries per write to the namespace's object */
  writeBatch: 100,
  /** R2 objects per call (each streamed; a file holds at most 100 MB) */
  r2Objects: 20,
  /** A file's entries per call, and the file's size */
  fileEntries: 1000,
  fileBytes: 50 * 1024 * 1024
} as const;

export const CF_API = "https://api.cloudflare.com/client/v4";
export const HEX32 = /^[0-9a-f]{32}$/;

/** [key, value (text or bytes), expiration (s) or null, metadata JSON or null] */
export type KvEntry = [string, string | Uint8Array, number | null, string | null];

/** One call of Cloudflare's API (JSON); `need` names the token's permission
 *  in the refusal (default: KV or R2 read, by the URL). */
export async function cfJson(url: string, token: string, init: RequestInit = {}, need?: string): Promise<any> {
  const res = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) } });
  let j: any = null;
  try {
    j = await res.json();
  } catch {}
  if (!res.ok || !j || j.success === false) {
    const msg = (j?.errors || []).map((e: any) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${res.status}`;
    // Busy or failing now: again later (a bulk job waits, never skips)
    if (res.status === 429 || res.status >= 500) throw new RetryLater(`Cloudflare's API: ${msg.slice(0, 300)}`, retryAfterMs(res), res.status === 429);
    // Code 10000 ("Authentication error"): a token without the permission, whatever the status
    const refused = res.status === 401 || res.status === 403 || (Array.isArray(j?.errors) && j.errors.some((e: any) => e?.code === 10000));
    throw new ImportError(refused ?`Cloudflare refused the token (${msg}). It needs read access to this account's ${need ? need : url.includes("/r2/") ? "R2 (Workers R2 Storage Read)" : "KV (Workers KV Storage Read)"}.` : `Cloudflare's API: ${msg.slice(0, 300)}`);
  }
  return j;
}

export class ImportError extends Error {}

/** One page of a Cloudflare KV namespace: its keys and values, written by
 *  `write` (expired or about-to-expire keys are left out). */
export async function importKvFromCloudflare(o: {
  token: string;
  accountId: string;
  namespaceId: string;
  cursor?: string;
  write: (entries: KvEntry[]) => Promise<void>;
  now?: number;
}): Promise<{ imported: number; skipped: number; cursor: string | null }> {
  const base = `${CF_API}/accounts/${o.accountId}/storage/kv/namespaces/${o.namespaceId}`;
  const page = await cfJson(`${base}/keys?limit=${IMPORT_LIMITS.kvKeys}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ""}`, o.token);
  const keys: { name: string; expiration?: number; metadata?: unknown }[] = Array.isArray(page.result) ? page.result : [];
  const now = Math.floor((o.now ?? Date.now()) / 1000);
  let imported = 0;
  let skipped = 0;
  const live = keys.filter((k) => {
    // Gone within a minute: the KV API wouldn't take it (60 s at least)
    const ok = !k.expiration || k.expiration >= now + 60;
    if (!ok) skipped++;
    return ok;
  });
  for (let i = 0; i < live.length; i += IMPORT_LIMITS.bulkKeys) {
    const part = live.slice(i, i + IMPORT_LIMITS.bulkKeys);
    const got = await cfJson(`${base}/bulk/get`, o.token, { method: "POST", body: JSON.stringify({ keys: part.map((k) => k.name), type: "text" }) });
    const values = (got.result && got.result.values) || {};
    const entries: KvEntry[] = [];
    for (const k of part) {
      const v = values[k.name];
      if (v === null || v === undefined) {
        // Deleted since the listing
        skipped++;
        continue;
      }
      entries.push([k.name, typeof v === "string" ? v : JSON.stringify(v), k.expiration || null, k.metadata === undefined || k.metadata === null ? null : JSON.stringify(k.metadata)]);
    }
    for (let j = 0; j < entries.length; j += IMPORT_LIMITS.writeBatch) await o.write(entries.slice(j, j + IMPORT_LIMITS.writeBatch));
    imported += entries.length;
  }
  const next = page.result_info?.cursor;
  return { imported, skipped, cursor: typeof next === "string" && next && keys.length ? next : null };
}

/** Entries of wrangler's `kv bulk put` file, from `start`: at most
 *  IMPORT_LIMITS.fileEntries, checked one by one (a bad one stops it with
 *  its index). */
export async function importKvFromFile(o: {
  text: string;
  start: number;
  write: (entries: KvEntry[]) => Promise<void>;
  now?: number;
}): Promise<{ imported: number; skipped: number; cursor: string | null; total: number }> {
  let list: unknown;
  try {
    list = JSON.parse(o.text);
  } catch {
    throw new ImportError('The file isn\'t JSON. It is a list like wrangler\'s `kv bulk put` file: [{"key": "a", "value": "1", "metadata": {...}, "expiration_ttl": 3600, "base64": false}].');
  }
  if (!Array.isArray(list)) throw new ImportError('The file must be a list: [{"key": "a", "value": "1"}, ...] (wrangler\'s `kv bulk put` format).');
  const now = Math.floor((o.now ?? Date.now()) / 1000);
  const end = Math.min(list.length, o.start + IMPORT_LIMITS.fileEntries);
  const entries: KvEntry[] = [];
  let skipped = 0;
  for (let i = o.start; i < end; i++) {
    const e = list[i] as any;
    if (!e || typeof e !== "object" || typeof e.key !== "string" || typeof e.value !== "string") throw new ImportError(`Entry ${i} needs "key" and "value" (strings).`);
    let value: string | Uint8Array = e.value;
    if (e.base64 === true) {
      try {
        value = Uint8Array.from(atob(e.value), (c) => c.charCodeAt(0));
      } catch {
        throw new ImportError(`Entry ${i} ("${e.key.slice(0, 60)}") has base64: true but its value isn't base64.`);
      }
    }
    let expiration: number | null = null;
    if (e.expiration !== undefined) expiration = Math.floor(Number(e.expiration));
    else if (e.expiration_ttl !== undefined) expiration = now + Math.floor(Number(e.expiration_ttl));
    if (expiration !== null && (!Number.isFinite(expiration) || expiration < now + 60)) {
      skipped++;
      continue;
    }
    entries.push([e.key, value, expiration, e.metadata === undefined || e.metadata === null ? null : JSON.stringify(e.metadata)]);
  }
  for (let j = 0; j < entries.length; j += IMPORT_LIMITS.writeBatch) await o.write(entries.slice(j, j + IMPORT_LIMITS.writeBatch));
  return { imported: entries.length, skipped, cursor: end < list.length ? String(end) : null, total: list.length };
}

/** Cloudflare's REST API, a few requests a second at most (it allows
 *  about 1,200 in 5 minutes for a user): bulk jobs on the token wait this
 *  long between requests */
export const CF_API_GAP_MS = 300;

/** A failed object fetch that isn't the object's own fault: the page runs
 *  again later (after afterMs), never skipped */
export class RetryLater extends Error {
  constructor(
    message: string,
    public afterMs = 0,
    /** 429: the source is busy, not this object */
    public busy = false
  ) {
    super(message);
  }
}

/** Retry-After (seconds or a date) in ms, or 0 */
export function retryAfterMs(res: Response): number {
  const h = res.headers.get("retry-after");
  if (!h) return 0;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, Math.min(3600, s)) * 1000;
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, Math.min(3600_000, at - Date.now())) : 0;
}

/** One page of R2 keys and sizes from Cloudflare's REST API. */
export async function r2RestList(o: { token: string; accountId: string; bucket: string; cursor?: string | null; perPage?: number }): Promise<{ objects: { key: string; size: number }[]; cursor: string | null }> {
  const base = `${CF_API}/accounts/${o.accountId}/r2/buckets/${encodeURIComponent(o.bucket)}/objects`;
  const page = await cfJson(`${base}?per_page=${o.perPage ?? IMPORT_LIMITS.r2Objects}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ""}`, o.token);
  const objects: { key: string; size?: number | string }[] = Array.isArray(page.result) ? page.result : Array.isArray(page.result?.objects) ? page.result.objects : [];
  const info = page.result_info || {};
  const more = typeof info.cursor === "string" && info.cursor && info.is_truncated !== false && objects.length ? info.cursor : null;
  return { objects: objects.map((x) => ({ key: String(x.key), size: Number(x.size) || 0 })), cursor: more };
}

/** One R2 object from Cloudflare's REST API: its body, "gone" (deleted
 *  since the listing); a refused token throws ImportError; 429 and 5xx
 *  throw RetryLater (the object is never skipped for those). */
export async function r2RestGet(o: { token: string; accountId: string; bucket: string; key: string }): Promise<{ body: ReadableStream; size: number; contentType?: string } | "gone"> {
  const url = `${CF_API}/accounts/${o.accountId}/r2/buckets/${encodeURIComponent(o.bucket)}/objects/${o.key.split("/").map(encodeURIComponent).join("/")}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${o.token}` } });
  } catch (e) {
    throw new RetryLater(`Cloudflare's API didn't answer (${String((e as Error)?.message || e).slice(0, 120)}).`);
  }
  if (res.ok && res.body) return { body: res.body, size: Number(res.headers.get("content-length")) || 0, contentType: res.headers.get("content-type") || undefined };
  res.body?.cancel().catch(() => {});
  if (res.status === 404) return "gone";
  if (res.status === 401 || res.status === 403) throw new ImportError(`Cloudflare refused the token (HTTP ${res.status}). It needs read access to this account's R2 (Workers R2 Storage Read).`);
  if (res.status === 429) throw new RetryLater("Cloudflare's API is rate limiting (429).", retryAfterMs(res), true);
  throw new RetryLater(`Cloudflare's API: HTTP ${res.status} for an object.`);
}

/** One page of a Cloudflare R2 bucket (importAppData without bulk), each
 *  object streamed to `put`. An object that Cloudflare doesn't give (429,
 *  5xx) stops the page with an error: the same cursor again copies it
 *  (puts replace). Only an object's own error (deleted since the listing,
 *  refused here) is listed in failed. */
export async function importR2FromCloudflare(o: {
  token: string;
  accountId: string;
  bucket: string;
  cursor?: string;
  put: (key: string, body: ReadableStream, size: number, contentType: string | undefined) => Promise<void>;
}): Promise<{ imported: number; bytes: number; failed: { key: string; error: string }[]; cursor: string | null }> {
  const page = await r2RestList({ ...o, cursor: o.cursor });
  let imported = 0;
  let bytes = 0;
  const failed: { key: string; error: string }[] = [];
  for (const obj of page.objects) {
    let got;
    try {
      got = await r2RestGet({ ...o, key: obj.key });
    } catch (e) {
      if (e instanceof RetryLater) {
        throw new ImportError(`${e.message} Nothing of this page is skipped: call again with the same cursor${o.cursor ? ` (${o.cursor})` : " (none)"} in a minute${imported ? ` (its first ${imported} objects are copied again, which is harmless)` : ""}.`);
      }
      throw e;
    }
    if (got === "gone") {
      failed.push({ key: obj.key, error: "deleted since the listing" });
      continue;
    }
    try {
      await o.put(obj.key, got.body, got.size || obj.size, got.contentType);
      imported++;
      bytes += got.size || obj.size;
    } catch (e) {
      got.body.cancel().catch(() => {});
      failed.push({ key: obj.key, error: String((e as Error)?.message || e).slice(0, 200) });
    }
  }
  return { imported, bytes, failed, cursor: page.cursor };
}

/** A bucket's object count and bytes (Cloudflare's usage endpoint), or
 *  null when it doesn't tell: a bulk import's total, best effort. */
export async function r2BucketUsage(o: { token: string; accountId: string; bucket: string }): Promise<{ objects: number; bytes: number } | null> {
  try {
    const j = await cfJson(`${CF_API}/accounts/${o.accountId}/r2/buckets/${encodeURIComponent(o.bucket)}/usage`, o.token);
    const objects = Number(j.result?.objectCount);
    const bytes = Number(j.result?.payloadSize);
    return Number.isFinite(objects) && objects >= 0 ? { objects, bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0 } : null;
  } catch {
    return null;
  }
}

// ---------- The move kit's R2 and KV routes (kit 1.2, on the old worker) ----------

/** The kit's JSON calls: answers within this long */
const KIT_FETCH_MS = 30_000;

/** One request to the kit's r2 or kv route on the old worker. Its own
 *  failures: 404 (no kit, an older one, another token) and 400 (no such
 *  binding) throw ImportError (the job pauses); unreachable, 429 and 5xx
 *  throw RetryLater. The version must be 1.2 or later. */
async function kitFetch(base: string, token: string, route: "r2" | "kv", body: Record<string, unknown>, stream = false): Promise<Response> {
  const url = `${base}/__firmkit/${route}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error(`no answer in ${KIT_FETCH_MS / 1000} s`)), KIT_FETCH_MS);
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual", signal: ctl.signal });
  } catch (e) {
    clearTimeout(timer);
    throw new RetryLater(`The old worker didn't answer at ${url} (${String((e as Error)?.message || e).slice(0, 120)}).`);
  }
  // A streamed body has its own time; a JSON answer is read within the limit
  if (stream) clearTimeout(timer);
  else res = new Response(await res.arrayBuffer().finally(() => clearTimeout(timer)), res);
  if (res.status === 404) {
    res.body?.cancel().catch(() => {});
    throw new ImportError(`${url} answered 404: the move kit (${MOVE_KIT_MAJOR}.${MOVE_KIT_STORE_MINOR} or later, for R2 and KV) isn't deployed there, or its FIRMKIT_EXPORT_TOKEN isn't the one here (or it expired).`);
  }
  if (res.status >= 300 && res.status < 400) throw new ImportError(`${url} redirects (${res.status}): give exportUrl the worker's own address.`);
  if (res.status === 429 || res.status >= 502) {
    res.body?.cancel().catch(() => {});
    throw new RetryLater(`The old worker answered ${res.status}.`, retryAfterMs(res), res.status === 429);
  }
  const version = res.headers.get(MOVE_KIT_VERSION_HEADER);
  const old = moveKitStoreError(version);
  if (old) {
    res.body?.cancel().catch(() => {});
    throw new ImportError(old);
  }
  // A getMany that reached a kit before 1.4 (whatever it answered): not the
  // job's fault, the caller gets each object by itself
  if (body.op === "getMany" && !moveKitHasMany(version)) {
    res.body?.cancel().catch(() => {});
    throw new KitWithoutMany(version);
  }
  if (res.status === 400) {
    let j: any = null;
    try {
      j = await res.json();
    } catch {}
    throw new ImportError(`The old worker: ${String(j?.error || "HTTP 400").slice(0, 300)}`);
  }
  return res;
}

async function kitJson(base: string, token: string, route: "r2" | "kv", body: Record<string, unknown>): Promise<any> {
  const res = await kitFetch(base, token, route, body);
  let j: any = null;
  try {
    j = await res.json();
  } catch {}
  if (!j || j.ok !== true) throw new RetryLater(`The old worker's ${route} ${String(body.op)}: ${String(j?.error || `HTTP ${res.status}`).slice(0, 300)}`);
  return j;
}

/** One page of the old worker's R2 bucket (its binding), by the kit. */
export async function kitR2List(o: { base: string; token: string; binding: string; cursor?: string | null; limit?: number }): Promise<{ objects: { key: string; size: number; etag?: string }[]; cursor: string | null; version: string | null }> {
  const res = await kitFetch(o.base, o.token, "r2", { binding: o.binding, op: "list", limit: o.limit ?? 200, cursor: o.cursor || undefined });
  let j: any = null;
  try {
    j = await res.json();
  } catch {}
  if (!j || j.ok !== true) throw new RetryLater(`The old worker's r2 list: ${String(j?.error || `HTTP ${res.status}`).slice(0, 300)}`);
  const objects = (Array.isArray(j.objects) ? j.objects : [])
    .filter((x: any) => x && typeof x.key === "string" && x.key)
    .map((x: any) => ({ key: x.key as string, size: Number(x.size) || 0, ...(typeof x.etag === "string" && x.etag ? { etag: x.etag as string } : {}) }));
  return { objects, cursor: typeof j.cursor === "string" && j.cursor ? j.cursor : null, version: res.headers.get(MOVE_KIT_VERSION_HEADER) };
}

/** What one getMany gave (kit 1.4): the objects' bytes (each checked
 *  against its size), the ones gone, too big for it (get each by itself),
 *  failed there now, and the keys it didn't get to (ask again). cut: the
 *  answer stopped before its end line; the first key of rest was being
 *  sent then. */
export interface KitMany {
  objects: { key: string; size: number; etag?: string; contentType?: string; customMetadata?: Record<string, string>; bytes: Uint8Array }[];
  gone: string[];
  big: { key: string; size: number }[];
  errors: { key: string; error: string }[];
  rest: string[];
  cut: string | null;
}

/** Between two parts of a getMany answer at most this long */
const KIT_MANY_IDLE_MS = 30_000;
/** What one getMany answer may hold here, whatever the old worker sends:
 *  a frame's line (a key and its metadata), one body (the kit's own most
 *  for maxObject), all bodies together (the kit's own most for maxBytes).
 *  More: the answer counts as cut there (a runner's memory is shared with
 *  other Durable Objects in its isolate) */
const KIT_MANY_LINE = 64 * 1024;
const KIT_MANY_OBJECT = 8_000_000;
const KIT_MANY_TOTAL = 32_000_000;

/** Many objects of the old worker's R2 bucket in one answer (kit 1.4,
 *  getMany): the frames read as they come, held in memory (the kit sends
 *  about maxBytes; one body at most maxObject). Errors of the request as
 *  kitFetch; a cut answer keeps what came whole. */
export async function kitR2GetMany(o: { base: string; token: string; binding: string; keys: string[]; maxBytes?: number; maxObject?: number }): Promise<KitMany> {
  const res = await kitFetch(o.base, o.token, "r2", { binding: o.binding, op: "getMany", keys: o.keys, ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}), ...(o.maxObject ? { maxObject: o.maxObject } : {}) }, true);
  if (res.status !== 200 || !res.body) {
    let j: any = null;
    try {
      j = await res.json();
    } catch {}
    throw new RetryLater(`The old worker's R2 getMany: ${String(j?.error || `HTTP ${res.status}`).slice(0, 300)}`);
  }
  const out: KitMany = { objects: [], gone: [], big: [], errors: [], rest: [], cut: null };
  const asked = new Set(o.keys);
  const seen = new Set<string>();
  const maxObject = Math.min(KIT_MANY_OBJECT, o.maxObject || KIT_MANY_OBJECT);
  let total = 0;
  const reader = res.body.getReader();
  let buf: Uint8Array = new Uint8Array(0);
  let ended = false;
  let head: any = null;
  const dec = new TextDecoder();
  const append = (c: Uint8Array) => {
    if (!buf.length) return (buf = c);
    const n = new Uint8Array(buf.length + c.length);
    n.set(buf);
    n.set(c, buf.length);
    buf = n;
  };
  const read = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("idle")), KIT_MANY_IDLE_MS)));
    try {
      const r = await Promise.race([reader.read(), late]);
      if (r.done) return false;
      append(r.value as Uint8Array);
      return true;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    for (;;) {
      if (!head) {
        const nl = buf.indexOf(10);
        if (nl < 0) {
          if (buf.length > KIT_MANY_LINE) throw new Error("a frame's line too long");
          if (!(await read())) break;
          continue;
        }
        if (nl > KIT_MANY_LINE) throw new Error("a frame's line too long");
        head = JSON.parse(dec.decode(buf.subarray(0, nl)));
        buf = buf.subarray(nl + 1);
        if (!head || typeof head !== "object") throw new Error("not a getMany frame");
        if (head.end) {
          out.rest = (Array.isArray(head.rest) ? head.rest : []).filter((k: unknown) => typeof k === "string" && asked.has(k as string));
          ended = true;
          break;
        }
        const key = String(head.key || "");
        if (!asked.has(key) || seen.has(key)) throw new Error("a key that wasn't asked for");
        seen.add(key);
        if (head.gone) out.gone.push(key);
        else if (head.big) out.big.push({ key, size: Number(head.size) || 0 });
        else if (typeof head.error === "string") out.errors.push({ key, error: head.error.slice(0, 300) });
        else if (!(Number.isInteger(head.size) && head.size >= 0)) throw new Error("a frame without its size");
        else if (head.size > maxObject || total + head.size > KIT_MANY_TOTAL) throw new Error("more bytes than asked for");
        else {
          total += head.size;
          continue;
        }
        head = null;
        continue;
      }
      // The body of `head`: exactly its size, read into its own array
      const bytes = new Uint8Array(head.size);
      let have = Math.min(buf.length, head.size);
      bytes.set(buf.subarray(0, have));
      buf = buf.subarray(have);
      while (have < head.size) {
        buf = new Uint8Array(0);
        if (!(await read())) break;
        const take = Math.min(buf.length, head.size - have);
        bytes.set(buf.subarray(0, take), have);
        have += take;
        buf = buf.subarray(take);
      }
      if (have < head.size) break;
      const custom = head.customMetadata && typeof head.customMetadata === "object" ? (head.customMetadata as Record<string, string>) : undefined;
      out.objects.push({
        key: String(head.key),
        size: head.size,
        bytes,
        ...(typeof head.etag === "string" ? { etag: head.etag } : {}),
        ...(typeof head.contentType === "string" ? { contentType: head.contentType } : {}),
        ...(custom && Object.keys(custom).length ? { customMetadata: custom } : {})
      });
      head = null;
    }
  } catch {
    // Cut below: what came whole stays
  } finally {
    reader.cancel().catch(() => {});
  }
  if (!ended) {
    // Cut: the one being sent (its frame came, not all of its body) is the
    // one cut, else the first not seen; then the rest not seen
    const sending = head && typeof head.key === "string" && asked.has(head.key) && !head.gone && !head.big && head.error === undefined ? (head.key as string) : null;
    const missing = o.keys.filter((k) => !seen.has(k) || k === sending);
    out.rest = missing;
    out.cut = sending ?? missing[0] ?? null;
  } else {
    // Whole, but a key asked for is in no frame and not in rest: never
    // left out quietly (it would be asked for again and again)
    const rest = new Set(out.rest);
    for (const k of o.keys) if (!seen.has(k) && !rest.has(k)) out.errors.push({ key: k, error: "not in the old worker's answer" });
  }
  return out;
}

/** One object of the old worker's R2 bucket, by the kit: its body
 *  (streamed) and metadata, or "gone" (deleted since the listing). */
export async function kitR2Get(o: { base: string; token: string; binding: string; key: string }): Promise<{ body: ReadableStream; size: number; contentType?: string; customMetadata?: Record<string, string> } | "gone"> {
  const res = await kitFetch(o.base, o.token, "r2", { binding: o.binding, op: "get", key: o.key }, true);
  if (res.status === 410) {
    res.body?.cancel().catch(() => {});
    return "gone";
  }
  if (res.status !== 200 || !res.body) {
    let j: any = null;
    try {
      j = await res.json();
    } catch {}
    throw new RetryLater(`The old worker's R2 get: ${String(j?.error || `HTTP ${res.status}`).slice(0, 300)}`);
  }
  let meta: any = {};
  try {
    meta = JSON.parse(decodeURIComponent(res.headers.get("x-firmkit-r2-object") || "%7B%7D"));
  } catch {}
  const size = Number(res.headers.get("content-length") ?? meta.size) || 0;
  const custom = meta.customMetadata && typeof meta.customMetadata === "object" ? meta.customMetadata : undefined;
  return { body: res.body, size, contentType: typeof meta.httpMetadata?.contentType === "string" ? meta.httpMetadata.contentType : undefined, ...(custom && Object.keys(custom).length ? { customMetadata: custom } : {}) };
}

/** The kit's KV route answers for this binding (a job's first check). */
export async function kitKvProbe(o: { base: string; token: string; binding: string }): Promise<void> {
  await kitJson(o.base, o.token, "kv", { binding: o.binding, op: "list", limit: 1 });
}

/** A value too large for a KV value here (KV_LIMITS.valueBytes, as on
 *  Cloudflare): never copied, listed as failed with why */
export class KvValueTooLarge extends Error {}

/** One large KV value streamed into the namespace's object a part at a
 *  time (stage, then commit; kit 1.5): `chunk` bytes a part, `perCall`
 *  parts a call, never the whole value in memory. More than `max` bytes:
 *  KvValueTooLarge (what was staged is dropped by the next upload or the
 *  object's sweep). Its size. */
export async function stageKvValue(o: { body: ReadableStream<Uint8Array>; chunk: number; perCall: number; max: number; stage: (n: number, parts: Uint8Array[]) => Promise<void>; commit: (size: number) => Promise<void> }): Promise<number> {
  const reader = o.body.getReader();
  let part = new Uint8Array(o.chunk);
  let fill = 0;
  let parts: Uint8Array[] = [];
  let n = 0;
  let total = 0;
  const send = async () => {
    if (!parts.length) return;
    await o.stage(n, parts);
    n += parts.length;
    parts = [];
  };
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      let c = r.value as Uint8Array;
      total += c.byteLength;
      if (total > o.max) throw new KvValueTooLarge(`its value is more than ${Math.floor(o.max / 1048576)} MiB, more than a KV value may hold (here as on Cloudflare): not copied.`);
      while (c.byteLength) {
        const take = Math.min(c.byteLength, o.chunk - fill);
        part.set(c.subarray(0, take), fill);
        fill += take;
        c = c.subarray(take);
        if (fill === o.chunk) {
          parts.push(part);
          part = new Uint8Array(o.chunk);
          fill = 0;
          if (parts.length >= o.perCall) await send();
        }
      }
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
  // The last part (an empty value: one empty part)
  if (fill || (!parts.length && n === 0)) parts.push(part.subarray(0, fill));
  await send();
  await o.commit(total);
  return total;
}

/** One page of the old worker's KV namespace (its binding), by the kit:
 *  up to kitKvKeys keys with their values (bytes kept), metadata and
 *  expiration, keys expiring within a minute left out; then written.
 *  Kit 1.5 with writeLarge: values over kitKvInline come one by one as a
 *  stream (writeLarge), never in a page's answer; one over the KV limit is
 *  listed in failed. A page past kitKvPageBytes or kitKvPageMs stops after
 *  a key: `after` is that key, and the same cursor with it goes on there. */
export async function importKvFromKit(o: {
  base: string;
  token: string;
  binding: string;
  cursor?: string | null;
  /** The page's last key done (a page stopped early) */
  after?: string | null;
  write: (entries: KvEntry[]) => Promise<void>;
  writeLarge?: (key: string, body: ReadableStream<Uint8Array>, expiration: number | null, metadata: string | null) => Promise<number>;
  now?: number;
}): Promise<{ imported: number; skipped: number; cursor: string | null; after?: string; calls: number; failed: { item: string; error: string }[] }> {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const started = Date.now();
  let calls = 1;
  const listed = await kitFetch(o.base, o.token, "kv", { binding: o.binding, op: "list", limit: IMPORT_LIMITS.kitKvKeys, cursor: o.cursor || undefined });
  const v15 = moveKitIs15(listed.headers.get(MOVE_KIT_VERSION_HEADER)) && !!o.writeLarge;
  let page: any = null;
  try {
    page = await listed.json();
  } catch {}
  if (!page || page.ok !== true) throw new RetryLater(`The old worker's kv list: ${String(page?.error || `HTTP ${listed.status}`).slice(0, 300)}`);
  const all: { name: string; expiration: number | null; metadata: unknown }[] = (Array.isArray(page.keys) ? page.keys : []).filter((k: any) => k && typeof k.name === "string");
  // A page stopped early: on after its last key done (not found: all again, puts replace)
  const keys = o.after == null ? all : all.slice(all.findIndex((k) => k.name === o.after) + 1);
  let skipped = 0;
  const failed: { item: string; error: string }[] = [];
  const live = keys.filter((k) => {
    const ok = !(typeof k.expiration === "number" && k.expiration < now + 60);
    if (!ok) skipped++;
    return ok;
  });
  const byName = new Map(live.map((k) => [k.name, k]));
  let imported = 0;
  let bytes = 0;
  const metaOf = (m: unknown) => (m === null || m === undefined ? null : JSON.stringify(m));
  // Each answer's values written before the next is asked (a page's
  // values together could be far more than an object's memory)
  const write = async (entries: KvEntry[]) => {
    for (let j = 0; j < entries.length; j += IMPORT_LIMITS.writeBatch) {
      calls++;
      await o.write(entries.slice(j, j + IMPORT_LIMITS.writeBatch));
    }
    imported += entries.length;
  };
  const large = async (k: { name: string; expiration: number | null; metadata: unknown }) => {
    calls++;
    const res = await kitFetch(o.base, o.token, "kv", { binding: o.binding, op: "value", key: k.name }, true);
    if (res.status === 410) {
      res.body?.cancel().catch(() => {});
      skipped++;
      return;
    }
    if (res.status !== 200 || !res.body) {
      let j: any = null;
      try {
        j = await res.json();
      } catch {}
      throw new RetryLater(`The old worker's kv value: ${String(j?.error || `HTTP ${res.status}`).slice(0, 300)}`);
    }
    let meta: unknown = k.metadata;
    try {
      const h = JSON.parse(decodeURIComponent(res.headers.get("x-firmkit-kv-value") || "%7B%7D"));
      if (h && "metadata" in h) meta = h.metadata;
    } catch {}
    try {
      const n = await o.writeLarge!(k.name, res.body, typeof k.expiration === "number" ? k.expiration : null, metaOf(meta));
      bytes += n;
      imported++;
      // Its parts and commit
      calls += Math.ceil(n / (IMPORT_LIMITS.kitKvInline * IMPORT_LIMITS.kitKvPartsPerCall)) + 1;
    } catch (e) {
      if (!(e instanceof KvValueTooLarge)) throw e;
      failed.push({ item: k.name, error: e.message });
    }
  };
  const full = () => bytes >= IMPORT_LIMITS.kitKvPageBytes || Date.now() - started >= IMPORT_LIMITS.kitKvPageMs;
  for (let i = 0; i < live.length; i += IMPORT_LIMITS.bulkKeys) {
    let ask = live.slice(i, i + IMPORT_LIMITS.bulkKeys).map((k) => k.name);
    // The kit answers a few MB at a time and names the rest
    for (let rounds = 0; ask.length && rounds < 200; rounds++) {
      calls++;
      const j = await kitJson(o.base, o.token, "kv", { binding: o.binding, op: "get", keys: ask, ...(v15 ? { maxValue: IMPORT_LIMITS.kitKvInline, maxBytes: IMPORT_LIMITS.kitKvAnswer } : {}) });
      const entries: KvEntry[] = [];
      const big: string[] = [];
      for (const v of Array.isArray(j.values) ? j.values : []) {
        const k = byName.get(v?.key);
        if (!k) continue;
        if (v.big === true && v15) {
          big.push(k.name);
          continue;
        }
        // Deleted since the listing
        if (v.value === null || typeof v.value !== "string") {
          skipped++;
          continue;
        }
        const value = b64Bytes(v.value);
        bytes += value.byteLength;
        entries.push([k.name, value, typeof k.expiration === "number" ? k.expiration : null, metaOf(v.metadata ?? k.metadata)]);
      }
      const rest: string[] = Array.isArray(j.rest) ? j.rest.filter((x: unknown) => typeof x === "string") : [];
      if (rest.length >= ask.length) throw new RetryLater("The old worker's KV get gave no values.");
      await write(entries);
      // The large ones in the page's order; the page may stop after one:
      // every key before it is done (the kit answers a prefix of ask, rest
      // is the remainder), the ones after it again later (puts replace)
      for (const name of big) {
        await large(byName.get(name)!);
        if (full()) return { imported, skipped, cursor: o.cursor || null, after: name, calls, failed };
      }
      ask = rest;
    }
  }
  return { imported, skipped, cursor: typeof page.cursor === "string" && page.cursor ? page.cursor : null, calls, failed };
}

/** base64 to bytes (a loop: no array of a char per byte) */
function b64Bytes(s: string): Uint8Array {
  const b = atob(s);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
