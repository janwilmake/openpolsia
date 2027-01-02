// The files of a drafted email (mail-draft.ts): company files and documents,
// by their path. The card keeps which version of each the founder was shown
// (v); one changed or gone since then isn't sent (readAttached), so what goes
// out is what they could open from the card.
import { docFileBytes, docFilePathError, filesPrefix, isDocFilePath } from "../files/doc-files";
import { sha256Hex } from "../../platform/encode";
import { MAIL_OUT } from "./company-send";
import { fileName, filesOf } from "./mail-files";

export interface Attached {
  path: string;
  /** As the other side gets it */
  name: string;
  size: number;
  /** Its version: R2's own and its etag, or a hash of a document */
  v: string;
}
type At = { env?: { FILES?: R2Bucket }; sql: any; companyId: string };
const MB = 1024 * 1024;

/** A file of an email that came in keeps its sender's name for it (mail-files.ts) */
function nameOf(sql: any, path: string): string {
  const [, email, n] = /^mail\/([^/]+)\/(\d+)\.[^/]*$/.exec(path) ?? [];
  const kept = email ? filesOf(sql, [email]).get(email)?.find((f) => f.n === Number(n)) : undefined;
  return fileName(kept?.name ?? path.slice(path.lastIndexOf("/") + 1));
}

/** A document (no file): its bytes */
async function document(at: At, path: string): Promise<Uint8Array | null> {
  if (isDocFilePath(path)) return docFileBytes({}, at.sql, at.companyId, path);
  const row = [...at.sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", path)][0] as { content?: string } | undefined;
  return row ? new TextEncoder().encode(String(row.content ?? "")) : null;
}
const r2Version = (o: { etag: string; version?: string }) => `r2:${o.version ?? ""}:${o.etag}`;
const versionOf = async (data: Uint8Array) => `doc:${await sha256Hex(data as Uint8Array<ArrayBuffer>)}`;

/** These paths as they are now, for the card */
export async function attach(at: At, paths: string[]): Promise<Attached[] | { error: string }> {
  const out: Attached[] = [];
  for (const path of new Set(paths.map((p) => p.trim().replace(/^\/+/, "")))) {
    if (!path || docFilePathError(path)) return { error: `"${path.slice(0, 100)}" isn't a path of a company file.` };
    const o = await at.env?.FILES?.head(filesPrefix(at.companyId) + path);
    const data = o ? null : await document(at, path);
    if (!o && !data) return { error: `The company has no file "${path.slice(0, 100)}" (listFiles has their paths).` };
    out.push({ path, name: nameOf(at.sql, path), size: o ? o.size : data!.byteLength, v: o ? r2Version(o) : await versionOf(data!) });
  }
  if (out.length > MAIL_OUT.files) return { error: `An email can have at most ${MAIL_OUT.files} files.` };
  if (out.reduce((n, f) => n + f.size, 0) > MAIL_OUT.bytes) return { error: `The files of one email can be at most ${MAIL_OUT.bytes / MB} MB together.` };
  return out;
}

/** What goes out: each file as it was when the card showed it, or why not */
export async function readAttached(at: At, list: Attached[]): Promise<{ name: string; data: Uint8Array }[] | { error: string }> {
  const out: { name: string; data: Uint8Array }[] = [];
  for (const f of list) {
    let data: Uint8Array | null = null;
    if (f.v.startsWith("r2:")) {
      const o = await at.env?.FILES?.get(filesPrefix(at.companyId) + f.path);
      if (o && (r2Version(o) !== f.v || o.size !== f.size)) await o.body.cancel().catch(() => {});
      else if (o) data = new Uint8Array(await new Response(o.body).arrayBuffer());
    } else {
      const now = await document(at, f.path);
      if (now && (await versionOf(now)) === f.v) data = now;
    }
    // (its path: the card keeps this line, and a name can be a stranger's)
    if (!data) return { error: `Not sent: the file ${f.path} was changed or deleted since it was added. Add it to the draft again.` };
    out.push({ name: f.name, data });
  }
  return out;
}
