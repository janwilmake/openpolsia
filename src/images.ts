// AI images (logo, website hero, product covers, images for posts), made
// with Workers AI through the AI binding, so founders don't connect or pay
// for anything extra. An image is a document titled apps/site/images/<name>.jpg
// whose content is the base64 JPEG (no data: prefix); once the website (the
// main app "site", see apps.ts) is deployed, the company subdomain serves it
// as bytes at /images/<name>.jpg.

import { recordImageUsage } from "./metrics";
import { appAddress, type OwnDomains } from "./app-address";

export const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
export const MONTHLY_IMAGE_LIMIT = 30;

const IMAGE_EXT_RE = /\.(jpe?g|png|webp)$/i;

/** SQL condition that is true for image documents (same rule as isImageTitle). */
export const IMAGE_TITLE_SQL =
  "(lower(title) LIKE '%.jpg' OR lower(title) LIKE '%.jpeg' OR lower(title) LIKE '%.png' OR lower(title) LIKE '%.webp')";

/** Document columns for lists: image content (base64) left out, to keep
 *  responses small. Fetch a single document to get the image itself. */
export const DOC_LIST_COLUMNS = `id, title, CASE WHEN ${IMAGE_TITLE_SQL} THEN '' ELSE content END AS content, created_at`;

export function isImageTitle(title: string): boolean {
  return IMAGE_EXT_RE.test(title);
}

export function imageContentType(path: string): string {
  const ext = (path.match(IMAGE_EXT_RE)?.[1] || "").toLowerCase();
  return ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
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
export function publicUrl(slug: string, title: string, own?: OwnDomains | null): string | null {
  if (title.startsWith(SITE_FOLDER)) return `${appAddress("site", slug, "production", null, own)}/${title.slice(SITE_FOLDER.length)}`;
  const m = title.match(/^apps\/([a-z0-9-]{2,30})\/(.+)$/);
  if (m && !m[1].includes("--")) return `${appAddress(m[1], slug, "production", null, own)}/${m[2]}`;
  return null;
}

/** What the AI sees of an image document instead of its base64 content. */
export function imageSummary(doc: { id: string; title: string; content: string }, slug: string, own?: OwnDomains | null) {
  return { id: doc.id, title: doc.title, url: publicUrl(slug, doc.title, own), bytes: base64Bytes(doc.content) };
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
export function imageBytesResponse(bytes: Uint8Array<ArrayBuffer> | null, path: string): Response {
  if (!bytes) return new Response("Image not found", { status: 404 });
  return new Response(bytes.slice(), {
    headers: {
      "Content-Type": imageContentType(path),
      // Short, so a replaced image (same name) shows up quickly
      "Cache-Control": "public, max-age=60"
    }
  });
}

/** "Hero Image.JPG" -> "hero-image"; empty when nothing usable is left. */
export function sanitizeImageName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(IMAGE_EXT_RE, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 60);
}

function ensureUsageTable(sql: any) {
  sql.exec("CREATE TABLE IF NOT EXISTS image_usage (month TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)");
}

/** Images made this calendar month (UTC). */
export function imagesThisMonth(sql: any): number {
  ensureUsageTable(sql);
  const month = new Date().toISOString().slice(0, 7);
  const row = [...sql.exec("SELECT count FROM image_usage WHERE month = ?", month)][0] as any;
  return row?.count ?? 0;
}

export async function generateImage(
  ctx: {
    ai?: Ai;
    sql: any;
    db: D1Database;
    companyId: string;
    companySlug: string;
    supportRun?: unknown;
    ownDomains?: OwnDomains;
    /** Keep the image it replaces (MCP: keepEditVersion); an error stops the replace */
    keepVersion?: (existing: { id: string; title: string; content: string; created_at: string }) => Promise<{ error: string } | { trashId: string }>;
  },
  input: { prompt: string; name: string }
): Promise<Record<string, unknown>> {
  const { sql } = ctx;
  const name = sanitizeImageName(input.name);
  if (!name) return { error: "Give the image a name with letters or numbers, for example \"hero\" or \"logo\"." };
  if (!ctx.ai) return { error: "Image generation isn't available right now." };

  const used = imagesThisMonth(sql);
  if (used >= MONTHLY_IMAGE_LIMIT) {
    return {
      error: `Not created: this company already made ${MONTHLY_IMAGE_LIMIT} images this month (the monthly limit). Reuse an existing image, or try again next month.`
    };
  }

  // Reserve a slot before the (slow) model call, so parallel calls can't
  // pass the limit together; give it back if no image comes out.
  const month = new Date().toISOString().slice(0, 7);
  sql.exec(
    "INSERT INTO image_usage (month, count) VALUES (?, 1) ON CONFLICT(month) DO UPDATE SET count = count + 1",
    month
  );
  const release = () => sql.exec("UPDATE image_usage SET count = MAX(0, count - 1) WHERE month = ?", month);

  let image: string | undefined;
  try {
    const out = await ctx.ai.run(IMAGE_MODEL, { prompt: input.prompt, steps: 4 });
    image = out.image;
  } catch (e) {
    console.error("generateImage failed", String(e).slice(0, 300));
    release();
    return { error: "Image generation failed. Try again, or try a different prompt." };
  }
  if (!image) {
    release();
    return { error: "Image generation returned no image. Try a different prompt." };
  }
  image = image.replace(/^data:[^,]*,/, "");

  const title = `${SITE_FOLDER}images/${name}.jpg`;
  let id: string;
  let existing: any;
  let keptId: string | undefined;
  try {
    await recordImageUsage(ctx.db, ctx.companyId, IMAGE_MODEL, { admin: !!ctx.supportRun });
    existing = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title = ? LIMIT 1", title)][0];
    if (existing && ctx.keepVersion) {
      // An outside agent (MCP): the earlier image goes to the trash first,
      // as writeFile does (restoreFromTrash puts it back)
      const kept = await ctx.keepVersion(existing);
      if ("error" in kept) {
        release();
        return { error: `Not replaced: ${kept.error}` };
      }
      keptId = kept.trashId;
    }
    if (existing) {
      id = existing.id;
      sql.exec("UPDATE document SET content = ? WHERE id = ?", image, id);
    } else {
      id = crypto.randomUUID();
      sql.exec(
        "INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)",
        id,
        title,
        image,
        new Date().toISOString()
      );
    }
  } catch (e) {
    // The image wasn't saved: give the monthly slot back
    release();
    throw e;
  }

  return {
    id,
    title,
    url: publicUrl(ctx.companySlug, title, ctx.ownDomains),
    path: `/images/${name}.jpg`,
    note: "Use it on the website as <img src=\"/images/" + name + ".jpg\">; it is online after the next deployApp of \"site\".",
    bytes: base64Bytes(image),
    replaced: !!existing,
    ...(keptId ? { earlierVersion: { trashId: keptId, note: "The image it replaced is in the trash: restoreFromTrash puts it back." } } : {}),
    imagesLeftThisMonth: MONTHLY_IMAGE_LIMIT - used - 1
  };
}
