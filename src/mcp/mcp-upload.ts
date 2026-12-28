// Uploads for outside agents (MCP): files never go
// through the agent's context. uploadLink {folder, replace?} gives a
// one-time URL on the platform host; the agent's own shell sends the bytes:
//
//   tar czf - -C ./dist . | curl -sS -T - '<url>'           a folder
//   curl -sS -T hero.jpg '<url>?path=images/hero.jpg'        one file
//
// uploadLink {folder, path} gives a URL with ?path= in it already, for one
// file: curl -sS -T hero.jpg '<url>'.
// The link: valid 15 minutes, for one upload, for its grant, company and
// folder; only a hash of its token is stored (mcp_upload, migration 0039).
// The upload (PUT, or POST) is checked in the worker (handleMcpUpload: the
// link not used or expired, the grant still live, its user still the
// owner, the size), then read in the company DO (receiveUpload). The link
// is taken there (takeLink, atomic: a second request is refused, also while
// the first runs) only once what was sent is known to be an upload it can
// save: a request refused before (one file without ?path=, a broken
// archive, a bad path) leaves the link as it was, and one refused after
// (a daily cap) or that saves nothing gives it back. It is unpacked
// with the document rules (doc-store.ts): text files become documents (up
// to MAX_SAVED_DOC_BYTES each, decided by size before anything is
// decoded); images, fonts, PDFs and audio (image-types.ts) become company
// files at the same path, also in an app's folder (doc-files.ts: text in
// the DO, binary in R2), where a deploy takes them; other binary or larger
// files become company files at the same path (files.ts: its quota and
// MAX_FILE_BYTES), or, under apps/<app>/, that app's preview files
// (env.FILES of the preview; the live app's files are its own data, never
// written from here). An app folder's limits count its documents and
// files. An image larger than MAX_IMAGE_BYTES is refused in an app folder:
// a deploy keeps it as base64 in the version, so its pages couldn't show
// it. Every
// file is stored byte for byte as it was sent.
// Refused: absolute paths, "..", links, devices; at most
// MAX_UPLOAD_ENTRIES entries and MAX_UPLOAD_BYTES sent and unpacked, and
// MCP_UPLOAD_BYTES_PER_DAY per company per day (caps.ts). Nothing is lost:
// the earlier versions of documents it changes and of the binary files it
// replaces, and with replace the folder's documents and binary files that
// aren't in the upload, go to the trash as one entry (restoring it undoes
// the upload); another file it replaces goes to the trash first. Earlier versions have a cap a day
// (MCP_VERSIONS_PER_DAY). Saved documents are marked as an outside agent's
// (document_source): the company AI reads them as untrusted. The answer
// lists saved and notSaved ({path, reason}) as justBash
// does, and the company chat gets one note ("An outside agent (MCP)
// uploaded 12 files to `apps/blog/`.").
import { base64TypeOf, binaryFitsPath, isBase64Path, isBinaryPath } from "../capabilities/files/image-types";
import { emailOf, recordAudit, signInOf } from "../platform/audit";
import { tool } from "ai";
import { z } from "zod/v4";
import { MCP_UPLOAD_BYTES_PER_DAY, MCP_VERSIONS_PER_DAY, reserveDailyAmount } from "../platform/caps";
import { dailyLimit, payLifts, uploadsLifted } from "../platform/paid-limits";
import { b64url, sha256Hex } from "../platform/encode";
import { hostBlockReason, readCapped } from "../platform/net-guard";
import { MAX_IMAGE_BYTES, MAX_SAVED_DOC_BYTES, imageKindError, isImagePath, markMcpDocuments, newTitleError, sqlDocStore, strictUtf8, type FolderLimit, type NotSaved } from "../platform/doc-store";
import { FilesError, MAX_FILE_BYTES, ScopedFiles, maxFileBytes, sizeLabel, trashedFileName } from "../capabilities/files/files";
import { r2S3Ready } from "../platform/r2-presign";
import { SESSION_MS, largeUploadCommand } from "./mcp-upload-large";
import { MovableFiles } from "../capabilities/files/copy-object";
import { FILE_BUSY, oneAtATime } from "../capabilities/shell/queue";
import { docFilePathError, docFiles, folderDocFileSizes, listDocFiles, moveDocsIntoEntry, noteEntryFiles, trashDocFilesInto, trashFolder } from "../capabilities/files/doc-files";
import { MAX_TRASH_DOCUMENTS, addTrash, trashReplaced, trashRow, type Trashed } from "../platform/trash";
import { chatAt, chatNote } from "../platform/chat-note";
import { ByteReader, TarError, gunzip, isGzip, isTar, readTar } from "./tar";
import { issuerOf } from "./mcp-oauth";
import { usableGrant } from "../platform/claude-org";
import { actingAs, companyAccess } from "./mcp-account";
import { trialGrantUsable } from "./mcp-trial";
import { argsSummary, logMcpCall, redactError } from "./mcp";
import { MCP_NOTE_LABEL } from "./mcp-note";
import { noteValue, type McpCaller, type McpDeps } from "./mcp-tools";
import type { ToolContext } from "./tools/context";
import { MAX_APP_BYTES_PAID, MAX_APP_FILES } from "../capabilities/hosting/apps";
import type { Env } from "../platform/types";
import { companyDo } from "../platform/company-region";
import { LARGE_STAGING_FOLDER, filesEverywhere } from "../platform/region-files";

/** App folders keep the limits deployApp checks (apps.ts; the larger,
 *  paid size here: deployApp holds a free company to its own). */
export const appFolderLimit: FolderLimit = (title) => {
  const m = title.match(/^apps\/([a-z0-9-]{2,30})\//);
  if (!m || m[1].includes("--")) return null;
  return { folder: `apps/${m[1]}`, maxFiles: MAX_APP_FILES, maxBytes: MAX_APP_BYTES_PAID };
};

export const UPLOAD_PATH = "/mcp/upload/";
export const UPLOAD_TTL_MS = 15 * 60_000;
/** One upload: what is sent, and what it unpacks to (half a day's) */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_ENTRIES = 1000;
const MB = 1024 * 1024;
const TOKEN = /^opup_[A-Za-z0-9_-]{43}$/;
export const hashOf = (token: string) => sha256Hex("mcp-upload:" + token);

/** The folder as stored: no slashes around it, "" for the top. */
export function cleanFolder(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^\/+|\/+$/g, "");
}

/** Why this can't be an upload folder, or null. */
export function uploadFolderError(folder: string, replace: boolean): string | null {
  if (!folder) return replace ? "replace needs a folder (e.g. apps/blog/): it would move every other document to the trash." : null;
  if (replace && folder === "apps") return "replace takes one app's folder (apps/<app>/), not apps/ itself: it would move every other app's documents to the trash.";
  if (/\/\//.test(folder)) return 'The folder has an empty part ("//").';
  const bad = newTitleError(folder + "/x");
  return bad ? `Not a folder of documents: ${bad}.` : null;
}

// ---------- The tool ----------

/** uploadLink (MCP Build only): a one-time upload URL for a folder. */
export function uploadLinkTool(ctx: ToolContext) {
  return tool({
    description:
      "Get a one-time link to upload files or a folder into the company's documents (apps/<app>/ for an app); your shell sends the bytes, never the tool call. " +
      "One file: pass path, and run the answer's curl command. A folder: no path, send a .tar.gz (tar czf - -C ./dist . | curl -sS -T - '<url>'). " +
      `One upload, ${UPLOAD_TTL_MS / 60_000} minutes, up to ${MAX_UPLOAD_BYTES / MB} MB (${MCP_UPLOAD_BYTES_PER_DAY / MB} MB a day per company) and ${MAX_UPLOAD_ENTRIES} files; the answer's largeFiles command takes files up to ${sizeLabel(maxFileBytes("paid"))} with a card, ${sizeLabel(MAX_FILE_BYTES)} without. ` +
      "Where files land, replace and the trash: readSkill start-my-business, file apps.md. App documents are online after the next deployApp.",
    inputSchema: z.object({
      folder: z.string().describe('Folder of documents, e.g. "apps/blog/" ("" for the top)'),
      replace: z.boolean().optional().describe("A folder only: its documents not in the upload go to the trash"),
      path: z.string().optional().describe('One file: its path in the folder, e.g. "images/hero.jpg"')
    }),
    execute: async ({ folder: raw, replace, path: rawPath }) => {
      if (!ctx.mcp) return { error: "Uploads are for connected agents (MCP) only." };
      const folder = cleanFolder(raw);
      const bad = uploadFolderError(folder, !!replace);
      if (bad) return { error: bad };
      let path: string | null = null;
      if (rawPath !== undefined && rawPath.trim() !== "") {
        if (replace) return { error: "replace takes a whole folder (.tar.gz): leave out path, or replace." };
        const rel = relPath(rawPath.trim());
        if (rel === null) return { error: 'path is the file\'s path in the folder, e.g. "video.mp4".' };
        if (typeof rel !== "string") return { error: `path: ${rel.reason}.` };
        const titleBad = newTitleError(folder ? `${folder}/${rel}` : rel);
        if (titleBad) return { error: `path: ${titleBad}.` };
        path = rel;
      }
      const token = "opup_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
      const expires = Date.now() + UPLOAD_TTL_MS;
      await ctx.db
        .prepare(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, replace, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(await hashOf(token), ctx.mcp.grantId, ctx.companyId, folder, replace ? 1 : 0, new Date().toISOString(), expires)
        .run();
      const link = `${ctx.mcp.origin}${UPLOAD_PATH}${token}`;
      const shown = folder ? folder + "/" : "(the top)";
      const expiresAt = new Date(expires).toISOString();
      const once = `One upload, within ${UPLOAD_TTL_MS / 60_000} minutes; a refused upload doesn't use the link.`;
      // Large files, straight to R2 by signed links (mcp-upload-large.ts):
      // company files only, not with replace
      const large = !replace && folder !== "apps" && !folder.startsWith("apps/") && r2S3Ready(ctx.env);
      if (path) {
        const url = `${link}?path=${encodeURIComponent(path).replace(/%2F/g, "/")}`;
        return {
          url,
          folder: shown,
          path,
          expiresAt,
          command: `curl -sS -T <your file> '${url}'`,
          note: `${once} The URL takes one file, saved as ${folder ? folder + "/" : ""}${path}; for a folder, get a link without path.${large ? ` Over ${MAX_UPLOAD_BYTES / MB} MB: get a link without path; its answer has the command for large files.` : ""}`
        };
      }
      return {
        url: link,
        folder: shown,
        replace: !!replace,
        expiresAt,
        command: `tar czf - -C <your folder> . | curl -sS -T - '${link}'`,
        ...(replace ? {} : { oneFile: `curl -sS -T <your file> '${link}?path=<path in the folder, e.g. video.mp4>'` }),
        ...(large
          ? {
              largeFiles: largeUploadCommand(link),
              largeNote: `Files over ${MAX_UPLOAD_BYTES / MB} MB, or very many: largeFiles instead, one shell command (your folder's path in place of <your folder>). Each file goes straight to storage (up to ${sizeLabel(maxFileBytes("paid"))} a file with a card, ${sizeLabel(MAX_FILE_BYTES)} without), small text files as one .tar.gz to this link (they may be documents), then it says what was saved. Its links work ${SESSION_MS / 3600_000} hours.`
            }
          : {}),
        note: `${once} On macOS, COPYFILE_DISABLE=1 before tar leaves out the ._ files.${replace ? "" : " A file sent without ?path= must be a .tar.gz."}`
      };
    }
  });
}

// ---------- writeFile's fromUrl: a public file, fetched here ----------

/** The most fetched, in bytes (counted while it streams); the time it may
 *  take, redirects included; the redirects followed */
export const FROM_URL_MAX_BYTES = 10 * MB;
export const FROM_URL_MS = 20_000;
export const FROM_URL_REDIRECTS = 3;

/** Why this address isn't fetched, or null: https on the default port, no
 *  user name, a public host name (no IP address, no private or metadata
 *  name, none of ours: net-guard.ts) */
export function fromUrlBlockReason(u: URL): string | null {
  if (u.protocol !== "https:") return "only https:// addresses";
  if (u.username || u.password) return "no user name or password in the address";
  if (u.port && u.port !== "443") return "only the default port";
  return hostBlockReason(u.hostname)?.replace("isn't reachable from bash", "isn't fetched") ?? null;
}

/** A public file's bytes (writeFile fromUrl): each redirect's address
 *  checked again (redirect: "manual"), the size counted while it streams,
 *  one timeout for all of it. The type is decided later, from the bytes. */
export async function fetchPublicFile(raw: string, fetcher: typeof fetch = (...a) => fetch(...a)): Promise<{ bytes: Uint8Array; contentType: string } | { error: string }> {
  const signal = AbortSignal.timeout(FROM_URL_MS);
  let url = String(raw || "").trim();
  for (let hop = 0; ; hop++) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return { error: "Not fetched: fromUrl isn't an address (https://...)." };
    }
    const bad = fromUrlBlockReason(u);
    if (bad) return { error: `Not fetched: ${bad}${hop ? ` (the address redirected to ${u.host})` : ""}.` };
    let res: Response;
    try {
      res = await fetcher(u.toString(), { redirect: "manual", signal, headers: { accept: "*/*", "user-agent": "Mozilla/5.0 (compatible; file-fetch/1.0)" } });
    } catch {
      return { error: signal.aborted ? `Not fetched: no answer within ${FROM_URL_MS / 1000} seconds.` : `Not fetched: ${u.host} couldn't be reached.` };
    }
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {});
      const to = res.headers.get("location");
      if (!to || hop >= FROM_URL_REDIRECTS) return { error: `Not fetched: ${to ? `more than ${FROM_URL_REDIRECTS} redirects` : `${u.host} answered ${res.status} without an address`}.` };
      url = new URL(to, u).toString();
      continue;
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return { error: `Not fetched: ${u.host} answered ${res.status}. Is it a public address?` };
    }
    const tooLarge = new Error("too large");
    try {
      return { bytes: await readCapped(res, FROM_URL_MAX_BYTES, () => tooLarge), contentType: res.headers.get("content-type") || "" };
    } catch (e) {
      return { error: e === tooLarge ? `Not fetched: larger than ${FROM_URL_MAX_BYTES / MB} MB.` : signal.aborted ? `Not fetched: not all of it within ${FROM_URL_MS / 1000} seconds.` : "Not fetched: the download broke off." };
    }
  }
}

/** Fetches by address a company may make a day (UTC; key
 *  from_url:<companyId>), refused ones too; paidCeiling when paid */
export const FROM_URL_PER_DAY = 100;

/** A path fromUrl may save at: images, fonts, PDFs and audio (their bytes
 *  are checked on saving), or plain text that never runs as a page */
export const fromUrlPath = (path: string) => isBase64Path(path) || /\.(md|txt|csv)$/i.test(path);

/** A web page instead of the file (an image's page, a login or an error
 *  page) */
export function pageInsteadOfFile(contentType: string, bytes: Uint8Array): boolean {
  if (/^\s*text\/html/i.test(contentType)) return true;
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

// ---------- writeFile over MCP ----------

/** Before an outside agent changes a document (writeFile with an id): its
 *  earlier version goes to the trash, restoring it undoes the edit.
 *  Repeated edits of one document by one grant within an hour keep only
 *  the first earlier version (that entry), so the trash isn't flooded.
 *  Counted per grant and day (MCP_VERSIONS_PER_DAY). */
export async function keepEditVersion(sql: any, db: D1Database, grantId: string, existing: EditedDocument): Promise<KeptVersion> {
  const keep = await editVersion(sql, db, grantId, existing.id);
  return "error" in keep ? keep : keep.now(existing);
}
interface EditedDocument {
  id: string;
  title: string;
  content: string;
  created_at: string;
}
export type KeptVersion = { trashId: string; trashed?: Trashed[] } | { error: string };

/** The same in two steps, for a caller that checks the document again after
 *  the wait on D1 (writeFile, editFile): this takes one of the day's
 *  versions, now() puts the document in the trash without waiting. A write
 *  refused in between leaves nothing in the trash. */
export async function editVersion(sql: any, db: D1Database, grantId: string, docId: string): Promise<{ now: (doc: EditedDocument) => KeptVersion } | { error: string }> {
  const since = new Date(Date.now() - EDIT_COALESCE_MS).toISOString();
  const open = () =>
    [...sql.exec(
      "SELECT id FROM trash WHERE kind = 'document' AND deleted_by = 'mcp' AND deleted_at >= ? AND json_extract(data, '$.editOf') = ? AND json_extract(data, '$.grant') = ? ORDER BY deleted_at DESC LIMIT 1",
      since,
      String(docId),
      grantId
    )][0] as { id: string } | undefined;
  if (!open() && !(await reserveDailyAmount(db, `mcp_versions:${grantId}`, 1, MCP_VERSIONS_PER_DAY))) {
    return { error: `the earlier version would go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} earlier versions a day (UTC). Try again tomorrow, or write it under a new path.` };
  }
  return {
    now: (doc) => {
      // (another call of this connection may have kept one meanwhile)
      const at = open();
      if (at) return { trashId: String(at.id) };
      const t = trashReplaced(sql, { moved: [], versions: [doc], added: [String(doc.id)] }, "mcp", `an outside agent's edit of ${String(doc.title).slice(0, 200)}`, {
        editOf: String(doc.id),
        grant: grantId
      });
      if ("error" in t) return t;
      return { trashId: t.trashed[0].id, trashed: t.trashed };
    }
  };
}
const EDIT_COALESCE_MS = 3600_000;

// ---------- The upload: the worker's side ----------

export interface UploadRequest {
  folder: string;
  replace: boolean;
  /** One file at this path in the folder (?path=), instead of a tar */
  path?: string | null;
  /** The drop zone (uploadFiles, mcp-upload-files.ts): one file per
   *  request, so a changed document keeps its earlier version as an edit
   *  does (keepEditVersion: one entry per document, repeated uploads within
   *  the hour keep the first) and the company log gets one running note per drop
   *  zone (chat_message id noteId) instead of one per file */
  dropZone?: { noteId: string };
  /** uploadLink's link (the hash of its token): taken (takeLink) once what
   *  was sent is known to be an upload that can be saved */
  linkHash?: string;
}
/** One file of an upload */
export interface UploadEntry {
  path: string;
  bytes: Uint8Array;
  photo?: string | null;
}
export interface UploadAnswer {
  status: number;
  body: Record<string, unknown>;
  /** When this upload took uploadLink's link (used_at): the worker gives it
   *  back if the upload is refused after or saves nothing */
  takenAt?: number;
}
/** The company DO's upload method (company-do.ts). */
export interface UploadStub {
  mcpUpload(caller: McpCaller, u: UploadRequest, body: ReadableStream<Uint8Array>): Promise<UploadAnswer>;
}

const answer = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...extra } });

const HOW = "One file: curl -sS -T <file> '<this url>?path=<path in the folder>'. A folder: tar czf - -C <folder> . | curl -sS -T - '<this url>'.";
const USED = "This upload link was used already: each works once. Get a new one with uploadLink.";
const EXPIRED = `This upload link expired (they work ${UPLOAD_TTL_MS / 60_000} minutes). Get a new one with uploadLink.`;
/** Added to an answer that left the link as it was */
const NOT_USED = "The link wasn't used: fix the upload and send it again to the same URL.";

/** Take uploadLink's link (in the company DO, once what was sent is
 *  known to be an upload it can save): atomic, so of two requests with one
 *  link only one gets past here. The time taken, or the refusal. */
async function takeLink(db: D1Database, hash: string): Promise<{ at: number } | UploadAnswer> {
  const at = Date.now();
  const taken = await db.prepare(`UPDATE mcp_upload SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING token_hash`).bind(at, hash).first();
  if (taken) return { at };
  const row = await db.prepare(`SELECT used_at FROM mcp_upload WHERE token_hash = ?`).bind(hash).first<{ used_at: number | null }>();
  return { status: 410, body: { error: row?.used_at ? USED : EXPIRED } };
}

export const REVOKED = "This connection was revoked, or it lost access to the company.";

/** The link's grant as on every MCP request: live, its user still the
 *  owner of the link's company, and an agent trial's only while it is open
 *  (mcp-trial.ts: the kill switch stops its links too). Null: refused. */
export async function linkCaller(env: Env, link: { grant_id: string; company_id: string }, url: URL) {
  const grant = await usableGrant(env, link.grant_id, link.company_id);
  const owned = grant && (await trialGrantUsable(env, grant)) ? await companyAccess(env.DB, grant.user_id, link.company_id) : null;
  if (!grant || !owned) return null;
  const caller: McpCaller = { userId: grant.user_id, grantId: grant.id, client: grant.client_name, origin: issuerOf(env, url), ...(await actingAs(env.DB, grant.user_id, owned)) };
  return { grant, owned, caller };
}

/** PUT (or POST) /mcp/upload/<token> on the platform host (POST
 *  <token>/sign and <token>/done: mcp-upload-large.ts). */
export async function handleMcpUpload(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  if (request.method !== "PUT" && request.method !== "POST") {
    drop();
    return answer({ error: `Upload with PUT. ${HOW}` }, 405, { Allow: "PUT, POST" });
  }
  const token = url.pathname.slice(UPLOAD_PATH.length);
  if (!TOKEN.test(token)) {
    drop();
    return answer({ error: "Unknown upload link." }, 404);
  }
  const hash = await hashOf(token);
  // Checked here, taken in the DO once the upload is known to be good
  // (takeLink): a refused request doesn't use the link
  const link = await env.DB.prepare(`SELECT grant_id, company_id, folder, replace, expires_at, used_at FROM mcp_upload WHERE token_hash = ?`)
    .bind(hash)
    .first<{ grant_id: string; company_id: string; folder: string; replace: number; expires_at: number; used_at: number | null }>();
  if (!link) {
    drop();
    return answer({ error: "Unknown upload link." }, 404);
  }
  if (link.used_at || Number(link.expires_at) <= Date.now()) {
    drop();
    return answer({ error: link.used_at ? USED : EXPIRED }, 410);
  }
  const who = await linkCaller(env, link, url);
  if (!who) {
    drop();
    return answer({ error: REVOKED }, 403);
  }
  const { grant, owned } = who;
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > MAX_UPLOAD_BYTES) {
    drop();
    return answer({ error: `An upload can be at most ${MAX_UPLOAD_BYTES / MB} MB.`, link: NOT_USED }, 413);
  }
  if (!request.body || length === "0") return answer({ error: `Nothing was sent. ${HOW}`, link: NOT_USED }, 400);

  const u: UploadRequest = { folder: link.folder, replace: link.replace === 1, path: url.searchParams.get("path"), linkHash: hash };
  const caller = who.caller;
  const stub = companyDo(env, owned.id) as unknown as UploadStub;
  const started = Date.now();
  let out: UploadAnswer;
  let threw = false;
  try {
    out = await stub.mcpUpload(caller, u, request.body);
  } catch (e) {
    // It may have been saved in part: a link taken stays used
    threw = true;
    console.error("mcp upload failed", String((e as Error)?.message || e).slice(0, 200));
    out = { status: 500, body: { error: "Something went wrong on our side. Get a new link and try again in a minute." } };
  }
  const saved = Array.isArray(out.body.saved) ? out.body.saved.length : 0;
  const notSaved = Array.isArray(out.body.notSaved) ? out.body.notSaved.length : 0;
  // Refused, or nothing done (no file saved, none the same, nothing moved
  // to the trash): the link goes back if this request took it (else it was
  // never taken). A 410 is the link's own answer (used, or expired).
  const trashed = Array.isArray(out.body.trashed) && out.body.trashed.length > 0;
  if (!threw && out.status !== 410 && (out.status >= 400 || (!saved && !out.body.unchanged && !trashed))) {
    if (out.takenAt) {
      await env.DB.prepare(`UPDATE mcp_upload SET used_at = NULL WHERE token_hash = ? AND used_at = ?`)
        .bind(hash, out.takenAt)
        .run()
        .catch((e) => console.error("mcp upload link not given back", String(e).slice(0, 200)));
    }
    out.body.link = NOT_USED;
  }
  // In the call log like a tool call ("upload")
  const uploadError = out.status < 400 ? null : redactError(typeof out.body.error === "string" ? out.body.error : `HTTP ${out.status}`);
  ctx.waitUntil(
    logMcpCall(env.DB, {
      at: new Date(started).toISOString(),
      companyId: owned.id,
      grantId: grant.id,
      client: grant.client_name,
      tool: "upload",
      args: argsSummary({ folder: u.folder, path: u.path ?? undefined, replace: u.replace, saved, notSaved }),
      ok: out.status < 400,
      ms: Date.now() - started,
      error: uploadError
    })
  );
  // The company's activity (audit.ts): who uploaded what
  if (saved || trashed) {
    ctx.waitUntil(
      (async () =>
        recordAudit(env.DB, {
          companyId: owned.id,
          kind: "mcp",
          actorId: grant.user_id,
          label: await emailOf(env.DB, grant.user_id),
          via: grant.client_name,
          signedIn: signInOf(grant.client_id),
          action: "upload",
          detail: argsSummary({ folder: u.folder, path: u.path ?? undefined, replace: u.replace, saved, trashed }),
          ok: out.status < 400
        }))()
    );
  }
  return answer(out.body, out.status);
}

/** The daily cron: links a day after they expired (a large upload's
 *  session once it is closed: mcp-upload-large.ts), and their files. */
/** Everything a large upload link's PUTs may have written: its staging
 *  folder (a link signed again leaves the old URL working: what a late PUT
 *  wrote is under it too) */
export async function deleteLinkStaging(bucket: R2Bucket, companyId: string, linkHash: string): Promise<void> {
  const prefix = `${LARGE_STAGING_FOLDER}/${companyId}/${linkHash.slice(0, 16)}/`;
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const l = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const keys = l.objects.map((o) => o.key).filter((k) => k.startsWith(prefix));
    if (keys.length) await bucket.delete(keys);
    if (!l.truncated) break;
    cursor = (l as { cursor?: string }).cursor;
  }
}

export async function pruneMcpUploads(db: D1Database, files?: R2Bucket): Promise<void> {
  const cutoff = Date.now() - 86400_000;
  // A large upload link's staging folder, in every region's bucket, first
  if (files) {
    const { results } = await db
      .prepare(`SELECT token_hash, company_id FROM mcp_upload WHERE expires_at < ? AND session_until IS NOT NULL AND closed_at IS NOT NULL LIMIT 2000`)
      .bind(cutoff)
      .all<{ token_hash: string; company_id: string }>();
    for (const r of results || []) for (const b of filesEverywhere(files)) await deleteLinkStaging(b, r.company_id, r.token_hash).catch(() => {});
  }
  await db.prepare(`DELETE FROM mcp_upload WHERE expires_at < ? AND (session_until IS NULL OR closed_at IS NOT NULL)`).bind(cutoff).run();
  // A large upload's parts go with their link, and what their links may
  // still have written (a PUT after the last look) with them, in every
  // region's bucket (a company that moved or is gone): never saved
  for (let i = 0; i < 20; i++) {
    const { results } = await db.prepare(`SELECT token_hash, title, staging_key FROM mcp_upload_part WHERE token_hash NOT IN (SELECT token_hash FROM mcp_upload) LIMIT 500`).all<{ token_hash: string; title: string; staging_key: string | null }>();
    if (!results?.length) break;
    const keys = results.map((r) => r.staging_key).filter((k): k is string => !!k);
    if (keys.length && files) for (const b of filesEverywhere(files)) await b.delete(keys);
    await db.prepare(`DELETE FROM mcp_upload_part WHERE token_hash || char(9) || title IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(results.map((r) => `${r.token_hash}\t${r.title}`))).run();
    if (results.length < 500) break;
  }
}

// ---------- The upload: the company DO's side ----------

/** A path in the archive as a path in the folder, or why not (null: skip
 *  it without a word, like "./"). */
export function relPath(raw: string): string | { reason: string } | null {
  let p = raw;
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/+$/, "");
  if (!p || p === ".") return null;
  if (p.startsWith("/")) return { reason: "absolute paths aren't uploaded" };
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(p)) return { reason: "paths with a backslash or control characters aren't uploaded" };
  if (p.split("/").some((s) => s === "..")) return { reason: 'paths with ".." aren\'t uploaded' };
  return p;
}

const utf8Size = (s: string) => new TextEncoder().encode(s).byteLength;
/** "245 KB", "1.2 MB" (the lines of what landed) */
export const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < MB ? `${Math.round(n / 1024)} KB` : `${Math.round((n / MB) * 10) / 10} MB`);

/** Why an image of this size can't go into an app's folder, or null: it
 *  would be a preview file, no file of the app, so its pages couldn't show
 *  it, on the preview or once live */
export function appImageTooLarge(title: string, size: number): string | null {
  if (size <= MAX_IMAGE_BYTES || !isImagePath(title) || !/^apps\/[^/]+\/./.test(title)) return null;
  return `${Math.round(size / 1024)} KB: an image of an app can be at most ${Math.round(MAX_IMAGE_BYTES / 1024)} KB, or its pages can't show it (preview or live). Make it smaller (fewer pixels, or .webp/.jpg) and upload it again.`;
}

type Planned =
  | { rel: string; title: string; to: "document"; content: string; kind: "text"; bytes: number }
  /** doc: a binary file of the documents (an image, an app's font, PDF or
   *  audio): a company file at its own path, also in an app's folder
   *  (doc-files.ts); else a company file, or under apps/<app>/ that app's
   *  preview files */
  | { rel: string; title: string; to: "file"; data: Uint8Array; why: string; doc?: boolean };

/** Where one file of an upload goes: a document (text) or a file (an
 *  image, a font, PDF or audio file, anything binary or too large for a
 *  document). Decided by its size first, so a file too large to be a
 *  document is never decoded; null: refused (notSaved with `reason`). */
export function planEntry(rel: string, title: string, bytes: Uint8Array): Planned | { reason: string } {
  const kb = Math.round(MAX_SAVED_DOC_BYTES / 1024);
  if (isImagePath(title)) {
    const wrong = imageKindError(title, bytes);
    if (wrong) return { reason: wrong };
    const large = appImageTooLarge(title, bytes.byteLength);
    if (large) return { reason: large };
    return { rel, title, to: "file", data: bytes, why: "an image", doc: true };
  }
  // An app's font, PDF or audio: served from its folder too; a larger one
  // a preview file, as before
  if (isBinaryPath(title) && /^apps\/[^/]+\/./.test(title)) {
    const ext = title.slice(title.lastIndexOf(".") + 1);
    if (!binaryFitsPath(title, bytes)) return { reason: `not a valid .${ext} file${strictUtf8(bytes.subarray(0, 300)) !== null ? " (it is text, probably an error message from the server)" : ""}` };
    if (bytes.byteLength > MAX_IMAGE_BYTES) return { rel, title, to: "file", data: bytes, why: `over the ${Math.round(MAX_IMAGE_BYTES / 1024)} KB an app serves from its folder` };
    return { rel, title, to: "file", data: bytes, why: `a .${ext.toLowerCase()} file`, doc: true };
  }
  if (isBinaryPath(title)) {
    const ext = title.slice(title.lastIndexOf(".") + 1);
    if (!binaryFitsPath(title, bytes)) return { reason: `not a valid .${ext} file${strictUtf8(bytes.subarray(0, 300)) !== null ? " (it is text, probably an error message from the server)" : ""}` };
    return { rel, title, to: "file", data: bytes, why: `a .${ext.toLowerCase()} file`, doc: true };
  }
  // (only its start is looked at: a large file is never decoded whole)
  if (bytes.byteLength > MAX_SAVED_DOC_BYTES) return { rel, title, to: "file", data: bytes, why: startsAsText(bytes) ? `over the ${kb} KB a document holds` : "binary" };
  const text = strictUtf8(bytes);
  if (text === null) return { rel, title, to: "file", data: bytes, why: "binary" };
  return { rel, title, to: "document", content: text, kind: "text", bytes: utf8Size(text) };
}

/** Whether a file starts as text (UTF-8, no NUL) in its first 64 KB; a
 *  character cut at the end doesn't count */
export function startsAsText(bytes: Uint8Array): boolean {
  let end = Math.min(bytes.byteLength, 65536);
  if (end < bytes.byteLength) {
    const cut = end;
    while (end > 0 && cut - end < 3 && (bytes[end - 1] & 0xc0) === 0x80) end--;
    if (end > 0 && bytes[end - 1] >= 0xc0) end--;
  }
  const head = bytes.subarray(0, end);
  return !head.includes(0) && strictUtf8(head) !== null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);

/** Finder's own files: never what someone means to upload */
export const isMacFile = (rel: string) => /(^|\/)(\._[^/]*|\.DS_Store)$/.test(rel);
/** One after the other per file (company and path): what a path holds is
 *  read, kept in the trash and replaced without another upload in between.
 *  The large uploads' /done (mcp-upload-large.ts) takes the same lock.
 *  Null: busy for too long, not done */
export const onePathAtATime = <T>(companyId: string, title: string, fn: () => Promise<T>, waitMs?: number): Promise<T | null> => oneAtATime(`path ${companyId}/${title.normalize("NFC")}`, fn, waitMs);

/** Unpack an upload into the folder (see the top of this file). The worker
 *  checked the link and the grant; this runs in the company DO. body: what
 *  was sent, or the files themselves (writeFile's base64, fromUrl and
 *  screenshotOf: tools/documents.ts). */
export async function receiveUpload(d: McpDeps, caller: McpCaller, u: UploadRequest, body: ReadableStream<Uint8Array> | UploadEntry[]): Promise<UploadAnswer> {
  const sql = d.sql;
  const folder = cleanFolder(u.folder);
  const fail = (status: number, error: string): UploadAnswer => {
    if (!Array.isArray(body)) body.cancel().catch(() => {});
    return { status, body: { error } };
  };
  const bad = uploadFolderError(folder, u.replace);
  if (bad) return fail(400, bad);
  if (u.path != null && u.replace) return fail(400, "replace takes the whole folder as a .tar.gz, not one file with ?path=. Send the folder: tar czf - -C <folder> . | curl -sS -T - '<this url>' (without ?path=), or get a link without replace for one file.");

  // 1. What was sent: one file, or a tar (gzipped or not)
  const notSaved: NotSaved[] = [];
  let entries: UploadEntry[] = [];
  const tooLarge = `An upload can be at most ${MAX_UPLOAD_BYTES / MB} MB.`;
  // What arrives, counted before it is unpacked
  let seen = 0;
  let over = false;
  const counted = (sent: ReadableStream<Uint8Array>) =>
    sent.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, c) {
          seen += chunk.byteLength;
          if (seen > MAX_UPLOAD_BYTES) {
            over = true;
            throw new TarError(413, tooLarge);
          }
          c.enqueue(chunk);
        }
      })
    );
  try {
    if (Array.isArray(body)) {
      entries = body;
    } else if (u.path != null) {
      const bytes = new Uint8Array(await new Response(counted(body)).arrayBuffer());
      entries = [{ path: u.path, bytes }];
    } else {
      const r = new ByteReader(counted(body).getReader());
      const head = await r.peek(512);
      if (!head.byteLength) {
        r.cancel();
        return { status: 400, body: { error: "Nothing was sent." } };
      }
      let tarStream: ReadableStream<Uint8Array>;
      if (isGzip(head)) tarStream = gunzip(r.rest());
      else if (isTar(head)) tarStream = r.rest();
      else {
        r.cancel();
        return {
          status: 400,
          body: {
            error: u.replace
              ? "This link replaces the folder: send it as a .tar.gz: tar czf - -C <folder> . | curl -sS -T - '<this url>'."
              : "This isn't a .tar.gz: for one file, say where it goes in the folder with ?path=: curl -sS -T <file> '<this url>?path=<path in the folder, e.g. video.mp4>'. For a folder: tar czf - -C <folder> . | curl -sS -T - '<this url>'."
          }
        };
      }
      for (const e of await readTar(tarStream, { maxEntries: MAX_UPLOAD_ENTRIES, maxBytes: MAX_UPLOAD_BYTES })) {
        if (e.kind === "file") entries.push({ path: e.path, bytes: e.bytes! });
        else
          notSaved.push({
            path: e.path,
            reason: e.typeflag === "1" || e.typeflag === "2" ? "links aren't uploaded: put the file itself in the archive (tar -h follows links)" : "only regular files are uploaded"
          });
      }
    }
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    if (over) return { status: 413, body: { error: tooLarge } };
    if (e instanceof TarError) return { status: e.status, body: { error: e.message } };
    return { status: 400, body: { error: `The upload couldn't be unpacked (${msg.slice(0, 120)}). Send a .tar.gz made with tar czf.` } };
  }

  // 2. Where each file goes
  const planned = new Map<string, Planned>();
  const binaries = new Map<string, Uint8Array>();
  const notes = new Map<string, string>();
  const noteOf = (title: string) => (notes.has(title) ? `; ${notes.get(title)}` : "");
  // (of a file that is there already: the note alone)
  const unchangedNotes: string[] = [];
  const same = (title: string) => {
    unchanged++;
    if (notes.has(title)) unchangedNotes.push(`${title}: ${notes.get(title)}`);
  };
  let unchanged = 0;
  let gitSkipped = false;
  for (const e of entries) {
    const rel = relPath(e.path);
    if (rel === null) continue;
    if (typeof rel !== "string") {
      notSaved.push({ path: e.path.slice(0, 300), reason: rel.reason });
      continue;
    }
    if (rel === ".git" || rel.startsWith(".git/") || rel.includes("/.git/")) {
      gitSkipped = true;
      continue;
    }
    if (isMacFile(rel)) {
      notSaved.push({ path: rel, reason: "macOS metadata, skipped (COPYFILE_DISABLE=1 before tar leaves it out)" });
      continue;
    }
    const title = folder ? `${folder}/${rel}` : rel;
    const titleBad = newTitleError(title);
    if (titleBad) {
      notSaved.push({ path: rel, reason: titleBad });
      continue;
    }
    if (e.photo) notes.set(title, e.photo);
    const p = planEntry(rel, title, e.bytes);
    // A binary file is a company file at its path: a path a file can have
    const pathBad = !("reason" in p) && p.to === "file" && p.doc ? docFilePathError(title) : null;
    if ("reason" in p) notSaved.push({ path: rel, reason: p.reason });
    else if (pathBad) {
      notSaved.push({ path: rel, reason: pathBad });
      continue;
    } else planned.set(title, p);
    if (!("reason" in p) && p.to === "file" && p.doc && isBinaryPath(title) && title.startsWith("apps/")) binaries.set(title, e.bytes);
  }
  if (gitSkipped) notSaved.push({ path: ".git/", reason: "Git metadata isn't uploaded" });
  // A font, PDF or audio file that is a preview file already (a product
  // the app sells, say) stays one: as a document it would be public
  for (const [title, data] of binaries) {
    const m = d.env?.FILES ? title.match(/^apps\/([^/]+)\/(.+)$/) : null;
    const was = planned.get(title);
    if (!m || was?.to !== "file" || !was.doc) continue;
    const files = new ScopedFiles({ bucket: d.env!.FILES!, db: d.db, companies: d.env?.COMPANY_DO, companyId: d.companyId, tier: d.paid ? "paid" : "free", scope: { kind: "app", app: m[1], env: "preview" } });
    if (await files.head(m[2]).catch(() => null)) planned.set(title, { rel: planned.get(title)!.rel, title, to: "file", data, why: "a preview file already, kept private" });
  }
  const plan = [...planned.values()].sort((a, b) => (a.title < b.title ? -1 : 1));
  if (!plan.length) return { status: 400, body: { error: "No file in the upload could be saved.", saved: [], notSaved } };

  // uploadLink's link: taken now that the upload is known to be good (a
  // second request with it is refused from here, also while this one runs);
  // the worker gives it back if what follows refuses or saves nothing
  let takenAt: number | undefined;
  if (u.linkHash) {
    const took = await takeLink(d.db, u.linkHash);
    if ("status" in took) return took;
    takenAt = took.at;
  }

  // 3. The documents: which are new, changed or the same; replace: the
  // folder's documents that aren't in the upload go. The app folder's
  // limits count what stays.
  const docPlan = plan.filter((p): p is Extract<Planned, { to: "document" }> => p.to === "document");
  const docFilePlan = plan.filter((p): p is Extract<Planned, { to: "file" }> => p.to === "file" && !!p.doc);
  let toTrash: { id: string; title: string }[] = [];
  // replace: the folder's binary files that aren't in the upload go too
  let filesLeaving: string[] = [];
  if (u.replace) {
    // (a document where the upload has a binary file waits until that is stored: step 7)
    const keep = new Set([...docPlan, ...docFilePlan].map((p) => p.title));
    // A file the upload has but that was refused: what is there stays (a
    // refused link may stand for a folder: all in it)
    const refused = notSaved.map((n) => relPath(n.path)).filter((p): p is string => typeof p === "string").map((p) => (folder ? `${folder}/${p}` : p));
    const isRefused = (title: string) => refused.some((r) => title === r || title.startsWith(r + "/"));
    toTrash = ([...sql.exec("SELECT id, title FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")] as any[])
      .filter((r) => !keep.has(String(r.title)) && !isRefused(String(r.title)))
      .map((r) => ({ id: String(r.id), title: String(r.title) }));
    filesLeaving = (await listDocFiles(d.env?.FILES, d.companyId, folder)).files.map((f) => f.path).filter((t) => !keep.has(t) && !isRefused(t));
  }
  const goneTitles = new Set([...toTrash.map((r) => r.title), ...filesLeaving]);
  const store = sqlDocStore(sql);
  const folderStats = new Map<string, Map<string, number>>();
  /** An app folder's stored sizes per path (documents, and binary files as base64), without what leaves */
  const statsOf = async (f: string) => {
    let stats = folderStats.get(f);
    if (!stats) {
      stats = store.folderSizes(f);
      for (const [t, n] of await folderDocFileSizes(d.env ?? {}, d.companyId, f)) stats.set(t, n);
      for (const t of goneTitles) stats.delete(t);
      folderStats.set(f, stats);
    }
    return stats;
  };
  /** Why one more file of this size can't be in its app folder, or null (then it counts) */
  const overLimit = async (title: string, size: number): Promise<string | null> => {
    const limit = appFolderLimit(title);
    if (!limit) return null;
    const files = new Map(await statsOf(limit.folder));
    files.set(title, size);
    const sum = [...files.values()].reduce((n, b) => n + b, 0);
    if (files.size > limit.maxFiles) return `${limit.folder}/ would have ${files.size} files; an app can have at most ${limit.maxFiles}`;
    if (sum > limit.maxBytes) return `${limit.folder}/ would be ${Math.round(sum / 1024)} KB; the limit is ${Math.round(limit.maxBytes / MB)} MB`;
    folderStats.set(limit.folder, files);
    return null;
  };
  type Write = { p: Extract<Planned, { to: "document" }>; id: string; old?: { id: string; title: string; content: string; created_at: string } };
  const writes: Write[] = [];
  for (const p of docPlan) {
    const existing = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", p.title)][0] as Write["old"];
    if (existing && String(existing.content) === p.content) {
      same(p.title);
      continue;
    }
    const over = await overLimit(p.title, utf8Size(p.content));
    if (over) {
      notSaved.push({ path: p.rel, reason: over });
      continue;
    }
    writes.push({ p, id: existing ? String(existing.id) : crypto.randomUUID(), old: existing });
  }
  // An app folder's binary files count as a deploy counts them (base64)
  for (const p of [...docFilePlan]) {
    const over = await overLimit(p.title, Math.ceil(p.data.byteLength / 3) * 4);
    if (!over) continue;
    notSaved.push({ path: p.rel, reason: over });
    docFilePlan.splice(docFilePlan.indexOf(p), 1);
  }
  const filePlan = [...plan.filter((p): p is Extract<Planned, { to: "file" }> => p.to === "file" && !p.doc), ...docFilePlan];

  // 4. What goes to the trash, as one entry: the documents replace moves
  // away and the earlier versions of the documents it changes (at most
  // MCP_VERSIONS_PER_DAY)
  // (the drop zone keeps them one by one in step 6)
  // (a document whose new version goes to files waits until that is stored)
  const asFile = new Set(filePlan.filter((p) => !p.doc).map((p) => p.title));
  const waiting = toTrash.filter((r) => asFile.has(r.title));
  const leaving = toTrash.filter((r) => !asFile.has(r.title));
  let versions = u.dropZone ? [] : writes.filter((w) => w.old).map((w) => w.old!);
  let toTrashCount = toTrash.length + versions.length;
  if (toTrashCount > MAX_TRASH_DOCUMENTS || filesLeaving.length > MAX_TRASH_DOCUMENTS) {
    const n = Math.max(toTrashCount, filesLeaving.length);
    return { status: 400, takenAt, body: { error: `This upload would put ${n} ${toTrashCount >= filesLeaving.length ? "documents" : "files"} in the trash at once; at most ${MAX_TRASH_DOCUMENTS}. Nothing was saved. Upload in parts.`, notSaved } };
  }

  // 5. Today's bytes for the company (unpacked), and the earlier versions
  const total = writes.reduce((n, w) => n + w.p.bytes, 0) + filePlan.reduce((n, p) => n + p.data.byteLength, 0);
  if (!(await reserveDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, dailyLimit(MCP_UPLOAD_BYTES_PER_DAY, await uploadsLifted({ DB: d.db }, d.companyId, d.paid))))) {
    return {
      status: 429,
      takenAt,
      body: { error: `This company's uploads would pass ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB today (UTC). Nothing was saved. Try again tomorrow, or upload less.${payLifts(caller.origin, caller.chatgpt)}` }
    };
  }
  if (versions.length && !(await reserveDailyAmount(d.db, `mcp_versions:${caller.grantId}`, versions.length, MCP_VERSIONS_PER_DAY))) {
    return {
      status: 429,
      takenAt,
      body: { error: `This upload changes ${plural(versions.length, "document")}, whose earlier versions go to the trash; this connection may keep ${MCP_VERSIONS_PER_DAY} a day (UTC). Nothing was saved. Try again tomorrow.`, notSaved }
    };
  }

  // 6. The trash, then the documents (no await in between: nothing else
  // runs in the DO meanwhile; the drop zone's one file first keeps its earlier
  // version as an edit), once it is checked again that they are as read. They are marked as an outside agent's: the
  // company AI reads them as untrusted.
  let trashed: Trashed[] = [];
  const kept = new Map<string, string>();
  if (u.dropZone) {
    for (const w of writes.filter((x) => x.old)) {
      const k = await keepEditVersion(sql, d.db, caller.grantId, w.old!);
      if ("error" in k) {
        notSaved.push({ path: w.p.rel, reason: k.error });
        writes.splice(writes.indexOf(w), 1);
        continue;
      }
      if (k.trashed) trashed.push(...k.trashed);
      kept.set(w.id, k.trashId);
    }
  }
  // Files come side by side (a drop zone's, an agent's calls at once), and the
  // DO runs other requests while this one waits on D1: what step 3 read must
  // still hold (no second document of one title, no change lost). From here to
  // the writes, nothing awaits.
  for (const w of [...writes]) {
    const now = [...sql.exec("SELECT id, content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", w.p.title)][0] as { id: string; content: string } | undefined;
    const same = w.old ? !!now && String(now.id) === w.id && String(now.content) === String(w.old.content) : !now;
    if (same) continue;
    notSaved.push({ path: w.p.rel, reason: "it changed while this file was uploaded (the same path sent twice?); send it again" });
    writes.splice(writes.indexOf(w), 1);
    versions = versions.filter((v) => v !== w.old);
  }
  toTrashCount = leaving.length + versions.length;
  /** The upload's one trash entry (restoring it undoes the upload): also
   *  what its binary files replace (step 7) */
  let uploadEntry: string | null = null;
  if (toTrashCount) {
    const out = trashReplaced(
      sql,
      { moved: leaving.map((r) => r.id), versions, added: writes.map((w) => w.id) },
      "mcp",
      `an outside agent's upload to ${folder ? folder + "/" : "the documents"}`
    );
    if ("error" in out) {
      return { status: 400, takenAt, body: { error: `Nothing was saved: ${out.error}`, notSaved } };
    }
    trashed = out.trashed;
    uploadEntry = out.trashed[0].id;
  }
  const saved: Record<string, unknown>[] = [];
  for (const w of writes) {
    if (w.old) store.update(w.id, w.p.content);
    else sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", w.id, w.p.title, w.p.content, new Date().toISOString());
    saved.push({
      path: w.p.rel,
      title: w.p.title,
      id: w.id,
      bytes: w.p.bytes,
      kind: w.p.kind,
      created: !w.old,
      // What landed, in one line for the AI (the drop zone's message)
      line: `${w.p.title}: ${w.p.kind} document, ${sizeText(w.p.bytes)}, id ${w.id}${w.old ? ", replaced (the earlier version is in the trash)" : ""}${noteOf(w.p.title)}`,
      ...(notes.has(w.p.title) ? { photo: notes.get(w.p.title) } : {}),
      ...(kept.has(w.id) ? { replaced: `the earlier version is in the trash (${kept.get(w.id)})` } : {})
    });
  }
  markMcpDocuments(sql, writes.map((w) => w.id));

  // 7. Files: company files at the same path, or under apps/<app>/ that
  // app's preview files. A file already there goes to the trash first (an
  // earlier version, counted with the documents' ones).
  const tier = d.paid ? "paid" : "free";
  let filesTrashed = 0;
  const stored = new Set<string>();
  const bucket = d.env?.FILES;
  // A binary file's earlier file, the documents from before at its path,
  // and with replace the folder's files that aren't in the upload: into the
  // upload's entry (restoring it puts them back where they were)
  const what = `an outside agent's upload to ${folder ? folder + "/" : "the documents"}`;
  const entry = () => {
    // (undone or deleted for good since: one of its own for what comes now)
    if (uploadEntry && trashRow(sql, uploadEntry)) return uploadEntry;
    const t = addTrash(sql, { kind: "document", name: `files replaced by ${what}`, data: { count: 0, titles: [], replace: true, added: [] }, by: "mcp" });
    trashed.push({ id: t.id, line: t.line });
    return (uploadEntry = t.id);
  };
  const addedFiles: string[] = [];
  let filesAside = 0;
  const busy = (p: { rel: string }) => notSaved.push({ path: p.rel, reason: FILE_BUSY });
  for (const p of filePlan) {
    if (!bucket) {
      notSaved.push({ path: p.rel, reason: `${p.why}: such files go to company files, which aren't available here` });
      continue;
    }
    if (p.doc) {
      const done = await onePathAtATime(d.companyId, p.title, async () => {
        let replaced = false;
        try {
          const files = docFiles(d.env!, d.companyId, { tier, onSize: (delta) => d.apps?.noteFilesDelta(delta) });
          const old = await files.head(p.title);
          if (old) {
            const got = old.size === p.data.byteLength ? await files.get(p.title) : null;
            if (got && sameBytes(new Uint8Array(await new Response(got.body).arrayBuffer()), p.data)) {
              same(p.title);
              stored.add(p.title);
              return;
            }
            if (!(await reserveDailyAmount(d.db, `mcp_versions:${caller.grantId}`, 1, MCP_VERSIONS_PER_DAY))) {
              notSaved.push({ path: p.rel, reason: `a file is already there; it would go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} earlier versions a day` });
              return;
            }
            replaced = (await trashDocFilesInto(d.env!, d.companyId, entry(), [p.title])).length > 0;
            if (replaced) filesTrashed++;
          }
          await files.put(p.title, p.data, { contentType: base64TypeOf(p.title) });
          stored.add(p.title);
          addedFiles.push(p.title);
          const app = /^apps\/([^/]+)\//.exec(p.title)?.[1];
          saved.push({
            path: p.rel,
            title: p.title,
            bytes: p.data.byteLength,
            kind: "file",
            where: app ? `company files at ${p.title}: online with ${app}'s next deployApp, at /${p.title.slice(app.length + 6)}` : `company files at ${p.title}`,
            line: `${p.title}: ${p.why}, a company file, ${sizeText(p.data.byteLength)}${replaced ? ", replaced (the earlier one is in the trash)" : ""}${noteOf(p.title)}`,
            ...(notes.has(p.title) ? { photo: notes.get(p.title) } : {}),
            ...(replaced ? { replaced: `the earlier file is in the trash (${uploadEntry})` } : {})
          });
        } catch (e) {
          const msg = e instanceof FilesError ? e.message : `it couldn't be stored (${String((e as Error)?.message || e).slice(0, 120)})`;
          notSaved.push({ path: p.rel, reason: `${p.why}, so it goes to company files, but ${msg.charAt(0).toLowerCase() + msg.slice(1)}${replaced ? `. The earlier file is in the trash: restoreFromTrash {id: "${uploadEntry}"} puts it back` : ""}` });
        }
      });
      if (done === null) busy(p);
      continue;
    }
    const done = await onePathAtATime(d.companyId, p.title, async () => {
      let inTrash: string | null = null;
      try {
        const m = p.title.match(/^apps\/([^/]+)\/(.+)$/);
        if (p.title.startsWith("apps/") && !m) throw new FilesError(400, "a file directly in apps/ can't be stored: put it in an app's folder");
        // (an app that isn't there yet gets its files before its first deploy)
        const trashedApp = () => !!m && !!d.apps?.appTrashed(m[1]);
        if (trashedApp()) throw new FilesError(409, `the app ${m![1]} is in the trash: restore the app first`);
        const files = new MovableFiles({
          bucket,
          db: d.db,
          companies: d.env?.COMPANY_DO,
          companyId: d.companyId,
          tier,
          scope: m ? { kind: "app", app: m[1], env: "preview" } : { kind: "company" },
          onSize: (delta) => d.apps?.noteFilesDelta(delta),
          appGone: trashedApp
        });
        const path = m ? m[2] : p.title;
        // (readFile only for text: a zip or a video is a download link)
        const read = p.why.startsWith("over the") ? "readFile reads it as text; listFiles with path gives a download link" : "listFiles with path gives a download link";
        const where = m ? `${m[1]}'s preview files (${p.why}): env.FILES.get("${m[2]}") in the preview; not copied to the live app (copyFile to apps/${m[1]}/production/${m[2]} puts it there)` : `company files (${p.why}): ${read}`;
        const old = await files.head(path);
        if (old) {
          const got = old.size === p.data.byteLength ? await files.get(path) : null;
          if (got && sameBytes(new Uint8Array(await new Response(got.body).arrayBuffer()), p.data)) {
            same(p.title);
            stored.add(p.title);
            return;
          }
          if (!(await reserveDailyAmount(d.db, `mcp_versions:${caller.grantId}`, 1, MCP_VERSIONS_PER_DAY))) {
            notSaved.push({ path: p.rel, reason: `a file is already there; it would go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} earlier versions a day` });
            return;
          }
          await files.trash(path, (f) => {
            const item = addTrash(sql, { id: f.id, kind: "file", name: trashedFileName(f), data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType }, by: "mcp" });
            trashed.push({ id: item.id, line: item.line });
            inTrash = item.id;
            filesTrashed++;
          });
        }
        await files.put(path, p.data);
        stored.add(p.title);
        // The path listFiles, fileLink and payload.media take
        const filePath = m ? `apps/${m[1]}/preview/${m[2]}` : p.title;
        saved.push({
          path: p.rel,
          title: p.title,
          // (its path in listFiles and on the files page, when not title)
          ...(m ? { file: filePath } : {}),
          bytes: p.data.byteLength,
          kind: "file",
          where,
          line: `${filePath}: ${m ? `${m[1]}'s preview file` : "company file"} (${p.why}), ${sizeText(p.data.byteLength)}${inTrash ? ", replaced (the earlier file is in the trash)" : ""}${noteOf(p.title)}`,
          ...(notes.has(p.title) ? { photo: notes.get(p.title) } : {}),
          ...(inTrash ? { replaced: `the earlier file is in the trash (${inTrash})` } : {})
        });
      } catch (e) {
        const msg = e instanceof FilesError ? e.message : `it couldn't be stored (${String((e as Error)?.message || e).slice(0, 120)})`;
        notSaved.push({
          path: p.rel,
          reason:
            `${p.why}, so it goes to files, but ${msg.charAt(0).toLowerCase() + msg.slice(1)}` +
            (inTrash ? `. The earlier file is in the trash: restoreFromTrash {id: "${inTrash}"} puts it back` : "")
        });
      }
    });
    if (done === null) busy(p);
  }

  // The documents whose new version is a file now that is stored
  const gone = waiting.filter((r) => stored.has(r.title));
  if (gone.length) {
    const out = trashReplaced(sql, { moved: gone.map((r) => r.id), versions: [], added: [] }, "mcp", `an outside agent's upload to ${folder}/`);
    if (!("error" in out)) trashed.push(...out.trashed);
  }
  toTrash = [...leaving, ...gone];
  // Documents from before at a stored binary file's path (base64, or a
  // text with that name): the file is what counts now
  const before = docFilePlan
    .filter((p) => stored.has(p.title))
    .flatMap((p) => ([...sql.exec("SELECT id, title FROM document WHERE title = ?", p.title)] as { id: string; title: string }[]).map((r) => ({ id: String(r.id), title: String(r.title) })));
  if (before.length) {
    moveDocsIntoEntry(sql, entry(), before.map((r) => r.id));
    d.onDataChange?.("document");
  }
  if (filesLeaving.length && bucket) filesAside = (await trashDocFilesInto(d.env!, d.companyId, entry(), filesLeaving)).length;
  if (uploadEntry && (addedFiles.length || filesTrashed || filesAside)) noteEntryFiles(sql, uploadEntry, { addedFiles, files: filesTrashed + filesAside });

  // 8. One note in the company chat (no name the agent chose, see mcp-tools.ts)
  const docs = saved.filter((s) => s.kind !== "file").length;
  const filesSaved = saved.length - docs;
  if (u.dropZone) {
    if (saved.length && runningNote(sql, u.dropZone.noteId, folder, saved.length)) d.onDataChange?.("chat");
  } else if (saved.length || trashed.length) {
    const where = folder ? noteValue(folder + "/") : "the documents";
    const parts = [`uploaded ${plural(saved.length, "file")} to ${where}`];
    const replaced = versions.length + filesTrashed + before.length;
    if (replaced || toTrash.length || filesAside) {
      const left = [toTrash.length ? plural(toTrash.length, "document") : "", filesAside ? plural(filesAside, "file") : ""].filter(Boolean).join(" and ");
      const what = [replaced ? `${plural(replaced, "earlier version")}` : "", left ? `${left} that weren't in the upload` : ""].filter(Boolean);
      parts.push(`moved ${what.join(" and ")} to the trash`);
    }
    if (chatNote(sql, `${MCP_NOTE_LABEL} ${parts.join(" and ")}.`, "mcp")) d.onDataChange?.("chat");
  }
  if (docs || toTrash.length) d.onDataChange?.("document");
  if (filesSaved) d.onDataChange?.("files");
  if (trashed.length) d.onDataChange?.("trash");
  return {
    status: 200,
    takenAt,
    body: {
      saved,
      notSaved,
      ...(unchanged ? { unchanged } : {}),
      ...(unchangedNotes.length ? { unchangedNotes } : {}),
      ...(trashed.length
        ? {
            trashed,
            trashedNote: `restoreFromTrash {id} puts back what this upload replaced${toTrashCount ? ` (the documents: "${trashed[0].id}", which also takes this upload's documents out)` : ""}.`
          }
        : {}),
      bytes: total,
      ...(folder.startsWith("apps/") || folder === "apps"
        ? { note: "Documents in an app folder are online after the next deployApp. Files too large or not text for a document go to the app's preview files only; the live app's files are its own data and aren't copied on promoteApp." }
        : {})
    }
  };
}

/** The drop zone's one note in the company chat (chat_message id noteId),
 *  counted up with each file instead of a note per file. False when it
 *  couldn't be stored (the upload stands). */
function runningNote(sql: any, noteId: string, folder: string, added: number): boolean {
  const id = "mcp-drop:" + noteId;
  try {
    const row = [...sql.exec("SELECT content FROM chat_message WHERE id = ?", id)][0] as { content: string } | undefined;
    const before = row ? Number(/uploaded (\d+) files?/.exec(String(row.content))?.[1]) || 0 : 0;
    const where = folder ? noteValue(folder + "/") : "the documents";
    const text = `(Note: ${MCP_NOTE_LABEL} uploaded ${plural(before + added, "file")} to ${where} from the drop zone in the founder's chat.)`;
    if (row) sql.exec("UPDATE chat_message SET content = ? WHERE id = ?", text, id);
    else sql.exec("INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, 'mcp', ?)", id, text, chatAt(sql));
    return true;
  } catch (e) {
    console.error("drop zone note not stored", String((e as Error)?.message ?? e).slice(0, 200));
    return false;
  }
}

/** The drop zone's replace (uploadFiles {replace: true}), once before its
 *  first file: the folder's documents go to the trash as one entry, so
 *  the files that follow make the folder; restoring the entry puts them
 *  back and takes out the uploaded documents of the same names. Files (company or preview files) stay, as with
 *  uploadLink's replace. Runs in the company DO. */
export async function beginDropZone(d: McpDeps, caller: McpCaller, rawFolder: string): Promise<UploadAnswer> {
  const sql = d.sql;
  const folder = cleanFolder(rawFolder);
  const bad = uploadFolderError(folder, true);
  if (bad) return { status: 400, body: { error: bad } };
  const docs = [...sql.exec("SELECT id FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")].map((r: any) => String(r.id));
  // (the folder's images, fonts, PDFs and audio too: company files, doc-files.ts)
  const files = (await listDocFiles(d.env?.FILES, d.companyId, folder)).files.map((f) => f.path);
  if (!docs.length && !files.length) return { status: 200, body: { moved: 0 } };
  if (docs.length + files.length > MAX_TRASH_DOCUMENTS) {
    return {
      status: 400,
      body: { error: `replace would move ${plural(docs.length + files.length, files.length ? "file" : "document")} of ${folder}/ to the trash; one call takes at most ${MAX_TRASH_DOCUMENTS}. Nothing was moved. Delete them in parts with deleteFile, or ask for a drop zone without replace.` }
    };
  }
  const what = files.length ? "file" : "document";
  const out = await trashFolder(d, folder, { by: "mcp", name: `${plural(docs.length + files.length, what)} replaced by an outside agent's drop zone upload to ${folder}/`, ids: docs, files, replace: true, added: [] });
  if (!out) return { status: 200, body: { moved: 0 } };
  if ("error" in out) return { status: 400, body: { error: `Nothing was moved: ${out.error}` } };
  const n = out.documents + out.files.length;
  if (chatNote(sql, `${MCP_NOTE_LABEL} moved ${plural(n, out.files.length ? "file" : "document")} of ${noteValue(folder + "/")} to the trash: the drop zone in the founder's chat replaces the folder.`, "mcp")) {
    d.onDataChange?.("chat");
  }
  d.onDataChange?.("document");
  if (out.files.length) d.onDataChange?.("files");
  d.onDataChange?.("trash");
  return { status: 200, body: { moved: n, trashId: out.id } };
}
