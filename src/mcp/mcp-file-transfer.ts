// Files Claude sends straight to a tool, without the model writing them out:
// the experimental MCP extension "File Uploads and Downloads"
// (io.modelcontextprotocol/files), uploads only. The rules: Anthropic's page
// claude.com/docs/connectors/building/files, then the extension's draft
// (github.com/modelcontextprotocol/experimental-ext-file-uploads); where they
// differ, Anthropic's page.
//
// saveFile {folder, files, path?} in three steps:
//  1. the first call has the files' names, types, sizes and digests. Checked
//     here (saveFileCall), then answered with resultType "upload_required":
//     one URL per file, and requestState
//  2. Anthropic's servers PUT each file to its URL (handleFileTransfer), on
//     this host, streamed to a staging place in R2 (mcp-staging/<company>/<random>)
//  3. the second call has the same arguments and requestState: checked
//     against what was stored for it, then the company DO reads the staged
//     files, checks size, digest and kind of each, and only when all are
//     right takes the requestState (once) and saves them by receiveUpload's
//     rules (saveStagedFiles): uploadLink's documents, company or preview
//     files, limits, trash versions and note. Photos for an app's folder are
//     made ready for a page before that (photo.ts), only here: what comes in
//     any other way is stored as it was sent
//
// The URL: 256 random bits, only their hash stored; one write, of exactly the
// declared size, for URL_TTL; no redirect, no CORS, no cookies. requestState:
// the same, a random id for a row that holds the tool, the arguments' hash,
// the company, the user and the grant. Neither is ever logged, nor put in an
// answer's text. What a user's open calls may hold in staging is limited
// (OPEN_BYTES); sweepFileTransfers (every 15 minutes) deletes what expired.
//
// The switch, MCP_FILES: unset or empty, off (not advertised, not listed, the
// URLs 404). Else advertised to everyone, as server/discover must answer all
// users alike, and the tool is listed for the user ids in it, or with "on"
// for everyone. Before "on": Anthropic approves our hosts.
import { IMAGE_EXTS_LABEL, binaryFitsPath, isBinaryPath } from "../capabilities/files/image-types";
import { exactly } from "../capabilities/files/files";
import { MAX_IMAGE_INPUT_BYTES } from "../capabilities/files/image-transform";
import { detailsNote, isAppPhoto, isShrunk, photoPath, readyPhotos } from "../capabilities/files/photo";
import { MCP_UPLOAD_BYTES_PER_DAY, capDay } from "../platform/caps";
import { b64url, sha256Hex } from "../platform/encode";
import { newTitleError, type NotSaved } from "../platform/doc-store";
import { burstLimit, dailyLimit, isPaidAccount, isPaidCompany, payLifts } from "../platform/paid-limits";
import { companyAccess, type McpCompany } from "./mcp-account";
import { usableGrant } from "../platform/claude-org";
import { MAX_UPLOAD_BYTES, appImageTooLarge, cleanFolder, isMacFile, planEntry, receiveUpload, relPath, uploadFolderError, type UploadAnswer, type UploadEntry } from "./mcp-upload";
import { logMcpCall } from "./mcp";
import type { McpCallAnswer, McpCaller, McpDeps, McpToolDef } from "./mcp-tools";
import type { Env } from "../platform/types";
import { LARGE_STAGING, LARGE_STAGING_MS, STAGING_FOLDER, filesEverywhere } from "../platform/region-files";

export const FILES_EXTENSION = "io.modelcontextprotocol/files";
export const FILE_TRANSFER_PATH = "/mcp/files/";
// mcp-staging/<company>/<uuid>: in the company's region's bucket until it
// is saved (region-files.ts); keys from before have no company part
const STAGING_PREFIX = STAGING_FOLDER + "/";
const MB = 1024 * 1024;
const MIN = 60_000;
/** Files in one call (Claude sends at most 10) */
export const MAX_FILES = 10;
/** How long a URL takes its file, and requestState its second call: one
 *  file (the page: at least 20 minutes, about an hour), several (at least
 *  75 minutes, about two hours) */
export const URL_TTL = { one: 25 * MIN, several: 80 * MIN };
export const STATE_TTL = { one: 60 * MIN, several: 120 * MIN };
/** What one user's calls that haven't expired may hold in staging, and how
 *  many there may be (ten times as much once they paid) */
export const OPEN_BYTES = 200 * MB;
export const OPEN_CALLS = 200;
const TOKEN = /^opft_[A-Za-z0-9_-]{43}$/;
const STATE = /^opfs_[A-Za-z0-9_-]{43}$/;
const tokenHash = (t: string) => sha256Hex("mcp-file-url:" + t);
const stateHash = (s: string) => sha256Hex("mcp-file-state:" + s);
const secret = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));

// ---------- The switch ----------

type SwitchEnv = { MCP_FILES?: string };
const listOf = (env: SwitchEnv) => String(env.MCP_FILES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** server/discover advertises the extension, and the URLs work */
export const fileTransfersOn = (env: SwitchEnv): boolean => listOf(env).length > 0;
/** This user has the tool */
export function showsSaveFile(env: SwitchEnv, userId: string): boolean {
  const list = listOf(env);
  return list.includes("on") || list.includes(userId);
}

// ---------- The tool ----------

export const SAVE_FILE = "saveFile";
/** (A function: mcp.ts, this file and mcp-upload.ts import each other, so
 *  its limits aren't there yet while the modules load) */
export const saveFileTool = (): McpToolDef => ({
  name: SAVE_FILE,
  title: "Save files from the chat",
  description:
    "Save files the founder added to this chat (a photo, a PDF, any document), or that you made here, to the company. Pass the files themselves: the app sends their bytes straight to us. Never write a file's contents out. " +
    `folder: where they go, e.g. "apps/site/images/" for the company's website, "brand/", "research/", "" for the top. Up to ${MAX_FILES} files and ${MAX_UPLOAD_BYTES / MB} MB in one call (also ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB a day per company). ` +
    `They land as with uploadLink: text files become documents; images (${IMAGE_EXTS_LABEL}), fonts, PDFs and audio company files at the same path, also in an app folder; other files company files, or under apps/<app>/ that app's preview files. A photo (.jpg, .png, .webp, .heic) for an app folder can be up to ${MAX_IMAGE_INPUT_BYTES / MB} MB: we make a large one smaller, take out where it was taken, and save a .heic or .jfif as .jpg (use the path in the answer on the page). ` +
    "What it replaces keeps its earlier version in the trash (restoreFromTrash). The answer lists saved and notSaved; an app folder's files are online after the next deployApp. " +
    "If the app can't send files here, use uploadFiles (a drop zone in the chat) or, with a shell, uploadLink.",
  inputSchema: {
    // No other keyword at this level: it can stop the transfer
    type: "object",
    properties: {
      folder: { type: "string", description: 'Folder of documents, e.g. "apps/site/images/" ("" for the top)' },
      files: {
        type: "array",
        description: `The files to save, at most ${MAX_FILES}`,
        items: {
          // The file object as Anthropic's page has it: with other
          // properties Claude may not see a file argument in it
          type: "object",
          description: `A file of up to ${MAX_UPLOAD_BYTES / MB} MB.`,
          "x-mcp-file": { maxSize: MAX_UPLOAD_BYTES },
          properties: {
            id: { type: "string", minLength: 1, maxLength: 128 },
            name: { type: "string" },
            mimeType: { type: "string" },
            size: { type: "integer", minimum: 0 },
            digest: {
              type: "object",
              properties: { algorithm: { const: "sha-256" }, value: { type: "string" } },
              required: ["algorithm", "value"]
            }
          },
          required: ["id", "mimeType", "size"]
        }
      },
      path: { type: "string", description: 'With one file: its name in the folder, e.g. "hero.jpg", whatever the file is called. Leave out to keep the files\' own names' }
    },
    required: ["folder", "files"]
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
});

/** The arguments for the logs: no inline data, no digests */
export function loggedFiles(args: unknown): unknown {
  const files = (args as { files?: unknown } | null)?.files;
  if (files === undefined) return args;
  const short = (f: any) => (f && typeof f === "object" ? { name: f.name, mimeType: f.mimeType, size: f.size } : typeof f);
  return { ...(args as object), files: Array.isArray(files) ? files.map(short) : typeof files };
}

// ---------- The calls (run in the worker, mcp.ts) ----------

export interface UploadTarget {
  fileId: string;
  url: string;
  headers: Record<string, string>;
  credentials: "omit";
}
/** A finished call, a JSON-RPC error, or the request to send the files */
export type SaveFileOutcome =
  | { answer: McpCallAnswer }
  | { error: { code: number; message: string; data?: unknown } }
  | { upload: { uploads: UploadTarget[]; requestState: string } };

/** The company DO's method (company-do.ts). */
export interface SaveFileStub {
  mcpSaveFiles(caller: McpCaller, x: StagedFiles): Promise<SavedAnswer>;
}
export interface SaveFileContext {
  env: Env;
  caller: McpCaller;
  /** The platform origin: the URLs are on it */
  origin: string;
  company: Pick<McpCompany, "id">;
  stub: SaveFileStub;
  /** A request of revision 2026-07-28 (only those declare the extension) */
  modern: boolean;
}

const refuse = (error: string, more: Record<string, unknown> = {}): SaveFileOutcome => ({
  answer: { content: [{ type: "text", text: JSON.stringify({ error, ...more }, null, 1) }], isError: true }
});
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether this call declares that its client uploads files. A revision of
 *  the extension we don't know counts as not declared. */
export function declaresUpload(params: unknown, modern: boolean): boolean {
  if (!modern || !isObject(params) || !isObject(params._meta)) return false;
  const caps = params._meta["io.modelcontextprotocol/clientCapabilities"];
  const ext = isObject(caps) && isObject(caps.extensions) ? caps.extensions[FILES_EXTENSION] : null;
  return isObject(ext) && (ext.revision === undefined || ext.revision === null) && isObject(ext.upload);
}

/** JSON with its members in order, so two spellings of one value are equal
 *  (the numbers are, once parsed). Null: nested deeper than any call of ours. */
export function canonicalJson(v: unknown, depth = 0): string | null {
  if (depth > 10) return null;
  if (!v || typeof v !== "object") return JSON.stringify(v) ?? "null";
  const parts: string[] = [];
  for (const k of Array.isArray(v) ? v.keys() : Object.keys(v).sort()) {
    const part = canonicalJson((v as any)[k], depth + 1);
    if (part === null) return null;
    parts.push(Array.isArray(v) ? part : `${JSON.stringify(k)}:${part}`);
  }
  return Array.isArray(v) ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
}

/** SHA-256 in base64url without padding, as a file's digest has it */
async function digestOf(bytes: Uint8Array): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

interface PlannedFile {
  id: string;
  path: string;
  size: number;
  digest: string | null;
}

/** What the call asks, checked as far as it goes without the bytes: where
 *  each file goes (never from a path in its name), sizes, kinds. */
export function planFiles(a: Record<string, unknown>): { folder: string; files: PlannedFile[]; bytes: number } | { error: string } {
  const unknown = Object.keys(a).filter((k) => !["folder", "files", "path"].includes(k));
  if (unknown.length) return { error: `saveFile has no argument ${unknown.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}: it takes folder, files and path.` };
  if (typeof a.folder !== "string") return { error: 'folder is required: e.g. "apps/site/images/" ("" for the top).' };
  const folder = cleanFolder(a.folder);
  const bad = uploadFolderError(folder, false);
  if (bad) return { error: bad };
  if (!Array.isArray(a.files) || !a.files.length) return { error: "files is required: the files from the chat to save." };
  if (a.files.length > MAX_FILES) return { error: `At most ${MAX_FILES} files in one call: send the rest in another.` };
  const named = typeof a.path === "string" ? a.path.trim() : a.path === undefined || a.path === null ? "" : null;
  if (named === null) return { error: 'path is the file\'s name in the folder, e.g. "hero.jpg".' };
  if (named && a.files.length > 1) return { error: "path names one file: leave it out, or send one file per call." };
  const files: PlannedFile[] = [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  let bytes = 0;
  for (const f of a.files as unknown[]) {
    if (!isObject(f) || typeof f.id !== "string" || !f.id || f.id.length > 128 || typeof f.mimeType !== "string" || !Number.isSafeInteger(f.size) || (f.size as number) < 0 || (f.name !== undefined && typeof f.name !== "string")) {
      return { error: "Each of files is a file from the chat (id, mimeType, size, name)." };
    }
    if (ids.has(f.id)) return { error: "Two files have the same id. Send each file once." };
    ids.add(f.id);
    const size = f.size as number;
    if (f.data !== undefined) return { error: "File contents aren't taken in the call itself. Use uploadFiles (a drop zone in the chat) or, with a shell, uploadLink." };
    let digest: string | null = null;
    if (f.digest !== undefined) {
      if (!isObject(f.digest) || f.digest.algorithm !== "sha-256" || typeof f.digest.value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(f.digest.value)) return { error: "A file's digest is its SHA-256, in base64url without padding." };
      digest = f.digest.value;
    }
    // The name only, whatever folders it came with
    const raw = named || String(f.name ?? "").split(/[\\/]/).pop()!.trim();
    if (!raw) return { error: 'This file has no name: say one with path, e.g. "hero.jpg".' };
    if (!size) return { error: `${JSON.stringify(raw.slice(0, 100))} is empty (size 0), so it isn't saved. If this app can't send files here, use uploadFiles (a drop zone in the chat) or, with a shell, uploadLink.` };
    const path = named.endsWith("/") ? null : relPath(raw.normalize("NFC"));
    if (path === null) return { error: 'path is the file\'s name in the folder, e.g. "hero.jpg".' };
    if (typeof path !== "string") return { error: `${JSON.stringify(raw.slice(0, 100))}: ${path.reason}.` };
    if (isMacFile(path)) return { error: `${path} is macOS metadata, not a file to save: leave it out.` };
    const title = isShrunk(titleOf(folder, path)) ? photoPath(titleOf(folder, path)) : titleOf(folder, path);
    const titleBad = newTitleError(title);
    if (titleBad) return { error: `${JSON.stringify(raw.slice(0, 100))}: ${titleBad}. Say another name with path.` };
    if (titles.has(title)) return { error: `Two files would be saved as ${title}: send them in two calls, each with its own path.` };
    titles.add(title);
    if (size > MAX_UPLOAD_BYTES) return { error: `${path} is ${Math.ceil(size / MB)} MB: a file can be at most ${MAX_UPLOAD_BYTES / MB} MB.` };
    // A photo is made smaller once it is here (photo.ts)
    if (isShrunk(title)) {
      if (size > MAX_IMAGE_INPUT_BYTES) return { error: `${path} is ${Math.ceil(size / MB)} MB: a photo for an app can be at most ${MAX_IMAGE_INPUT_BYTES / MB} MB.` };
    } else {
      const large = appImageTooLarge(title, size);
      if (large) return { error: `${path}: ${large}` };
    }
    bytes += size;
    files.push({ id: f.id, path, size, digest });
  }
  if (bytes > MAX_UPLOAD_BYTES) return { error: `These files are ${Math.ceil(bytes / MB)} MB together: at most ${MAX_UPLOAD_BYTES / MB} MB in one call. Send them in parts.` };
  return { folder, files, bytes };
}
const titleOf = (folder: string, path: string) => (folder ? `${folder}/${path}` : path);

const BAD_STATE: SaveFileOutcome = { error: { code: -32602, message: "Invalid params: requestState isn't (or no longer) valid for this call. Call saveFile again from the start." } };

/** One tools/call of saveFile, the first or the second (params: the
 *  request's; args: without company, which mcp.ts resolved). Never throws. */
export async function saveFileCall(x: SaveFileContext, params: Record<string, unknown>, args: Record<string, unknown>): Promise<SaveFileOutcome> {
  try {
    const files = Array.isArray(args.files) ? args.files : [];
    if (!declaresUpload(params, x.modern) && files.some((f) => isObject(f) && Number(f.size) > 0 && f.data === undefined)) {
      return {
        error: {
          code: -32021,
          message: "This app can't send files to this connector, so the tool didn't run. Use uploadFiles (a drop zone in the chat) or, with a shell, uploadLink.",
          data: { requiredCapabilities: { extensions: { [FILES_EXTENSION]: { upload: {} } } } }
        }
      };
    }
    return params.requestState === undefined ? await firstCall(x, params, args) : await secondCall(x, params);
  } catch (e) {
    // Only the kind: a message could hold what was sent
    console.error("saveFile failed", (e as Error)?.name || "Error");
    return refuse(
      params.requestState === undefined
        ? "Something went wrong on our side, and nothing was saved. Try again in a minute."
        : "Something went wrong on our side. Some of the files may have been saved: check with listFiles before you call saveFile again."
    );
  }
}

async function argsHash(params: Record<string, unknown>): Promise<string | null> {
  const json = canonicalJson(params.arguments ?? {});
  return json === null ? null : sha256Hex("mcp-file-args:" + json);
}

async function firstCall(x: SaveFileContext, params: Record<string, unknown>, args: Record<string, unknown>): Promise<SaveFileOutcome> {
  const db = x.env.DB;
  const plan = planFiles(args);
  if ("error" in plan) return refuse(plan.error);
  const hash = await argsHash(params);
  if (!hash) return refuse("Each of files is a file from the chat (id, mimeType, size, name).");
  // Today's bytes, as receiveUpload counts them once the files are here
  const perDay = dailyLimit(MCP_UPLOAD_BYTES_PER_DAY, await isPaidCompany(db, x.company.id));
  const today = await db.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`).bind(capDay(), `mcp_upload:${x.company.id}`).first<{ n: number }>();
  if ((Number(today?.n) || 0) + plan.bytes > perDay) {
    return refuse(`This company's uploads would pass ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB today (UTC). Nothing was sent. Try again tomorrow, or send less.${payLifts(x.origin, x.caller.chatgpt)}`);
  }
  const paid = await isPaidAccount(db, x.caller.userId);
  const now = Date.now();
  const many = plan.files.length > 1 ? "several" : "one";
  const urlUntil = now + URL_TTL[many];
  const expires = now + STATE_TTL[many];
  const requestState = secret("opfs_");
  const state = await stateHash(requestState);
  const uploads: UploadTarget[] = [];
  const rows: D1PreparedStatement[] = [];
  for (const [n, f] of plan.files.entries()) {
    const token = secret("opft_");
    // Content-Type as the page asks of a server that takes the file itself
    uploads.push({ fileId: f.id, url: x.origin + FILE_TRANSFER_PATH + token, headers: { "Content-Type": "application/octet-stream" }, credentials: "omit" });
    rows.push(
      db
        .prepare(
          `INSERT INTO mcp_file_upload (state_hash, n, token_hash, path, size, digest, r2_key, url_until, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mcp_file_call WHERE state_hash = ?)`
        )
        .bind(state, n, await tokenHash(token), f.path, f.size, f.digest, `${STAGING_PREFIX}${x.company.id}/${crypto.randomUUID()}`, urlUntil, expires, state)
    );
  }
  const [made] = await db.batch<{ state_hash: string }>([
    db
      .prepare(
        `INSERT INTO mcp_file_call (state_hash, grant_id, user_id, company_id, tool, args_hash, folder, bytes, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
         WHERE (SELECT COALESCE(SUM(bytes), 0) FROM mcp_file_call WHERE user_id = ?3 AND expires_at > ?9) + ?8 <= ?11
           AND (SELECT COUNT(*) FROM mcp_file_call WHERE user_id = ?3 AND expires_at > ?9) < ?12
         RETURNING state_hash`
      )
      .bind(state, x.caller.grantId, x.caller.userId, x.company.id, SAVE_FILE, hash, plan.folder, plan.bytes, now, expires, burstLimit(OPEN_BYTES, paid), burstLimit(OPEN_CALLS, paid)),
    ...rows
  ]);
  if (!made.results?.length) return refuse("Too many files were sent in the last two hours. Nothing was sent now: try again in an hour, or use uploadFiles (a drop zone in the chat).");
  return { upload: { uploads, requestState } };
}

async function secondCall(x: SaveFileContext, params: Record<string, unknown>): Promise<SaveFileOutcome> {
  const db = x.env.DB;
  // 1. requestState is ours, in time and not used
  const sent = params.requestState;
  if (typeof sent !== "string" || !STATE.test(sent)) return BAD_STATE;
  const state = await stateHash(sent);
  const call = await db
    .prepare(`SELECT grant_id, user_id, company_id, tool, args_hash, folder, expires_at, used_at FROM mcp_file_call WHERE state_hash = ?`)
    .bind(state)
    .first<{ grant_id: string; user_id: string; company_id: string; tool: string; args_hash: string; folder: string; expires_at: number; used_at: number | null }>();
  if (!call || call.used_at || Number(call.expires_at) <= Date.now()) return BAD_STATE;
  // 2. ... and made for this call
  if (call.tool !== params.name || call.user_id !== x.caller.userId || call.grant_id !== x.caller.grantId || call.company_id !== x.company.id || call.args_hash !== (await argsHash(params))) return BAD_STATE;
  // 3. Every file arrived; its bytes are checked in the DO, which then
  // takes requestState (4) and saves them (5)
  const { results } = await db
    .prepare(`SELECT path, size, digest, r2_key, stored_at FROM mcp_file_upload WHERE state_hash = ? ORDER BY n`)
    .bind(state)
    .all<{ path: string; size: number; digest: string | null; r2_key: string; stored_at: number | null }>();
  const missing = results.filter((f) => !f.stored_at).map((f) => ({ path: f.path, reason: "it didn't arrive" }));
  if (missing.length || !results.length) return refuse("Nothing was saved: not every file arrived. Call saveFile again from the start.", { saved: [], notSaved: missing });
  const out = await x.stub.mcpSaveFiles(x.caller, {
    folder: call.folder,
    files: results.map((f) => ({ path: f.path, size: Number(f.size), digest: f.digest, key: f.r2_key })),
    state
  });
  return saved(out);
}

/** receiveUpload's answer as the tool's */
function saved(out: SavedAnswer): SaveFileOutcome {
  if ("used" in out) return BAD_STATE;
  const did = [out.body.saved, out.body.trashed].some((l) => Array.isArray(l) && l.length) || !!out.body.unchanged;
  return { answer: { content: [{ type: "text", text: JSON.stringify(out.body, null, 1) }], isError: out.status >= 400 || !did } };
}

// ---------- The second call: the company DO's side ----------

export interface StagedFiles {
  folder: string;
  /** key: where the bytes wait in R2 */
  files: { path: string; size: number; digest: string | null; key: string }[];
  /** requestState's hash: taken once, right before the files are saved */
  state: string;
}
/** used: another call took requestState first */
export type SavedAnswer = UploadAnswer | { used: true };

/** The requestStates being handled in this object: a repeat meanwhile is
 *  refused before it reads the files again (25 MB each time) */
const handling = new Set<string>();

/** Check every staged file, and when all are right save them. The URLs can't
 *  write anymore (one write each), and what is checked is what is saved. */
export async function saveStagedFiles(d: McpDeps, caller: McpCaller, x: StagedFiles): Promise<SavedAnswer> {
  if (handling.has(x.state)) return { used: true };
  handling.add(x.state);
  try {
    return await saveChecked(d, caller, x);
  } finally {
    handling.delete(x.state);
  }
}
/** The photos among these files (paths in the folder) made ready for an
 *  app's pages (photo.ts), in place; those that can't be: in notSaved. The
 *  others get a note when camera details stay in them */
async function readyAppPhotos(d: McpDeps, folder: string, files: UploadEntry[], notSaved: NotSaved[]): Promise<UploadEntry[]> {
  const photos = files.filter((f) => isAppPhoto(titleOf(folder, f.path)));
  const names = new Set(files.map((f) => f.path));
  const refused = new Set<UploadEntry>();
  const no = (f: UploadEntry, reason: string) => (refused.add(f), notSaved.push({ path: f.path, reason }));
  for (const f of photos) {
    const to = photoPath(f.path);
    if (to === f.path) continue;
    if (names.has(to)) no(f, `it would be saved as ${to}, which is in this upload too: give one another name`);
    names.add(to);
  }
  await readyPhotos({ images: d.env?.IMAGES, db: d.db, companyId: d.companyId, paid: d.paid }, photos.filter((f) => !refused.has(f)), (f, r) => {
    if ("reason" in r) no(f, r.reason);
    else (f.path = r.path), (f.bytes = r.bytes), (f.photo = r.note);
  });
  // Everything else is saved as it came: camera details never without a word
  for (const f of files) if (!photos.includes(f)) f.photo = detailsNote(f.path, f.bytes);
  return files.filter((f) => !refused.has(f));
}

async function saveChecked(d: McpDeps, caller: McpCaller, x: StagedFiles): Promise<SavedAnswer> {
  const notSaved: NotSaved[] = [];
  let entries: UploadEntry[] = [];
  for (const f of x.files) {
    const no = (reason: string) => void notSaved.push({ path: f.path, reason });
    const o = await d.env?.FILES?.get(f.key);
    if (!o || o.size !== f.size) {
      o?.body.cancel().catch(() => {});
      no("it didn't arrive whole");
      continue;
    }
    const bytes = new Uint8Array(await new Response(o.body).arrayBuffer());
    if (bytes.byteLength !== f.size) no("it didn't arrive whole");
    else if (f.digest && (await digestOf(bytes)) !== f.digest) no("what arrived isn't the file that was sent (its digest differs)");
    else entries.push({ path: f.path, bytes });
  }
  // All here and as they were sent: an app's photos made ready, then each
  // file looked at as receiveUpload will
  if (!notSaved.length) entries = await readyAppPhotos(d, x.folder, entries, notSaved);
  for (const { path, bytes } of notSaved.length ? [] : entries) {
    const no = (reason: string) => void notSaved.push({ path, reason });
    const title = titleOf(x.folder, path);
    const plan = planEntry(path, title, bytes);
    if ("reason" in plan) no(plan.reason);
    // (planEntry looks at a PDF's or font's bytes in app folders only)
    else if (isBinaryPath(title) && !binaryFitsPath(title, bytes)) no(`not a valid .${title.slice(title.lastIndexOf(".") + 1)} file`);
  }
  if (notSaved.length) return { status: 400, body: { error: `Nothing was saved: ${notSaved.length === 1 ? "a file isn't" : "some files aren't"} right.`, saved: [], notSaved } };
  const took = await d.db.prepare(`UPDATE mcp_file_call SET used_at = ?1 WHERE state_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING state_hash`).bind(Date.now(), x.state).first();
  if (!took) return { used: true };
  return receiveUpload(d, caller, { folder: x.folder, replace: false }, entries);
}

// ---------- The URLs (worker.ts) ----------

// Plain text, no CORS headers, nothing about whose link it was
const say = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra } });
const GONE = "This upload URL was used or has expired.";

/** A PUT may take this long (Claude gives it 80 seconds at our size): it
 *  ends long before its row expires, so the sweep finds what it stored */
export const PUT_MS = 3 * MIN;
/** A stream that errors when it isn't at its end by then */
function within(stream: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("too slow")), ms)));
  late.catch(() => {});
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { done, value } = await Promise.race([reader.read(), late]);
        if (!done) return c.enqueue(value);
        clearTimeout(timer);
        c.close();
      } catch (e) {
        clearTimeout(timer);
        reader.cancel().catch(() => {});
        c.error(e);
      }
    },
    cancel(why) {
      clearTimeout(timer);
      return reader.cancel(why);
    }
  });
}

/** PUT /mcp/files/<token>: one file's bytes, to its staging place. */
export async function handleFileTransfer(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, putMs = PUT_MS): Promise<Response> {
  const no = (status: number, text: string, extra?: Record<string, string>) => {
    request.body?.cancel().catch(() => {});
    return say(status, text, extra);
  };
  try {
    if (!fileTransfersOn(env)) return no(404, "Not found.");
    if (request.method !== "PUT") return no(405, "PUT the file.", { Allow: "PUT" });
    const token = url.pathname.slice(FILE_TRANSFER_PATH.length);
    if (!TOKEN.test(token)) return no(404, "Not found.");
    const hash = await tokenHash(token);
    const f = await env.DB.prepare(
      `SELECT f.size, f.r2_key, f.started_at, f.url_until, c.grant_id, c.company_id, c.used_at FROM mcp_file_upload f JOIN mcp_file_call c ON c.state_hash = f.state_hash WHERE f.token_hash = ?`
    )
      .bind(hash)
      .first<{ size: number; r2_key: string; started_at: number | null; url_until: number; grant_id: string; company_id: string; used_at: number | null }>();
    if (!f) return no(404, "Not found.");
    const began = Date.now();
    if (f.started_at || f.used_at || Number(f.url_until) <= began) return no(410, GONE);
    // As on every MCP request: the connection live, its user in the company
    const grant = await usableGrant(env, f.grant_id, f.company_id);
    if (!grant || !showsSaveFile(env, grant.user_id) || !(await companyAccess(env.DB, grant.user_id, f.company_id))) return no(403, "This connection can't send files to this company anymore.");
    // The URL's one use, taken before anything of the body is looked at: one
    // that was ever asked for, and so may be in a proxy's log, is worthless
    const took = await env.DB.prepare(`UPDATE mcp_file_upload SET started_at = ?1 WHERE token_hash = ?2 AND started_at IS NULL AND url_until > ?1 RETURNING n`).bind(began, hash).first();
    if (!took) return no(410, GONE);
    const size = Number(f.size);
    const length = request.headers.get("content-length");
    if (length === null) return no(411, "Send the file with a Content-Length.");
    if (Number(length) !== size || !request.body) return no(Number(length) > size ? 413 : 400, `This URL takes exactly ${size} bytes.`);
    if (!env.FILES) return no(503, "Files aren't available right now.");
    let problem: string | null = null;
    try {
      // Streamed: never more than a chunk in memory, an error past the size
      const o = await env.FILES.put(f.r2_key, exactly(within(request.body, putMs), size));
      if (o?.size !== size) problem = "not stored whole";
      // Its call may have expired and been swept meanwhile: nobody would
      // delete these bytes
      else if (!(await env.DB.prepare(`UPDATE mcp_file_upload SET stored_at = ?1 WHERE token_hash = ?2 AND expires_at > ?1 RETURNING n`).bind(Date.now(), hash).first())) problem = "expired meanwhile";
    } catch (e) {
      problem = (e as Error)?.name || "Error";
    }
    if (problem) ctx.waitUntil(env.FILES.delete(f.r2_key).catch(() => {}));
    // In the call log, for support: what arrived, never the URL
    ctx.waitUntil(
      logMcpCall(env.DB, {
        at: new Date(began).toISOString(),
        companyId: f.company_id,
        grantId: grant.id,
        client: grant.client_name,
        tool: "saveFileUpload",
        args: JSON.stringify({ size }),
        ok: !problem,
        ms: Date.now() - began,
        error: problem
      })
    );
    return problem ? say(400, "The file wasn't stored. Start the tool call again.") : new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // Here, not in entry.ts: its log line has the path, and that is the URL
    console.error("file transfer failed", (e as Error)?.name || "Error");
    return no(503, "Something went wrong on our side. Start the tool call again.");
  }
}

// ---------- The cron ----------

/** Expired calls: their staged bytes, then their rows. A file whose bytes
 *  couldn't be deleted keeps its row, for the next run. Then staged bytes
 *  older than any call lives, with a row or not (one list of R2 a run). */
export async function sweepFileTransfers(env: Pick<Env, "DB" | "FILES">, now = Date.now()): Promise<number> {
  if (!env.FILES) return 0;
  let gone = 0;
  for (let i = 0; i < 10; i++) {
    let rows: { state_hash: string; n: number; r2_key: string }[];
    try {
      rows = (await env.DB.prepare(`SELECT state_hash, n, r2_key FROM mcp_file_upload WHERE expires_at <= ? ORDER BY expires_at LIMIT 500`).bind(now).all<(typeof rows)[number]>()).results;
    } catch (e) {
      // Before migration 0125 there is nothing
      if (/no such table/i.test(String(e))) return gone;
      throw e;
    }
    if (!rows.length) break;
    await env.FILES.delete(rows.map((r) => r.r2_key));
    await env.DB.prepare(`DELETE FROM mcp_file_upload WHERE state_hash || ':' || n IN (SELECT value FROM json_each(?1)) AND expires_at <= ?2`)
      .bind(JSON.stringify(rows.map((r) => `${r.state_hash}:${r.n}`)), now)
      .run();
    gone += rows.length;
    if (rows.length < 500) break;
  }
  // (every region's bucket: a list of all companies' staging)
  // (up to 10 pages of 1000 a run; the rest at the next)
  for (const bucket of filesEverywhere(env.FILES)) {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await bucket.list({ prefix: STAGING_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
      // (a large upload's staging: kept for its session, region-files.ts)
      const old = r.objects.filter((o) => o.uploaded.getTime() < now - (LARGE_STAGING.test(o.key) ? LARGE_STAGING_MS : STATE_TTL.several + PUT_MS)).map((o) => o.key);
      if (old.length) await bucket.delete(old);
      if (!r.truncated) break;
      cursor = r.cursor;
    }
  }
  await env.DB.prepare(`DELETE FROM mcp_file_call WHERE expires_at <= ? AND NOT EXISTS (SELECT 1 FROM mcp_file_upload f WHERE f.state_hash = mcp_file_call.state_hash)`).bind(now).run();
  return gone;
}
