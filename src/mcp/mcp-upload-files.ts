// The drop zone: uploads from claude.ai chat (web, desktop, mobile), where
// Claude has no shell to curl a folder to uploadLink. uploadFiles {folder,
// replace?} shows a view in the chat (ui://openpolsia/upload-4.html, MCP Apps,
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
//   POST /mcp/upload-files/sign         {files: [{path, size}]}: the view's
//                                       files over MAX_UPLOAD_BYTES in company
//                                       folders (not under apps/), one signed
//                                       R2 PUT link each (the view PUTs
//                                       straight to R2, never through us);
//                                       everything else takes the PUT above
//   POST /mcp/upload-files/done         what landed indexed and billed
// /sign and /done are uploadLink's (mcp-upload-large.ts): the first /sign
// makes the drop zone a link of that kind (mcp_upload, never handed out;
// mcp_upload_files.large_hash, migration 0193) whose 6-hour session they
// use, with the same limits; the cron closes what /done never saw. /done
// still works after the drop zone's hour, while that session runs.
// Overwritten documents keep their earlier version in the trash as an
// edit's (keepEditVersion); the company's log (chat-note.ts) gets one
// running note per drop zone.
import { recordAudit, signInOf } from "../platform/audit";
import { b64url, sha256Hex } from "../platform/encode";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_ENTRIES, cleanFolder, relPath, uploadFolderError, type UploadAnswer, type UploadStub } from "./mcp-upload";
import { newTitleError } from "../platform/doc-store";
import { MCP_UPLOAD_BYTES_PER_DAY } from "../platform/caps";
import { issuerOf } from "./mcp-oauth";
import { usableGrant } from "../platform/claude-org";
import { actingAs, companyAccess } from "./mcp-account";
import { argsSummary } from "./mcp";
import type { McpCallAnswer, McpCaller, McpToolDef } from "./mcp-tools";
import type { Env } from "../platform/types";
import { companyDo } from "../platform/company-region";
import { hashOf as linkHashOf } from "./mcp-upload";
import { MAX_SESSION_FILES, type LargeUploadStub } from "./mcp-upload-large";
import { readCapped } from "../platform/net-guard";
import { FilesError, MAX_FILE_BYTES, maxFileBytes, sizeLabel } from "../capabilities/files/files";

export const UPLOAD_FILES_PATH = "/mcp/upload-files";
export const UPLOAD_FILES_TTL_MS = 60 * 60_000;
// A new URI per change hosts must see (mcp-apps.ts RETIRED_URIS)
export const UPLOAD_URI = "ui://openpolsia/upload-4.html";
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
  // A getter: mcp-upload.ts's limits aren't set yet when this module loads
  // (the import cycle through mcp-account.ts)
  get description() {
    return (
      "Let the founder drop files or a folder from their computer into the company's documents (apps/<app>/ for an app), in the chat: for chats without a shell; with one, uploadLink is quicker. Offer it yourself when they have a file, photo or video for you, also from a phone. " +
      `Valid ${UPLOAD_FILES_TTL_MS / 60_000} minutes, up to ${MAX_UPLOAD_ENTRIES} files and ${MAX_UPLOAD_BYTES / MB} MB (${MCP_UPLOAD_BYTES_PER_DAY / MB} MB a day per company); a larger file goes straight to storage, up to ${sizeLabel(maxFileBytes("paid"))} with a card, ${sizeLabel(MAX_FILE_BYTES)} without. ` +
      "Where files land and replace: readSkill start-my-business, file apps.md. The view tells you what landed; app documents are online after the next deployApp."
    );
  },
  inputSchema: {
    type: "object",
    properties: {
      folder: { type: "string", description: 'Folder of documents, e.g. "apps/blog/" ("" for the top)' },
      replace: { type: "boolean", description: "First move the folder's documents to the trash (default false)" },
      path: { type: "string", description: 'One file, saved under this name in the folder, e.g. "hero.png"' }
    },
    required: ["folder"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: UPLOAD_URI, visibility: ["model", "app"] }, "ui/resourceUri": UPLOAD_URI }
};

/** uploadFiles: a token for the view, a plain answer for the model. */
export async function uploadFilesCall(x: { db: D1Database; grantId: string; origin: string; companyId: string; large?: boolean }, a: Record<string, unknown>): Promise<McpCallAnswer> {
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
  const large = !!x.large && !(folder === "apps" || folder.startsWith("apps/"));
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
    (large ? "Files over 25 MB go straight to storage as company files (up to 5 GB a file with a card, 100 MB without). " : "") +
    "If no drop zone appears (a client without MCP Apps), use uploadLink and curl from a shell instead.";
  return {
    content: [{ type: "text", text }],
    structuredContent: { folder: shown, ...(saveAs ? { saveAs } : {}), replace, expiresAt, limits: { files: saveAs ? 1 : MAX_UPLOAD_ENTRIES, bytes: MAX_UPLOAD_BYTES, bytesPerDayPerCompany: MCP_UPLOAD_BYTES_PER_DAY } },
    isError: false,
    // large: company files over the drop zone's limit go straight to R2 (/sign)
    _meta: { [UPLOAD_META]: { uploadUrl: x.origin + UPLOAD_FILES_PATH, token, expiresAt, folder, replace, ...(path ? { path } : {}), ...(large ? { large: true } : {}) } }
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
  large_hash: string | null;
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
  const large = (rest === "/sign" || rest === "/done") && request.method === "POST" ? (rest.slice(1) as "sign" | "done") : null;
  if (!begin && !large && request.method !== "PUT") {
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
  const row = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, folder, replace, expires_at, begun_at, large_hash FROM mcp_upload_files WHERE token_hash = ?`)
    .bind(hash)
    .first<Row>();
  if (!row) return unauthorized("Unknown upload token.");
  // (/done also after the hour, while its large files' session runs)
  if (Number(row.expires_at) <= Date.now() && !(large === "done" && row.large_hash)) return unauthorized(`This drop zone expired (they work ${UPLOAD_FILES_TTL_MS / 60_000} minutes): ask Claude for a new one.`);
  const grant = await usableGrant(env, row.grant_id, row.company_id);
  if (!grant) return unauthorized("This connection was revoked, or it can't reach this company now.");
  const owned = await companyAccess(env.DB, grant.user_id, row.company_id);
  if (!owned) {
    drop();
    return answer({ error: "This connection lost access to the company." }, 403);
  }
  const caller: McpCaller = { userId: grant.user_id, grantId: grant.id, client: grant.client_name, origin: issuerOf(env, url), ...(await actingAs(env.DB, grant.user_id, owned)) };
  const stub = companyDo(env, owned.id) as unknown as UploadFilesStub;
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
      recordAudit(env.DB, { companyId: owned.id, kind: "mcp", actorId: grant.user_id, label: caller.who ?? null, via: grant.client_name, signedIn: signInOf(grant.client_id), action: "upload-files", detail: argsSummary({ folder: row.folder, ...args }), ok })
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

  if (large) {
    const out = await dropZoneLarge(env, row, caller, stub as unknown as LargeUploadStub, large, request).catch((e): UploadAnswer => (e instanceof FilesError ? { status: e.status, body: { error: e.message } } : ourFault(e)));
    log({ [large]: true, ...(Array.isArray(out.body.lines) ? { signed: (out.body.lines as { kind: string }[]).filter((l) => l.kind === "put").length } : {}), ...(Array.isArray(out.body.saved) ? { saved: out.body.saved.length } : {}) }, out.status < 400);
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

/** /sign and /done of the drop zone: its link of uploadLink's kind, made at
 *  the first /sign (see the top). */
async function dropZoneLarge(env: Env, row: Row, caller: McpCaller, stub: LargeUploadStub, action: "sign" | "done", request: Request): Promise<UploadAnswer> {
  const folder = row.folder;
  if (action === "done") {
    request.body?.cancel().catch(() => {});
    if (!row.large_hash) return { status: 400, body: { error: "Nothing was signed with this drop zone: POST /sign first." } };
    const a = await stub.mcpUploadDone({ linkHash: row.large_hash, final: false });
    return { status: a.status, body: { ...a } };
  }
  if (folder === "apps" || folder.startsWith("apps/")) {
    request.body?.cancel().catch(() => {});
    return { status: 400, body: { error: "App folders take files up to the drop zone's limit; large files go to company folders." } };
  }
  if (row.replace && !(Number(row.begun_at) > 0)) {
    request.body?.cancel().catch(() => {});
    return { status: 409, body: { error: "This drop zone replaces the folder: POST /mcp/upload-files/begin first." } };
  }
  const raw = await readCapped(request, 512 * 1024, () => new FilesError(413, "The list is too long: send it in parts."));
  let files: { path: string; size: number }[] = [];
  try {
    const list = (JSON.parse(new TextDecoder().decode(raw)) as { files?: unknown }).files;
    if (Array.isArray(list)) files = list.filter((f): f is { path: string; size: number } => !!f && typeof f.path === "string" && Number.isSafeInteger(f.size) && f.size >= 0).slice(0, MAX_SESSION_FILES * 2);
  } catch {
    // (answered below)
  }
  if (!files.length) return { status: 400, body: { error: 'Send {"files": [{"path": "videos/a.mp4", "size": 123}]}.' } };
  let hash = row.large_hash;
  if (!hash) {
    // Its link: a hash nobody holds the token of, the drop zone's grant,
    // company, folder and end (replace: the folder was cleared already)
    const made = await linkHashOf("opuf-large:" + crypto.randomUUID());
    await env.DB.prepare(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, replace, created_at, expires_at) VALUES (?, ?, ?, ?, 0, ?, ?)`)
      .bind(made, row.grant_id, row.company_id, folder, new Date().toISOString(), Number(row.expires_at))
      .run();
    const won = await env.DB.prepare(`UPDATE mcp_upload_files SET large_hash = ? WHERE token_hash = ? AND large_hash IS NULL RETURNING large_hash`).bind(made, row.token_hash).first();
    if (won) hash = made;
    else {
      // (a /sign at the same moment made one first)
      await env.DB.prepare(`DELETE FROM mcp_upload WHERE token_hash = ?`).bind(made).run();
      hash = (await env.DB.prepare(`SELECT large_hash FROM mcp_upload_files WHERE token_hash = ?`).bind(row.token_hash).first<{ large_hash: string | null }>())?.large_hash ?? null;
      if (!hash) return { status: 409, body: { error: "Try again in a moment." } };
    }
  }
  const a = await stub.mcpUploadSign(caller, { linkHash: hash, files });
  return { status: a.status, body: { ...a } };
}
