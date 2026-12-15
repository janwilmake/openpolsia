// The image types a company's apps serve as bytes (company files at their
// document paths since Dec 2026, doc-files.ts; base64 documents before, and
// base64 in a deployed version): one list, used by uploads (doc-store.ts),
// the documents (images.ts), serving (app-serve.ts, app-assets.ts) and git
// (repos.ts).
// Kept free of imports so the platform's lowest modules can use it.
//
// .ico is here for favicon.ico: browsers ask every site for /favicon.ico,
// and a site moved from elsewhere usually has one. An .ico may hold a PNG
// (many favicon tools write that), so both pass the check.
//
// Other binary files an app serves (fonts, PDFs, audio: BINARY_TYPES) are
// kept the same way, in an app folder, up to what a version's file holds.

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
export const wasTextBefore = (path: string) => /\.(gif|ico|avif|woff2?|ttf|otf|pdf|mp3|wav|ogg|m4a)$/i.test(path);

// ---------- Other binary files of an app ----------

/** Extension → content type: fonts, PDFs and audio an app serves from its
 *  folder (base64 documents, as images) */
export const BINARY_TYPES: Record<string, string> = {
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4"
};

const BINARY_EXT_RE = /\.(woff2?|ttf|otf|pdf|mp3|wav|ogg|m4a)$/i;

export const isBinaryPath = (path: string) => BINARY_EXT_RE.test(path);

export const BINARY_EXTS_LABEL = Object.keys(BINARY_TYPES).map((e) => "." + e).join("/");

/** A document kept as base64: an image or another binary file */
export const isBase64Path = (path: string) => IMAGE_EXT_RE.test(path) || BINARY_EXT_RE.test(path);

/** The content type of a base64 document's path */
export function base64TypeOf(path: string): string {
  const ext = (path.match(BINARY_EXT_RE)?.[1] || "").toLowerCase();
  return BINARY_TYPES[ext] || imageTypeOf(path);
}

/** Whether these bytes start like the binary file the path's extension says */
export function binaryFitsPath(path: string, b: Uint8Array): boolean {
  const ext = (path.match(BINARY_EXT_RE)?.[1] || "").toLowerCase();
  const ascii = (from: number, to: number) => (b.length >= to ? String.fromCharCode(...b.subarray(from, to)) : "");
  const sfnt = ascii(0, 4) === "\0\x01\0\0" || ascii(0, 4) === "OTTO" || ascii(0, 4) === "true";
  switch (ext) {
    case "woff":
      return ascii(0, 4) === "wOFF";
    case "woff2":
      return ascii(0, 4) === "wOF2";
    case "ttf":
    case "otf":
      return sfnt;
    case "pdf":
      return ascii(0, 5) === "%PDF-";
    case "mp3":
      // An ID3 tag, or an MPEG audio frame
      return ascii(0, 3) === "ID3" || (b.length > 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
    case "wav":
      return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
    case "ogg":
      return ascii(0, 4) === "OggS";
    case "m4a":
      return ascii(4, 8) === "ftyp";
  }
  return false;
}
