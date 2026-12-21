// How browsers keep an app's files (a static app, an assets folder,
// images; app-serve.ts, app-assets.ts), as Cloudflare's static assets do:
// they ask again each time (max-age=0, must-revalidate) and get a 304
// without a body while the file is the same (its ETag). So a deploy shows
// at once, never a new page with the old CSS. The helper's serveFiles in
// the sandbox does the same since r41 (app-runtime.ts).

import { sha256Hex } from "../../platform/encode";

/** A file's Cache-Control */
export const FILE_CACHE = "public, max-age=0, must-revalidate";
/** For a file the app's own code answers with (env.ASSETS): the cache in
 *  front (app-front.ts, per version) may keep it 60 s, the browser not */
export const FILE_CACHE_FRONT = FILE_CACHE + ", s-maxage=60";

const tags = new Map<string, string>();

/** A strong ETag of a file as sent: SHA-256 of its text or bytes. `key`:
 *  where it is (a version's files never change), so it is hashed once. */
export async function fileTag(data: string | Uint8Array<ArrayBuffer>, key?: string): Promise<string> {
  const k = key + "\u0000" + data.length;
  const tag = (key && tags.get(k)) || `"${(await sha256Hex(data)).slice(0, 32)}"`;
  if (key) tags.set(k, tag).size > 2000 && tags.clear();
  return tag;
}

/** A 304 when the visitor has this file already (If-None-Match, compared
 *  weakly: Cloudflare weakens an ETag when it compresses), else null. */
export function notModified(request: Request, tag: string, cacheControl = FILE_CACHE): Response | null {
  const has = request.headers.get("If-None-Match") || "";
  return has.trim() === "*" || has.split(",").some((t) => t.trim().replace(/^W\//, "") === tag) ? new Response(null, { status: 304, headers: { ETag: tag, "Cache-Control": cacheControl } }) : null;
}
