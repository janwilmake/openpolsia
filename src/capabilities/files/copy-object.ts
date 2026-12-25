// How a stored file gets to another key: into and out of the trash, renamed,
// copied, to another company. One way for all of them (copyObject), because
// a large body must never come through the company's object (its memory).
// Behind late(): serving an app needs none of it.

import { FilesError, MB, ScopedFiles, exactly, guessContentType, maxFileBytes, newVer, tooLargeError, trashFileKey, type FileInfo, type FilesBindings, type TrashedFile } from "./files";
import { fileIndex, type FileIndex } from "./file-index";
import { isRegionFiles } from "../../platform/region-files";
import { R2CopyRefused, r2CopyObject, r2S3Ready } from "../../platform/r2-presign";

/** Objects up to this stream through here when they are copied; larger ones
 *  never do (a body of 1 GB took the company's object over its memory) */
export const COPY_STREAM_BYTES = 25 * MB;
/** A part of a copy between two regions' buckets: held in memory, one at a
 *  time (R2: 5 MB or more, all the same size, at most 10,000) */
export const COPY_PART_BYTES = 16 * MB;
/** On an object copied in parts, whose etag isn't its source's: that etag */
const COPY_OF = "copyof";

/** The same bytes: `copy` is what a copy of `o` makes */
export const isCopyOf = (copy: R2Object, o: R2Object): boolean => copy.size === o.size && !!o.etag && (copy.etag === o.etag || copy.customMetadata?.[COPY_OF] === o.etag);

/** What a copy came to: null, nothing at `from`; "changed", `from` was
 *  written meanwhile (nothing copied); "taken", something is at `to` */
export type Copied = { from: R2Object; stored: R2Object } | null | "changed" | "taken";

/** The one way an object of ours gets to another key, for every size: bytes,
 *  type and metadata, exactly the version that was there when it began. Up
 *  to COPY_STREAM_BYTES it streams through here; a larger one R2 copies
 *  itself (r2-presign.ts r2CopyObject); from one region's bucket to the other's,
 *  which R2 can't, in parts. Nothing half copied is ever at `to`, and the
 *  answer is only that it is there once R2 says so and its size is right.
 *  Safe to repeat: a large copy an earlier try left whole at `to` is taken
 *  as it is (onlyIfAbsent: only with resume, for when `to` can be nothing
 *  but that try's or the same file). etag: only that version of `from`. */
export async function copyObject(bucket: R2Bucket, from: string, to: string, opts: { onlyIfAbsent?: boolean; resume?: boolean; etag?: string } = {}): Promise<Copied> {
  const absent = !!opts.onlyIfAbsent;
  const o = await bucket.head(from);
  if (!o) return null;
  if (opts.etag && o.etag !== opts.etag) return "changed";
  let there: R2Object | null = null;
  if (o.size > COPY_STREAM_BYTES || opts.resume) {
    there = await bucket.head(to);
    if (there && (!absent || opts.resume) && isCopyOf(there, o)) return { from: o, stored: there };
    if (there && absent) return "taken";
  }
  if (o.size <= COPY_STREAM_BYTES) return streamCopy(bucket, o, to, absent);
  const done = await serverCopy(bucket, o, to, absent);
  if (done === "refused") {
    const now = await bucket.head(from);
    if (!now) return null;
    if (now.etag !== o.etag) return "changed";
    if (absent && (await bucket.head(to))) return "taken";
    throw new FilesError(500, "The file couldn't be copied. Try again.");
  }
  if (done === "can't") {
    const parts = await copyInParts(bucket, o, to, absent);
    if (parts) return parts;
  }
  const stored = await bucket.head(to);
  if (!stored || stored.size !== o.size) throw new FilesError(500, "The file couldn't be copied: the copy isn't there. Try again.");
  return { from: o, stored };
}

/** R2's own copy, as long as `from` is still that version. "refused": it
 *  isn't or is gone, or (absent) something is at `to`; "can't": different
 *  regions' buckets, or no S3 keys here (tests). Throws when R2 fails or
 *  doesn't answer in time */
async function serverCopy(bucket: R2Bucket, o: R2Object, to: string, absent: boolean): Promise<"copied" | "refused" | "can't"> {
  const at = isRegionFiles(bucket) ? await bucket.sameBucket(o.key, to) : null;
  if (!at || !r2S3Ready(at.env)) return "can't";
  try {
    await r2CopyObject(at.env, at.region, o.key, to, undefined, undefined, { etag: o.etag, absent });
    return "copied";
  } catch (e) {
    if (e instanceof R2CopyRefused && (e.status === 412 || e.status === 404)) return "refused";
    throw e;
  }
}

/** A file copied to another company's key (a move between companies): what
 *  is there now, null when it is gone here. One written during the copy is
 *  copied again */
export async function copyForMove(bucket: R2Bucket, from: string, to: string): Promise<R2Object | null> {
  for (let n = 0; n < 3; n++) {
    const c = await copyObject(bucket, from, to);
    if (!c) return null;
    if (typeof c === "object") return c.stored;
  }
  throw new FilesError(409, "A file kept changing while it was copied. Try again.");
}

async function streamCopy(bucket: R2Bucket, was: R2Object, to: string, absent: boolean): Promise<Copied> {
  const put = async (onlyIf?: Headers): Promise<Copied> => {
    const o = await bucket.get(was.key);
    if (!o) return null;
    if (o.etag !== was.etag) {
      o.body.cancel().catch(() => {});
      return "changed";
    }
    const httpMetadata = { ...o.httpMetadata, contentType: o.httpMetadata?.contentType || guessContentType(was.key) };
    const stored = await bucket.put(to, exactly(o.body, o.size), { httpMetadata, ...(o.customMetadata ? { customMetadata: o.customMetadata } : {}), ...(onlyIf ? { onlyIf } : {}) });
    return stored ? { from: o, stored } : "taken";
  };
  if (!absent) return put();
  // Never over a file written meanwhile: a conditional put (If-None-Match:
  // *) returns null when the key exists. Should R2 refuse the condition,
  // the put goes ahead without it (the check before it still holds)
  try {
    return await put(new Headers({ "If-None-Match": "*" }));
  } catch (e) {
    if (e instanceof FilesError) throw e;
    return put();
  }
}

/** Null: done. The object is at `to` only once every part is there */
async function copyInParts(bucket: R2Bucket, o: R2Object, to: string, absent: boolean): Promise<"changed" | "taken" | null> {
  const part = async (offset: number) => {
    const got = await bucket.get(o.key, { range: { offset, length: Math.min(COPY_PART_BYTES, o.size - offset) }, onlyIf: { etagMatches: o.etag } });
    return got && "body" in got ? await new Response((got as R2ObjectBody).body).arrayBuffer() : null;
  };
  const httpMetadata = { ...o.httpMetadata, contentType: o.httpMetadata?.contentType || guessContentType(o.key) };
  const upload = await bucket.createMultipartUpload(to, { httpMetadata, customMetadata: { ...o.customMetadata, [COPY_OF]: o.etag } });
  let done = false;
  try {
    const parts: R2UploadedPart[] = [];
    for (let at = 0; at < o.size; at += COPY_PART_BYTES) {
      const bytes = await part(at);
      if (!bytes) return "changed";
      parts.push(await upload.uploadPart(parts.length + 1, bytes));
    }
    if (absent && (await bucket.head(to))) return "taken";
    await upload.complete(parts);
    done = true;
    return null;
  } finally {
    if (!done) await upload.abort().catch(() => {});
  }
}

/** Move an object to another key of the same company: copied (copyObject),
 *  the usage row with it (same size, so the quota doesn't change), then the
 *  old key deleted, only when it still holds the version that was copied:
 *  one written there meanwhile stays, with its row ("changed"). Null when
 *  there is nothing at `from` (any more: another call took it). */
export async function moveObject(env: FilesBindings, from: string, to: string, opts: { onlyIfAbsent?: boolean; resume?: boolean; index?: FileIndex } = {}): Promise<R2Object | null | "taken" | "changed"> {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  const bucket = env.FILES;
  const index = opts.index ?? fileIndex(env, from.slice(0, from.indexOf("/")));
  const c = await copyObject(bucket, from, to, opts);
  if (!c || typeof c === "string") return c;
  const now = await bucket.head(from);
  if (!now || now.etag !== c.from.etag) {
    // Our copy goes, unless it is counted: then the same move, made by
    // another call at the same time, has it
    if (!(await index.rows([to])).length) await bucket.delete(to);
    return now ? "changed" : null;
  }
  try {
    // What `to` counted goes only when there is a row to take its place
    await index.rename(from, to);
  } catch (e) {
    // The cron's reconcile corrects the row
    console.error("files: usage row not moved", String(e).slice(0, 200));
  }
  await bucket.delete(from);
  return c.stored;
}

/** The files of one scope, with what moves or copies them */
export class MovableFiles extends ScopedFiles {
  /** A copy of the file under a trash key, the file itself left where it
   *  is (a large upload then copies its new file over it: the path is never
   *  empty); nothing counted yet: keepTrashCopy, once the new one is there.
   *  Null when there is no such file. */
  async copyToTrash(path: string, id: string): Promise<TrashedFile | null> {
    const key = this.key(path);
    const to = trashFileKey(this.o.companyId, id);
    await this.op("write");
    const c = await copyObject(this.o.bucket, key, to);
    if (!c) return null;
    if (typeof c === "string") throw new FilesError(409, CHANGED_MEANWHILE);
    return this.trashed(id, key, to, c.from);
  }
  private trashed(id: string, key: string, to: string, o: R2Object): TrashedFile {
    return { id, scope: this.o.scope, path: key.slice(this.prefix.length), key: to, size: o.size, contentType: o.httpMetadata?.contentType || guessContentType(key) };
  }

  /** copyToTrash's copy counted: its row and its bytes, as a move to the
   *  trash keeps them (the path's row is the new file's, adopt) */
  async keepTrashCopy(f: TrashedFile): Promise<void> {
    await this.index.put([{ key: f.key, size: f.size, ver: newVer() }]);
    this.sized(f.size);
  }

  /** Move a file to the trash (trashFileKey): the same bytes, type and
   *  usage row under the trash key. Null when there is no such file. Its
   *  trash id is this version's own (path, etag, when it was written): a
   *  try cut off after a long copy is gone on with by the next one, and
   *  leaves nothing nobody counts. */
  async trash(path: string): Promise<TrashedFile | null> {
    const key = this.key(path);
    await this.op("write");
    const o = await this.o.bucket.head(key);
    if (!o) return null;
    const id = await versionId(key, o);
    const to = trashFileKey(this.o.companyId, id);
    const moved = await moveObject({ FILES: this.o.bucket, DB: this.o.db, COMPANY_DO: this.o.companies }, key, to, { index: this.index });
    if (moved === "changed") throw new FilesError(409, CHANGED_MEANWHILE);
    return moved && moved !== "taken" ? this.trashed(id, key, to, moved) : null;
  }

  /** Copy a file of the same company (another scope may be the source):
   *  on the server, so it works for files larger than bash can carry. */
  async copyFrom(source: MovableFiles, from: string, to: string): Promise<FileInfo> {
    const key = source.key(from);
    await source.op("read");
    const saved = await this.copyKey(key, to);
    if (!saved) throw new FilesError(404, `No file ${from}.`);
    return saved;
  }
  /** The object at this key of the company copied to a path here, counted
   *  and limited as a put of it. Null: nothing is there */
  async copyKey(from: string, to: string): Promise<FileInfo | null> {
    const key = this.key(to);
    const gone = () => {
      if (this.o.appGone?.()) throw new FilesError(409, "The app was deleted, so the file wasn't stored.");
    };
    gone();
    const o = await this.o.bucket.head(from);
    if (!o) return null;
    const max = maxFileBytes(this.o.tier);
    if (o.size > max) throw tooLargeError(max);
    await this.op("write");
    return this.store(key, o.size, async () => {
      const c = await copyObject(this.o.bucket, from, key, { etag: o.etag });
      if (!c || typeof c === "string") throw new FilesError(409, CHANGED_MEANWHILE);
      try {
        gone();
      } catch (e) {
        await this.o.bucket.delete(key);
        throw e;
      }
      return c.stored;
    });
  }
}

const CHANGED_MEANWHILE = "The file changed meanwhile (an upload, another call). Try again.";
/** A trash id (a UUID) that is always the same for one stored version */
async function versionId(key: string, o: R2Object): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${key}\n${o.etag}\n${o.uploaded.getTime()}`)));
  const hex = [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
