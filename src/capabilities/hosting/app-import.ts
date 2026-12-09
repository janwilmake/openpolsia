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
//
// Each answer has `cursor` while there is more: call again with it. Writes
// go through the namespace's object (its write guard, limits and metering)
// or ScopedFiles (the files' quota and daily limits); nothing is deleted.
// This file has no platform imports beyond types, so tests can fake fetch.

export const IMPORT_LIMITS = {
  /** KV keys per call (one list page of Cloudflare's API) */
  kvKeys: 1000,
  /** Keys per bulk get (Cloudflare's limit) */
  bulkKeys: 100,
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

/** One page of a Cloudflare R2 bucket, each object streamed to `put`:
 *  perPage objects (default IMPORT_LIMITS.r2Objects), `concurrency` at a
 *  time (default 1). An object's own error is listed in failed; one that
 *  stopOn picks (the files' quota, say) stops the page and is thrown: the
 *  page then runs again from the same cursor (puts replace, so a copy
 *  twice is the same). */
export async function importR2FromCloudflare(o: {
  token: string;
  accountId: string;
  bucket: string;
  cursor?: string;
  perPage?: number;
  concurrency?: number;
  stopOn?: (e: unknown) => boolean;
  put: (key: string, body: ReadableStream, size: number, contentType: string | undefined) => Promise<void>;
}): Promise<{ imported: number; bytes: number; failed: { key: string; error: string }[]; cursor: string | null }> {
  const base = `${CF_API}/accounts/${o.accountId}/r2/buckets/${encodeURIComponent(o.bucket)}/objects`;
  const perPage = Math.max(1, Math.min(1000, Math.floor(o.perPage ?? IMPORT_LIMITS.r2Objects)));
  const page = await cfJson(`${base}?per_page=${perPage}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ""}`, o.token);
  const objects: { key: string; size?: number | string }[] = Array.isArray(page.result) ? page.result : Array.isArray(page.result?.objects) ? page.result.objects : [];
  let imported = 0;
  let bytes = 0;
  const failed: { key: string; error: string }[] = [];
  let stop: unknown = null;
  let next = 0;
  const one = async (obj: { key: string; size?: number | string }) => {
    const res = await fetch(`${base}/${obj.key.split("/").map(encodeURIComponent).join("/")}`, { headers: { authorization: `Bearer ${o.token}` } });
    if (!res.ok || !res.body) {
      res.body?.cancel().catch(() => {});
      failed.push({ key: obj.key, error: `HTTP ${res.status}` });
      return;
    }
    const size = Number(res.headers.get("content-length") ?? obj.size);
    try {
      await o.put(obj.key, res.body, size, res.headers.get("content-type") || undefined);
      imported++;
      bytes += size;
    } catch (e) {
      if (o.stopOn?.(e)) {
        stop ??= e;
        return;
      }
      failed.push({ key: obj.key, error: String((e as Error)?.message || e).slice(0, 200) });
    }
  };
  const worker = async () => {
    while (stop === null && next < objects.length) await one(objects[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 1, objects.length || 1)) }, worker));
  if (stop !== null) throw stop;
  const info = page.result_info || {};
  const more = typeof info.cursor === "string" && info.cursor && info.is_truncated !== false && objects.length ? info.cursor : null;
  return { imported, bytes, failed, cursor: more };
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
