// The drop zone: uploads from claude.ai chat (web, desktop, mobile), where
// Claude has no shell to curl a folder to uploadLink. uploadFiles {folder,
// replace?} shows a view in the chat (ui://openpolsia/upload-2.html, MCP Apps,
// mcp-apps.ts and mcp-apps/upload.html) where the founder picks or drops
// files or a whole folder; they land in the company's documents exactly as
// an uploadLink upload's (receiveUpload in mcp-upload.ts: documents, or
// company or preview files; the same paths refused, the same limits).
//
// The token: random (opuf_...), only its SHA-256 stored (mcp_upload_files,
// migration 0049), for one grant, company and folder (and replace), valid
// UPLOAD_FILES_TTL_MS. Never in the model's text or structuredContent: only
// the result's _meta (UPLOAD_META), which the host hands to the view. Unlike
// uploadLink's it is used for many files within the hour, up to
// MAX_UPLOAD_ENTRIES files and MAX_UPLOAD_BYTES in all (taken before each
// file, given back when it isn't saved); each file at most MAX_UPLOAD_BYTES,
// and the company's MCP_UPLOAD_BYTES_PER_DAY (receiveUpload) apply. Every
// request checks the token, that the grant is still live and that its user
// still owns the company.
//
// The endpoint, on the platform host (worker.ts), with CORS for the view's
// sandboxed origin (Access-Control-Allow-Origin *: the token is a bearer
// header, no cookies):
//   GET  /mcp/upload-files              {ok: true}: the view checks it can reach us
//   PUT  /mcp/upload-files/<path>       one file at <path> in the folder
//                                       (Authorization: Bearer <token>)
//   POST /mcp/upload-files/begin        replace only, once, before the first
//                                       file: the folder's documents go to the
//                                       trash as one entry (beginDropZone);
//                                       files wait until it is done
// Overwritten documents keep their earlier version in the trash as an
// edit's (keepEditVersion); the company's log (chat-note.ts) gets one
// running note per drop zone.
import { BINARY_EXTS_LABEL, IMAGE_EXTS_LABEL } from "../capabilities/files/image-types";
import { recordAudit } from "../platform/audit";
import { b64url, sha256Hex } from "../platform/encode";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_ENTRIES, cleanFolder, relPath, uploadFolderError, type UploadAnswer, type UploadStub } from "./mcp-upload";
import { newTitleError } from "../platform/doc-store";
import { MCP_UPLOAD_BYTES_PER_DAY } from "../platform/caps";
import { issuerOf, liveGrant } from "./mcp-oauth";
import { actingAs, companyAccess } from "./mcp-account";
import { argsSummary } from "./mcp";
import type { McpCallAnswer, McpCaller, McpToolDef } from "./mcp-tools";
import type { Env } from "../platform/types";

export const UPLOAD_FILES_PATH = "/mcp/upload-files";
export const UPLOAD_FILES_TTL_MS = 60 * 60_000;
// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const UPLOAD_URI = "ui://openpolsia/upload-2.html";
/** The result's _meta key with what the view needs to upload (not for the model) */
export const UPLOAD_META = "com.openpolsia/upload";
const MB = 1024 * 1024;
const TOKEN = /^opuf_[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => sha256Hex("mcp-upload-files:" + token);
/** begun_at while replace clears the folder: minus the time it started
 *  (negative). A clearing older than this never finished (the request
 *  died between the claim and its end): begin may claim it again. */
export const CLEARING_STALE_MS = 5 * 60_000;

// ---------- The tool (run in the worker, mcp-apps.ts) ----------

export const UPLOAD_FILES_TOOL: McpToolDef = {
  name: "uploadFiles",
  title: "Upload files",
  description:
    "Show the founder a drop zone in the chat to upload files or a whole folder from their computer into a folder of the company's documents (apps/<app>/ for an app, or research/, brand/, the top). For chats without a shell (claude.ai web, desktop, mobile); with a shell, uploadLink and curl are quicker. " +
    `The files land as with uploadLink: text and image (${IMAGE_EXTS_LABEL}) files become documents (a photo for an app folder, .jpg, .png, .webp or .heic, is made smaller first, loses its location, and a .heic becomes a .jpg), and an app's fonts, PDFs and audio (${BINARY_EXTS_LABEL}) too, other binary or larger files company files, or under apps/<app>/ that app's preview files (copyFile puts one in the live app). Valid ${UPLOAD_FILES_TTL_MS / 60_000} minutes, up to ${MAX_UPLOAD_ENTRIES} files and ${MAX_UPLOAD_BYTES / MB} MB (also ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB a day per company). ` +
    "Documents it changes keep their earlier version in the trash; replace: true first moves the folder's documents to the trash as one entry (restoreFromTrash undoes it). path: one file, saved under that name whatever it is called on the founder's computer (no need to ask them to rename it). When the founder is done, the view tells you what landed (paths, kinds, sizes). Documents in an app folder are online after the next deployApp.",
  inputSchema: {
    type: "object",
    properties: {
      folder: { type: "string", description: 'Folder of documents, e.g. "apps/blog/" ("" for the top)' },
      replace: { type: "boolean", description: "Move the folder's documents to the trash before the first file, so the upload makes the folder (default false)" },
      path: { type: "string", description: 'One file only: its name in the folder, e.g. "test-image.png" (with folder "posts/": saved as posts/test-image.png). Leave out for any files under their own names' }
    },
    required: ["folder"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: UPLOAD_URI, visibility: ["model", "app"] }, "ui/resourceUri": UPLOAD_URI }
};

/** uploadFiles: a token for the view, a plain answer for the model. */
export async function uploadFilesCall(x: { db: D1Database; grantId: string; origin: string; companyId: string }, a: Record<string, unknown>): Promise<McpCallAnswer> {
  const fail = (error: string): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true });
  if (typeof a.folder !== "string") return fail("folder is required: e.g. \"apps/blog/\" (\"\" for the top).");
  const folder = cleanFolder(a.folder);
  const replace = a.replace === true;
  const bad = uploadFolderError(folder, replace);
  if (bad) return fail(bad);
  // One file under a name of the AI's choosing (the view renames it)
  let path: string | null = null;
  if (a.path !== undefined && a.path !== null && String(a.path).trim() !== "") {
    if (typeof a.path !== "string") return fail('path is the file\'s name in the folder, e.g. "test-image.png".');
    if (replace) return fail("replace takes a whole folder: leave out path, or replace.");
    const rel = relPath(a.path.trim());
    if (rel === null || a.path.trim().endsWith("/")) return fail('path is the file\'s name in the folder, e.g. "test-image.png".');
    if (typeof rel !== "string") return fail(`path: ${rel.reason}.`);
    const titleBad = newTitleError(folder ? `${folder}/${rel}` : rel);
    if (titleBad) return fail(`path: ${titleBad}.`);
    path = rel;
  }
  const token = "opuf_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + UPLOAD_FILES_TTL_MS;
  await x.db
    .prepare(`INSERT INTO mcp_upload_files (token_hash, grant_id, company_id, folder, replace, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), x.grantId, x.companyId, folder, replace ? 1 : 0, new Date().toISOString(), expires)
    .run();
  const shown = folder ? folder + "/" : "the top of the documents";
  const expiresAt = new Date(expires).toISOString();
  const saveAs = path ? (folder ? `${folder}/${path}` : path) : null;
  const text =
    (saveAs ? `A drop zone is shown for one file; the file the founder adds is saved as ${saveAs}, whatever its name` : `A drop zone is shown; files the founder adds land in ${shown}`) +
    (replace ? " (replace: the folder's documents go to the trash first, as one entry that restoreFromTrash undoes)" : "") +
    `. When done, the view tells you what landed. It works for ${UPLOAD_FILES_TTL_MS / 60_000} minutes. ` +
    "If no drop zone appears (a client without MCP Apps), use uploadLink and curl from a shell instead.";
  return {
    content: [{ type: "text", text }],
    structuredContent: { folder: shown, ...(saveAs ? { saveAs } : {}), replace, expiresAt, limits: { files: saveAs ? 1 : MAX_UPLOAD_ENTRIES, bytes: MAX_UPLOAD_BYTES, bytesPerDayPerCompany: MCP_UPLOAD_BYTES_PER_DAY } },
    isError: false,
    _meta: { [UPLOAD_META]: { uploadUrl: x.origin + UPLOAD_FILES_PATH, token, expiresAt, folder, replace, ...(path ? { path } : {}) } }
  };
}

// ---------- The endpoint (worker.ts) ----------

/** The company DO's methods the drop zone uses (company-do.ts). */
export interface UploadFilesStub extends UploadStub {
  mcpUploadBegin(caller: McpCaller, folder: string): Promise<UploadAnswer>;
}

export const UPLOAD_FILES_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400"
};
const answer = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...UPLOAD_FILES_CORS, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...extra } });

interface Row {
  token_hash: string;
  grant_id: string;
  company_id: string;
  folder: string;
  replace: number;
  expires_at: number;
  begun_at: number | null;
}

/** /mcp/upload-files and below, on the platform host. */
export async function handleUploadFiles(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: UPLOAD_FILES_CORS });
  const rest = url.pathname.slice(UPLOAD_FILES_PATH.length);
  if (rest !== "" && !rest.startsWith("/")) return answer({ error: "Not found." }, 404);
  const top = rest === "" || rest === "/";
  if (request.method === "GET" || request.method === "HEAD") {
    return top ? answer({ ok: true }) : answer({ error: "Upload with PUT." }, 405, { Allow: "PUT, OPTIONS" });
  }
  const begin = rest === "/begin" && request.method === "POST";
  if (!begin && request.method !== "PUT") {
    drop();
    return answer({ error: "PUT a file to /mcp/upload-files/<path>, or POST /mcp/upload-files/begin." }, 405, { Allow: "GET, PUT, POST, OPTIONS" });
  }

  // The token, the grant, the owner
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "")?.[1] || "";
  const unauthorized = (error: string) => {
    drop();
    return answer({ error }, 401);
  };
  if (!TOKEN.test(token)) return unauthorized("Send the drop zone's token: Authorization: Bearer <token>.");
  const hash = await hashOf(token);
  const row = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, folder, replace, expires_at, begun_at FROM mcp_upload_files WHERE token_hash = ?`)
    .bind(hash)
    .first<Row>();
  if (!row) return unauthorized("Unknown upload token.");
  if (Number(row.expires_at) <= Date.now()) return unauthorized(`This drop zone expired (they work ${UPLOAD_FILES_TTL_MS / 60_000} minutes): ask Claude for a new one.`);
  const grant = await liveGrant(env.DB, row.grant_id);
  if (!grant) return unauthorized("This connection was revoked.");
  const owned = await companyAccess(env.DB, grant.user_id, row.company_id);
  if (!owned) {
    drop();
    return answer({ error: "This connection lost access to the company." }, 403);
  }
  const caller: McpCaller = { userId: grant.user_id, grantId: grant.id, client: grant.client_name, origin: issuerOf(env, url), ...(await actingAs(env.DB, grant.user_id, owned)) };
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(owned.id)) as unknown as UploadFilesStub;
  const started = Date.now();
  const log = (args: Record<string, unknown>, ok: boolean) => {
    ctx.waitUntil(
      env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(new Date(started).toISOString(), owned.id, grant.id, grant.client_name, "upload-files", argsSummary({ folder: row.folder, ...args }), ok ? 1 : 0, Date.now() - started)
        .run()
        .catch((e) => console.error("upload-files log failed", String(e).slice(0, 200)))
    );
    // The company's activity (audit.ts): who uploaded what
    ctx.waitUntil(
      recordAudit(env.DB, { companyId: owned.id, kind: "mcp", actorId: grant.user_id, label: caller.who ?? null, via: grant.client_name, action: "upload-files", detail: argsSummary({ folder: row.folder, ...args }), ok })
    );
  };
  const ourFault = (e: unknown): UploadAnswer => {
    console.error("upload-files failed", String((e as Error)?.message || e).slice(0, 200));
    return { status: 500, body: { error: "Something went wrong on our side. Try again in a minute." } };
  };

  // replace: once, before the first file. begun_at is minus the start time
  // while the folder is cleared, so no file lands in it meanwhile (and then
  // goes to the trash with the folder); the time once it is done. A
  // clearing older than CLEARING_STALE_MS never finished: claimed again.
  if (begin) {
    if (!row.replace) return answer({ moved: 0, note: "Nothing to clear: this drop zone doesn't replace the folder." });
    const now = Date.now();
    const clearing = -now;
    const claimed = await env.DB.prepare(
      `UPDATE mcp_upload_files SET begun_at = ?1 WHERE token_hash = ?2 AND files = 0 AND (begun_at IS NULL OR (begun_at < 0 AND begun_at > ?3)) RETURNING token_hash`
    )
      .bind(clearing, hash, -(now - CLEARING_STALE_MS))
      .first();
    if (!claimed) return answer({ error: "The folder was cleared already for this drop zone (once, before the first file)." }, 409);
    let out: UploadAnswer;
    try {
      out = await stub.mcpUploadBegin(caller, row.folder);
    } catch (e) {
      out = ourFault(e);
    }
    // Cleared: files may come. Not cleared: it may be tried again. Only
    // this claim's own clearing is ended (a stale one claimed again since
    // is the later request's)
    await env.DB.prepare(`UPDATE mcp_upload_files SET begun_at = ? WHERE token_hash = ? AND begun_at = ?`)
      .bind(out.status >= 400 ? null : Date.now(), hash, clearing)
      .run();
    log({ begin: true, moved: out.body.moved }, out.status < 400);
    return answer(out.body, out.status);
  }

  // One file
  let path: string;
  try {
    path = decodeURIComponent(rest.slice(1));
  } catch {
    drop();
    return answer({ error: "The path isn't valid URL encoding." }, 400);
  }
  if (!path) {
    drop();
    return answer({ error: "Put the file's path in the folder after /mcp/upload-files/." }, 400);
  }
  if (row.replace && !(Number(row.begun_at) > 0)) {
    drop();
    const begunAt = row.begun_at === null ? null : Number(row.begun_at);
    const clearing = begunAt !== null && begunAt < 0 && -begunAt > Date.now() - CLEARING_STALE_MS;
    return answer(
      { error: clearing ? "The folder is still being cleared (replace): try again in a moment." : "This drop zone replaces the folder: POST /mcp/upload-files/begin first." },
      409
    );
  }
  const header = request.headers.get("content-length");
  const length = header === null ? NaN : Number(header);
  if (!Number.isSafeInteger(length) || length < 0) {
    drop();
    return answer({ error: "Send the file with a Content-Length." }, 411);
  }
  if (length > MAX_UPLOAD_BYTES) {
    drop();
    return answer({ error: `A file can be at most ${MAX_UPLOAD_BYTES / MB} MB.` }, 413);
  }
  const taken = await env.DB.prepare(
    `UPDATE mcp_upload_files SET files = files + 1, bytes = bytes + ?1 WHERE token_hash = ?2 AND expires_at > ?3 AND files + 1 <= ?4 AND bytes + ?1 <= ?5 RETURNING files`
  )
    .bind(length, hash, Date.now(), MAX_UPLOAD_ENTRIES, MAX_UPLOAD_BYTES)
    .first();
  if (!taken) {
    drop();
    return answer({ error: `A drop zone takes at most ${MAX_UPLOAD_ENTRIES} files and ${MAX_UPLOAD_BYTES / MB} MB in all: ask Claude for a new one.` }, 413);
  }
  const body = request.body ?? new Response(new Uint8Array(0)).body!;
  let out: UploadAnswer;
  try {
    out = await stub.mcpUpload(caller, { folder: row.folder, replace: false, path, dropZone: { noteId: hash.slice(0, 24) } }, body);
  } catch (e) {
    out = ourFault(e);
  }
  // Not saved (refused, or kept out with a reason in notSaved): it doesn't
  // count toward the drop zone's files and bytes
  const savedCount = Array.isArray(out.body.saved) ? out.body.saved.length : 0;
  if (out.status >= 400 || (!savedCount && !out.body.unchanged)) {
    await env.DB.prepare(`UPDATE mcp_upload_files SET files = files - 1, bytes = bytes - ? WHERE token_hash = ?`).bind(length, hash).run();
  }
  log({ path, saved: savedCount }, out.status < 400);
  return answer(out.body, out.status);
}

/** The daily cron: tokens a day after they expired. */
export async function pruneUploadFiles(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM mcp_upload_files WHERE expires_at < ?`).bind(Date.now() - 86400_000).run();
}
