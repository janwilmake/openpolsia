// How a stored file gets to another key: into and out of the trash, renamed,
// copied, to another company. One way for all of them (copyObject), because
// a large body must never come through the company's object (its memory).
// Behind late(): serving an app needs none of it.

import { FilesError, MB, ScopedFiles, exactly, guessContentType, maxFileBytes, newVer, tooLargeError, trashFileKey, type FileInfo, type FilesBindings, type TrashedFile } from "./files";
import { fileIndex, type FileIndex, type FileRow } from "./file-index";
import { FILE_BUSY, oneAtATime } from "../shell/queue";
import { isRegionFiles } from "../../platform/region-files";
import { r2CopyUpload, r2S3Ready, type CopyUpload } from "../../platform/r2-presign";

/** Objects up to this stream through here when they are copied; larger ones
 *  never do (a body of 1 GB took the company's object over its memory) */
export const COPY_STREAM_BYTES = 25 * MB;
/** A part of a copy that R2 makes itself, and how many at once (R2: 5 MB or
 *  more, all the same size, at most 10,000) */
export const COPY_PART_BYTES = 512 * MB;
const PARTS_AT_ONCE = 4;
/** A part of a copy between two regions' buckets: held in memory, one at a time */
export const COPY_HELD_BYTES = 16 * MB;
/** On every copy made here: the etag of what it is a copy of. A copy's own
 *  etag can be another one (a file stored in parts) */
const COPY_OF = "copyof";

/** Made by copyObject (a move), not written by an app (head or get: a list has no marks) */
export const isCopy = (o: R2Object): boolean => !!o.customMetadata?.[COPY_OF];
/** The same bytes: `copy` is what a copy of `o` makes */
export const isCopyOf = (copy: R2Object, o: R2Object): boolean => copy.size === o.size && !!o.etag && (copy.etag === o.etag || copy.customMetadata?.[COPY_OF] === o.etag);
/** A move's pass: what is there needs no copy of `o`.
 *  A copy the move put there does only as a copy of this version of `o`: the
 *  old app can write `o` while a copy is on its way, which is then newer
 *  than what it lacks. What has no copy's mark is somebody's own (an upload
 *  during the move, the new app): it stays when it is newer than `o`.
 *  After the switch (before: its time, ISO) everything but the move's
 *  copies from before it is the new company's and stays, also when a
 *  request still running in the old app wrote `o` later. */
export const thereForMove = (there: R2Object, o: R2Object, before?: string): boolean => {
  if (before && !(isCopy(there) && there.uploaded.getTime() < Date.parse(before))) return true;
  return there.uploaded.getTime() >= o.uploaded.getTime() && (isCopyOf(there, o) || !isCopy(there));
};
/** Not written since (also not with the same bytes) */
const sameVersion = (a: R2Object | null, b: R2Object): a is R2Object => !!a && a.etag === b.etag && a.size === b.size && a.uploaded.getTime() === b.uploaded.getTime();

/** What a copy came to (made: by this call, not an earlier try's): null,
 *  nothing at `from`; "changed", `from` was written meanwhile (nothing
 *  copied); "taken", something is at `to` */
export type Copied = { from: R2Object; stored: R2Object; made: boolean } | null | "changed" | "taken";

/** What failed, for whoever asked: ours as it is, R2's own words only in the log */
function failed(e: unknown, text: string): FilesError {
  if (e instanceof FilesError) return e;
  console.error("files: not copied or moved", String((e as Error)?.message || e).slice(0, 200));
  return new FilesError(500, text);
}

/** The one way an object of ours gets to another key, for every size: its
 *  bytes and type, exactly the version that was there when it began. Up to
 *  COPY_STREAM_BYTES it streams through here; a larger one goes in parts
 *  that R2 copies itself, or, from one region's bucket to the other's, that
 *  are held here one by one. Nothing half copied is ever at `to`, and the
 *  answer is only that it is there once it was seen there, whole.
 *  Safe to repeat: a copy an earlier try left at `to` is taken as it is
 *  (onlyIfAbsent: only with resume, for when `to` can be nothing but that
 *  try's or the same file; anything else there is never written over).
 *  only: that version of `from`, as it was seen. over: only over this
 *  version at `to`: written there since, it stays ("taken"). */
export async function copyObject(bucket: R2Bucket, from: string, to: string, opts: { onlyIfAbsent?: boolean; resume?: boolean; only?: R2Object; over?: R2Object } = {}): Promise<Copied> {
  try {
    const absent = !!opts.onlyIfAbsent;
    const o = await bucket.head(from);
    if (!o) return null;
    if (opts.only && !sameVersion(o, opts.only)) return "changed";
    if (o.size > COPY_STREAM_BYTES || opts.resume) {
      const there = await bucket.head(to);
      if (there && (!absent || opts.resume) && isCopyOf(there, o)) return { from: o, stored: there, made: false };
      // (a copy of this version that isn't whole is made again)
      if (there && (absent || (opts.resume && there.customMetadata?.[COPY_OF] !== o.etag))) return "taken";
    }
    if (o.size <= COPY_STREAM_BYTES) return await streamCopy(bucket, o, to, absent, opts.over);
    const not = await copyInParts(bucket, o, to, absent, opts.over);
    if (not !== "copied") return not;
    const stored = await bucket.head(to);
    if (!stored || !isCopyOf(stored, o)) throw new Error("the copy isn't there, or not whole");
    return { from: o, stored, made: true };
  } catch (e) {
    throw failed(e, "The file couldn't be copied right now. Try again.");
  }
}

/** A file copied to another company's key (a move between companies): what
 *  is there now, null when it is gone here. One written during the copy is
 *  copied again. over (after the switch, when the new copy writes too):
 *  what was seen at `to` (null: nothing); anything written there since
 *  stays (null) */
export async function copyForMove(bucket: R2Bucket, from: string, to: string, over?: R2Object | null): Promise<R2Object | null> {
  for (let n = 0; n < 3; n++) {
    const c = await copyObject(bucket, from, to, over === undefined ? {} : over ? { over } : { onlyIfAbsent: true });
    if (!c || c === "taken") return null;
    if (typeof c === "object") return c.stored;
  }
  throw new FilesError(409, "A file kept changing while it was copied. Try again.");
}

async function streamCopy(bucket: R2Bucket, was: R2Object, to: string, absent: boolean, over?: R2Object): Promise<Copied> {
  const put = async (onlyIf?: Headers | R2Conditional): Promise<Copied> => {
    const o = await bucket.get(was.key);
    if (!o) return null;
    if (o.etag !== was.etag) {
      o.body.cancel().catch(() => {});
      return "changed";
    }
    const stored = await bucket.put(to, exactly(o.body, o.size), { ...copyMeta(o), ...(onlyIf ? { onlyIf } : {}) });
    return stored ? { from: was, stored, made: true } : "taken";
  };
  if (over) return put({ etagMatches: over.etag });
  if (!absent) return put();
  // Never over a file written meanwhile: a conditional put (If-None-Match:
  // *) returns null when the key exists. Should R2 refuse the condition,
  // the put goes ahead without it, right after a look
  try {
    return await put(new Headers({ "If-None-Match": "*" }));
  } catch (e) {
    if (e instanceof FilesError) throw e;
    return (await bucket.head(to)) ? "taken" : put();
  }
}
/** The type and metadata of a copy of `o`, with its mark */
const copyMeta = (o: R2Object) => ({
  httpMetadata: { ...o.httpMetadata, contentType: o.httpMetadata?.contentType || guessContentType(o.key) },
  customMetadata: { ...o.customMetadata, ...(o.etag ? { [COPY_OF]: o.etag } : {}) }
});

/** The object is at `to` only once every part is there and `from` is still
 *  the version they are of (R2 has no condition on a part it copies) */
async function copyInParts(bucket: R2Bucket, o: R2Object, to: string, absent: boolean, over?: R2Object): Promise<"copied" | null | "changed" | "taken"> {
  const meta = copyMeta(o);
  const at = isRegionFiles(bucket) ? await bucket.sameBucket(o.key, to) : null;
  const own = !!at && r2S3Ready(at.env);
  const upload = own ? await r2CopyUpload(at!.env, at!.region, o.key, to, { contentType: meta.httpMetadata.contentType, metadata: { [COPY_OF]: o.etag } }) : await heldUpload(bucket, o, to, meta);
  const size = own ? COPY_PART_BYTES : COPY_HELD_BYTES;
  const count = Math.ceil(o.size / size);
  let done = false;
  try {
    const parts: R2UploadedPart[] = [];
    let next = 0;
    let gone = false;
    let error: { e: unknown } | null = null;
    // (every part under way has ended before anything else happens)
    await Promise.all(
      Array.from({ length: Math.min(own ? PARTS_AT_ONCE : 1, count) }, async () => {
        while (next < count && !gone && !error) {
          const n = next++;
          try {
            const p = await upload.part(n + 1, n * size, Math.min(size, o.size - n * size));
            if (p) parts[n] = p;
            else gone = true;
          } catch (e) {
            error ??= { e };
          }
        }
      })
    );
    if (error) throw (error as { e: unknown }).e;
    const now = await bucket.head(o.key);
    if (!now) return null;
    if (gone || !sameVersion(now, o)) return "changed";
    if (absent && (await bucket.head(to))) return "taken";
    if (over && !sameVersion(await bucket.head(to), over)) return "taken";
    if (!(await upload.complete(parts, absent))) return "taken";
    done = true;
    return "copied";
  } finally {
    if (!done) await upload.abort().catch(() => {});
  }
}
/** Between two regions' buckets (and without S3 keys: tests), parts that come through here */
async function heldUpload(bucket: R2Bucket, o: R2Object, to: string, meta: R2MultipartOptions): Promise<CopyUpload> {
  const upload = await bucket.createMultipartUpload(to, meta);
  return {
    async part(n, offset, length) {
      const got = await bucket.get(o.key, { range: { offset, length }, onlyIf: { etagMatches: o.etag } });
      return got && "body" in got ? await upload.uploadPart(n, await new Response((got as R2ObjectBody).body).arrayBuffer()) : null;
    },
    complete: async (parts) => !!(await upload.complete(parts), true),
    abort: () => upload.abort()
  };
}

export interface MoveOptions {
  onlyIfAbsent?: boolean;
  /** `to` may hold an earlier try's copy (or another call's, of the same
   *  move): gone on with, and never taken away here once it is counted */
  resume?: boolean;
  /** The version that is meant: another one there by this move's turn stays ("changed") */
  only?: R2Object;
  /** That version's row, when the caller knows it: it moves whatever size it says */
  ver?: string;
  index?: FileIndex;
  /** The copy is there and counted, the original not deleted yet: the
   *  place to list it (a trash entry), so it is never the only one unlisted */
  kept?: (stored: R2Object) => void;
}

/** Move an object to another key of the same company. In this order, so
 *  that a stop anywhere leaves the file at one place that is counted, at
 *  worst at two: copied (copyObject), its row at `to`, listed (kept), and
 *  only when the original is still the version that was copied and the copy
 *  is there, the original deleted, then its row. Written meanwhile, it
 *  stays, with its row ("changed"); what is left is the moment between that
 *  last look and the delete, which R2 has no condition for. Null when
 *  there is nothing at `from` (any more: another call took it). Moves from
 *  or to the same key wait for each other (in the company's object), at
 *  most 20 seconds each: then it is busy, and nothing was done. */
export async function moveObject(env: FilesBindings, from: string, to: string, opts: MoveOptions = {}): Promise<R2Object | null | "taken" | "changed"> {
  const bucket = env.FILES;
  if (!bucket) throw new FilesError(503, "Files aren't available right now.");
  if (from === to) throw new FilesError(400, "The file has that name already.");
  const [a, b] = [from, to].sort();
  try {
    const done = await oneAtATime(a, () => oneAtATime(b, async () => ({ is: await moveNow(bucket, opts.index ?? fileIndex(env, from.slice(0, from.indexOf("/"))), from, to, opts) })));
    if (!done) throw new FilesError(409, FILE_BUSY);
    return done.is;
  } catch (e) {
    throw failed(e, "The file couldn't be moved right now. Try again.");
  }
}
async function moveNow(bucket: R2Bucket, index: FileIndex, from: string, to: string, opts: MoveOptions): Promise<R2Object | null | "taken" | "changed"> {
  // (a file keeps its version when it moves)
  let row: FileRow | undefined = (await index.rows([from]))[0];
  const c = await copyObject(bucket, from, to, opts);
  if (!c || typeof c === "string") return c;
  // (another size: an upload's, counted and not stored yet; it stays)
  if (row && row.size !== c.from.size && row.ver !== opts.ver) row = undefined;
  /** `to` is nobody else's: this call made it, at a key only it has */
  const mine = c.made && !opts.resume;
  const early = await bucket.head(from);
  if (!sameVersion(early, c.from)) {
    // Another call that goes on with this copy counts it before it deletes
    // the original. So: not counted and the original only written since, it
    // is nobody's. With the original gone it may be all there is, and stays
    // (logged by unlistedTrash, once nothing lists it)
    if (mine || (early && c.made && !(await index.rows([to])).length)) await bucket.delete(to);
    return early ? "changed" : null;
  }
  try {
    await index.put([{ key: to, size: c.stored.size, ver: row?.ver ?? newVer() }]);
    opts.kept?.(c.stored);
  } catch (e) {
    if (mine) await bucket.delete(to).catch(() => {});
    throw e;
  }
  const there = await bucket.head(to);
  if (!there || there.etag !== c.stored.etag || there.size !== c.stored.size) throw new Error("the copy went meanwhile");
  const now = await bucket.head(from);
  if (!sameVersion(now, c.from)) {
    if (mine) {
      await bucket.delete(to);
      await index.forget([to]);
    }
    return now ? "changed" : null;
  }
  await bucket.delete(from);
  // (only the row of the version that moved: an upload's own stays)
  if (row) await index.rollback({ key: from, ver: row.ver, old: null }).catch((e) => console.error("files: old usage row not dropped (the reconcile does)", String(e).slice(0, 200)));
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
   *  usage row under the trash key. Null when there is no such file. list
   *  makes its trash entry, while the file is still at its path too. Its
   *  trash id is this version's own (path, etag, when it was written): a
   *  try cut off after a long copy is gone on with by the next one. */
  async trash(path: string, list: (f: TrashedFile) => void): Promise<TrashedFile | null> {
    const key = this.key(path);
    await this.op("write");
    const o = await this.o.bucket.head(key);
    if (!o) return null;
    const id = await versionId(key, o);
    const to = trashFileKey(this.o.companyId, id);
    const kept = (stored: R2Object) => list(this.trashed(id, key, to, stored));
    const moved = await moveObject({ FILES: this.o.bucket, DB: this.o.db, COMPANY_DO: this.o.companies }, key, to, { index: this.index, resume: true, only: o, kept });
    if (typeof moved === "string") throw new FilesError(409, CHANGED_MEANWHILE);
    return moved && this.trashed(id, key, to, moved);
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
      const c = await copyObject(this.o.bucket, from, key, { only: o });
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
