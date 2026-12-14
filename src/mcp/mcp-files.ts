// Company files (R2, files.ts) for outside agents (MCP), as the founder has
// them on the dashboard's Files box: listFiles (the company's files and an
// app's files, with the bytes they use), fileLink (a download link the founder or
// the agent's shell opens), copyFile and deleteFile. Uploads are
// uploadLink's (mcp-upload.ts).
//
// Documents by path, next to the files: an upload keeps text and small
// images as documents (the company DO), larger or binary ones as files, so
// the AI sees one folder of both. listFiles lists a folder's documents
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
// it names the company, the grant and the path. Each download checks the
// signature, the time, that the grant is still live and that its user still
// owns the company, then streams the file as an attachment (files.ts
// download: never runs as a page).
import { tool } from "ai";
import { z } from "zod/v4";
import { appFilesSize, fileQuotaBytes, FilesError, ScopedFiles, type FileInfo, download, handleFilesApi, parseFilesTarget, trashedFileName, usedBytes, type FilesTier } from "../capabilities/files/files";
import { addTrash, trashDocuments } from "../platform/trash";
import { companyWithRole } from "../platform/members";
import { markMcpDocuments, newTitleError } from "../platform/doc-store";
import { base64Bytes, imageContentType, isBase64Title, isImageTitle } from "../capabilities/files/images";
import { STILL_RUNNING, oneAtATime } from "../capabilities/shell/queue";
import { keepEditVersion } from "./mcp-upload";
import { b64url, fromB64url } from "../platform/encode";
import { liveGrant } from "./mcp-oauth";
import type { ToolContext } from "./tools/context";
import { MUSE_SCAN_MAX, MUSE_SECRET_REFUSAL, inCodeFolder, museFinalRefusal, museReadRefusal, museSecretInBytes, museTokensOf, museWriteBytes } from "./muse-files";
import { isMuseClient, museFilesRefusal } from "./mcp-no-money";
import { museReach } from "./muse-reach";
import type { McpAppStub } from "./mcp-apps";
import type { Env } from "../platform/types";

export const FILE_LINK_PATH = "/mcp/file/";
export const FILE_LINK_TTL_MS = 15 * 60_000;
export const FILE_LINK_USES = 3;
const API = "https://openpolsia.internal/api/files";

/** "reports/q3.pdf" or "apps/shop/production/a.png" as the files API's
 *  path (each segment encoded). */
const apiPath = (path: string) => "/" + String(path).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");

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
  /** grant id */
  g: string;
  /** the path, as in listFiles */
  p: string;
  /** expires (ms) */
  e: number;
}

export async function makeFileLink(secret: string, origin: string, data: LinkData): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify(data)));
  return `${origin}${FILE_LINK_PATH}${payload}.${await hmac(secret, payload)}`;
}

/** The files API in the company DO, for one MCP call. */
function filesApi(ctx: ToolContext, method: string, path: string, headers?: Record<string, string>, body?: Uint8Array<ArrayBuffer>) {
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
        "List what is in a folder: its documents (text, and images uploaded as documents: path, id, kind, size; readFile reads one by id or path) and its files (larger or binary ones such as PDF, zip, video: path, size, type), with the subfolders; an app's files with apps/<app>/<env>/ (env preview or production); the bytes the company's files use (a limit only without a card; with one, storage is billed per MB per day). " +
        "The paths work in payload.media, copyFile and deleteFile; fileLink downloads a file.",
      inputSchema: z.object({
        folder: z.string().default("").describe('A folder ending in "/", "" for the top, or apps/<app>/production/ for a live app\'s files'),
        cursor: z.string().optional().describe("From an earlier answer, for the next page of files")
      }),
      execute: async ({ folder, cursor }) => {
        const f = String(folder || "").trim().replace(/^\/+/, "");
        const dir = f && !f.endsWith("/") ? f + "/" : f;
        // The documents (on the first page only; the cursor pages the files)
        const docs = cursor ? { documents: [] as FolderDocument[], folders: [] as string[], truncated: false } : folderDocuments(ctx.sql, dir);
        // apps/ and apps/<app>/ hold documents; an app's files are under apps/<app>/<env>/
        const app = /^apps\/([^/]+)\/$/.exec(dir)?.[1];
        const docsOnly = dir === "apps/" || !!app;
        const withDocs = (o: Record<string, unknown>) => ({
          folder: dir,
          documents: docs.documents,
          ...o,
          folders: [...new Set([...docs.folders, ...((o.folders as string[]) || [])])].sort(),
          ...(docs.truncated ? { documentsNote: `Only the first ${MAX_LISTED_DOCUMENTS} documents: list a subfolder.` } : {})
        });
        if (!ctx.env?.FILES) return withDocs({ files: [], note: "Files aren't available here: documents only." });
        if (docsOnly) {
          const named = !!app && (ctx.apps?.hasApp(app) || (await appFilesSize(ctx.env, ctx.companyId, app).catch(() => null))?.files);
          return withDocs({ files: [], ...(named ? { note: `The app's files: apps/${app}/preview/ and apps/${app}/production/.` } : {}) });
        }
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
          usedBytes: await usedBytes(ctx.db, ctx.companyId),
          // Free: a fixed limit. Paid: none, billed per MB-day (usage.ts)
          ...(quota !== null ? { quotaBytes: quota } : { storage: "No fixed limit: files are billed per MB per day they are held, from the usage (appUsage)." })
        });
      }
    }),
    fileLink: tool({
      description: `A download link for one company file or app file (a path from listFiles; app files as apps/<app>/<env>/<path>): give it to the founder, or download it with curl -sSfLo <name> '<url>'. Valid ${FILE_LINK_TTL_MS / 60_000} minutes, at most ${FILE_LINK_USES} downloads.`,
      inputSchema: z.object({ path: z.string().describe('e.g. "reports/q3.pdf" or "apps/shop/production/videos/intro.mp4"') }),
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
        // Muse: a file that holds a secret preview address (or is too large
        // to check) gets no link; checked again when it is downloaded
        if (ctx.mcp?.noMoney === "Muse" && ctx.apps) {
          const size = Number(res.headers.get("content-length")) || 0;
          if (size > MUSE_SCAN_MAX) return { error: museFilesRefusal(`a file over ${MUSE_SCAN_MAX / 1024 / 1024} MB gets no link here.`) };
          const got = await filesApi(ctx, "GET", apiPath(p));
          if (!got.ok || museSecretInBytes(new Uint8Array(await got.arrayBuffer()), museTokensOf(ctx))) return { error: MUSE_SECRET_REFUSAL };
        }
        const expires = Date.now() + FILE_LINK_TTL_MS;
        const url = await makeFileLink(ctx.env.BETTER_AUTH_SECRET, ctx.mcp.origin, { c: ctx.companyId, g: ctx.mcp.grantId, p, e: expires });
        return { url, path: p, bytes: Number(res.headers.get("content-length")) || undefined, expiresAt: new Date(expires).toISOString(), note: `At most ${FILE_LINK_USES} downloads. The link reads the file only: it is no page, and stops when this connection is revoked.` };
      }
    }),
    copyFile: tool({
      description:
        "Copy one company file, app file or document to another path, on the server (any size). The way to put a file into a live app: uploads land in an app's preview files and promoteApp copies no files, " +
        "so copy apps/<app>/preview/<path> to apps/<app>/production/<path> (e.g. a product the app sells). A document copies to another document path (e.g. to rename an upload: copy, then deleteFile the old path), or into an app's files. Whatever is at `to` goes to the trash first (restoreFromTrash puts it back).",
      inputSchema: z.object({
        from: z.string().describe('A file from listFiles, e.g. "apps/shop/preview/products/guide.pdf" or "products/guide.pdf"'),
        to: z.string().describe('e.g. "apps/shop/production/products/guide.pdf"')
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
        // Muse: the free plan's bytes a day (muse-files.ts)
        const capped = ctx.mcp?.noMoney === "Muse" ? await museWriteBytes(ctx.db, ctx.sql, ctx.companyId, Number(there.headers.get("content-length")) || 1) : null;
        if (capped) return { error: capped };
        // A file at the target: to the trash first (deleteFile's way)
        let trashed: { id: string; line: string }[] | undefined;
        const lateTarget = museFinalRefusal(ctx, [{ path: t, content: "" }]);
        if (lateTarget) return { error: lateTarget };
        const old = await filesApi(ctx, "HEAD", apiPath(t));
        if (old.ok) {
          const del = await filesApi(ctx, "DELETE", apiPath(t));
          const out = (await del.json()) as { trashed?: { id: string; line: string }[]; error?: string };
          if (!del.ok) return { error: `${t} is there already and couldn't go to the trash: ${String(out.error || "try again")}` };
          trashed = out.trashed;
        } else if (old.status !== 404) return { error: await apiError(old, "Couldn't check the target.") };
        const lateCopy = museFinalRefusal(ctx, [{ path: t, content: "" }]) ?? (ctx.mcp?.noMoney === "Muse" && ctx.apps ? museReadRefusal(ctx.sql, ctx.apps, f) : null);
        if (lateCopy) return { error: lateCopy };
        const res = await filesApi(ctx, "PUT", apiPath(t), { "x-copy-from": apiPath(f).slice(1) });
        const out = (await res.json()) as { saved?: { size: number; contentType: string }; error?: string };
        if (!res.ok || !out.saved) {
          const back = trashed?.[0] ? ` The earlier ${t} is in the trash: restoreFromTrash {id: "${trashed[0].id}"} puts it back.` : "";
          return { error: String(out.error || "Not copied.") + back };
        }
        const live = dst.scope.kind === "app" && dst.scope.env === "production";
        return {
          copied: { from: f, to: t, bytes: out.saved.size, contentType: out.saved.contentType },
          ...(trashed ? { trashed } : {}),
          note: dst.scope.kind === "app" ? `The ${live ? "live" : "preview"} app reads it with env.FILES.get("${dst.path}").` : "A company file: the founder sees it on their dashboard."
        };
      }
    }),
    deleteFile: tool({
      description:
        "Delete one company file, app file or document by its path (as listFiles shows it): it goes to the trash for 7 days (a file still counts, and is billed as storage, until then); restoreFromTrash puts it back. The live app's own files are its data: delete one only when the founder asked.",
      inputSchema: z.object({ path: z.string().describe('e.g. "posts/test-image.png", "reports/q3.pdf" or "apps/shop/preview/old.zip"') }),
      execute: async ({ path }) => {
        const p = String(path || "").trim().replace(/^\/+/, "");
        const docs = documentsAt(ctx.sql, p);
        const target = parseFilesTarget(apiPath(p));
        // A file at the path goes first; the document there stays (deleteFile again)
        if (ctx.env?.FILES && !("error" in target) && !target.folder) {
          // (not between the steps of a bash command: queue.ts)
          // (Muse: the last check, right before: muse-files.ts)
          const res = await oneAtATime(ctx.companyId, async () => {
            const late = museFinalRefusal(ctx, [{ path: p, content: null }]);
            return late ? Response.json({ error: late }, { status: 403 }) : filesApi(ctx, "DELETE", apiPath(p));
          });
          if (!res) return { error: STILL_RUNNING };
          const out = (await res.json()) as Record<string, unknown>;
          if (res.ok) return docs.length ? { ...out, documentNote: `A document has the same path and stays: deleteFile ${JSON.stringify(p)} again deletes it.` } : out;
          if (res.status === 404 && !docs.length) return { error: `No file or document ${p} (listFiles shows a folder).` };
          if (res.status !== 404) return { error: String(out.error || "Not deleted.") };
        }
        if (!docs.length) {
          if (!ctx.env?.FILES) return { error: `No document ${p} (listFiles shows a folder).` };
          return { error: "error" in target ? target.error : target.folder ? "Give a file or document, not a folder (deleteDocuments takes a folder)." : `No file or document ${p} (listFiles shows a folder).` };
        }
        // The document(s) at the path, into the trash as deleteDocuments does
        const late = museFinalRefusal(ctx, [{ path: p, content: null }]);
        if (late) return { error: late };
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
    // Muse: the free plan's bytes a day (muse-files.ts)
    const capped = ctx.mcp?.noMoney === "Muse" ? await museWriteBytes(ctx.db, ctx.sql, ctx.companyId, bytes.byteLength) : null;
    if (capped) return { error: capped };
    // Into an app's files
    const dst = parseFilesTarget(apiPath(to));
    if (!("error" in dst) && !dst.folder && dst.scope.kind === "app") {
      if (!ctx.env?.FILES) return noFiles;
      if (!ctx.apps?.hasApp(dst.scope.app)) return { error: `No app named "${dst.scope.app}".` };
      let trashed: { id: string; line: string }[] | undefined;
      const lateTarget = museFinalRefusal(ctx, [{ path: to, content: "" }], [String(doc.content)]);
      if (lateTarget) return { error: lateTarget };
      const old = await filesApi(ctx, "HEAD", apiPath(to));
      if (old.ok) {
        const del = await filesApi(ctx, "DELETE", apiPath(to));
        const o = (await del.json()) as { trashed?: { id: string; line: string }[]; error?: string };
        if (!del.ok) return { error: `${to} is there already and couldn't go to the trash: ${String(o.error || "try again")}` };
        trashed = o.trashed;
      }
      const type = isBase64Title(doc.title) ? imageContentType(doc.title) : "text/plain; charset=utf-8";
      const lateFile = museFinalRefusal(ctx, [{ path: to, content: "" }], [String(doc.content)]);
      if (lateFile) return { error: lateFile };
      const res = await filesApi(ctx, "PUT", apiPath(to), { "content-type": type }, bytes);
      const out = (await res.json()) as { saved?: { size: number; contentType: string }; error?: string };
      if (!res.ok || !out.saved) return { error: String(out.error || "Not copied.") };
      const live = dst.scope.env === "production";
      return {
        copied: { from, to, bytes: out.saved.size, contentType: out.saved.contentType, kind: "file" },
        ...(trashed ? { trashed } : {}),
        note: `The ${live ? "live" : "preview"} app reads it with env.FILES.get("${dst.path}").`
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
      if (String(at.content) === String(doc.content)) return { copied: { from, to, bytes: bytes.byteLength, kind: "document", id: at.id }, unchanged: true };
      if (ctx.mcp) {
        const k = await keepEditVersion(ctx.sql, ctx.db, ctx.mcp.grantId, at);
        if ("error" in k) return { error: `Not copied: ${k.error}` };
        trashed = k.trashed;
        if (k.trashed) ctx.onDataChange?.("trash");
      }
      const late = museFinalRefusal(ctx, [{ path: to, content: String(doc.content) }]);
      if (late) return { error: late };
      ctx.sql.exec("UPDATE document SET content = ? WHERE id = ?", doc.content, at.id);
      id = at.id;
    } else {
      const late = museFinalRefusal(ctx, [{ path: to, content: String(doc.content) }]);
      if (late) return { error: late };
      id = crypto.randomUUID();
      ctx.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, to, doc.content, new Date().toISOString());
    }
    if (ctx.mcp) markMcpDocuments(ctx.sql, [id]);
    ctx.onDataChange?.("document");
    return {
      copied: { from, to, bytes: isBase64Title(to) ? base64Bytes(String(doc.content)) : bytes.byteLength, kind: "document", id },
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
  if (!d || typeof d.e !== "number" || d.e < Date.now()) return fail(410, "This link expired: ask for a new one (fileLink).");
  const grant = await liveGrant(env.DB, String(d.g));
  // Its maker still in the company (any role: members.ts); the plan is the owner's
  const owner = grant && (await companyWithRole<{ user_id: string }>(env.DB, String(d.c), grant.user_id, "member", "c.user_id"));
  if (!grant || !owner) return fail(404, "This link doesn't work any more.");
  // Downloads are counted per link, on the day it was made (a link that
  // crosses midnight keeps its count); HEAD only answers headers, uncounted
  if (request.method === "GET" && !(await useFileLink(env.DB, m[2], d.e - FILE_LINK_TTL_MS))) return fail(410, "This link was used up: ask for a new one (fileLink).");
  const t = parseFilesTarget(apiPath(String(d.p)));
  if ("error" in t || t.folder) return fail(404, "This link doesn't work.");
  if (!env.FILES) return fail(503, "Files aren't available right now.");
  const billing = await env.DB.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`).bind(owner.user_id).first<{ subscription_status: string }>().catch(() => null);
  try {
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId: String(d.c), tier: billing?.subscription_status === "active" ? "paid" : "free", scope: t.scope });
    // Muse's link: checked again now, as the files are now (muse-files.ts)
    const muse = isMuseClient(grant) ? await museReach(env.DB, grant.user_id, (id) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as McpAppStub, url.origin) : null;
    if (muse && inCodeFolder(String(d.p), muse.folders[String(d.c)] ?? [])) return fail(403, museFilesRefusal("this is a file of an app with code."));
    let f: (FileInfo & { body?: ReadableStream }) | null = request.method === "HEAD" ? await files.head(t.path) : await files.get(t.path);
    if (!f) return fail(404, "This file doesn't exist (anymore).");
    if (muse && f.body) {
      if (f.size > MUSE_SCAN_MAX) {
        await f.body.cancel().catch(() => {});
        return fail(403, museFilesRefusal(`a file over ${MUSE_SCAN_MAX / 1024 / 1024} MB isn't sent here.`));
      }
      const bytes = new Uint8Array(await new Response(f.body).arrayBuffer());
      if (museSecretInBytes(bytes, muse.tokens)) return fail(403, MUSE_SECRET_REFUSAL);
      // (the bytes checked are the bytes sent)
      f = { ...f, body: new Response(bytes).body! };
    }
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
