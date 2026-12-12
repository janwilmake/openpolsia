// Photos on their way into an app's folder (mcp-upload.ts: uploadLink, the
// drop zone, saveFile): an app's files are public, and a phone's photo is
// larger than a page needs, says where it was taken, and may be a .heic no
// browser shows. For .jpg, .png, .webp and .heic:
//  - what says where, when and with what it was taken (EXIF, XMP, IPTC,
//    comments, a second picture behind the first) is taken out here, from
//    the file itself, so it is gone whatever happens next, also from a small
//    photo. Only what draws the picture stays, with its way up
//  - a large one (over MAX_PIXELS, or WANT_BYTES) is made smaller by the
//    Cloudflare Images binding (IMAGES), within the company's image
//    transforms a day (image-transform.ts). It gets the picture without
//    those details, and the turn it needs as an instruction; what comes back
//    is cleaned again (the binding keeps some of them and has no setting)
//  - a .heic becomes a .jpg
// The binding down, or the day's transforms used: a photo small enough to be
// the app's file is kept at its own size, without the details; any other
// isn't saved, with the reason. GIF, ICO and SVG are left as they are; an
// animated WebP or PNG keeps its size.
import { reserveDailyLimit } from "../../platform/caps";
import { MAX_SAVED_DOC_BYTES } from "../../platform/doc-store";
import { recordImageTransformUsage } from "../../platform/metrics";
import { IMAGE_TRANSFORM_DAILY, MAX_IMAGE_INPUT_BYTES } from "./image-transform";
import { kindFitsPath, sniffImage } from "./image-types";

/** The largest image a document holds: base64 is 4/3 of the bytes */
export const MAX_IMAGE_BYTES = Math.floor((MAX_SAVED_DOC_BYTES * 3) / 4);
/** The longest side of a photo on a page */
export const MAX_PIXELS = 2000;
/** A photo over this is made smaller, also when its sides are short enough */
const WANT_BYTES = 500 * 1024;
/** All photos of one upload together (Claude waits 60 s for saveFile) */
const ALL_PHOTOS_MS = 40_000;
const ONE_PHOTO_MS = 20_000;
const AT_ONCE = 4;
/** The second try: what the first made is still too large for the app */
const TRIES = [
  { pixels: MAX_PIXELS, quality: 80 },
  { pixels: 1400, quality: 70 }
];

const APP_PHOTO = /^apps\/[^/]+\/.*[^/]\.(jpe?g|png|webp|avif|hei[cf])$/i;
const HEIC_EXT = /\.hei[cf]$/i;
/** A path whose photo is made ready for a page (an .avif: only looked at) */
export const isAppPhoto = (title: string) => APP_PHOTO.test(title);
/** ... and is made smaller when it has to be */
export const isShrunk = (title: string) => isAppPhoto(title) && !/\.avif$/i.test(title);
/** Where a photo lands: a .heic as .jpg */
export const photoPath = (path: string) => path.replace(HEIC_EXT, ".jpg");

type Kind = "jpeg" | "png" | "webp";
export interface Photo {
  /** The file without the details, and without its orientation */
  bare: Uint8Array;
  /** EXIF's: 1 to 8 */
  orientation: number;
  width: number;
  height: number;
  animated: boolean;
  /** There were details to take out */
  details: boolean;
}

// ---------- Reading the three formats ----------

const ascii = (b: Uint8Array, from: number, to: number) => (to <= b.length ? String.fromCharCode(...b.subarray(from, to)) : "");
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

/** The orientation in an EXIF block (TIFF: "II*" or "MM*"), else 1 */
function orientationOf(tiff: Uint8Array): number {
  const order = ascii(tiff, 0, 2);
  if (tiff.length < 14 || (order !== "II" && order !== "MM")) return 1;
  const v = view(tiff), little = order === "II";
  const ifd = v.getUint32(4, little);
  if (ifd + 2 > tiff.length) return 1;
  for (let i = 0, n = v.getUint16(ifd, little); i < n; i++) {
    const at = ifd + 2 + i * 12;
    if (at + 12 > tiff.length) break;
    if (v.getUint16(at, little) !== 0x0112) continue;
    const o = v.getUint16(at + 8, little);
    return o >= 1 && o <= 8 ? o : 1;
  }
  return 1;
}
/** An EXIF block with the orientation and nothing else */
const orientationOnly = (o: number) => new Uint8Array([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);

function readJpeg(b: Uint8Array): Photo | null {
  const parts = [b.subarray(0, 2)];
  let at = 2, orientation = 1, width = 0, height = 0, details = false, scans = 0;
  while (at < b.length) {
    if (b[at] !== 0xff) return null;
    while (b[at + 1] === 0xff) at++;
    const m = b[at + 1];
    // The end: what follows it (a second picture, with its own details) goes
    if (m === 0xd9) {
      if (at + 2 < b.length) details = true;
      parts.push(b.subarray(at, at + 2));
      break;
    }
    if (m === undefined || m === 0 || at + 4 > b.length) return null;
    const end = at + 2 + ((b[at + 2] << 8) | b[at + 3]);
    if (end > b.length || end < at + 4) return null;
    const isSize = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (isSize && at + 9 <= b.length) (height = (b[at + 5] << 8) | b[at + 6]), (width = (b[at + 7] << 8) | b[at + 8]);
    const app = m >= 0xe0 && m <= 0xef;
    // Kept: JFIF, the colour profile, Adobe's colour transform
    const keep = app ? (m === 0xe0 && ascii(b, at + 4, at + 8) === "JFIF") || (m === 0xe2 && ascii(b, at + 4, at + 15) === "ICC_PROFILE") || (m === 0xee && ascii(b, at + 4, at + 9) === "Adobe") : m !== 0xfe;
    if (m === 0xe1 && ascii(b, at + 4, at + 8) === "Exif") orientation = orientationOf(b.subarray(at + 10, end));
    if (keep) parts.push(b.subarray(at, end));
    else details = true;
    at = end;
    if (m === 0xda) {
      // The picture's data, up to the next marker
      scans++;
      while (at < b.length && !(b[at] === 0xff && b[at + 1] !== 0 && !(b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7) && b[at + 1] !== undefined)) at++;
      parts.push(b.subarray(end, at));
    }
  }
  return scans && width && height ? { bare: join(parts), orientation, width, height, animated: false, details } : null;
}

/** What draws a PNG: its critical chunks (a capital first) and these */
const PNG_KEPT = ["tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI", "bKGD", "pHYs", "sBIT", "acTL", "fcTL", "fdAT"];
function readPng(b: Uint8Array): Photo | null {
  const v = view(b), parts = [b.subarray(0, 8)];
  let at = 8, orientation = 1, width = 0, height = 0, animated = false, details = false, ended = false;
  while (at + 12 <= b.length && !ended) {
    const size = v.getUint32(at), type = ascii(b, at + 4, at + 8), end = at + 12 + size;
    if (end > b.length) return null;
    if (type === "IHDR" && size >= 8) (width = v.getUint32(at + 8)), (height = v.getUint32(at + 12));
    if (type === "acTL") animated = true;
    if (type === "eXIf") orientation = orientationOf(b.subarray(at + 8, end - 4));
    if (/^[A-Z]/.test(type) || PNG_KEPT.includes(type)) parts.push(b.subarray(at, end));
    else details = true;
    at = end;
    ended = type === "IEND";
  }
  if (at < b.length) details = true;
  return ended && width && height ? { bare: join(parts), orientation, width, height, animated, details } : null;
}

const WEBP_KEPT = ["VP8X", "VP8 ", "VP8L", "ALPH", "ICCP", "ANIM", "ANMF"];
function readWebp(b: Uint8Array): Photo | null {
  const v = view(b), parts: Uint8Array[] = [];
  let at = 12, orientation = 1, width = 0, height = 0, animated = false, details = false;
  const stop = Math.min(b.length, 8 + v.getUint32(4, true));
  const u24 = (i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  while (at + 8 <= stop) {
    const type = ascii(b, at, at + 4), size = v.getUint32(at + 4, true), data = at + 8, end = data + size + (size & 1);
    if (data + size > b.length) return null;
    if (type === "VP8X" && size >= 10) (width = u24(data + 4) + 1), (height = u24(data + 7) + 1), (animated = (b[data] & 2) !== 0);
    if (type === "VP8 " && !width && size >= 10) (width = v.getUint16(data + 6, true) & 0x3fff), (height = v.getUint16(data + 8, true) & 0x3fff);
    if (type === "VP8L" && !width && size >= 5) {
      const bits = v.getUint32(data + 1, true);
      (width = (bits & 0x3fff) + 1), (height = ((bits >>> 14) & 0x3fff) + 1);
    }
    // (some writers put JPEG's "Exif\0\0" in front)
    if (type === "EXIF") orientation = orientationOf(b.subarray(ascii(b, data, data + 4) === "Exif" ? data + 6 : data, data + size));
    if (WEBP_KEPT.includes(type)) {
      const part = b.slice(at, Math.min(end, b.length));
      // VP8X says which chunks there are: no EXIF, no XMP
      if (type === "VP8X") part[8] &= ~0x0c;
      parts.push(part);
    } else details = true;
    at = end;
  }
  if (stop < b.length) details = true;
  return width && height && parts.length ? { bare: webpOf(parts), orientation, width, height, animated, details } : null;
}
function webpOf(chunks: Uint8Array[]): Uint8Array {
  const out = join([new Uint8Array(12), ...chunks]);
  out.set(new TextEncoder().encode("RIFF"), 0);
  view(out).setUint32(4, out.length - 8, true);
  out.set(new TextEncoder().encode("WEBP"), 8);
  return out;
}

/** A photo without its details; null: not read to its end (damaged) */
export function readPhoto(b: Uint8Array, kind: Kind): Photo | null {
  return kind === "jpeg" ? readJpeg(b) : kind === "png" ? readPng(b) : readWebp(b);
}

function crc32(b: Uint8Array): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
/** The way up put back, for a photo that keeps its size: that tag alone */
export function withOrientation(p: Photo, kind: Kind): Uint8Array {
  if (p.orientation === 1) return p.bare;
  const tiff = orientationOnly(p.orientation), enc = new TextEncoder();
  if (kind === "jpeg") return join([p.bare.subarray(0, 2), new Uint8Array([0xff, 0xe1, 0, tiff.length + 8]), enc.encode("Exif\0\0"), tiff, p.bare.subarray(2)]);
  if (kind === "png") {
    const body = join([enc.encode("eXIf"), tiff]), chunk = new Uint8Array(body.length + 8);
    view(chunk).setUint32(0, tiff.length);
    chunk.set(body, 4);
    view(chunk).setUint32(body.length + 4, crc32(body));
    // After IHDR (8 + 25 bytes)
    return join([p.bare.subarray(0, 33), chunk, p.bare.subarray(33)]);
  }
  // EXIF goes only in a WebP with a VP8X header: one that had it has that
  if (ascii(p.bare, 12, 16) !== "VP8X") return p.bare;
  const head = new Uint8Array(8);
  head.set(enc.encode("EXIF"));
  view(head).setUint32(4, tiff.length, true);
  const out = webpOf([p.bare.subarray(12), head, tiff]);
  out[20] |= 8;
  return out;
}

const isHeic = (b: Uint8Array) => ascii(b, 4, 8) === "ftyp" && ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].includes(ascii(b, 8, 12)) && !/avif|avis/.test(ascii(b, 12, Math.min(b.length, 40)));
/** Whether a file we can't take apart seems to have such details */
const mayHaveDetails = (b: Uint8Array) => /Exif\0|eXIf|EXIF|ns\.adobe\.com|Photoshop 3|tEXt|iTXt|zTXt|GPS/.test(new TextDecoder("latin1").decode(b));

// ---------- Making one ready ----------

export interface PhotoDeps {
  images?: ImagesBinding;
  db: D1Database;
  companyId: string;
  paid: boolean;
}
/** note: what was done to it, for the answer */
export type ReadyPhoto = { path: string; bytes: Uint8Array; note: string | null } | { path: string; reason: string };

/** EXIF's orientations as the binding's: flip first, then turn clockwise */
const TURNS: Record<number, ImageTransform> = {
  2: { flip: "h" },
  3: { rotate: 180 },
  4: { flip: "v" },
  5: { flip: "h", rotate: 270 },
  6: { rotate: 90 },
  7: { flip: "h", rotate: 90 },
  8: { rotate: 270 }
};

async function smaller(d: PhotoDeps, input: Uint8Array, kind: Kind, orientation: number, t: (typeof TRIES)[number], first: boolean, until: number): Promise<Photo | { failed: string }> {
  const ms = Math.min(ONE_PHOTO_MS, until - Date.now());
  if (!d.images || ms <= 0) return { failed: "images can't be made smaller right now" };
  const limit = IMAGE_TRANSFORM_DAILY[d.paid ? "paid" : "free"];
  if (!(await reserveDailyLimit(d.db, `image_transform:${d.companyId}`, limit))) return { failed: `this company's ${limit} image transforms of today (UTC) are used` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      const out = await d.images!.input(new Response(input as BufferSource).body!)
        .transform({ ...TURNS[orientation], width: t.pixels, height: t.pixels, fit: "scale-down" })
        // A PNG with a quality may lose colours (a palette): only if it must
        .output({ format: `image/${kind}`, ...(kind === "png" && first ? {} : { quality: t.quality }) });
      return new Uint8Array(await out.response().arrayBuffer());
    })();
    work.catch(() => {});
    const bytes = await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("timeout")), ms)))]);
    const made = sniffImage(bytes) === kind ? readPhoto(bytes, kind) : null;
    if (!made) throw new Error("not the image asked for");
    await recordImageTransformUsage(d.db, d.companyId, "upload");
    return made;
  } catch (e) {
    console.error(JSON.stringify({ photo_not_made_smaller: String((e as Error)?.message || e).slice(0, 200), company: d.companyId }));
    return { failed: "the image service couldn't read it, or didn't answer" };
  } finally {
    clearTimeout(timer);
  }
}

const GONE = "location and other camera details removed";
/** One photo for an app's folder (isAppPhoto). Bytes that aren't what the
 *  name says come back as they are: planEntry refuses them. */
export async function readyPhoto(d: PhotoDeps, from: string, bytes: Uint8Array, until = Date.now() + ONE_PHOTO_MS): Promise<ReadyPhoto> {
  const path = photoPath(from);
  const no = (reason: string): ReadyPhoto => ({ path: from, reason });
  const sniffed = sniffImage(bytes);
  if (sniffed === "avif") {
    const problem = avifProblem(bytes);
    return problem ? no(problem) : { path, bytes, note: null };
  }
  const heic = isHeic(bytes);
  if (!(heic && /\.jpe?g$/i.test(path)) && !kindFitsPath(path, sniffed)) return HEIC_EXT.test(from) ? no("not a valid .heic photo") : { path, bytes, note: null };
  if (bytes.byteLength > MAX_IMAGE_INPUT_BYTES) return no(`a photo for an app can be at most ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB`);
  const kind = heic ? "jpeg" : (sniffed as Kind);
  const photo = heic ? null : readPhoto(bytes, kind);
  if (!photo && !heic) {
    if (mayHaveDetails(bytes)) return no("the file is damaged, so its location and camera details can't be taken out: save it again as a .jpg");
    return { path, bytes, note: null };
  }
  const renamed = path === from ? [] : ["saved as .jpg (browsers don't show .heic)"];
  const own = photo && withOrientation(photo, kind);
  const keep = (why?: string): ReadyPhoto => ({ path, bytes: own!, note: [...renamed, ...(photo!.details ? [GONE] : []), ...(why ? [`kept at its own size: ${why}`] : [])].join("; ") || null });
  const fits = !!own && own.byteLength <= MAX_IMAGE_BYTES;
  // (an animation stays as it is: too large, planEntry says so)
  if (photo && (photo.animated || (Math.max(photo.width, photo.height) <= MAX_PIXELS && own!.byteLength <= WANT_BYTES))) return keep();
  let made: Photo | null = null;
  for (const [i, t] of TRIES.entries()) {
    const out = await smaller(d, photo?.bare ?? bytes, kind, photo?.orientation ?? 1, t, !i, until);
    if ("failed" in out) return fits ? keep(out.failed) : no(`${heic ? "a .heic photo has to become a .jpg" : "too large for an app, so it has to be made smaller"}, but ${out.failed}. It wasn't saved: try again later, or send it as a smaller .jpg`);
    made = out;
    if (withOrientation(out, kind).byteLength <= MAX_IMAGE_BYTES) break;
  }
  const result = withOrientation(made!, kind);
  // Not a pixel less, and no smaller: the photo as it was
  if (fits && Math.max(photo!.width, photo!.height) <= MAX_PIXELS && result.byteLength >= own!.byteLength) return keep();
  const note = [...renamed, `made smaller (${made!.width} x ${made!.height} pixels)`, ...(heic || photo!.details ? [GONE] : [])].join("; ");
  return { path, bytes: result, note };
}

/** The binding doesn't read AVIF on our plan, so one with such details isn't
 *  for an app's folder. They are named in its header, before the picture. */
function avifProblem(bytes: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 65536));
  const at = head.indexOf("mdat");
  return /Exif|application\/rdf\+xml/.test(at < 0 ? head : head.slice(0, at)) ? "this .avif has camera details in it, maybe where it was taken, and an app's files are public: save it as a .jpg or .webp" : null;
}

/** The photos of one upload, a few at a time */
export async function readyPhotos<T extends { path: string; bytes: Uint8Array }>(d: PhotoDeps, photos: T[], done: (p: T, r: ReadyPhoto) => void): Promise<void> {
  const until = Date.now() + ALL_PHOTOS_MS, queue = [...photos];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let p = queue.shift(); p; p = queue.shift()) done(p, await readyPhoto(d, p.path, p.bytes, until));
    })
  );
}
