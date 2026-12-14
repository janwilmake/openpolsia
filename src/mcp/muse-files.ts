// Muse's files (mcp-no-money.ts): documents and files, but none of an app
// with code (read or written: its source, its live and preview files), and
// no code written anywhere. Code Muse wrote would run on the next deploy
// from another AI, with the company's secrets; Muse reads customer email,
// so it is open to prompt injection. As Jan's build connection's check
// (documents.ts buildWriteRefusal), for every way a file is written,
// deleted or read: mcp-tools.ts (by the tool's arguments), documents.ts
// (writeFile and editFile, with their final text), mcp-upload.ts (each file
// of an upload, saveFile's too) and the trash (restoreFromTrash).
import { findEntry } from "../capabilities/hosting/app-entry";
import { isScriptContent } from "../capabilities/hosting/app-scripts";
import { isPrivateFile } from "../capabilities/hosting/runtime-api";
import type { CompanyApps } from "../capabilities/hosting/apps";
import { museFilesRefusal } from "./mcp-no-money";
import { MCP_UPLOAD_BYTES_PER_DAY, reserveDailyAmount } from "../platform/caps";
import { FILE_FREE_BYTES } from "../capabilities/files/files";

/** What these checks read of the company's apps */
type MuseApps = Pick<CompanyApps, "hasCode" | "codeTokens">;
type Sql = { exec: (query: string, ...binds: unknown[]) => Iterable<unknown> };

/** A path as the platform stores it: no leading or trailing "/", no "."
 *  or ".." parts, backslashes as "/" */
export function normPath(p: unknown): string {
  const out: string[] = [];
  for (const s of String(p ?? "").replace(/\\/g, "/").split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
}
const inside = (path: string, folder: string) => !!folder && (path === folder || path.startsWith(folder + "/"));

/** A folder's documents as a deploy reads them (apps.ts): the newest at a
 *  path counts; the text only of what findEntry reads */
function folderAsDeployed(sql: Sql, folder: string, without: ReadonlySet<string> = new Set()): Map<string, string> {
  const pre = folder + "/";
  const have = new Map<string, string>();
  for (const d of sql.exec(
    "SELECT id, title, CASE WHEN lower(title) GLOB '*.[a-z]*s*' OR lower(title) GLOB '*.toml' THEN content ELSE '' END AS content FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC, rowid DESC",
    pre.length,
    pre
  ) as Iterable<{ id: string; title: string; content: string }>) {
    // (documents deleted or moved by id: an older copy at their path counts then)
    if (without.has(String(d.id))) continue;
    const p = String(d.title).slice(pre.length);
    if (!have.has(p)) have.set(p, String(d.content));
  }
  return have;
}
/** The names findEntry starts from (app-entry.ts): a folder with one of them may be code */
const ENTRY_NAMES = new Set(["index.js", "index.ts", "wrangler.toml", "wrangler.json", "wrangler.jsonc", "package.json"]);

/** The folders that are code: the apps with code (CompanyApps.hasCode),
 *  their files (apps/<app>/, with preview/ and production/) and the folder
 *  they deploy from; and every folder whose documents have a server entry
 *  (findEntry, as a deploy would find it), deployed or not */
export function codeFolders(sql: Sql, apps: MuseApps): string[] {
  const rows = [...sql.exec("SELECT name, folder FROM app")] as { name: string; folder: string | null }[];
  const out = new Set(rows.filter((r) => apps.hasCode(String(r.name))).flatMap((r) => [`apps/${r.name}`, normPath(r.folder || `apps/${r.name}`)]));
  const candidates = new Set<string>();
  for (const d of sql.exec("SELECT DISTINCT title FROM document WHERE title GLOB '*index.[jt]s' OR title GLOB '*wrangler.*' OR title GLOB '*package.json'") as Iterable<{ title: string }>) {
    const t = String(d.title);
    const cut = t.lastIndexOf("/");
    if (cut > 0 && ENTRY_NAMES.has(t.slice(cut + 1))) candidates.add(t.slice(0, cut));
  }
  for (const f of candidates) if (!out.has(f) && findEntry(folderAsDeployed(sql, f))) out.add(f);
  return [...out].filter(Boolean);
}

const IN_CODE_APP = "this is a file of an app with code.";
/** A file or folder read: not in an app with code */
export function museReadRefusal(sql: Sql, apps: MuseApps, path: unknown): string | null {
  const p = normPath(path);
  return codeFolders(sql, apps).some((f) => inside(p, f)) ? museFilesRefusal(IN_CODE_APP) : null;
}

/** A folder written as a whole (deleted, uploaded into): not in an app with
 *  code, nor (around) one that holds an app with code */
export function museFolderRefusal(sql: Sql, apps: MuseApps, folder: unknown, around = true): string | null {
  const p = normPath(folder);
  return codeFolders(sql, apps).some((f) => inside(p, f) || (around && (!p || inside(f, p)))) ? museFilesRefusal(IN_CODE_APP) : null;
}

/** Names that are code, or settings that set code up: index.js, any
 *  TypeScript or JSX, SQL, wrangler, package.json, openpolsia.json ... */
const CODE_NAME = /^index\.m?js$|\.(cjs|[mc]?ts|[jt]sx|sql)$/;
/** An app's settings: deleted ones change what it is too */
const SETTINGS_NAME = /^(openpolsia\.json|firmkit\.json|wrangler\.[a-z]+|package(-lock)?\.json|tsconfig\.json)$/;

/** Documents and files written (content; "" when unknown, e.g. a binary
 *  file) or deleted (null), by path: none in an app with code, no code or
 *  its settings, and no folder that has code, or would have after this
 *  (an app can be deployed from any folder: every folder above counts) */
export function museWriteRefusal(sql: Sql, apps: MuseApps, changes: MuseChange[]): string | null {
  const code = codeFolders(sql, apps);
  const all = changes.map((c) => ({ path: normPath(c.path), content: c.content, id: c.id }));
  // Documents deleted (or moved away) by id: the newest other copy at their path counts after
  const without = new Set(all.filter((c) => c.content === null && c.id).map((c) => String(c.id)));
  for (const c of all) {
    if (code.some((f) => inside(c.path, f))) return museFilesRefusal(IN_CODE_APP);
    const name = c.path.split("/").at(-1)!.toLowerCase();
    if (c.content !== null && (isPrivateFile(name) || CODE_NAME.test(name))) return museFilesRefusal(`${c.path} is code, or settings for code. A browser script can have another name, e.g. main.js.`);
    // (an app's settings aren't deleted either: they set up what it is)
    if (c.content === null && c.path.startsWith("apps/") && SETTINGS_NAME.test(name)) return museFilesRefusal(`${c.path} is an app's settings.`);
  }
  const folders = new Set<string>();
  for (const c of all) {
    const parts = c.path.split("/");
    for (let i = parts.length - 1; i > 0; i--) folders.add(parts.slice(0, i).join("/"));
  }
  for (const folder of folders) {
    const pre = folder + "/";
    const before = findEntry(folderAsDeployed(sql, folder));
    const have = folderAsDeployed(sql, folder, without);
    for (const c of all) {
      if (!c.path.startsWith(pre)) continue;
      const rel = c.path.slice(pre.length);
      if (c.content === null && c.id) continue;
      if (c.content === null) have.delete(rel);
      else {
        if (isScriptContent(rel, c.content)) return museFilesRefusal(`${c.path} would be a script for an app's database.`);
        have.set(rel, c.content);
      }
    }
    if (before) return museFilesRefusal(`${folder}/ has code.`);
    if (findEntry(have)) return museFilesRefusal(`${folder}/ would have code after this.`);
  }
  return null;
}

/** A change museWriteRefusal checks: a document or file written (content;
 *  "" when unknown), or deleted (null): by path (every copy there), or by
 *  id (that copy only) */
export interface MuseChange {
  path: unknown;
  content: string | null;
  id?: string;
}

/** Documents by id or path: their paths */
export function documentPaths(sql: Sql, refs: unknown[]): string[] {
  const out: string[] = [];
  for (const r of refs) {
    if (typeof r !== "string" || !r) continue;
    const d = [...sql.exec("SELECT title FROM document WHERE id = ? LIMIT 1", r)][0] as { title?: string } | undefined;
    out.push(d?.title ? String(d.title) : r);
  }
  return out;
}

/** What a Muse call of a files tool may not do, or null (mcp-tools.ts;
 *  writeFile and editFile: documents.ts, with their final text) */
export function museFilesCall(sql: Sql, apps: MuseApps, tool: string, a: Record<string, any>): string | null {
  switch (tool) {
    case "readFile":
      return museReadRefusal(sql, apps, documentPaths(sql, [a.id ?? a.title])[0] ?? "");
    case "writeFile":
    case "editFile":
      return [a.id, a.title].map((r) => documentPaths(sql, [r])[0]).filter(Boolean).map((p) => museReadRefusal(sql, apps, p)).find(Boolean) ?? null;
    case "listFiles":
      return museReadRefusal(sql, apps, a.folder ?? "");
    case "fileLink":
      return museReadRefusal(sql, apps, a.path);
    case "copyFile": {
      const from = normPath(a.from);
      const doc = [...sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", from)][0] as { content?: string } | undefined;
      return museReadRefusal(sql, apps, from) ?? museTokenRefusal(apps, [doc ? String(doc.content ?? "") : ""]) ?? museWriteRefusal(sql, apps, [{ path: a.to, content: doc ? String(doc.content ?? "") : "" }]);
    }
    case "deleteFile":
      return museWriteRefusal(sql, apps, [{ path: a.path, content: null }]);
    case "deleteDocuments": {
      // By id: that copy only; by path or folder: every copy there
      const changes: MuseChange[] = [];
      for (const id of (a.ids ?? []) as unknown[]) {
        const d = [...sql.exec("SELECT title FROM document WHERE id = ? LIMIT 1", id)][0] as { title?: string } | undefined;
        if (d?.title) changes.push({ path: String(d.title), content: null, id: String(id) });
      }
      for (const path of (a.paths ?? []) as unknown[]) changes.push({ path, content: null });
      if (a.folder !== undefined && a.folder !== null && String(a.folder).trim() !== "") {
        const bad = museFolderRefusal(sql, apps, a.folder);
        if (bad) return bad;
        const pre = normPath(a.folder) + "/";
        for (const d of sql.exec("SELECT title FROM document WHERE substr(title, 1, ?) = ?", pre.length, pre) as Iterable<{ title: string }>) changes.push({ path: String(d.title), content: null });
      }
      return changes.length ? museWriteRefusal(sql, apps, changes) : null;
    }
    case "uploadFiles":
    case "saveFile":
      return a.folder === undefined ? null : museFolderRefusal(sql, apps, a.folder, false);
  }
  return null;
}

/** A trash entry Muse may restore: a file or documents (no app, repo or
 *  shell command), none of them in an app with code or code */
export function museTrashRefusal(sql: Sql, apps: MuseApps, row: { id: string; kind: string; data?: string | null }): string | null {
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(row.data || "{}") || {};
  } catch {}
  if (row.kind === "file") {
    const scope = data.scope || {};
    const path = scope.kind === "app" ? `apps/${scope.app}/${scope.env}/${data.path}` : String(data.path ?? "");
    return museWriteRefusal(sql, apps, [{ path, content: "" }]);
  }
  if (row.kind === "document") {
    const docs = [...sql.exec("SELECT title, content FROM trash_document WHERE trash_id = ?", row.id)] as { title: string; content: string }[];
    // An undo removes what the change added (those copies, by id)
    const added: MuseChange[] = [];
    for (const id of Array.isArray(data.added) ? data.added : []) {
      const d = [...sql.exec("SELECT title FROM document WHERE id = ? LIMIT 1", id)][0] as { title?: string } | undefined;
      if (d?.title) added.push({ path: String(d.title), content: null, id: String(id) });
    }
    const tokens = museTokenRefusal(apps, docs.map((d) => String(d.content ?? "")));
    if (tokens) return tokens;
    return museWriteRefusal(sql, apps, [...docs.map((d) => ({ path: d.title, content: String(d.content ?? "") })), ...added]);
  }
  return null;
}

/** All of the company's documents, in bytes */
export const documentsBytes = (sql: Sql): number =>
  Number(([...sql.exec("SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) AS n FROM document")][0] as { n?: number } | undefined)?.n) || 0;

/** Muse's document bytes: the company's documents stay within the free
 *  plan's storage (FILE_FREE_BYTES), and today's within its daily limit for
 *  uploads (the same count: mcp-upload.ts), whatever the company pays: a
 *  refusal, or null when they fit */
export async function museWriteBytes(db: D1Database, sql: Sql, companyId: string, bytes: number): Promise<string | null> {
  if (!(bytes > 0)) return null;
  if (documentsBytes(sql) + bytes > FILE_FREE_BYTES) return museFilesRefusal(`the company's documents would pass ${FILE_FREE_BYTES / 1024 / 1024} MB, the free plan's storage.`);
  if (await reserveDailyAmount(db, `mcp_upload:${companyId}`, bytes, MCP_UPLOAD_BYTES_PER_DAY)) return null;
  return museFilesRefusal(`this would pass ${MCP_UPLOAD_BYTES_PER_DAY / 1024 / 1024} MB written today (UTC), the free plan's daily limit.`);
}

/** The last check of a change of Muse's, right before it is made (no await
 *  in between): the folder as it is now, whatever ran meanwhile. null for
 *  any other connection */
export function museFinalRefusal(ctx: { sql: Sql; apps?: MuseApps; mcp?: { noMoney?: string | null } }, changes: MuseChange[], texts: string[] = []): string | null {
  if (ctx.mcp?.noMoney !== "Muse" || !ctx.apps) return null;
  return museTokenRefusal(ctx.apps, [...texts, ...changes.map((c) => c.content ?? "")]) ?? museWriteRefusal(ctx.sql, ctx.apps, changes);
}

/** A text that holds the preview token of an app with code (its secret
 *  address, CompanyApps.codeTokens): Muse doesn't edit, copy, move or
 *  publish it (the answers hide it; an edit could take it apart first) */
export function museTokenRefusal(apps: MuseApps, texts: string[]): string | null {
  const tokens = apps.codeTokens().map((t) => t.toLowerCase());
  if (!tokens.length) return null;
  return texts.some((t) => tokens.some((k) => t.toLowerCase().includes(k))) ? museFilesRefusal("this document holds the secret preview address of an app with code.") : null;
}

/** The tools that change files: one at a time per company for Muse, each
 *  checked and made in turn (mcp-tools.ts; uploads: mcp-upload.ts) */
export const MUSE_CHANGES: readonly string[] = ["writeFile", "editFile", "copyFile", "deleteFile", "deleteDocuments", "restoreFromTrash"];
const museQueues = new Map<string, Promise<unknown>>();
/** How long one waits for the one before it */
const MUSE_QUEUE_MS = 30_000;
export const MUSE_STILL_RUNNING = "Nothing was done: another change of this company's files from Muse is still running (an upload can take a while). Try again in a minute.";
/** Run `work` after the company's other changes of Muse's; null when that
 *  takes too long. Not from within `work`. */
export async function museOneAtATime<T>(companyId: string, work: () => Promise<T>): Promise<T | null> {
  const before = museQueues.get(companyId) ?? Promise.resolve();
  let open!: () => void;
  const mine = new Promise<void>((r) => (open = r));
  const tail = before.then(() => mine);
  museQueues.set(companyId, tail);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await Promise.race([before.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), MUSE_QUEUE_MS)))]);
    return first ? await work() : null;
  } finally {
    clearTimeout(timer);
    open();
    if (museQueues.get(companyId) === tail) museQueues.delete(companyId);
  }
}
