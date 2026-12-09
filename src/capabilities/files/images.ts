// Images in the company's documents (uploaded with uploadFiles or
// uploadLink; the MCP makes none since generateImage left it). An image is
// a document titled apps/site/images/<name>.jpg
// whose content is the base64 JPEG (no data: prefix); once the website (the
// main app "site", see apps.ts) is deployed, the company subdomain serves it
// as bytes at /images/<name>.jpg.

import { appAddress, type OwnDomains } from "../hosting/app-address";
import { IMAGE_EXTS, IMAGE_EXT_RE, base64TypeOf, isBase64Path } from "./image-types";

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

/** The website's folder (MAIN_APP_FOLDER in apps.ts; not imported, to keep
 *  this module free of the apps runtime). */
const SITE_FOLDER = "apps/site/";

/** Public URL of a document of an app folder once that app is deployed
 *  (apps/site/x on the website, apps/<app>/x on the app's address; the
 *  app's own domain when it is active), or null. */
export function publicUrl(slug: string, title: string, own?: OwnDomains | null, sitesDomain?: string): string | null {
  if (title.startsWith(SITE_FOLDER)) return `${appAddress("site", slug, "production", null, own, sitesDomain)}/${title.slice(SITE_FOLDER.length)}`;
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
 *  decoded before (a copy is sent, so they can be kept and sent again). */
export function imageBytesResponse(bytes: Uint8Array<ArrayBuffer> | null, path: string, range?: string | null): Response {
  if (!bytes) return new Response("Image not found", { status: 404 });
  const headers = {
    "Content-Type": imageContentType(path),
    // Short, so a replaced image (same name) shows up quickly
    "Cache-Control": "public, max-age=60",
    "Accept-Ranges": "bytes"
  };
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
