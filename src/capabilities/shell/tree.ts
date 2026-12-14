// The company's files as one tree for the bash tool: the documents (the
// object's SQLite, path = title) and the files in R2 (company files, and
// each app's preview files at apps/<app>/preview/), at the paths listFiles
// and readFile use. Only the list is made up front; contents are read when a
// command reads them (treeReader).
//
// What can't have its own path is under _other/<id>-<name>: a title that
// isn't a path, a document whose title is also a folder, a file where a
// document is. Such a file can be read, changed, deleted, and moved to a
// path. A live app's own files (apps/<app>/production/) aren't in the tree:
// they are the app's data.
import type { ToolContext } from "../../mcp/tools/context";
import { documentSource, newTitleError } from "../../platform/doc-store";
import { FilesError, ScopedFiles, scopePrefix, type FileScope } from "../files/files";
import { fileIndex } from "../files/file-index";
import { imageBytes, isBase64Title } from "../files/images";
import type { ShellEntry, ShellRead, ShellReader } from "./shell-types";

const MB = 1024 * 1024;
export const OTHER = "_other/";
/** Files of R2 in one tree */
export const MAX_TREE_FILES = 10_000;
/** A file of R2 larger than this isn't read here (cp, mv and rm don't read) */
export const MAX_READ_FILE_BYTES = 5 * MB;
/** Files of R2 one command may read (each is a paid operation) */
export const MAX_READ_FILES = 100;
/** Contents one command may read in all */
export const MAX_READ_BYTES = 100 * MB;

export interface DocAt {
  kind: "document";
  id: string;
  title: string;
  rev: number;
  /** Other documents with this title (the newest is the one shown) */
  older: { id: string; rev: number }[];
}
export interface FileAt {
  kind: "file";
  scope: FileScope;
  /** The path in its scope */
  path: string;
  /** Changes with each write (the file's row in the index, file-index.ts) */
  ver: string;
}
export type TreeEntry = ShellEntry & { at: DocAt | FileAt };
export interface Tree {
  entries: TreeEntry[];
  /** Files of R2 that didn't fit (MAX_TREE_FILES) */
  cut: boolean;
}

/** An app's files as the company's files in one path: apps/<app>/<env>/<path> */
export const fileShown = (scope: FileScope, path: string) => (scope.kind === "app" ? `apps/${scope.app}/${scope.env}/${path}` : path);

export function scopedFiles(ctx: ToolContext, scope: FileScope): ScopedFiles {
  if (!ctx.env?.FILES) throw new FilesError(503, "Files aren't available here.");
  return new ScopedFiles({ bucket: ctx.env.FILES, db: ctx.db, companies: ctx.env.COMPANY_DO, companyId: ctx.companyId, tier: ctx.paidSubscriber ? "paid" : "free", scope, onSize: (delta) => ctx.apps?.noteFilesDelta(delta) });
}

const otherName = (id: string, name: string) => {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[/\\\u0000-\u001f\u007f\u2028\u2029]+/g, "_").trim();
  return `${OTHER}${id.slice(0, 8)}-${clean.slice(-80).trim() || "untitled"}`;
};

async function r2Files(ctx: ToolContext): Promise<{ files: (ShellEntry & { at: FileAt })[]; cut: boolean }> {
  if (!ctx.env?.FILES) return { files: [], cut: false };
  const apps = ([...ctx.sql.exec("SELECT name FROM app ORDER BY name")] as { name: string }[]).map((a) => String(a.name));
  const scopes: FileScope[] = [{ kind: "company" }, ...apps.map((app) => ({ kind: "app", app, env: "preview" }) as FileScope)];
  const prefixes = scopes.map((s) => scopePrefix(ctx.companyId, s));
  const index = fileIndex({ DB: ctx.db, COMPANY_DO: ctx.env.COMPANY_DO }, ctx.companyId);
  const lists = await Promise.all(prefixes.map((p) => index.range(p, p.slice(0, -1) + "0", MAX_TREE_FILES + 1)));
  const files: (ShellEntry & { at: FileAt })[] = [];
  lists.forEach((l, i) => {
    for (const r of l) {
      const path = String(r.key).slice(prefixes[i].length);
      files.push({ path: fileShown(scopes[i], path), size: Number(r.size) || 0, mtime: Date.parse(r.updated_at) || 0, at: { kind: "file", scope: scopes[i], path, ver: String(r.ver) } });
    }
  });
  return { files: files.slice(0, MAX_TREE_FILES), cut: files.length > MAX_TREE_FILES };
}

/** The tree, sorted by path: an entry's place is its ref for the shell. */
export async function companyTree(ctx: ToolContext): Promise<Tree> {
  const { files, cut } = await r2Files(ctx);
  const docs = new Map<string, ShellEntry & { at: DocAt }>();
  // The newest at a title is the one a deploy uses, and the one shown
  for (const r of ctx.sql.exec(
    "SELECT d.id, d.title, d.created_at, octet_length(d.content) AS n, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id ORDER BY d.created_at DESC, d.rowid DESC"
  ) as Iterable<{ id: string; title: string; created_at: string; n: number; rev: number }>) {
    const title = String(r.title);
    const first = docs.get(title);
    const rev = Number(r.rev) || 0;
    if (first) {
      first.at.older.push({ id: String(r.id), rev });
      continue;
    }
    const n = Number(r.n) || 0;
    docs.set(title, { path: title, size: isBase64Title(title) ? Math.floor((n * 3) / 4) : n, mtime: Date.parse(r.created_at) || 0, at: { kind: "document", id: String(r.id), title, rev, older: [] } });
  }
  const folders = new Set<string>();
  const good = [...docs.values()].filter((d) => newTitleError(d.path) === null);
  for (const { path } of [...good, ...files]) for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) folders.add(path.slice(0, i));
  const taken = new Map<string, TreeEntry>();
  const put = (e: TreeEntry, fits: boolean, id: string) => {
    let path = fits && !folders.has(e.path) && !taken.has(e.path) ? e.path : otherName(id, e.path);
    for (let n = 2; taken.has(path); n++) path = `${otherName(id, e.path)} (${n})`;
    taken.set(path, { ...e, path });
  };
  const goodPaths = new Set(good.map((d) => d.path));
  for (const d of docs.values()) put(d, goodPaths.has(d.path), d.at.id);
  for (const f of files) put(f, true, f.at.ver);
  return { entries: [...taken.values()].sort((a, b) => (a.path < b.path ? -1 : 1)), cut };
}

/** What a command did read: the revision each document had then (a save
 *  compares it with the one at that time) */
export interface ReadLog {
  revs: Map<number, number>;
  bytes: number;
  files: number;
}
export const readLog = (): ReadLog => ({ revs: new Map(), bytes: 0, files: 0 });

export function documentBytes(title: string, content: string): Uint8Array {
  return (isBase64Title(title) ? imageBytes(content) : null) ?? new TextEncoder().encode(content);
}

/** The contents of the tree's files for the shell. */
export function treeReader(ctx: ToolContext, tree: Tree, log: ReadLog): ShellReader {
  const one = async (ref: number): Promise<ShellRead> => {
    const e = tree.entries[ref];
    if (!e) return { ref, error: "no such file" };
    if (log.bytes > MAX_READ_BYTES) return { ref, error: `one command can read at most ${MAX_READ_BYTES / MB} MB`, stop: true };
    if (e.at.kind === "document") {
      const r = [...ctx.sql.exec("SELECT d.content, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", e.at.id)][0] as { content: string; rev: number } | undefined;
      const before = log.revs.get(ref);
      if (!r || (before !== undefined && before !== Number(r.rev))) return { ref, error: r ? "it changed while the command ran" : "it was deleted while the command ran" };
      log.revs.set(ref, Number(r.rev) || 0);
      const bytes = documentBytes(e.at.title, String(r.content));
      log.bytes += bytes.byteLength;
      return { ref, bytes };
    }
    if (e.size > MAX_READ_FILE_BYTES) return { ref, error: `it is ${Math.round(e.size / MB)} MB; bash reads files up to ${MAX_READ_FILE_BYTES / MB} MB (cp, mv and rm work; listFiles with its path gives a download link)` };
    if (++log.files > MAX_READ_FILES) return { ref, error: `bash reads at most ${MAX_READ_FILES} stored files (not documents) in one command` };
    try {
      const f = await scopedFiles(ctx, e.at.scope).get(e.at.path);
      if (!f) return { ref, error: "it was deleted while the command ran" };
      if (f.size > MAX_READ_FILE_BYTES) {
        await f.body.cancel();
        return { ref, error: "it changed while the command ran" };
      }
      log.bytes += f.size;
      return { ref, bytes: new Uint8Array(await new Response(f.body).arrayBuffer()) };
    } catch (err) {
      return { ref, error: err instanceof FilesError ? err.message : "it couldn't be read right now" };
    }
  };
  return async (refs) => {
    const out: ShellRead[] = [];
    // The first is needed; a stored file isn't read ahead
    for (const [i, ref] of refs.slice(0, 1000).entries()) if (!i || tree.entries[ref]?.at.kind === "document") out.push(await one(ref));
    return out;
  };
}

/** Where what a command used came from, for readFile's untrusted markers:
 *  null when all of it is the company's own. */
export function usedSources(ctx: ToolContext, tree: Tree, used: number[], words: (source: string) => string): string | null {
  const from = new Set<string>();
  for (const ref of used) {
    const at = tree.entries[ref]?.at;
    if (!at) continue;
    if (at.kind === "file") from.add("uploaded files");
    else {
      const s = documentSource(ctx.sql, at.id);
      if (s) from.add(words(s));
    }
  }
  if (!from.size) return null;
  const list = [...from].sort();
  return list.slice(0, 5).join("; ") + (list.length > 5 ? "; and others" : "");
}
