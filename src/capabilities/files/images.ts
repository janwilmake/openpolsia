// Images of the company's documents. Since Dec 2026 a new one is a company
// file in R2 at its path (doc-files.ts); one from before is a document
// titled apps/site/images/<name>.jpg whose content is the base64 JPEG (no
// data: prefix), read as before until the move takes it. Either way, a
// deploy keeps it in the version as base64, and once the website (the main
// app "site", see apps.ts) is deployed, the company subdomain serves it as
// bytes at /images/<name>.jpg.

import { appAddress, type OwnDomains } from "../hosting/app-address";
import { IMAGE_EXTS, IMAGE_EXT_RE, base64TypeOf, isBase64Path } from "./image-types";
import { FILE_CACHE } from "../hosting/file-tag";

/** SQL condition that is true for image documents (same rule as isImageTitle). */
export const IMAGE_TITLE_SQL = "(" + IMAGE_EXTS.map((e) => `lower(title) LIKE '%.${e}'`).join(" OR ") + ")";

export function isImageTitle(title: string): boolean {
  return IMAGE_EXT_RE.test(title);
}

/** A document kept as base64: an image, a font, a PDF or audio (image-types.ts) */
export const isBase64Title = (title: string) => isBase64Path(title);

/** The content type of a base64 document */
export function imageContentType(path: string): string {
  return base64TypeOf(path);
}

/** Size in bytes of the image a base64 string holds. */
export function base64Bytes(b64: string): number {
  const s = b64.replace(/\s/g, "");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

/** Public URL of a document of an app folder once that app is deployed
 *  (apps/<app>/x on the app's address; its own domain when that is
 *  active), or null. */
export function publicUrl(slug: string, title: string, own?: OwnDomains | null, sitesDomain?: string): string | null {
  const m = title.match(/^apps\/([a-z0-9-]{2,30})\/(.+)$/);
  if (m && !m[1].includes("--")) return `${appAddress(m[1], slug, "production", null, own, sitesDomain)}/${m[2]}`;
  return null;
}

/** What the AI sees of an image document instead of its base64 content. */
export function imageSummary(doc: { id: string; title: string; content: string }, slug: string, own?: OwnDomains | null, sitesDomain?: string) {
  return { id: doc.id, title: doc.title, url: publicUrl(slug, doc.title, own, sitesDomain), bytes: base64Bytes(doc.content) };
}

/** The bytes of an image document (its base64 content), or null when it
 *  isn't valid base64. */
export function imageBytes(content: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(content.replace(/\s/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** The response for an image document on the company website, from bytes
 *  decoded before (a copy is sent, so they can be kept and sent again).
 *  Asked again each time, so a replaced image (same name) shows at once:
 *  with its ETag (file-tag.ts) that is a 304. */
export function imageBytesResponse(bytes: Uint8Array<ArrayBuffer> | null, path: string, range?: string | null, tag?: string, cacheControl = FILE_CACHE): Response {
  if (!bytes) return new Response("Image not found", { status: 404 });
  const headers: Record<string, string> = { "Content-Type": imageContentType(path), "Cache-Control": cacheControl, "Accept-Ranges": "bytes" };
  if (tag) headers.ETag = tag;
  // One byte range (Safari plays audio only with them)
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    const n = bytes.byteLength;
    const start = m[1] ? Number(m[1]) : Math.max(0, n - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), n - 1) : n - 1;
    if (start >= n || start > end) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${n}` } });
    return new Response(bytes.slice(start, end + 1), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${n}` } });
  }
  return new Response(bytes.slice(), { headers });
}
