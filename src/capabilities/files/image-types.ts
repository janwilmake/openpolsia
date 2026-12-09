// The image types a company's documents hold (as base64) and its apps serve
// as bytes: one list, used by uploads (doc-store.ts), the documents
// (images.ts), serving (app-serve.ts, app-assets.ts) and git (repos.ts).
// Kept free of imports so the platform's lowest modules can use it.
//
// .ico is here for favicon.ico: browsers ask every site for /favicon.ico,
// and a site moved from elsewhere usually has one. An .ico may hold a PNG
// (many favicon tools write that), so both pass the check.

/** Extension (lower case, no dot) → content type */
export const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  avif: "image/avif"
};

export const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|ico|avif)$/i;

/** The extensions, for an SQL LIKE list and for messages */
export const IMAGE_EXTS = Object.keys(IMAGE_TYPES);

/** ".png/.jpg/..." for tool descriptions */
export const IMAGE_EXTS_LABEL = IMAGE_EXTS.map((e) => "." + e).join("/");

export const isImagePath = (path: string) => IMAGE_EXT_RE.test(path);

/** The content type of an image path (image/jpeg when it isn't one) */
export function imageTypeOf(path: string): string {
  const ext = (path.match(IMAGE_EXT_RE)?.[1] || "").toLowerCase();
  return IMAGE_TYPES[ext] || "image/jpeg";
}

export type ImageKind = "png" | "jpeg" | "webp" | "gif" | "ico" | "avif";

/** What kind of image these bytes are, from their first bytes, or null. */
export function sniffImage(b: Uint8Array): ImageKind | null {
  const ascii = (from: number, to: number) => (b.length >= to ? String.fromCharCode(...b.subarray(from, to)) : "");
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (b.length > 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "gif";
  // ICONDIR: reserved 0, type 1 (icon), at least one image
  if (b.length > 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && (b[4] | (b[5] << 8)) > 0) return "ico";
  // ISO BMFF: a box "ftyp" with brand avif (still) or avis (sequence)
  if (b.length > 12 && ascii(4, 8) === "ftyp" && (ascii(8, 12) === "avif" || ascii(8, 12) === "avis")) return "avif";
  return null;
}

const KIND_OF_EXT: Record<string, ImageKind[]> = {
  jpg: ["jpeg"],
  jpeg: ["jpeg"],
  png: ["png"],
  webp: ["webp"],
  gif: ["gif"],
  ico: ["ico", "png"],
  avif: ["avif"]
};

const KIND_LABEL: Record<ImageKind, string> = { png: "a PNG", jpeg: "a JPEG", webp: "a WebP", gif: "a GIF", ico: "an ICO", avif: "an AVIF" };

/** Whether bytes of this kind may carry this path's extension */
export function kindFitsPath(path: string, kind: ImageKind | null): boolean {
  const ext = (path.match(IMAGE_EXT_RE)?.[1] || "").toLowerCase();
  return !!kind && (KIND_OF_EXT[ext] || []).includes(kind);
}

export const kindLabel = (k: ImageKind) => KIND_LABEL[k];

/** Extensions that were text documents before they became images (9 Dec
 *  2026): a document saved then (an SVG named favicon.ico, say) isn't
 *  base64, so it is still served as the text it is. */
export const wasTextBefore = (path: string) => /\.(gif|ico|avif)$/i.test(path);
