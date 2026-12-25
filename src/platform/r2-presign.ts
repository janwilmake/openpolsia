// Signed links to R2's S3 API (AWS Signature Version 4, query string), so
// bytes go between the founder's machine and R2 without passing through the
// Worker (mcp-upload-large.ts). crypto.subtle only, no SDK.
//
//   https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com/<bucket>/<key>      default
//   https://<R2_ACCOUNT_ID>.eu.r2.cloudflarestorage.com/<bucket>/<key>   EU jurisdiction (EU companies' bucket)
//
// R2 signs for region "auto". The payload is UNSIGNED-PAYLOAD (a presigned
// link can't know the bytes); headers given in `headers` are signed (R2
// refuses a request whose signed header differs: SignatureDoesNotMatch), so
// a PUT link can fix its Content-Type and Content-Length.
// The secrets (Env, types.ts): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY (an R2 API token, Object Read & Write on the files
// buckets only); the bucket names are vars next to their bindings in
// wrangler.json (R2_BUCKET, R2_BUCKET_EU). Never logged.

import type { CompanyRegion } from "./company-region";
import { hmac } from "./hmac";

/** R2's longest: 7 days (Cloudflare's presigned URL docs) */
export const PRESIGN_MAX_SECONDS = 7 * 86400;

export interface Presign {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  /** The object's address (host and path), without the X-Amz-* query */
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Seconds, 1 to PRESIGN_MAX_SECONDS */
  expires: number;
  /** Signed headers (sent as they are by whoever uses the link) */
  headers?: Record<string, string>;
  region?: string;
  service?: string;
  now?: Date;
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/** RFC 3986: everything but A-Z a-z 0-9 - _ . ~ encoded (UTF-8); "/" kept in a path */
export function uriEncode(s: string, keepSlash = false): string {
  let out = "";
  for (const b of enc.encode(s)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/") ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** The link, signed. url's path is taken as written (not encoded): give it
 *  decoded ("/bucket/a b.mp4"), or use objectUrl. */
export async function presignUrl(p: Presign): Promise<string> {
  if (!(Number.isInteger(p.expires) && p.expires >= 1 && p.expires <= PRESIGN_MAX_SECONDS)) throw new Error("presign: expires is 1 to 604800 seconds");
  const u = new URL(p.url);
  const region = p.region ?? "auto";
  const service = p.service ?? "s3";
  const amzDate = (p.now ?? new Date(Date.now())).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const headers = new Map<string, string>([["host", u.host]]);
  for (const [k, v] of Object.entries(p.headers ?? {})) headers.set(k.toLowerCase(), String(v).trim().replace(/\s+/g, " "));
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(";");
  const query: [string, string][] = [...u.searchParams];
  query.push(["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${p.accessKeyId}/${scope}`], ["X-Amz-Date", amzDate], ["X-Amz-Expires", String(p.expires)], ["X-Amz-SignedHeaders", signedHeaders]);
  const canonicalQuery = query
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const path = uriEncode(decodeURIComponent(u.pathname), true);
  const canonical = [p.method, path, canonicalQuery, names.map((n) => `${n}:${headers.get(n)}\n`).join(""), signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(await crypto.subtle.digest("SHA-256", enc.encode(canonical)))].join("\n");
  let key = await hmac("AWS4" + p.secretAccessKey, day);
  for (const part of [region, service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return `${u.protocol}//${u.host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

// ---------- R2 ----------

export interface R2S3Env {
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** The bucket names of the files bindings, default and EU (wrangler.json vars) */
  R2_BUCKET?: string;
  R2_BUCKET_EU?: string;
  /** Local checks only: another S3 origin for both buckets (http://127.0.0.1:<port>) */
  R2_S3_ORIGIN?: string;
}

/** Whether signed links can be made here (all five set). */
export function r2S3Ready(env: R2S3Env | undefined): boolean {
  return !!(env?.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET && env.R2_BUCKET_EU);
}

const ACCOUNT = /^[0-9a-f]{32}$/;
/** An object's S3 address in its company's bucket (region-files.ts: EU
 *  companies in the EU bucket, the EU jurisdiction's endpoint). */
export function objectUrl(env: R2S3Env, region: CompanyRegion | null, key: string): string {
  if (!r2S3Ready(env) || !ACCOUNT.test(env.R2_ACCOUNT_ID!)) throw new Error("R2's S3 API isn't set up (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_BUCKET_EU)");
  const origin = env.R2_S3_ORIGIN || (region === "eu" ? `https://${env.R2_ACCOUNT_ID}.eu.r2.cloudflarestorage.com` : `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  const bucket = region === "eu" ? env.R2_BUCKET_EU! : env.R2_BUCKET!;
  return `${origin}/${uriEncode(bucket)}/${uriEncode(key, true)}`;
}

/** The origins signed links point at (both regions), for a browser's CSP
 *  (the drop zone's connectDomains, mcp-apps.ts). From the account id
 *  alone, never whether the keys are set: a host keeps a view's CSP, so one
 *  read before the keys were there must not leave R2 out. */
export function r2S3Origins(env: R2S3Env): string[] {
  if (env.R2_S3_ORIGIN) return [env.R2_S3_ORIGIN];
  if (!ACCOUNT.test(env.R2_ACCOUNT_ID || "")) return [];
  return [`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, `https://${env.R2_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`];
}

/** How long one CopyObject may take: R2 copies up to 5 GiB in one request,
 *  server-side; a copy that hangs past this is given up (a large upload's
 *  /done holds the path's lock while it waits) */
export const R2_COPY_TIMEOUT_MS = 10 * 60_000;
/** R2 answered the copy with an error: it wasn't made. Any other failure
 *  (a timeout, the network) may still have made it */
export class R2CopyRefused extends Error {}
/** A signed request of our own (not a link for someone else): R2 does it,
 *  the bytes never come here. */
async function r2Request(env: R2S3Env, region: CompanyRegion | null, method: Presign["method"], key: string, o: { query?: string; headers?: Record<string, string>; body?: string; fetcher?: typeof fetch; timeoutMs?: number } = {}): Promise<{ status: number; ok: boolean; text: string; code: string }> {
  const headers = o.headers ?? {};
  // (the signature's validity is for the request to start, not to finish)
  const url = await presignUrl({ method, url: objectUrl(env, region, key) + (o.query ? "?" + o.query : ""), accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expires: 300, headers });
  const res = await (o.fetcher ?? fetch)(url, { method, headers, signal: AbortSignal.timeout(o.timeoutMs ?? R2_COPY_TIMEOUT_MS), ...(o.body ? { body: o.body } : {}) });
  const text = await res.text();
  // (S3 may answer 200 with an <Error> in the body)
  return { status: res.status, ok: res.ok && !/<Error>/.test(text), text, code: (/<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? "").slice(0, 60) };
}
const copySource = (env: R2S3Env, region: CompanyRegion | null, from: string) => ({ "x-amz-copy-source": `/${uriEncode(region === "eu" ? env.R2_BUCKET_EU! : env.R2_BUCKET!)}/${uriEncode(from, true)}` });

/** Copy an object within its bucket (S3 CopyObject, up to 5 GiB: no stored
 *  file is larger): a large upload from its staging over its path. */
export async function r2CopyObject(env: R2S3Env, region: CompanyRegion | null, from: string, to: string, fetcher?: typeof fetch, timeoutMs?: number): Promise<void> {
  const r = await r2Request(env, region, "PUT", to, { headers: copySource(env, region, from), fetcher, timeoutMs });
  if (!r.ok) throw new R2CopyRefused(`R2 copy failed: ${r.status} ${r.code}`);
}

/** A copy in parts: nothing is at `to` until complete */
export interface CopyUpload {
  /** Null: the source isn't there (any more) */
  part(n: number, offset: number, length: number): Promise<R2UploadedPart | null>;
  /** absent: false, and nothing written, when something is at `to` */
  complete(parts: R2UploadedPart[], absent: boolean): Promise<boolean>;
  abort(): Promise<unknown>;
}
/** One within a bucket whose parts R2 copies itself (S3 UploadPartCopy). Of
 *  CopyObject it lacks a condition on the source; it has metadata of our
 *  own, and complete's If-None-Match (R2's documented one; CopyObject has
 *  only a beta header for it). */
export async function r2CopyUpload(env: R2S3Env, region: CompanyRegion | null, from: string, to: string, o: { contentType: string; metadata: Record<string, string> }): Promise<CopyUpload> {
  const fail = (what: string, r: { status: number; code: string }) => new Error(`R2 ${what} failed: ${r.status} ${r.code}`);
  const meta = Object.fromEntries(Object.entries(o.metadata).map(([k, v]) => [`x-amz-meta-${k}`, v]));
  const made = await r2Request(env, region, "POST", to, { query: "uploads=", headers: { "content-type": o.contentType, ...meta } });
  const id = /<UploadId>([^<]+)<\/UploadId>/.exec(made.text)?.[1];
  if (!made.ok || !id) throw fail("multipart upload", made);
  const upload = `uploadId=${uriEncode(unXml(id))}`;
  return {
    async part(n, offset, length) {
      const r = await r2Request(env, region, "PUT", to, { query: `partNumber=${n}&${upload}`, headers: { ...copySource(env, region, from), "x-amz-copy-source-range": `bytes=${offset}-${offset + length - 1}` } });
      if (r.status === 404 && r.code === "NoSuchKey") return null;
      const etag = /<ETag>([^<]+)<\/ETag>/.exec(r.text)?.[1];
      if (!r.ok || !etag) throw fail("part copy", r);
      return { partNumber: n, etag: unXml(etag).replace(/"/g, "") };
    },
    async complete(parts, absent) {
      const body = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const r = await r2Request(env, region, "POST", to, { query: upload, headers: { "content-type": "application/xml", ...(absent ? { "if-none-match": "*" } : {}) }, body });
      if (absent && r.status === 412) return false;
      if (!r.ok) throw fail("multipart complete", r);
      return true;
    },
    abort: () => r2Request(env, region, "DELETE", to, { query: upload })
  };
}
const unXml = (s: string) => s.replace(/&quot;|&#34;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
