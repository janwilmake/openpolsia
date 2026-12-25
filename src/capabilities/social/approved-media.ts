// A post goes out only with the media it was approved with. Approving keeps
// each file's fingerprint on the claimed card (payload._mediaHash: cards.ts
// approvePost), and every network reads the files again when it posts:
// seconds later, days later (scheduled), or again after a failure. So
// everything a publish reads goes through here (social.ts socialPublisher
// publish): the bucket answers only the approved version of each approved
// file, and nothing else; image documents are taken once, checked, and read
// from that copy. What a network fetches from us itself (Meta, Google) has
// the version in its signed link (social-meta.ts mediaLink).
import { FilesError } from "../files/files";
import { sha256Hex } from "../../platform/encode";
import { mediaChanged, mediaFingerprints } from "./social";
import type { DocLookup } from "./social-meta";
import type { Env } from "../../platform/types";

/** A stored object's fingerprint, as mediaFingerprints gives a file's. */
const printOf = (o: R2Object) => (o.httpEtag ? `etag:${o.httpEtag}` : `file:${o.size}:${new Date(o.uploaded).getTime()}`);

export interface ApprovedMedia {
  env: Env;
  docs?: DocLookup;
  /** The approved files as stored, in order (video-press.ts reads one by its key) */
  objects: R2Object[];
  /** Did a read meet another version, or is one there now? (why a network failed) */
  changed(): Promise<boolean>;
}

/** The env and documents to publish with, for media approved as `approved`
 *  (path: fingerprint), or why not. swap ({path: R2 key}): our compressed
 *  copy of an approved video (video-press.ts), read in its place. */
export async function approvedMedia(env: Env, companyId: string, paths: string[], approved: unknown, docs?: DocLookup, swap?: Record<string, string>): Promise<ApprovedMedia | { error: string }> {
  if (!paths.length) return { env, docs, objects: [], changed: async () => false };
  const before = (approved && typeof approved === "object" && !Array.isArray(approved) ? approved : {}) as Record<string, string>;
  const same = (now: Record<string, string>) => Object.keys(now).every((p) => now[p] === before[p]);
  // Looked up once more, noting which stored object each file is
  const keys = new Map<string, string>();
  const objects: R2Object[] = [];
  const bucket = env.FILES;
  const noting = bucket && ({ head: async (key: string) => {
    const o = await bucket.head(key);
    if (o) {
      keys.set(key, printOf(o));
      objects.push(o);
    }
    return o;
  } } as unknown as R2Bucket);
  const now = await mediaFingerprints({ ...env, FILES: noting } as Env, companyId, paths, docs);
  if ("error" in now) return { error: String(now.error) };
  if (!same(now)) return { error: mediaChanged(paths) };
  const copies = new Map<string, NonNullable<ReturnType<DocLookup>>>();
  for (const [path, print] of Object.entries(now)) {
    if (!print.startsWith("doc:")) continue;
    const doc = docs?.(path);
    if (!doc || `doc:${await sha256Hex(doc.base64)}` !== print) return { error: mediaChanged(paths) };
    copies.set(path, doc);
  }
  // Whose compressed copy is read instead: the file's key, looked up on its own
  const copyOf = new Map<string, string>();
  for (const [path, copy] of Object.entries(swap || {})) {
    objects.length = 0;
    await mediaFingerprints({ ...env, FILES: noting } as Env, companyId, [path], docs);
    if (objects[0]) copyOf.set(objects[0].key, copy);
  }
  let met = false;
  const copied = <T>(o: T | null): T => {
    if (!o) throw new FilesError(410, "The smaller copy of the video is gone. Approve again to make a new one.");
    return o;
  };
  const only = <T extends R2Object | null>(key: string, o: T): T => {
    if (o && keys.get(key) === printOf(o)) return o;
    met = true;
    if (o && "body" in o) void (o as unknown as R2ObjectBody).body?.cancel().catch(() => {});
    throw new FilesError(409, mediaChanged(paths));
  };
  const pinned = {
    head: async (key: string) => (copyOf.has(key) ? copied(await bucket!.head(copyOf.get(key)!)) : only(key, await bucket!.head(key))),
    get: async (key: string, options?: R2GetOptions) => (copyOf.has(key) ? copied(await bucket!.get(copyOf.get(key)!, options)) : only(key, await bucket!.get(key, options)))
  };
  return {
    env: { ...env, FILES: pinned as unknown as R2Bucket },
    objects,
    docs: (path) => copies.get(String(path).replace(/^\/+/, "")) ?? null,
    changed: async () => {
      if (met) return true;
      const then = await mediaFingerprints(env, companyId, paths, docs).catch(() => null);
      return !!then && !("error" in then) && !same(then);
    }
  };
}
