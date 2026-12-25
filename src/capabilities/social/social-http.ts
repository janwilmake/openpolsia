// What the networks share (all but Meta's and Mastodon's requests, which
// are their own): one request that never throws and logs the host only
// (Telegram's and Discord's URLs carry their tokens), our own words for a
// refusal, the reconnect mark, and a post's company file read from R2 (or an
// image document) in parts. Nothing here imports social.ts (it imports the
// network modules through social-more.ts): types only.
import { FilesError, ScopedFiles, parseFilesTarget } from "../files/files";
import { companyTier } from "../../platform/plan";
import { isImagePath } from "../../platform/doc-store";
import type { Env } from "../../platform/types";
import type { AccountRow, Tokens } from "./social";
import type { DocLookup } from "./social-meta";

export const FETCH_MS = 20_000;

export interface Answer {
  status: number;
  json: any;
  /** The body as text (TikTok's int64 ids don't survive JSON.parse) */
  text: string;
  headers: Headers | null;
}
/** One request to a network: its status (0: no answer), JSON and headers.
 *  Never throws, never follows a redirect; logs the host only. */
export async function call(url: string, init: RequestInit = {}, ms = FETCH_MS): Promise<Answer> {
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
    const text = await res.text().catch(() => "");
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  } catch (e) {
    console.log("social request failed", hostOf(url), String((e as Error)?.name || "error").slice(0, 60));
    return { status: 0, json: null, text: "", headers: null };
  }
}
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};
export const form = (o: Record<string, string>, extra: Record<string, string> = {}) => ({
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...extra },
  body: new URLSearchParams(o)
});
export const basic = (id: string, secret: string) => "Basic " + btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`);

/** A token answer (OAuth): the tokens, or null. */
export function tokensOf(json: any): Tokens | null {
  if (!json || typeof json.access_token !== "string" || !json.access_token || json.access_token.length > 4096) return null;
  const now = Date.now();
  const secs = (v: unknown) => (typeof v === "number" && v > 0 ? now + v * 1000 : undefined);
  return {
    access: json.access_token,
    refresh: typeof json.refresh_token === "string" && json.refresh_token && json.refresh_token.length <= 4096 ? json.refresh_token : undefined,
    expiresAt: secs(json.expires_in),
    refreshExpiresAt: secs(json.refresh_token_expires_in),
    scopes: typeof json.scope === "string" ? json.scope.slice(0, 300) : Array.isArray(json.scope) ? json.scope.join(" ").slice(0, 300) : undefined
  };
}

/** A network's display name, cleaned (outside text: wrapped for the agent
 *  by social.ts): control characters, line separators and bidi overrides out */
export const cleanName = (v: unknown) =>
  (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, 100) : "") || undefined;

export type Posted = { url: string; id?: string; ref?: string; note?: string } | { error: string };

/** Why a post failed, in our own words (never the network's text). */
export function refused(label: string, status: number): string {
  if (status === 0) return `${label} didn't answer: it may have posted anyway. Check the account before approving again.`;
  if (status === 429) return `${label} is limiting posts right now (429). Approve again later.`;
  if (status === 403) return `${label} refused the post (403): the account may not post this here.`;
  if (status === 400 || status === 422) return `${label} refused the post (${status}): check the text and media, and approve again.`;
  return `${label} refused the post (${status}). Approve again to retry.`;
}
export const reconnectLine = (label: string) => `The ${label} connection stopped working: the founder connects it again (connectSocial), then approves again.`;

export async function markReconnect(db: D1Database, row: AccountRow): Promise<void> {
  await db
    .prepare(`UPDATE social_account SET last_error = 'reconnect', updated_at = ? WHERE company_id = ? AND network = ? AND account_id = ? AND updated_at = ?`)
    .bind(new Date().toISOString(), row.company_id, row.network, row.account_id, row.updated_at)
    .run();
}

/** The card's link as it is in the post's text (with ?ref=<network> when
 *  it is a link to the company website: cards.ts postText tagged it), or
 *  the link as the card has it. */
export function linkInText(text: string, raw: unknown): string | null {
  const rawLink = typeof raw === "string" ? raw.trim() : "";
  if (!rawLink) return null;
  const bare = (u: string) => {
    try {
      const x = new URL(u);
      x.searchParams.delete("ref");
      return x.toString();
    } catch {
      return null;
    }
  };
  const want = bare(rawLink);
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const u = m[0].replace(/[.,!?;:]+$/, "");
    if (want && bare(u) === want) return u;
  }
  return /^https?:\/\//i.test(rawLink) ? rawLink : null;
}

// ---------- A post's files ----------

const apiPath = (path: string) => "/" + path.split("/").map(encodeURIComponent).join("/");

export interface FileParts {
  path: string;
  name: string;
  size: number;
  /** Its content type (the file's, else by extension) */
  type: string;
  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
}

const TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm"
};

/** A company file (or an app's, apps/<app>/<env>/...) read in parts; an
 *  image document (uploadLink keeps small images so) when there is one. */
export async function openMedia(env: Env, companyId: string, rawPath: string, docs?: DocLookup): Promise<FileParts | { error: string }> {
  const path = String(rawPath || "").replace(/^\/+/, "");
  const name = path.split("/").pop() || path;
  const ext = (path.match(/\.([a-z0-9]{2,5})$/i)?.[1] || "").toLowerCase();
  const doc = docs && isImagePath(path) ? docs(path) : null;
  if (doc) {
    const bytes = Uint8Array.from(atob(doc.base64), (c) => c.charCodeAt(0));
    return { path, name, size: bytes.byteLength, type: doc.contentType, read: async (o, l) => bytes.slice(o, o + l) };
  }
  const t = parseFilesTarget(apiPath(path));
  if ("error" in t || t.folder) return { error: `${path} isn't a file's path (listFiles gives them).` };
  if (!env.FILES) return { error: "Files aren't available right now. Approve again later." };
  const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: await companyTier(env, companyId), scope: t.scope });
  try {
    const info = await files.head(t.path);
    if (!info) return { error: `There is no file ${path} (listFiles shows the company's files). Not here yet: uploadLink or uploadFiles takes it, up to 5 GB.` };
    const own = String(info.contentType || "").split(";")[0].trim().toLowerCase();
    const type = Object.values(TYPES).includes(own) ? own : TYPES[ext] || own || "application/octet-stream";
    if (!info.size) return { error: `${name} is empty.` };
    return {
      path,
      name,
      size: info.size,
      type,
      read: async (offset, length) => {
        const f = await files.get(t.path, { range: { offset, length } });
        if (!f) throw new FilesError(404, `The file ${path} is gone.`);
        return new Uint8Array(await new Response(f.body).arrayBuffer());
      }
    };
  } catch (e) {
    if (e instanceof FilesError) return { error: e.message };
    throw e;
  }
}

/** A whole (small) file's bytes, checked against a size limit. */
export async function readAll(f: FileParts, max: number, label: string): Promise<Uint8Array<ArrayBuffer> | { error: string }> {
  if (f.size > max) return { error: `${f.name}: ${label} takes files up to ${Math.floor(max / 1024 / 1024)} MB here.` };
  try {
    const b = await f.read(0, f.size);
    return b.byteLength === f.size ? b : { error: "The file changed while it was read. Approve again to retry." };
  } catch (e) {
    return { error: e instanceof FilesError ? e.message : "The file couldn't be read. Approve again to retry." };
  }
}

export const isVideoType = (t: string) => t.startsWith("video/");
export const isImageType = (t: string) => t.startsWith("image/");

/** A post card's media paths (cards.ts payload.media) */
export const mediaOf = (payload: Record<string, unknown>) => (Array.isArray(payload.media) ? payload.media.map(String) : []);

/** Bytes, then a file read from R2 (or a document) in parts as it is sent,
 *  then bytes: a request body that is never in memory whole (workerd's
 *  FixedLengthStream sends the length as Content-Length and fails the
 *  request when the bytes don't add up). */
export function fileStream(f: FileParts, head = new Uint8Array(0), tail = new Uint8Array(0), chunk = 4 * 1024 * 1024): ReadableStream<Uint8Array> {
  const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  const { readable, writable } = Fixed ? new Fixed(head.byteLength + f.size + tail.byteLength) : new TransformStream<Uint8Array, Uint8Array>();
  (async () => {
    const w = writable.getWriter();
    try {
      if (head.byteLength) await w.write(head);
      for (let off = 0; off < f.size; ) {
        const want = Math.min(chunk, f.size - off);
        const b = await f.read(off, want);
        if (b.byteLength !== want) throw new Error("the file changed while it was sent");
        await w.write(b);
        off += want;
      }
      if (tail.byteLength) await w.write(tail);
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
    }
  })();
  return readable;
}

/** A multipart/form-data body streamed with a known length: the text
 *  fields, then one file (fileStream). */
export function multipartStream(fields: [string, string][], file: { field: string; filename: string; parts: FileParts }, chunk?: number): { body: ReadableStream<Uint8Array>; contentType: string; length: number } {
  const boundary = "----firmkit" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const safe = (v: string) => v.replace(/[\r\n"]/g, "_");
  const enc = new TextEncoder();
  const head = enc.encode(
    fields.map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${safe(k)}"\r\n\r\n${v}\r\n`).join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="${safe(file.field)}"; filename="${file.filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "file"}"\r\nContent-Type: ${safe(file.parts.type)}\r\n\r\n`
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  return { body: fileStream(file.parts, head, tail, chunk), contentType: `multipart/form-data; boundary=${boundary}`, length: head.byteLength + file.parts.size + tail.byteLength };
}

/** POST a multipart body (streamed: duplex half, which Node needs said). */
export const postMultipart = (url: string, mp: { body: ReadableStream<Uint8Array>; contentType: string }, ms: number) =>
  call(url, { method: "POST", headers: { "Content-Type": mp.contentType }, body: mp.body, duplex: "half" } as RequestInit, ms);

export const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
