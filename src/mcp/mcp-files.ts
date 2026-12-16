// Company files (R2, files.ts) for outside agents (MCP), as the founder has
// them on the dashboard's Files box: listFiles (the company's files and an
// app's files, with the bytes they use), fileLink (a download link the founder or
// the agent's shell opens), copyFile and deleteFile. Uploads are
// uploadLink's (mcp-upload.ts). readFile reads a file as text (file-read.ts).
//
// Documents by path, next to the files: an upload keeps text as documents
// (the company DO), images, fonts, PDFs, audio and other binary or larger
// ones as files (R2; an app folder's binary files are company files at
// apps/<app>/<path>: doc-files.ts), so the AI sees one folder of both. listFiles lists a folder's documents
// (path, id, kind, size) with its files; deleteFile deletes a document at
// the path when no file is there (into the trash, as deleteDocuments);
// copyFile copies a document to another document path (its earlier version
// to the trash, as writeFile), or into an app's files.
//
// listFiles, copyFile and deleteFile run the files API of the AI's bash
// (handleFilesApi) in the company DO, so the paths, limits and daily
// operations are the same. deleteFile moves the file to the trash:
// restoreFromTrash undoes it.
//
// copyFile: the one way into a live app's files from outside. Uploads land
// in an app's preview files and promoteApp copies no files (the live
// app's files are its own data), so a file the live app needs, such as a
// product it sells (skills/launch/downloads.md), is copied there on the
// server (X-Copy-From: any size, no bytes through the agent). A file
// already at the target goes to the trash first, as deleteFile does.
//
// fileLink: GET /mcp/file/<token>, valid FILE_LINK_TTL_MS, at most
// FILE_LINK_USES downloads (a retry works; a link that leaks stops soon),
// counted on the day the link was made; HEAD isn't counted.
// The token is signed (HMAC with BETTER_AUTH_SECRET), nothing is stored:
// it names the company, the grant (or, made by an app's env.COMPANY for its
// signed-in team member, that person) and the path. Each download checks the
// signature, the time, that the grant is still live and that its user (or
// that person) is still in the company, then streams the file as an
// attachment (files.ts download: never runs as a page).
import { tool } from "ai";
import { z } from "zod/v4";
import { appFilesSize, fileQuotaBytes, FilesError, ScopedFiles, download, parseFilesTarget, trashedFileName, usedBytes, type FilesTier } from "../capabilities/files/files";
import { handleFilesApi } from "../capabilities/files/files-api";
import { addTrash, trashDocuments } from "../platform/trash";
import { companyWithRole } from "../platform/members";
import { markMcpDocuments, newTitleError } from "../platform/doc-store";
import { base64Bytes, imageContentType, isBase64Title, isImageTitle } from "../capabilities/files/images";
import { STILL_RUNNING, oneAtATime } from "../capabilities/shell/queue";
import { keepEditVersion } from "./mcp-upload";
import { b64url, fromB64url } from "../platform/encode";
import { usableGrant } from "../platform/claude-org";
import { pageOf, type ToolContext } from "./tools/context";
import type { Env } from "../platform/types";

export const FILE_LINK_PATH = "/mcp/file/";
export const FILE_LINK_TTL_MS = 15 * 60_000;
export const FILE_LINK_USES = 3;
const API = "https://openpolsia.internal/api/files";

/** "reports/q3.pdf" or "apps/shop/production/a.png" as the files API's
 *  path (each segment encoded). */
export const apiPath = (path: string) => "/" + String(path).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("mcp-file-link:" + data))));
}

/** Equal strings, in time that doesn't depend on where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

interface LinkData {
  /** company id */
  c: string;
  /** grant id (an agent's link) */
  g?: string;
  /** user id (a link env.COMPANY made for this person: app-company-run.ts) */
  u?: string;
  /** the path, as in listFiles */
  p: string;
  /** expires (ms) */
  e: number;
}

export async function makeFileLink(secret: string, origin: string, data: LinkData): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify(data)));
  return `${origin}${FILE_LINK_PATH}${payload}.${await hmac(secret, payload)}`;
}

/** The files API in the company DO, for one MCP call (readFile too: file-read.ts). */
export function filesApi(ctx: ToolContext, method: string, path: string, headers?: Record<string, string>, body?: Uint8Array<ArrayBuffer>) {
  const env = ctx.env!;
  return handleFilesApi(
    env,
    {
      companyId: ctx.companyId,
      tier: ctx.paidSubscriber ? "paid" : "free",
      hasApp: (name) => !!ctx.apps?.hasApp(name),
      onChange: () => ctx.onDataChange?.("files"),
      onSize: (delta) => ctx.apps?.noteFilesDelta(delta),
      trash: (f) => {
        const item = addTrash(ctx.sql, { id: f.id, kind: "file", name: trashedFileName(f), data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType } });
        ctx.onDataChange?.("trash");
        return item;
      }
    },
    new Request(API + path, { method, headers, ...(body ? { body } : {}) })
  );
}

// ---------- Documents by path ----------

/** One document as listFiles shows it */
export interface FolderDocument {
  path: string;
  id: string;
  /** image: an image kept as a document (payload.media takes it); text: readFile reads it */
  kind: "image" | "binary" | "text";
  /** Bytes (an image's decoded size) */
  size: number;
}
const MAX_LISTED_DOCUMENTS = 500;

/** A folder's documents ("" or "x/"): the ones in it, and the subfolders
 *  below (as the files are listed). */
export function folderDocuments(sql: any, folder: string): { documents: FolderDocument[]; folders: string[]; truncated: boolean } {
  const rows = (
    folder
      ? [...sql.exec("SELECT id, title, length(CAST(content AS BLOB)) AS n FROM document WHERE title >= ? AND title < ? ORDER BY title, created_at LIMIT 5001", folder, folder.slice(0, -1) + "0")]
      : [...sql.exec("SELECT id, title, length(CAST(content AS BLOB)) AS n FROM document ORDER BY title, created_at LIMIT 5001")]
  ) as { id: string; title: string; n: number }[];
  const documents: FolderDocument[] = [];
  const folders = new Set<string>();
  for (const r of rows) {
    const title = String(r.title);
    if (!title.startsWith(folder)) continue;
    const rest = title.slice(folder.length);
    if (rest.includes("/")) {
      folders.add(folder + rest.slice(0, rest.indexOf("/") + 1));
      continue;
    }
    const b64 = isBase64Title(title);
    documents.push({ path: title, id: String(r.id), kind: isImageTitle(title) ? "image" : b64 ? "binary" : "text", size: b64 ? Math.floor((Number(r.n) * 3) / 4) : Number(r.n) });
  }
  return { documents: documents.slice(0, MAX_LISTED_DOCUMENTS), folders: [...folders], truncated: documents.length > MAX_LISTED_DOCUMENTS || rows.length > 5000 };
}

/** The documents at exactly this path (newest last) */
const documentsAt = (sql: any, path: string) =>
  [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title = ? ORDER BY created_at, rowid", path)] as { id: string; title: string; content: string; created_at: string }[];

/** A document's bytes: an image's (font's, PDF's, audio's) decoded, a text's UTF-8 */
function documentBytes(d: { title: string; content: string }): Uint8Array<ArrayBuffer> {
  if (isBase64Title(d.title)) return Uint8Array.from(atob(String(d.content).replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  return new TextEncoder().encode(String(d.content));
}
const extType = (path: string) => (isBase64Title(path) ? imageContentType(path) : "text");

/** The error of a files API answer that isn't ok. */
async function apiError(res: Response, fallback: string): Promise<string> {
  return String(((await res.json().catch(() => ({}))) as { error?: string }).error || fallback);
}

export function mcpFileTools(ctx: ToolContext) {
  const noFiles = { error: "Files aren't available here." };
  return {
    listFiles: tool({
      description:
        "See the company's files and documents in a folder (an app's files: apps/<app>/preview/ or production/), with their paths and sizes, and the storage they use. readFile reads a document, or a file as text.",
      inputSchema: z.object({
        folder: z.string().default("").describe('A folder ending in "/" ("" for the top)'),
        cursor: z.string().optional().describe("The last answer's cursor, for the next page")
      }),
      execute: async ({ folder, cursor }) => {
        const f = String(folder || "").trim().replace(/^\/+/, "");
        const dir = f && !f.endsWith("/") ? f + "/" : f;
        // The documents (on the first page only; the cursor pages the files)
        const docs = cursor ? { documents: [] as FolderDocument[], folders: [] as string[], truncated: false } : folderDocuments(ctx.sql, dir);
        // apps/<app>/ holds documents and its images, fonts, PDFs and audio
        // (company files, doc-files.ts); an app's own files are under apps/<app>/<env>/
        const app = /^apps\/([^/]+)\/$/.exec(dir)?.[1];
        const withDocs = (o: Record<string, unknown>) => ({
          folder: dir,
          page: pageOf(ctx, dir, true),
          documents: docs.documents,
          ...o,
          folders: [...new Set([...docs.folders, ...((o.folders as string[]) || [])])].sort(),
          ...(docs.truncated ? { documentsNote: `Only the first ${MAX_LISTED_DOCUMENTS} documents: list a subfolder.` } : {})
        });
        if (!ctx.env?.FILES) return withDocs({ files: [], note: "Files aren't available here: documents only." });
        const named = !!app && (ctx.apps?.hasApp(app) || (await appFilesSize(ctx.env, ctx.companyId, app).catch(() => null))?.files);
        const appNote = named ? { note: `The app's own files (env.FILES): apps/${app}/preview/ and apps/${app}/production/.` } : {};
        const res = await filesApi(ctx, "GET", apiPath(dir) + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""));
        const out = (await res.json()) as Record<string, unknown>;
        if (!res.ok) {
          if (!docs.documents.length && !docs.folders.length) return { error: String(out.error || "Couldn't list the files.") };
          return withDocs({ files: [], filesError: String(out.error || "Couldn't list the files.") });
        }
        const tier: FilesTier = ctx.paidSubscriber ? "paid" : "free";
        const { folder: _f, ...rest } = out;
        const quota = fileQuotaBytes(tier);
        return withDocs({
          ...rest,
          ...appNote,
          usedBytes: await usedBytes(ctx.db, ctx.companyId, ctx.env?.COMPANY_DO),
          // Free: a fixed limit. Paid: none, billed per MB-day (usage.ts)
          ...(quota !== null ? { quotaBytes: quota } : { storage: "No fixed limit: files are billed per MB per day they are held, from the usage (appUsage)." })
        });
      }
    }),
    fileLink: tool({
      description: `path: a download link for that file instead, for the founder or your curl (${FILE_LINK_TTL_MS / 60_000} minutes, at most ${FILE_LINK_USES} downloads).`,
      inputSchema: z.object({ path: z.string().describe('e.g. "reports/q3.pdf"') }),
      execute: async ({ path }) => {
        if (!ctx.env?.FILES || !ctx.mcp) return noFiles;
        if (!ctx.env.BETTER_AUTH_SECRET) return { error: "Download links aren't available here." };
        const p = String(path || "").replace(/^\/+/, "");
        const t = parseFilesTarget(apiPath(p));
        if ("error" in t) return { error: t.error };
        if (t.folder) return { error: "Give a file, not a folder (listFiles shows what is in a folder)." };
        if (t.scope.kind === "app" && !ctx.apps?.hasApp(t.scope.app)) return { error: `No app named "${t.scope.app}".` };
        const res = await filesApi(ctx, "HEAD", apiPath(p));
        if (res.status === 404) return { error: `No file ${p}.` };
        if (!res.ok) return { error: String(((await res.json().catch(() => ({}))) as { error?: string }).error || "Couldn't find the file.") };
        const expires = Date.now() + FILE_LINK_TTL_MS;
        // An app's (env.COMPANY): bound to the person it acts for, not to a connection
        const by = ctx.mcp.app ? { u: String(ctx.mcp.userId || "") } : { g: ctx.mcp.grantId };
        if (ctx.mcp.app && !by.u) return { error: "Download links aren't available here." };
        const url = await makeFileLink(ctx.env.BETTER_AUTH_SECRET, ctx.mcp.origin, { c: ctx.companyId, ...by, p, e: expires });
        return { url, path: p, bytes: Number(res.headers.get("content-length")) || undefined, expiresAt: new Date(expires).toISOString(), note: `At most ${FILE_LINK_USES} downloads. The link reads the file only: it is no page, and stops when ${ctx.mcp.app ? "this person leaves the team" : "this connection is revoked"}.` };
      }
    }),
    copyFile: tool({
      description:
        "Copy a file or document to another path (any size). The way to put an uploaded file into a live app: from apps/<app>/preview/<path> to apps/<app>/production/<path> (promoteApp copies no files). " +
        "Whatever is at `to` goes to the trash first.",
      inputSchema: z.object({
        from: z.string().describe('A path from listFiles, e.g. "apps/shop/preview/guide.pdf"'),
        to: z.string().describe('e.g. "apps/shop/production/guide.pdf"')
      }),
      execute: async ({ from, to }) => {
        const f = String(from || "").trim().replace(/^\/+/, "");
        const t = String(to || "").trim().replace(/^\/+/, "");
        // A document at from (and no file there): copied as a document
        const fromDocs = documentsAt(ctx.sql, f);
        if (fromDocs.length) {
          const fileThere = !!ctx.env?.FILES && !("error" in parseFilesTarget(apiPath(f))) && (await filesApi(ctx, "HEAD", apiPath(f))).ok;
          if (!fileThere) return copyDocument(fromDocs[fromDocs.length - 1], f, t);
        }
        if (!ctx.env?.FILES) return noFiles;
        const src = parseFilesTarget(apiPath(f));
        const dst = parseFilesTarget(apiPath(t));
        if ("error" in src) return { error: `from: ${src.error}` };
        if ("error" in dst) return { error: `to: ${dst.error}` };
        if (src.folder || dst.folder) return { error: "Copy one file at a time: give file paths, not folders (listFiles shows what is in a folder)." };
        for (const s of [src.scope, dst.scope]) if (s.kind === "app" && !ctx.apps?.hasApp(s.app)) return { error: `No app named "${s.app}".` };
        if (trashedFileName(src) === trashedFileName(dst)) return { error: "from and to are the same file." };
        const there = await filesApi(ctx, "HEAD", apiPath(f));
        if (there.status === 404) return { error: `No file ${f}.` };
        if (!there.ok) return { error: await apiError(there, "Couldn't find the file.") };
        // A file at the target: to the trash first (deleteFile's way)
        let trashed: { id: string; line: string }[] | undefined;
        const old = await filesApi(ctx, "HEAD", apiPath(t));
        if (old.ok) {
          const del = await filesApi(ctx, "DELETE", apiPath(t));
          const out = (await del.json()) as { trashed?: { id: string; line: string }[]; error?: string };
          if (!del.ok) return { error: `${t} is there already and couldn't go to the trash: ${String(out.error || "try again")}` };
          trashed = out.trashed;
        } else if (old.status !== 404) return { error: await apiError(old, "Couldn't check the target.") };
        const res = await filesApi(ctx, "PUT", apiPath(t), { "x-copy-from": apiPath(f).slice(1) });
        const out = (await res.json()) as { saved?: { size: number; contentType: string }; error?: string };
        if (!res.ok || !out.saved) {
          const back = trashed?.[0] ? ` The earlier ${t} is in the trash: restoreFromTrash {id: "${trashed[0].id}"} puts it back.` : "";
          return { error: String(out.error || "Not copied.") + back };
        }
        const live = dst.scope.kind === "app" && dst.scope.env === "production";
        return {
          copied: { from: f, to: t, bytes: out.saved.size, contentType: out.saved.contentType },
          page: pageOf(ctx, t),
          ...(trashed ? { trashed } : {}),
          note: dst.scope.kind === "app" ? `The ${live ? "live" : "preview"} app reads it with env.FILES.get("${dst.path}").` : "A company file: the founder sees it on their dashboard."
        };
      }
    }),
    deleteFile: tool({
      description:
        "Delete a file or document by its path: it stays in the trash 7 days (restoreFromTrash). A live app's own files are its data: only when the founder asked.",
      inputSchema: z.object({ path: z.string().describe('As listFiles shows it, e.g. "reports/q3.pdf"') }),
      execute: async ({ path }) => {
        const p = String(path || "").trim().replace(/^\/+/, "");
        const docs = documentsAt(ctx.sql, p);
        const target = parseFilesTarget(apiPath(p));
        // A file at the path goes first; the document there stays (deleteFile again)
        if (ctx.env?.FILES && !("error" in target) && !target.folder) {
          // (not between the steps of a bash command: queue.ts)
          const res = await oneAtATime(ctx.companyId, () => filesApi(ctx, "DELETE", apiPath(p)));
          if (!res) return { error: STILL_RUNNING };
          const out = (await res.json()) as Record<string, unknown>;
          if (res.ok) return docs.length ? { ...out, documentNote: `A document has the same path and stays: deleteFile ${JSON.stringify(p)} again deletes it.` } : out;
          if (res.status === 404 && !docs.length) return { error: `No file or document ${p} (listFiles shows a folder).` };
          if (res.status !== 404) return { error: String(out.error || "Not deleted.") };
        }
        if (!docs.length) {
          if (!ctx.env?.FILES) return { error: `No document ${p} (listFiles shows a folder).` };
          return { error: "error" in target ? target.error : target.folder ? "Give a file or document, not a folder (deleteFile takes a folder)." : `No file or document ${p} (listFiles shows a folder).` };
        }
        // The document(s) at the path, into the trash as deleteDocuments does
        const out = trashDocuments(ctx.sql, { ids: docs.map((d) => d.id) }, ctx.mcp ? "mcp" : "ai");
        if ("error" in out) return out;
        ctx.onDataChange?.("document");
        ctx.onDataChange?.("trash");
        return {
          deleted: p,
          kind: "document",
          trashed: out.trashed,
          note: `In the trash until ${out.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${out.trashed[0].id}"} puts it back.`
        };
      }
    })
  };

  /** copyFile from a document: to another document path (what is there
   *  keeps its earlier version in the trash, as writeFile), or to an app's
   *  files (apps/<app>/<env>/<path>). */
  async function copyDocument(doc: { id: string; title: string; content: string; created_at: string }, from: string, to: string) {
    if (!to) return { error: "to: give the new path, e.g. posts/launch.png." };
    if (from === to) return { error: "from and to are the same document." };
    const bytes = documentBytes(doc);
    // Into an app's files; an image, font, PDF or audio document from
    // before: into company files (binary files are files: doc-files.ts)
    const dst = parseFilesTarget(apiPath(to));
    const binary = isBase64Title(doc.title);
    if (!("error" in dst) && !dst.folder && (dst.scope.kind === "app" || binary)) {
      if (!ctx.env?.FILES) return noFiles;
      if (dst.scope.kind === "app" && !ctx.apps?.hasApp(dst.scope.app)) return { error: `No app named "${dst.scope.app}".` };
      if (dst.scope.kind === "company" && extType(from) !== extType(to)) return { error: `to: ${from} is ${isImageTitle(from) ? "an image" : "binary"} (${imageContentType(from)}): keep its kind of extension.` };
      let trashed: { id: string; line: string }[] | undefined;
      const old = await filesApi(ctx, "HEAD", apiPath(to));
      if (old.ok) {
        const del = await filesApi(ctx, "DELETE", apiPath(to));
        const o = (await del.json()) as { trashed?: { id: string; line: string }[]; error?: string };
        if (!del.ok) return { error: `${to} is there already and couldn't go to the trash: ${String(o.error || "try again")}` };
        trashed = o.trashed;
      }
      const type = isBase64Title(doc.title) ? imageContentType(doc.title) : "text/plain; charset=utf-8";
      const res = await filesApi(ctx, "PUT", apiPath(to), { "content-type": type }, bytes);
      const out = (await res.json()) as { saved?: { size: number; contentType: string }; error?: string };
      if (!res.ok || !out.saved) return { error: String(out.error || "Not copied.") };
      return {
        copied: { from, to, bytes: out.saved.size, contentType: out.saved.contentType, kind: "file" },
        page: pageOf(ctx, to),
        ...(trashed ? { trashed } : {}),
        note: dst.scope.kind === "app" ? `The ${dst.scope.env === "production" ? "live" : "preview"} app reads it with env.FILES.get("${dst.path}").` : `A company file at ${to}${/^apps\//.test(to) ? ": online with the app's next deployApp" : ""}. ${from} stays (deleteFile removes it).`
      };
    }
    // To another document
    const bad = newTitleError(to);
    if (bad || to.endsWith("/")) return { error: `to: ${bad || "give a file name, not a folder"}.` };
    if (extType(from) !== extType(to)) {
      return { error: isBase64Title(from) ? `to: ${from} is ${isImageTitle(from) ? "an image" : "binary"} (${imageContentType(from)}): keep its kind of extension.` : "to: a text document can't become an image, font, PDF or audio." };
    }
    const existing = documentsAt(ctx.sql, to);
    const at = existing[existing.length - 1];
    let trashed: { id: string; line: string }[] | undefined;
    let id: string;
    if (at) {
      if (String(at.content) === String(doc.content)) return { copied: { from, to, bytes: bytes.byteLength, kind: "document", id: at.id }, page: pageOf(ctx, to), unchanged: true };
      if (ctx.mcp) {
        const k = await keepEditVersion(ctx.sql, ctx.db, ctx.mcp.grantId, at);
        if ("error" in k) return { error: `Not copied: ${k.error}` };
        trashed = k.trashed;
        if (k.trashed) ctx.onDataChange?.("trash");
      }
      ctx.sql.exec("UPDATE document SET content = ? WHERE id = ?", doc.content, at.id);
      id = at.id;
    } else {
      id = crypto.randomUUID();
      ctx.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, to, doc.content, new Date().toISOString());
    }
    if (ctx.mcp) markMcpDocuments(ctx.sql, [id]);
    ctx.onDataChange?.("document");
    return {
      copied: { from, to, bytes: isBase64Title(to) ? base64Bytes(String(doc.content)) : bytes.byteLength, kind: "document", id },
      page: pageOf(ctx, to),
      ...(trashed ? { trashed } : {}),
      note: `A document: ${isImageTitle(to) ? "payload.media takes its path" : "readFile reads it by id"}. ${from} stays (deleteFile removes it).`
    };
  }
}

/** One download of a link (its signature names it), counted in daily_cap
 *  under the day the link was made: false once FILE_LINK_USES are used. */
async function useFileLink(db: D1Database, sig: string, madeAt: number): Promise<boolean> {
  const day = new Date(madeAt).toISOString().slice(0, 10);
  const row = await db
    .prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?1, ?2, 1) ON CONFLICT(day, kind) DO UPDATE SET n = n + 1 WHERE n < ?3 RETURNING n`)
    .bind(day, `mcp_file_link:${sig}`, FILE_LINK_USES)
    .first();
  return !!row;
}

/** GET /mcp/file/<token> on the platform host (worker.ts). */
export async function handleMcpFileLink(request: Request, env: Env, url: URL): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" } });
  if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "Use GET.");
  const m = url.pathname.slice(FILE_LINK_PATH.length).match(/^([A-Za-z0-9_-]{10,2000})\.([A-Za-z0-9_-]{43})$/);
  if (!m || !env.BETTER_AUTH_SECRET || !same(await hmac(env.BETTER_AUTH_SECRET, m[1]), m[2])) return fail(404, "This link doesn't work.");
  let d: LinkData;
  try {
    d = JSON.parse(new TextDecoder().decode(fromB64url(m[1])));
  } catch {
    return fail(404, "This link doesn't work.");
  }
  if (!d || typeof d.e !== "number" || d.e < Date.now()) return fail(410, "This link expired: ask for a new one (listFiles with its path).");
  // Its maker (the grant's user, or the person an app made it for) still in
  // the company (any role: members.ts); the plan is the owner's
  const maker = typeof d.g === "string" && d.g ? (await usableGrant(env, d.g))?.user_id : typeof d.u === "string" && d.u ? d.u : null;
  const owner = maker && (await companyWithRole<{ user_id: string }>(env.DB, String(d.c), maker, "member", "c.user_id"));
  if (!maker || !owner) return fail(404, "This link doesn't work any more.");
  // Downloads are counted per link, on the day it was made (a link that
  // crosses midnight keeps its count); HEAD only answers headers, uncounted
  if (request.method === "GET" && !(await useFileLink(env.DB, m[2], d.e - FILE_LINK_TTL_MS))) return fail(410, "This link was used up: ask for a new one (listFiles with its path).");
  const t = parseFilesTarget(apiPath(String(d.p)));
  if ("error" in t || t.folder) return fail(404, "This link doesn't work.");
  if (!env.FILES) return fail(503, "Files aren't available right now.");
  const billing = await env.DB.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`).bind(owner.user_id).first<{ subscription_status: string }>().catch(() => null);
  try {
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId: String(d.c), tier: billing?.subscription_status === "active" ? "paid" : "free", scope: t.scope });
    const f = request.method === "HEAD" ? await files.head(t.path) : await files.get(t.path);
    if (!f) return fail(404, "This file doesn't exist (anymore).");
    const res = download(f, { attachment: true });
    res.headers.set("Referrer-Policy", "no-referrer");
    res.headers.set("X-Robots-Tag", "noindex");
    return res;
  } catch (e) {
    if (e instanceof FilesError) return fail(e.status, e.message);
    console.error("file link failed", String((e as Error)?.message || e).slice(0, 200));
    return fail(500, "Something went wrong. Try again.");
  }
}
