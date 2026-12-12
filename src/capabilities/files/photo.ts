// Photos sent from a chat on their way into an app's folder (saveFile:
// mcp-file-transfer.ts; nothing else comes here: uploadLink, the drop zone,
// commits and imports store what they get). An app's files are public, and a
// phone's photo is larger than a page needs, says where it was taken, and may
// be a .heic no browser shows. For .jpg (.jfif), .png, .webp and .heic:
//  - what says where, when and with what it was taken (EXIF, XMP, IPTC,
//    comments, a second picture behind the first) is taken out here, from
//    the file itself, so it is gone whatever happens next. Only what draws
//    the picture stays, with its way up
//  - a file too large for an app (MAX_IMAGE_BYTES), and a JPEG of more than
//    MAX_PIXELS in all, is made smaller by the Cloudflare Images binding
//    (IMAGES), CHAT_PHOTOS_PER_DAY a company. It gets the picture without
//    those details, and the turn it needs as an instruction; what comes back
//    is cleaned again (the binding keeps some of them and has no setting)
//  - a .heic or .jfif becomes a .jpg
// The binding down, or the day's photos used: one small enough to be the
// app's file is kept at its own size, without the details; any other isn't
// saved, with the reason. An animation keeps its size. Every other file of a
// chat (a GIF or AVIF, a video, a photo outside an app) is left as it is, and
// the answer says so when it has such details, or when we can't tell
// (detailsNote): they never stay without a word.
import { CHAT_PHOTOS_PER_DAY, reserveDailyLimit } from "../../platform/caps";
import { MAX_IMAGE_BYTES } from "../../platform/doc-store";
import { recordImageTransformUsage } from "../../platform/metrics";
import { dailyLimit } from "../../platform/paid-limits";
import { MAX_IMAGE_INPUT_BYTES } from "./image-transform";
import { kindFitsPath, sniffImage } from "./image-types";

/** A photo on a page, all its pixels (2309 x 1732 of a phone's 4:3). Not
 *  the longest side: a tall menu or a wide strip stays readable */
export const MAX_PIXELS = 4_000_000;
/** All photos of one upload together (Claude waits 60 s for saveFile) */
const ALL_PHOTOS_MS = 40_000;
const ONE_PHOTO_MS = 20_000;
const AT_ONCE = 4;
/** The second try: what the first made is still too large for the app */
const TRIES = [
  { pixels: MAX_PIXELS, quality: 80 },
  { pixels: MAX_PIXELS / 2, quality: 70 }
];

const APP_PHOTO = /^apps\/[^/]+\/.*[^/]\.(jpe?g|png|webp|avif|hei[cf]|jfif)$/i;
const HEIC_EXT = /\.hei[cf]$/i;
/** A path whose photo is made ready for a page (an .avif: only looked at) */
export const isAppPhoto = (title: string) => APP_PHOTO.test(title);
/** ... and is made smaller when it has to be */
export const isShrunk = (title: string) => isAppPhoto(title) && !/\.avif$/i.test(title);
/** Where a photo lands: a .heic or .jfif as .jpg */
export const photoPath = (path: string) => path.replace(/\.(hei[cf]|jfif)$/i, ".jpg");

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
  /** All of the picture's data is in `bare`: false when some was left out,
   *  so this reader and the file disagree and `bare` isn't to be used */
  whole: boolean;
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
  let at = 2, orientation = 1, width = 0, height = 0, details = false, scans = 0, whole = true;
  while (at < b.length) {
    // Between two parts a decoder skips what it doesn't know: so do we
    const m = b[at] === 0xff ? b[at + 1] : 0;
    if (m === 0xff || m === 0 || m === 1 || (m >= 0xd0 && m <= 0xd7)) {
      // (FF: a fill byte. Anything else after the picture's data began may be more of it)
      if (m !== 0xff) scans ? (whole = false) : (details = true);
      at += m === 0xff || b[at] !== 0xff ? 1 : 2;
      continue;
    }
    // The end: what follows it (a second picture, with its own details) goes
    if (m === 0xd9) {
      if (at + 2 < b.length) details = true;
      parts.push(b.subarray(at, at + 2));
      break;
    }
    if (m === undefined || at + 4 > b.length) return scans ? { bare: join(parts), orientation, width, height, animated: false, details, whole } : null;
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
      // The picture's data, up to the next marker. An FF in it (FF 00) and a
      // restart (FF D0 to D7) aren't one, with any number of fill bytes (FF) before
      scans++;
      while (at < b.length) {
        if (b[at] !== 0xff) {
          at++;
          continue;
        }
        let next = at + 1;
        while (b[next] === 0xff) next++;
        if (next < b.length && b[next] !== 0 && !(b[next] >= 0xd0 && b[next] <= 0xd7)) break;
        at = Math.min(next + 1, b.length);
      }
      parts.push(b.subarray(end, at));
    }
  }
  return scans && width && height ? { bare: join(parts), orientation, width, height, animated: false, details, whole } : null;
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
  return ended && width && height ? { bare: join(parts), orientation, width, height, animated, details, whole: true } : null;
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
  return width && height && parts.length ? { bare: webpOf(parts), orientation, width, height, animated, details, whole: true } : null;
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
const mayHaveDetails = (b: Uint8Array) => seen(b, /Exif\0|eXIf|EXIF|ns\.adobe\.com|Photoshop 3|tEXt|iTXt|zTXt|GPS/);
/** Whether these words (32 bytes at most) are anywhere in the file */
function seen(b: Uint8Array, words: RegExp): boolean {
  for (let at = 0; at < b.length; at += 1 << 20) if (words.test(new TextDecoder("latin1").decode(b.subarray(at, at + (1 << 20) + 32)))) return true;
  return false;
}

// ---------- What is left as it is ----------

/** Whether a GIF is its pictures alone: no comment, no XMP, nothing behind */
function plainGif(b: Uint8Array): boolean {
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let at = 13 + table(b[10]);
  while (at < b.length) {
    const type = b[at];
    if (type === 0x3b) return at + 1 === b.length;
    if (type === 0x2c) at += 11 + table(b[at + 9]);
    // Extensions: a picture's timing, how often it loops, its colours
    else if (type === 0x21 && (b[at + 1] === 0xf9 || (b[at + 1] === 0xff && /^(NETSCAPE2\.0|ANIMEXTS1\.0|ICCRGBG1012)$/.test(ascii(b, at + 3, at + 14))))) at += 2;
    else return false;
    while (b[at]) at += b[at] + 1;
    at++;
  }
  return false;
}
const LEFT = "it may have camera details in it, such as where it was taken, and these weren't removed: tell the founder";
const PICTURE_OR_VIDEO = /\.(tiff?|dng|cr[23]|nef|arw|orf|rw2|raf|raw|jxl|jp2|jpe?g?|jfif|hei[cf]|avif|psd|mp4|m4v|mov|qt|3gpp?|3g2|avi|mkv|webm|mts|m2ts|insv|360)$/i;
/** For a file of a chat that is saved as it is: a note when it has such
 *  details, or is a picture or video we can't tell it of; else null */
export function detailsNote(path: string, b: Uint8Array): string | null {
  const kind = sniffImage(b);
  if (kind === "jpeg" || kind === "png" || kind === "webp") {
    const p = readPhoto(b, kind);
    return p?.whole && !p.details ? null : LEFT;
  }
  if (kind === "gif") return plainGif(b) ? null : LEFT;
  // Their parts are named, before the picture or after it
  if (kind === "avif" || isHeic(b)) return seen(b, /Exif|rdf\+xml|xmpmeta|uuid|udta/) ? LEFT : null;
  if (kind === "ico") return mayHaveDetails(b) ? LEFT : null;
  // (ftyp: MP4, MOV, M4A; the last two are TIFF's, also a raw photo's)
  if (PICTURE_OR_VIDEO.test(path) || ascii(b, 4, 8) === "ftyp" || ["II*\0", "MM\0*"].includes(ascii(b, 0, 4))) return LEFT;
  if (/\.svg$/i.test(path)) return seen(b, /data:image\/|xmpmeta|exif:/i) ? LEFT : null;
  // A PDF, an office file, ...: a photo in it whose details can be seen
  return seen(b, /Exif\0\0|exif:GPS/) ? LEFT : null;
}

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

/** The longest side that leaves a picture of this size at most `pixels`
 *  (whichever way up); of unknown size: as if it were a phone's */
function longest(size: { width: number; height: number } | null, pixels: number): number {
  const { width: w, height: h } = size ?? { width: 4000, height: 3000 };
  return Math.max(1, Math.floor(Math.max(w, h) * Math.min(1, Math.sqrt(pixels / (w * h)))));
}
/** A .heic's size, as its header says it ("ispe": of the whole picture, and
 *  of the tiles it is made of) */
function heicSize(b: Uint8Array): { width: number; height: number } | null {
  let best: { width: number; height: number } | null = null;
  const v = view(b);
  for (let i = 0, end = Math.min(b.length, 65536) - 16; i < end; i++) {
    if (b[i] !== 0x69 || ascii(b, i, i + 4) !== "ispe") continue;
    const width = v.getUint32(i + 8), height = v.getUint32(i + 12);
    if (width && height && width * height > (best ? best.width * best.height : 0)) best = { width, height };
  }
  return best;
}

async function smaller(d: PhotoDeps, input: Uint8Array, kind: Kind, orientation: number, side: number, quality: number, until: number): Promise<Photo | { failed: string }> {
  const ms = Math.min(ONE_PHOTO_MS, until - Date.now());
  if (!d.images || ms <= 0) return { failed: "images can't be made smaller right now" };
  const limit = dailyLimit(CHAT_PHOTOS_PER_DAY, d.paid);
  if (!(await reserveDailyLimit(d.db, `chat_photo:${d.companyId}`, limit))) return { failed: `this company's ${limit} photos of today (UTC) are used` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      const out = await d.images!.input(new Response(input as BufferSource).body!)
        .transform({ ...TURNS[orientation], width: side, height: side, fit: "scale-down" })
        .output({ format: `image/${kind}`, quality });
      return new Uint8Array(await out.response().arrayBuffer());
    })();
    work.catch(() => {});
    const bytes = await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("timeout")), ms)))]);
    const made = sniffImage(bytes) === kind ? readPhoto(bytes, kind) : null;
    if (!made?.whole) throw new Error("not the image asked for");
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
  // (the binding doesn't read AVIF on our plan, and we don't take it apart)
  if (sniffed === "avif") return { path, bytes, note: detailsNote(path, bytes) };
  const heic = isHeic(bytes);
  if (!(heic && /\.jpe?g$/i.test(path)) && !kindFitsPath(path, sniffed)) return HEIC_EXT.test(from) ? no("not a valid .heic photo") : { path, bytes, note: null };
  if (bytes.byteLength > MAX_IMAGE_INPUT_BYTES) return no(`a photo for an app can be at most ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB`);
  const kind = heic ? "jpeg" : (sniffed as Kind);
  const read = heic ? null : readPhoto(bytes, kind);
  const photo = read?.whole ? read : null;
  const renamed = path === from ? [] : [HEIC_EXT.test(from) ? "saved as .jpg (browsers don't show .heic)" : "saved as .jpg"];
  // Not read to its end with nothing to take out seen, or read differently
  // than it was written: as it is, rather than a ruined picture
  if (!photo && !heic && (read ? bytes.byteLength <= MAX_IMAGE_BYTES : !mayHaveDetails(bytes))) return { path, bytes, note: [...renamed, LEFT].join("; ") };
  const own = photo && withOrientation(photo, kind);
  const keep = (why?: string): ReadyPhoto => ({ path, bytes: own!, note: [...renamed, ...(photo!.details ? [GONE] : []), ...(why ? [`kept at its own size: ${why}`] : [])].join("; ") || null });
  const fits = !!own && own.byteLength <= MAX_IMAGE_BYTES;
  // (an animation stays as it is: too large, planEntry says so)
  // Made smaller when it has to be; a JPEG, a photo, also when it has more
  // pixels than a page needs. A PNG or WebP may be a menu or a sprite sheet
  if (photo && (photo.animated || (fits && (kind !== "jpeg" || photo.width * photo.height <= MAX_PIXELS)))) return keep();
  const size = photo ?? (heic ? heicSize(bytes) : null);
  const must = heic ? "a .heic photo has to become a .jpg" : photo ? "too large for an app, so it has to be made smaller" : "the file is damaged, and its location and camera details have to go";
  let made: Photo | null = null;
  for (const t of TRIES) {
    const out = await smaller(d, photo?.bare ?? bytes, kind, photo?.orientation ?? 1, longest(size, t.pixels), t.quality, until);
    if ("failed" in out) return fits ? keep(out.failed) : no(`${must}, but ${out.failed}. It wasn't saved: try again later, or send it as a smaller .jpg`);
    made = out;
    if (withOrientation(out, kind).byteLength <= MAX_IMAGE_BYTES) break;
  }
  const result = withOrientation(made!, kind);
  const note = [...renamed, `made ready for the web (${made!.width} x ${made!.height} pixels)`, ...(!photo || photo.details ? [GONE] : [])].join("; ");
  return { path, bytes: result, note };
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
