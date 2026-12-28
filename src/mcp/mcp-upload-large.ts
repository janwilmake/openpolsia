// Large uploads for outside agents (MCP): one uploadLink, one shell command,
// and the bytes go from the founder's machine straight to R2 by signed links
// (r2-presign.ts), never through the Worker (its request limit is ~100 MB;
// uploadLink's own upload is 25 MB and read whole into the company DO).
// For company files only (<companyId>/files/<path>); app folders keep the
// normal upload (an app's files are deployed with it).
//
//   POST <link>/sign   body: what `find . -type f -exec wc -c {} +` prints
//                      ("<bytes> <path>" per line, the "total" lines
//                      skipped); answer, one line per file, tab-separated:
//                        put <path> <content-type> <signed url>
//                        doc <path> document: send with the normal upload
//                        no  <path> <why not>
//   (PUT each file to its url: curl -T; the "doc" ones in one .tar.gz to
//   <link> as uploadLink's upload: they may be documents, and only the
//   normal upload reads them)
//   POST <link>/done   what landed: saved, indexed and billed, or refused
//
// The session: the first /sign that signs a file turns the link into one,
// SESSION_MS long, for its grant, company and folder (each /sign and /done
// checks the grant as an upload does: live, its user still the owner). The
// link's one normal upload works as long. /sign may be called again
// (batches), up to MAX_SESSION_FILES files a session; a list takes twice
// that, each file past it gets a "no" line. A /sign that signs nothing
// leaves the link as it was. Two /sign at once are taken one after the
// other (oneSign), so the limits can't be passed together.
//
// Per file: today's path rules (relPath, a document title, a file path,
// R2's key length), not under apps/, and the limits of a file put
// (files.ts): a company with a card (tier "paid", billed per MB-day) up to
// R2_PUT_MAX_BYTES a file and no daily byte cap (as every upload route:
// uploadsLifted; the daily file writes lift once it has paid, isPaidCompany);
// refused while its budget stops its
// files from growing (storageBlocked). Without a card: MAX_FILE_BYTES a
// file, FILE_FREE_BYTES in all, the daily MCP_UPLOAD_BYTES_PER_DAY and file
// writes; counted on the declared sizes. A text file of a document's size
// (up to MAX_SAVED_DOC_BYTES, not an image, video, archive...) is "doc",
// while the .tar.gz stays under TAR_MAX_BYTES and TAR_MAX_FILES: the normal
// upload decides text or binary from its bytes; every other file is signed.
//
// Each link writes a staging key of its own (mcp-large/<companyId>/...,
// in the company's region), never the file's path: so what
// anyone else writes at the path (the founder, an app, an upload) is never
// touched by a link. The link signs the Content-Type (from the name) and
// the Content-Length (the declared size): R2 refuses a PUT whose signed
// headers differ or that adds a header (an x-amz-copy-source too:
// SignatureDoesNotMatch), so what a link wrote is exactly the declared size.
//
// /done (idempotent; and the cron, SWEEP_AFTER_MS past the session's end,
// so a forgotten /done leaves nothing unindexed or unbilled) adopts each
// part that landed, at most PASS_HEADS and DONE_BUDGET_MS a pass (the rest
// "pending": the shell command asks again): taken by a compare-and-swap
// (two passes at once, one does it); R2's head of its staging (not the
// declared size: not its link's PUT, deleted); the put's limits (the
// budget's stop, the quota); a copy of what the path holds to the trash
// (copyToTrash, the path untouched; a large one copied by R2 itself); R2
// copies staging over the path (r2CopyObject: never empty); indexed and
// billed (ScopedFiles.adopt), then the trash copy counted and listed;
// saved, then staging deleted. A copy that fails leaves all as it was.
// The part's trash_id says how far a pass got: "~<id>" the trash copy made,
// "!<id>" (or "!": nothing was there) the copy over the path begun. A part
// let go after "!" (refused, discarded, never sent) gets the path back as
// it was first (undoOverwrite). "Still ours" is the path's size and ETag
// as right after the copy (copy_etag); a path written since keeps its
// file, the old one is kept in the trash, and a retry trashes the newer
// file before it copies over it.
// Metered: R2's class A writes of each file saved (its PUT, the copy, a
// trash copy), once. Not there yet: waits for the next /done; at the end
// "missing", its staging deleted. A file that isn't saved gives back what
// /sign took of the day's limits for it, on that day. A link whose
// connection may no longer upload saves nothing at the cron's pass. What a
// link wrote after the last look (also to an old URL of a path signed
// again) goes when the session closes, by listing its staging folder
// (deleteLinkStaging), again with its rows (pruneMcpUploads), and after a
// day by the buckets' rule.
// The company chat gets one note per /done that saved files ("An outside
// agent (MCP) uploaded 12 files to `videos/`."). Then the session closes.

import type { Env } from "../platform/types";
import { MAX_SAVED_DOC_BYTES, newTitleError } from "../platform/doc-store";
import { MovableFiles, copyObject, isCopyOf } from "../capabilities/files/copy-object";
import { FILE_BUSY, oneAtATime } from "../capabilities/shell/queue";
import { FILE_DAILY_OPS, FilesError, MAX_KEY_BYTES, trashFileKey, type TrashedFile, type FilesEnv, blockedText, filePathError, fileQuotaBytes, forgetObjects, guessContentType, maxFileBytes, sizeLabel, storageBlocked, trashedFileName, type FilesTier } from "../capabilities/files/files";
import { fileIndex } from "../capabilities/files/file-index";
import { addTrash } from "../platform/trash";
import { chatNote } from "../platform/chat-note";
import { MCP_NOTE_LABEL } from "./mcp-note";
import { noteValue, type McpCaller, type McpDeps } from "./mcp-tools";
import { MCP_UPLOAD_BYTES_PER_DAY, MCP_VERSIONS_PER_DAY, capDay, releaseDailyAmount, reserveDailyAmount } from "../platform/caps";
import { dailyLimit, isPaidCompany, payLifts } from "../platform/paid-limits";
import { R2CopyRefused, objectUrl, presignUrl, r2CopyObject, r2S3Ready } from "../platform/r2-presign";
import { companyDo, companyRegion } from "../platform/company-region";
import { LARGE_STAGING_FOLDER } from "../platform/region-files";
import { PLATFORM_DOMAIN } from "../platform/hosts";
import { REVOKED, cleanFolder, deleteLinkStaging, hashOf, isMacFile, linkCaller, onePathAtATime, relPath, sizeText } from "./mcp-upload";
import { argsSummary, logMcpCall, redactError } from "./mcp";
import { emailOf, recordAudit, signInOf } from "../platform/audit";
import { readCapped } from "../platform/net-guard";
import { sha256Hex } from "../platform/encode";

export const SESSION_MS = 6 * 3600_000;
/** The cron's pass this long after the session's end: a PUT that started
 *  just before it may still be sending (5 GB at 10 Mbit/s: ~70 minutes) */
export const SWEEP_AFTER_MS = 2 * 3600_000;
export const MAX_SESSION_FILES = 1000;
/** One cron run's time for the sessions (it runs every 15 minutes) */
export const SWEEP_BUDGET_MS = 4 * 60_000;
/** /sign's body: a thousand lines of find + wc */
export const MAX_SIGN_BODY = 1024 * 1024;
export const LARGE_UPLOAD = /^(opup_[A-Za-z0-9_-]{43})\/(sign|done)$/;
export const DOC_REASON = "document: send with the normal upload";
/** Objects one /done or cron pass looks at (R2 heads); the rest next time */
export const PASS_HEADS = 200;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- What /sign is sent ----------

/** `find . -type f -exec wc -c {} +` as files: "<bytes> <path>" per line
 *  (GNU and BSD wc; BSD pads the number), the "total" lines left out, the
 *  path as it was (spaces too). Lines that aren't that: bad. */
export function parseFileList(text: string): { files: { path: string; size: number }[]; bad: string[] } {
  const files: { path: string; size: number }[] = [];
  const bad: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    const m = /^\s*(\d{1,16}) (.+)$/.exec(line);
    if (!m) {
      bad.push(line.slice(0, 200));
      continue;
    }
    if (m[2] === "total") continue;
    files.push({ path: m[2], size: Number(m[1]) });
  }
  return { files, bad };
}

// ---------- The worker's side ----------

interface LinkRow {
  grant_id: string;
  company_id: string;
  folder: string;
  replace: number;
  expires_at: number;
  used_at: number | null;
  session_until: number | null;
  closed_at: number | null;
}
export interface SignLine {
  path: string;
  kind: "put" | "doc" | "no";
  url?: string;
  type?: string;
  reason?: string;
}
export interface SignAnswer {
  status: number;
  error?: string;
  lines: SignLine[];
  sessionUntil?: number;
}
export interface DoneAnswer {
  status: number;
  error?: string;
  folder?: string;
  saved: { path: string; bytes: number }[];
  /** signed, not there (yet) */
  waiting: { path: string; reason?: string }[];
  missing: string[];
  refused: { path: string; reason: string }[];
  trashed: string[];
  sessionUntil?: number;
  closed?: boolean;
  /** Saved by this call */
  added?: number;
  /** Landed or not looked at yet, left for the next /done (this one's time ran out) */
  pending?: string[];
}
/** The company DO's side (company-do.ts) */
export interface LargeUploadStub {
  mcpUploadSign(caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer>;
  mcpUploadDone(x: { linkHash: string; final: boolean; discard?: string }): Promise<DoneAnswer>;
}

const textAnswer = (body: string, status = 200) => new Response(body.endsWith("\n") ? body : body + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
const wantsJson = (r: Request) => /application\/json/i.test(r.headers.get("accept") || "");
/** No tabs or line breaks in a field of the answer */
const field = (s: string) => s.replace(/[\t\r\n]+/g, " ");

/** The answer of /sign as text lines (the shell reads them without jq). */
export function signText(a: SignAnswer): string {
  if (a.error) return `error\t${field(a.error)}`;
  const out = a.lines.map((l) => (l.kind === "put" ? `put\t${l.path}\t${l.type}\t${l.url}` : `${l.kind}\t${l.path}\t${field(l.reason || "")}`));
  if (!a.lines.length) out.push("error\tNo files in the list: send what `find . -type f -exec wc -c {} +` prints.");
  return out.join("\n");
}

/** The answer of /done in a few lines. */
export function doneText(a: DoneAnswer): string {
  if (a.error) return a.error;
  const where = a.folder ? `${a.folder}/` : "the top of company files";
  const bytes = a.saved.reduce((n, s) => n + s.bytes, 0);
  const out = [`Saved ${plural(a.saved.length, "file")} (${sizeText(bytes)}) in ${where}.`];
  if (a.pending?.length) out.unshift(`${PENDING_LINE} ${plural(a.pending.length, "file")} to look at: POST /done again.`);
  if (a.waiting.length) {
    const until = a.sessionUntil ? new Date(a.sessionUntil).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "the session's end";
    const why = [...new Set(a.waiting.map((w) => w.reason).filter(Boolean))];
    out.push(`Not here yet (${a.waiting.length}): ${a.waiting.slice(0, 20).map((w) => w.path).join(", ")}${a.waiting.length > 20 ? ", ..." : ""}.${why.length ? " " + why.join(" ") : ""} Send them to their links (they work until ${until}), then POST /done again.`);
  }
  if (a.missing.length) out.push(`Never sent (${a.missing.length}): ${a.missing.slice(0, 20).join(", ")}${a.missing.length > 20 ? ", ..." : ""}. Get a new link with uploadLink for them.`);
  for (const r of a.refused.slice(0, 50)) out.push(`Not saved: ${r.path}: ${r.reason}`);
  if (a.trashed.length) out.push(`What these paths held before is in the trash: restoreFromTrash {id} puts it back (${a.trashed.slice(0, 20).join(", ")}).`);
  return out.join("\n");
}

/** POST <link>/sign and <link>/done (see the top). */
export async function handleLargeUpload(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, token: string, action: "sign" | "done", url: URL): Promise<Response> {
  const json = wantsJson(request);
  const fail = (error: string, status: number) => {
    request.body?.cancel().catch(() => {});
    return json ? Response.json({ error }, { status, headers: { "cache-control": "no-store" } }) : textAnswer(action === "sign" ? `error\t${error}` : error, status);
  };
  if (request.method !== "POST") return fail(`POST to <link>/${action}.`, 405);
  const hash = await hashOf(token);
  const link = await env.DB.prepare(`SELECT grant_id, company_id, folder, replace, expires_at, used_at, session_until, closed_at FROM mcp_upload WHERE token_hash = ?`).bind(hash).first<LinkRow>();
  if (!link) return fail("Unknown upload link.", 404);
  const now = Date.now();
  const folder = cleanFolder(link.folder);
  if (action === "sign") {
    if (!r2S3Ready(env)) return fail("Large uploads aren't available here: send the files with the normal upload (up to 25 MB).", 503);
    if (link.replace) return fail("This link replaces a folder: large files take a link without replace.", 400);
    if (folder === "apps" || folder.startsWith("apps/")) return fail("Large uploads go to company files, not an app's folder: get an uploadLink for another folder (e.g. videos/), or send app files with the normal upload.", 400);
    if (link.closed_at || (link.session_until ? link.session_until <= now : link.used_at || link.expires_at <= now)) {
      return fail(link.used_at && !link.session_until ? "This upload link was used already: get a new one with uploadLink." : "This upload link expired: get a new one with uploadLink.", 410);
    }
  } else if (!link.session_until) {
    return fail("Nothing was signed with this link: POST the file list to <link>/sign first.", 400);
  }
  // (a closed session's /done only says what came of it)
  const who = link.closed_at ? null : await linkCaller(env, link, url);
  if (!who && !link.closed_at) return fail(REVOKED, 403);
  const stub = companyDo(env as Env & { COMPANY_DO: DurableObjectNamespace }, link.company_id) as unknown as LargeUploadStub;
  const started = Date.now();
  let status: number;
  let body: string | Record<string, unknown>;
  let counts: Record<string, unknown>;
  try {
    if (action === "sign") {
      const raw = await readCapped(request, MAX_SIGN_BODY, () => new FilesError(413, `The list can be at most ${MAX_SIGN_BODY / 1024} KB: send it in parts.`));
      const list = parseFileList(new TextDecoder().decode(raw));
      if (!list.files.length) return fail(list.bad.length ? `Not a list of files: "${list.bad[0].slice(0, 80)}". Send what \`find . -type f -exec wc -c {} +\` prints.` : "No files in the list: send what `find . -type f -exec wc -c {} +` prints.", 400);
      const a = await stub.mcpUploadSign(who!.caller, { linkHash: hash, files: list.files });
      status = a.status;
      body = json ? { ...a } : signText(a);
      counts = { signed: a.lines.filter((l) => l.kind === "put").length, documents: a.lines.filter((l) => l.kind === "doc").length, refused: a.lines.filter((l) => l.kind === "no").length };
    } else {
      const a = await stub.mcpUploadDone({ linkHash: hash, final: false });
      status = a.status;
      body = json ? { ...a } : doneText(a);
      counts = { saved: a.saved.length, waiting: a.waiting.length, refused: a.refused.length };
    }
  } catch (e) {
    if (e instanceof FilesError) return fail(e.message, e.status);
    console.error("large upload failed", action, String((e as Error)?.message || e).slice(0, 200));
    return fail("Something went wrong on our side. Try again in a minute.", 500);
  }
  if (who) {
    const error = status < 400 ? null : redactError(typeof body === "string" ? body.slice(0, 300) : String(body.error ?? `HTTP ${status}`));
    ctx.waitUntil(logMcpCall(env.DB, { at: new Date(started).toISOString(), companyId: who.owned.id, grantId: who.grant.id, client: who.grant.client_name, tool: "upload", args: argsSummary({ folder, [action]: true, ...counts }), ok: status < 400, ms: Date.now() - started, error }));
    if (action === "done" && Number(counts.saved) > 0) {
      ctx.waitUntil(
        (async () =>
          recordAudit(env.DB, { companyId: who.owned.id, kind: "mcp", actorId: who.grant.user_id, label: await emailOf(env.DB, who.grant.user_id), via: who.grant.client_name, signedIn: signInOf(who.grant.client_id), action: "upload", detail: argsSummary({ folder, large: true, ...counts }), ok: true }))()
      );
    }
  }
  return typeof body === "string" ? textAnswer(body, status) : Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Cron (every 15 minutes): sessions SWEEP_AFTER_MS past their end get
 *  /done's last pass in their company's object, then are closed; the one
 *  looked at longest ago first (swept_at), so a session that doesn't close
 *  (R2 down, more than PASS_HEADS files) doesn't hold up the others. A
 *  link whose connection may no longer upload (revoked, its user no longer
 *  the owner) saves nothing: its staging is deleted. The number closed. */
export async function sweepLargeUploads(env: Env, max = 50, budgetMs = SWEEP_BUDGET_MS): Promise<number> {
  if (!env.COMPANY_DO) return 0;
  const start = Date.now();
  let closed = 0;
  // Batches of max until none are left or the run's time is up (each
  // session once a run: swept_at)
  for (;;) {
    const now = Date.now();
    const { results } = await env.DB.prepare(
      `SELECT token_hash, grant_id, company_id, scope, (SELECT COUNT(*) FROM mcp_upload_part p WHERE p.token_hash = u.token_hash AND p.state IN ('signed', 'adopting')) AS open
       FROM mcp_upload u WHERE session_until IS NOT NULL AND closed_at IS NULL AND session_until < ? AND COALESCE(swept_at, 0) < ? ORDER BY COALESCE(swept_at, 0), session_until LIMIT ?`
    )
      .bind(now - SWEEP_AFTER_MS, start, max)
      .all<{ token_hash: string; grant_id: string; company_id: string; scope: string | null; open: number }>();
    let outOfTime = false;
    for (const r of results || []) {
      if (Date.now() - start >= budgetMs && closed + (results?.indexOf(r) ?? 0) > 0) {
        outOfTime = true;
        break;
      }
      try {
        await env.DB.prepare(`UPDATE mcp_upload SET swept_at = ? WHERE token_hash = ?`).bind(Math.max(now, start), r.token_hash).run();
        // A deleted company's files go with it (files.ts cleanup), its
        // links' staging with their rows (pruneMcpUploads, every bucket)
        // (and a session with nothing left to look at: closed as it is)
        const there = Number(r.open) > 0 && (await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(r.company_id).first());
        if (!there) {
          await env.DB.prepare(`UPDATE mcp_upload SET closed_at = ? WHERE token_hash = ?`).bind(now, r.token_hash).run();
          closed++;
          continue;
        }
        // (an app's session is the app's: finishLargeUpload checks it is still there)
        const who = r.scope ? true : await linkCaller(env, r, new URL(`https://${PLATFORM_DOMAIN}/`));
        const a = await (companyDo(env as Env & { COMPANY_DO: DurableObjectNamespace }, r.company_id) as unknown as LargeUploadStub).mcpUploadDone({
          linkHash: r.token_hash,
          final: true,
          ...(who ? {} : { discard: "the connection that signed it may no longer upload: not saved" })
        });
        if (a.closed) closed++;
      } catch (e) {
        console.error("large upload sweep: session not closed", String((e as Error)?.message || e).slice(0, 200));
      }
    }
    if (outOfTime || (results?.length ?? 0) < max || Date.now() - start >= budgetMs) break;
  }
  return closed;
}

// ---------- The company DO's side ----------

interface PartRow {
  title: string;
  rel: string;
  r2_key: string;
  staging_key: string;
  declared: number;
  signed_at: number;
  valid_until: number;
  trash_id: string | null;
  copy_etag: string | null;
  cap_day: string | null;
  state: "signed" | "adopting" | "saved" | "refused" | "missing";
  claimed_at: number | null;
  size: number | null;
  reason: string | null;
}
/** An adopt that died midway (state adopting): taken again after this */
const ADOPT_STALE_MS = 10 * 60_000;
/** The work of one /done (or cron pass): within a request's time, with room */
export const DONE_BUDGET_MS = 50_000;
/** A pass with more files waits this long for a busy path, so a few of them
 *  don't take the time of the others */
export const PATH_WAIT_MS = 2000;
/** The first line of /done's answer while files wait for the next /done
 *  (the shell command asks again on it) */
export const PENDING_LINE = "Still saving:";
/** A part that never landed */
const NOT_SENT = "not sent within the session";
/** Text files of a document's size go the normal way (they may be
 *  documents), as one .tar.gz of at most this much; the rest is signed */
export const TAR_MAX_BYTES = 20 * 1024 * 1024;
export const TAR_MAX_FILES = 900;
/** Types that are never documents: signed at any size */
const BINARY_TYPE = /^(image|video|audio|font)\/|^application\/(pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|x-bzip2|wasm|msword|vnd\.)/;

function companyFiles(d: McpDeps, tier: FilesTier): MovableFiles {
  if (!d.env?.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new MovableFiles({ bucket: d.env.FILES, db: d.db, companies: d.env.COMPANY_DO, companyId: d.companyId, tier, scope: { kind: "company" }, onSize: (delta) => d.apps?.noteFilesDelta(delta) });
}
/** Where a part's link writes: the company's staging, in its region */
export const stagingKey = (companyId: string, linkHash: string) => `${LARGE_STAGING_FOLDER}/${companyId}/${linkHash.slice(0, 16)}/${crypto.randomUUID()}`;
const SIGN_BUSY = "This is still being signed for an earlier request. Try again in a moment.";

/** /sign in the company DO: each file checked (see the top), the session
 *  started or continued, the links. One list of a link at a time (the
 *  session's files are read, then changed); links don't wait for each
 *  other: the day's limits are taken in one step each (caps.ts). */
export async function signLargeUpload(d: McpDeps, caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer> {
  return (await oneAtATime(`sign ${x.linkHash}`, () => signLocked(d, caller, x))) ?? { status: 503, error: SIGN_BUSY, lines: [] };
}
async function signLocked(d: McpDeps, caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer> {
  const env = d.env;
  if (!env?.FILES || !r2S3Ready(env)) return { status: 503, error: "Large uploads aren't available here: send the files with the normal upload (up to 25 MB).", lines: [] };
  const link = await d.db.prepare(`SELECT folder, replace, expires_at, used_at, session_until, closed_at FROM mcp_upload WHERE token_hash = ? AND company_id = ?`).bind(x.linkHash, d.companyId).first<LinkRow>();
  if (!link) return { status: 404, error: "Unknown upload link.", lines: [] };
  const folder = cleanFolder(link.folder);
  if (link.replace || folder === "apps" || folder.startsWith("apps/")) return { status: 400, error: "Large uploads go to company files, without replace.", lines: [] };
  const tier: FilesTier = d.paid ? "paid" : "free";
  const max = maxFileBytes(tier);
  const lines: SignLine[] = [];
  const no = (path: string, reason: string) => lines.push({ path, kind: "no", reason });
  // This session's files so far
  const parts = new Map(
    ((await d.db.prepare(`SELECT title, declared, state, size, staging_key FROM mcp_upload_part WHERE token_hash = ?`).bind(x.linkHash).all<{ title: string; declared: number; state: string; size: number | null; staging_key: string }>()).results || []).map((p) => [p.title, p])
  );
  const want: { rel: string; title: string; key: string; size: number; again: boolean }[] = [];
  const seen = new Set<string>();
  let tarBytes = 0;
  let tarFiles = 0;
  for (const [i, f] of x.files.entries()) {
    const shown = String(f.path).replace(/^(\.\/)+/, "");
    if (i >= MAX_SESSION_FILES * 2) {
      no(shown.slice(0, 300), `the list takes at most ${MAX_SESSION_FILES * 2} files: send the rest in another list`);
      continue;
    }
    const r = relPath(f.path);
    if (r === null) continue;
    if (typeof r !== "string") {
      no(shown.slice(0, 300), r.reason);
      continue;
    }
    if (r === ".git" || r.startsWith(".git/") || r.includes("/.git/")) continue;
    if (isMacFile(r)) {
      no(shown, "macOS metadata, skipped");
      continue;
    }
    const title = (folder ? `${folder}/${r}` : r).normalize("NFC");
    // (a document's rules; a file's too for what is signed, below)
    const bad = newTitleError(title);
    if (bad) {
      no(shown, bad.replace(/\.$/, ""));
      continue;
    }
    if (title === "apps" || title.startsWith("apps/")) {
      no(shown, "app folders take the normal upload (uploadLink with folder apps/<app>/), not this one");
      continue;
    }
    if (seen.has(title)) {
      no(shown, "twice in the list");
      continue;
    }
    seen.add(title);
    if (!Number.isSafeInteger(f.size) || f.size < 0) {
      no(shown, "no size");
      continue;
    }
    const had = parts.get(title);
    if (had?.state === "adopting") {
      no(shown, "being saved right now: /sign it again in a minute if it needs a new link");
      continue;
    }
    if (had?.state === "saved" && Number(had.size) === f.size) {
      no(shown, "already saved in this session");
      continue;
    }
    // Text of a document's size: the normal upload (it may be a document),
    // as long as that one .tar.gz stays small; anything else is signed
    if (f.size <= MAX_SAVED_DOC_BYTES && !BINARY_TYPE.test(guessContentType(title)) && tarBytes + f.size <= TAR_MAX_BYTES && tarFiles < TAR_MAX_FILES) {
      tarBytes += f.size;
      tarFiles++;
      lines.push({ path: shown, kind: "doc", reason: DOC_REASON });
      continue;
    }
    const fileBad = filePathError(title);
    if (fileBad) {
      no(shown, fileBad.replace(/\.$/, ""));
      continue;
    }
    const key = `${d.companyId}/files/${title}`;
    if (new TextEncoder().encode(key).byteLength > MAX_KEY_BYTES) {
      no(shown, "the path is too long (letters outside A-Z count more)");
      continue;
    }
    if (f.size > max) {
      no(shown, `${sizeLabel(f.size)}: a file can be at most ${sizeLabel(max)}${tier === "free" ? ` for a company without a card (with one: ${sizeLabel(maxFileBytes("paid"))})` : " (R2's largest single upload)"}`);
      continue;
    }
    if (!had && parts.size + want.length >= MAX_SESSION_FILES) {
      no(shown, `a session takes at most ${MAX_SESSION_FILES} files: get a new link with uploadLink for the rest`);
      continue;
    }
    // (signed before and not here yet: its limits were taken then)
    want.push({ rel: shown, title, key, size: f.size, again: had?.state === "signed" && Number(had.declared) >= f.size });
  }
  const refuseAll = (reason: string) => {
    for (const w of want) no(w.rel, reason);
    want.length = 0;
  };
  const answer = (sessionUntil?: number): SignAnswer => ({ status: 200, lines, ...(sessionUntil ? { sessionUntil } : {}) });
  if (!want.length) return answer();

  // The limits, on the declared sizes
  const blocked = await storageBlocked(d.db, d.companyId);
  if (blocked) {
    refuseAll(blockedText(blocked));
    return answer();
  }
  const quota = fileQuotaBytes(tier);
  if (quota !== null) {
    let used = await fileIndex({ DB: d.db, COMPANY_DO: env.COMPANY_DO }, d.companyId).total();
    for (const [t, p] of parts) if (p.state === "signed" && !want.some((w) => w.title === t)) used += Number(p.declared);
    for (const w of [...want]) {
      if (used + w.size <= quota) {
        used += w.size;
        continue;
      }
      no(w.rel, `the files of this company would be over ${sizeLabel(quota)} (without a card; deleted files count until they leave the trash)`);
      want.splice(want.indexOf(w), 1);
    }
    if (!want.length) return answer();
  }
  const paid = await isPaidCompany(d.db, d.companyId);
  const day = capDay();
  const fresh = want.filter((w) => !w.again);
  const total = fresh.reduce((n, w) => n + w.size, 0);
  if (!(await reserveDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, dailyLimit(MCP_UPLOAD_BYTES_PER_DAY, paid || d.paid), day))) {
    refuseAll(`this company's uploads would pass ${MCP_UPLOAD_BYTES_PER_DAY / 1024 / 1024} MB today (UTC).${payLifts(caller.origin, caller.chatgpt)}`.trim());
    return answer();
  }
  const writes = FILE_DAILY_OPS[tier].write;
  if (!paid && !(await reserveDailyAmount(d.db, `files_write:${d.companyId}`, fresh.length, writes, day))) {
    await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, day);
    refuseAll(`the daily limit of ${writes} file writes would be passed. Try again tomorrow.${payLifts(caller.origin, caller.chatgpt)}`);
    return answer();
  }
  /** What a file that isn't signed after all took of the day's limits, back */
  const giveBack = async (w: (typeof want)[number]) => {
    if (w.again) return;
    await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, w.size, day);
    if (!paid) await releaseDailyAmount(d.db, `files_write:${d.companyId}`, 1, day);
  };

  // The links first (nothing changes yet): to staging keys, until the
  // session's end (a fresh link's: from now)
  const now = Date.now();
  const until0 = link.session_until ?? now + SESSION_MS;
  const region = await companyRegion(env, d.companyId);
  const signed: { w: (typeof want)[number]; staging: string; type: string; url: string }[] = [];
  for (const w of want) {
    try {
      const staging = stagingKey(d.companyId, x.linkHash);
      const type = guessContentType(w.title);
      const seconds = Math.floor((until0 - now) / 1000);
      if (seconds < 60) throw new FilesError(410, "the session is over: get a new link with uploadLink");
      const url = await presignUrl({ method: "PUT", url: objectUrl(env, region, staging), accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expires: seconds, headers: { "content-type": type, "content-length": String(w.size) } });
      signed.push({ w, staging, type, url });
    } catch (e) {
      await giveBack(w);
      no(w.rel, (e instanceof FilesError ? e.message : `it couldn't be signed (${String((e as Error)?.message || e).slice(0, 120)})`).replace(/\.$/, ""));
    }
  }
  if (!signed.length) return answer();
  // The session: started by the first /sign that signs a file
  let until = link.session_until;
  if (!until) {
    await d.db.prepare(`UPDATE mcp_upload SET session_until = ?1, expires_at = ?1 WHERE token_hash = ?2 AND session_until IS NULL AND used_at IS NULL AND expires_at > ?3`).bind(until0, x.linkHash, now).run();
    until = (await d.db.prepare(`SELECT session_until FROM mcp_upload WHERE token_hash = ?`).bind(x.linkHash).first<{ session_until: number | null }>())?.session_until ?? null;
  }
  if (!until || until <= now) {
    for (const s of signed) await giveBack(s.w);
    return { status: 410, error: "This upload link was used or expired: get a new one with uploadLink.", lines: [] };
  }
  for (const s of signed) {
    const before = parts.get(s.w.title);
    await d.db
      .prepare(
        `INSERT INTO mcp_upload_part (token_hash, title, rel, r2_key, staging_key, declared, signed_at, valid_until, cap_day, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'signed')
         ON CONFLICT(token_hash, title) DO UPDATE SET rel = ?3, staging_key = ?5, declared = ?6, signed_at = ?7, valid_until = ?8, cap_day = CASE WHEN ?10 THEN COALESCE(cap_day, ?9) ELSE ?9 END, state = 'signed', trash_id = NULL, copy_etag = NULL, claimed_at = NULL, size = NULL, reason = NULL`
      )
      .bind(x.linkHash, s.w.title, s.w.rel, s.w.key, s.staging, s.w.size, now, Math.min(until, until0), day, s.w.again ? 1 : 0)
      .run();
    // (its earlier link's staging, if that one was sent: not this file any more)
    if (before?.staging_key) await env.FILES.delete(before.staging_key).catch(() => {});
    lines.push({ path: s.w.rel, kind: "put", type: s.type, url: s.url });
  }
  return answer(until);
}

/** /done in the company DO (and the cron's pass: final; discard: the
 *  connection, the company or the app is gone, so what waits in staging is
 *  deleted, never saved; only: one file, an app's confirm). At most
 *  DONE_BUDGET_MS of work: the rest is "pending", for the next /done. See
 *  the top. */
export async function finishLargeUpload(d: McpDeps, x: { linkHash: string; final: boolean; discard?: string; only?: string; budgetMs?: number }): Promise<DoneAnswer> {
  const started = Date.now();
  const empty: DoneAnswer = { status: 200, saved: [], waiting: [], missing: [], refused: [], trashed: [] };
  const link = await d.db
    .prepare(`SELECT grant_id, folder, session_until, closed_at, scope FROM mcp_upload WHERE token_hash = ? AND company_id = ?`)
    .bind(x.linkHash, d.companyId)
    .first<{ grant_id: string; folder: string; session_until: number | null; closed_at: number | null; scope: string | null }>();
  if (!link) return { ...empty, status: 404, error: "Unknown upload link." };
  const folder = cleanFolder(link.folder);
  // An app's session (env.FILES.uploadUrl, below): its own folder, no trash, no chat note
  const app = appScopeOf(link.scope);
  const read = async () =>
    ((await d.db.prepare(`SELECT * FROM mcp_upload_part WHERE token_hash = ? ORDER BY title`).bind(x.linkHash).all<PartRow>()).results || []).filter((p) => x.only === undefined || p.title === x.only) as PartRow[];
  const pending = new Set<string>();
  const summary = (parts: PartRow[], more: Partial<DoneAnswer> = {}): DoneAnswer => ({
    ...empty,
    folder,
    saved: parts.filter((p) => p.state === "saved").map((p) => ({ path: p.rel, bytes: Number(p.size) })),
    waiting: parts.filter((p) => (p.state === "signed" || p.state === "adopting") && !pending.has(p.title)).map((p) => ({ path: p.rel, ...(p.reason ? { reason: p.reason } : {}) })),
    // (never sent; a part not saved for another reason says it)
    missing: parts.filter((p) => p.state === "missing" && (!p.reason || p.reason === NOT_SENT)).map((p) => p.rel),
    refused: parts.filter((p) => p.state === "refused" || (p.state === "missing" && p.reason && p.reason !== NOT_SENT)).map((p) => ({ path: p.rel, reason: String(p.reason) })),
    trashed: parts.filter((p) => p.trash_id && !p.trash_id.startsWith("~") && !p.trash_id.startsWith("!")).map((p) => String(p.trash_id)),
    ...(pending.size ? { pending: parts.filter((p) => pending.has(p.title)).map((p) => p.rel) } : {}),
    ...(link.session_until ? { sessionUntil: link.session_until } : {}),
    ...(link.closed_at ? { closed: true } : {}),
    ...more
  });
  if (link.closed_at) return summary(await read());
  const env = d.env;
  if (!env?.FILES) return { ...empty, status: 503, error: "Files aren't available right now: POST /done again in a minute." };
  const bucket = env.FILES;
  const tier: FilesTier = d.paid ? "paid" : "free";
  const files = app ? appScopedFiles(d, tier, app) : companyFiles(d, tier);
  const index = fileIndex({ DB: d.db, COMPANY_DO: env.COMPANY_DO }, d.companyId);
  const region = await companyRegion(env, d.companyId);
  const r2copy = (from: string, to: string) => r2CopyObject(env, region, from, to);
  const parts = await read();
  let added = 0;
  let addedTrash = 0;
  /** R2's class A operations of what this pass saved: the PUT, its copy, a trash copy */
  let writes = 0;
  let retry = false;
  const now = Date.now();
  /** A part's state from what it was (of two passes at once, one does it) */
  const move = async (p: PartRow, from: PartRow["state"], to: PartRow["state"], o: { size?: number; reason?: string | null } = {}) =>
    Number(
      (
        await d.db
          .prepare(`UPDATE mcp_upload_part SET state = ?1, size = ?2, reason = ?3, claimed_at = ?4 WHERE token_hash = ?5 AND title = ?6 AND state = ?7`)
          .bind(to, o.size ?? null, o.reason ?? null, to === "adopting" ? now : null, x.linkHash, p.title, from)
          .run()
      ).meta?.changes ?? 1
    ) > 0;
  /** Taken by this pass: compare-and-swap on the state and, for one a dead
   *  pass left, its claimed_at as read */
  const claim = async (p: PartRow) =>
    Number(
      (
        await d.db
          .prepare(`UPDATE mcp_upload_part SET state = 'adopting', claimed_at = ?1 WHERE token_hash = ?2 AND title = ?3 AND state = ?4 AND COALESCE(claimed_at, 0) = ?5`)
          .bind(now, x.linkHash, p.title, p.state, Number(p.claimed_at) || 0)
          .run()
      ).meta?.changes ?? 1
    ) > 0;
  const setTrash = (p: PartRow, v: string | null) => d.db.prepare(`UPDATE mcp_upload_part SET trash_id = ? WHERE token_hash = ? AND title = ?`).bind(v, x.linkHash, p.title).run();
  /** What /sign took of the day's limits for it, given back on that day
   *  (an app's link took a file write only) */
  const giveBack = async (p: PartRow) => {
    const day = p.cap_day || capDay(Number(p.signed_at));
    if (!app) await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, Number(p.declared), day);
    if (!(await isPaidCompany(d.db, d.companyId))) await releaseDailyAmount(d.db, `files_write:${d.companyId}`, 1, day);
  };
  /** Not saved: its staging deleted (never the path's own file), its limits back */
  const refuse = async (p: PartRow, state: "refused" | "missing", reason: string) => {
    await bucket.delete(p.staging_key).catch(() => {});
    if (await move(p, "adopting", state, { reason })) await giveBack(p);
  };
  /** A part an earlier pass copied over its path ("!<id>": what the path
   *  held is at that trash key; "!": nothing was there) and then lost:
   *  the path as it was, before the part is let go. If the path changed
   *  since (not this link's size), it stays, and the old file is kept in
   *  the trash so nothing is lost */
  const undoOverwrite = async (p: PartRow) => {
    const m = p.trash_id;
    if (m?.startsWith("~")) {
      // (a copy of the path's file a dead pass left; the path never changed)
      await bucket.delete(trashFileKey(d.companyId, m.slice(1))).catch(() => {});
      await setTrash(p, null);
      p.trash_id = null;
      return;
    }
    if (!m?.startsWith("!")) return;
    const id = m.slice(1);
    const at = await bucket.head(p.r2_key);
    const ours = await stillOurs(p, at);
    if (id) {
      const key = trashFileKey(d.companyId, id);
      const t = await bucket.head(key);
      if (t && (ours || !at)) {
        await copyKey(key, p.r2_key);
        await bucket.delete(key);
      } else if (t) await keepAsTrash(p, id, t);
    } else if (ours) await bucket.delete(p.r2_key);
    await setTrash(p, null);
    p.trash_id = null;
  };
  /** The path still holds this part's copy over it: its size and ETag as
   *  right after the copy (copy_etag; a pass that died before it was kept:
   *  the staging's, which R2's copy keeps). No ETag to compare: not ours */
  const stillOurs = async (p: PartRow, at: R2Object | null) => {
    if (!at || at.size !== Number(p.declared) || !at.etag) return false;
    if (p.copy_etag) return at.etag === p.copy_etag;
    const st = await bucket.head(p.staging_key);
    return !!st?.etag && st.etag === at.etag;
  };
  /** A copy of what the path held, made by an earlier pass, kept as a real
   *  trash entry (the path holds something else now). An app's files have
   *  no trash: the app's newer file stays, the copy goes */
  const keepAsTrash = async (p: PartRow, id: string, t: R2Object) => {
    const key = trashFileKey(d.companyId, id);
    if (app) return void (await bucket.delete(key));
    const kept: TrashedFile = { id, scope: { kind: "company" }, path: p.title, key, size: t.size, contentType: t.httpMetadata?.contentType || guessContentType(p.title) };
    await files.keepTrashCopy(kept);
    addTrash(d.sql, { id, kind: "file", name: trashedFileName(kept), data: { scope: kept.scope, path: kept.path, key, size: kept.size, contentType: kept.contentType }, by: "mcp" });
    addedTrash++;
  };
  /** refuse, after the path is as it was (undoOverwrite) */
  const letGo = async (p: PartRow, state: "refused" | "missing", reason: string) => {
    await undoOverwrite(p);
    await refuse(p, state, reason);
  };
  const copyKey = async (from: string, to: string) => {
    const c = await copyObject(bucket, from, to);
    if (!c || typeof c === "string") throw new Error("copy: nothing at " + from.slice(0, 40));
  };
  // An adopt that died midway is taken again
  const todo = parts.filter((p) => p.state === "signed" || (p.state === "adopting" && Number(p.claimed_at) < now - ADOPT_STALE_MS));
  // A path signed again later, by another link (an app's next hour, the
  // founder's next upload), and that one saved or being saved: it is the
  // path's, this one goes. A newer link not used (yet): this one is saved
  // (and the newer one, if it lands, replaces it). Asked with the path's
  // lock held, so another link's pass for it is over
  const newerSaved = async (p: PartRow) =>
    !!(await d.db
      .prepare(
        `SELECT 1 AS x FROM mcp_upload_part n JOIN mcp_upload u ON u.token_hash = n.token_hash WHERE n.r2_key = ?1 AND n.signed_at > ?2 AND n.token_hash != ?3 AND n.state IN ('saved', 'adopting') AND u.company_id = ?4 LIMIT 1`
      )
      .bind(p.r2_key, Number(p.signed_at), x.linkHash, d.companyId)
      .first());
  // An app that was deleted or moved to another company keeps nothing here
  const discard = x.discard || (app && d.apps && !d.apps.hasApp(app.app) ? "the app is no longer in this company: not saved" : "");
  /** One part: claimed, the path's file to the trash, the new one copied
   *  over it, counted, saved (see the top). Holds the path's lock */
  const adoptPart = async (p: PartRow): Promise<void> => {
    if (!(await claim(p))) return;
    /** The path's file as copied to the trash (not counted yet); madeHere:
     *  by this pass, so it may go if the path never changed. An app's
     *  files have no trash: the copy only keeps the path's file until the
     *  new one is counted, then goes */
    let copied: TrashedFile | null = null;
    /** earlier: a pass before began the copy over the path; marked: this
     *  one did (or may have): the mark stays for the next pass */
    let earlier = false;
    let marked = false;
    try {
      if (discard || (await newerSaved(p))) {
        await letGo(p, "missing", discard || "a newer upload link was made for this path: not saved");
        return;
      }
      const o = await bucket.head(p.staging_key);
      if (!o) {
        if (x.final) await letGo(p, "missing", NOT_SENT);
        else await move(p, "adopting", "signed", { reason: p.reason });
        return;
      }
      // (R2 keeps a signed length exact: this can't be the link's PUT)
      if (o.size !== Number(p.declared)) {
        await letGo(p, "refused", `${sizeText(o.size)} arrived, not the ${sizeText(Number(p.declared))} signed for`);
        return;
      }
      // Room for it (put's limits): checked before anything moves
      const blocked = await storageBlocked(d.db, d.companyId);
      if (blocked) {
        // A company with a card: kept until the session's end, so a top-up
        // and another /done can still save it
        if (tier === "paid" && !x.final) await move(p, "adopting", "signed", { reason: blockedText(blocked) });
        else await letGo(p, "refused", blockedText(blocked) + ": deleted");
        return;
      }
      const quota = fileQuotaBytes(tier);
      // (what the path holds stays counted, in the trash; an app's is replaced)
      const held = quota !== null && app ? Number((await index.rows([p.r2_key]))[0]?.size || 0) : 0;
      if (quota !== null && (await index.total()) + o.size - held > quota) {
        await letGo(p, "refused", `the files of this company would be over ${sizeLabel(quota)}: deleted`);
        return;
      }
      // 1. What the path holds: a copy in the trash, the path untouched.
      //    "~<id>" while it isn't counted (a pass that died: that copy is
      //    the path's file as it was, taken again). "!<id>" / "!": an
      //    earlier pass began the copy over the path (step 2): its copy
      //    of the path's file is kept, the copy over the path done again
      //    If the path no longer holds that pass's copy (written since),
      //    its copy of the old file becomes a real trash entry and this
      //    pass starts afresh: the newer file goes to the trash first
      let trash = p.trash_id;
      if (trash?.startsWith("!")) {
        const id = trash.slice(1);
        const t = id ? await bucket.head(trashFileKey(d.companyId, id)) : null;
        if (await stillOurs(p, await bucket.head(p.r2_key))) {
          earlier = true;
          if (t) copied = { id, scope: { kind: "company" }, path: p.title, key: trashFileKey(d.companyId, id), size: t.size, contentType: t.httpMetadata?.contentType || guessContentType(p.title) };
        } else {
          if (t) await keepAsTrash(p, id, t);
          await setTrash(p, null);
          p.trash_id = trash = null;
        }
      }
      if (trash?.startsWith("!")) {
        // (taken again above)
      } else if (trash === null || trash === "") {
        const there = await bucket.head(p.r2_key);
        if (there) {
          if (!app && !(await reserveDailyAmount(d.db, `mcp_versions:${link.grant_id}`, 1, MCP_VERSIONS_PER_DAY))) {
            await refuse(p, "refused", `a file is already there; it would go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} earlier versions a day`);
            return;
          }
          const id = crypto.randomUUID();
          await setTrash(p, "~" + id);
          copied = await files.copyToTrash(p.title, id);
        }
      } else if (trash.startsWith("~")) {
        const id = trash.slice(1);
        const t = await bucket.head(trashFileKey(d.companyId, id));
        const at = await bucket.head(p.r2_key);
        // (still the path's file)
        if (t && at && isCopyOf(t, at)) copied = { id, scope: { kind: "company" }, path: p.title, key: trashFileKey(d.companyId, id), size: t.size, contentType: t.httpMetadata?.contentType || guessContentType(p.title) };
        else {
          // (it died before its copy, or the path was written since: from the start)
          if (t) await bucket.delete(trashFileKey(d.companyId, id));
          copied = await files.copyToTrash(p.title, id);
        }
      }
      // 2. R2 copies staging over the path (never empty: the old file until
      //    the new one). Marked first: a copy whose answer got lost may
      //    still have been made
      await d.db.prepare(`UPDATE mcp_upload_part SET trash_id = ?, copy_etag = NULL WHERE token_hash = ? AND title = ?`).bind("!" + (copied ? copied.id : ""), x.linkHash, p.title).run();
      marked = true;
      try {
        await r2copy(p.staging_key, p.r2_key);
      } catch (e) {
        // (R2 said no and the path is as it was: the mark goes again in the
        // catch. A timeout or a lost answer: R2 may still finish the copy,
        // so the mark and the trash copy of the old file stay for the next
        // pass, which keeps the old file in the trash either way)
        const at = e instanceof R2CopyRefused ? await bucket.head(p.r2_key).catch(() => undefined) : undefined;
        if (at !== undefined && !(at && at.size === o.size && (!at.etag || !o.etag || at.etag === o.etag))) marked = false;
        throw e;
      }
      const now2 = await bucket.head(p.r2_key);
      if (!now2 || now2.size !== o.size) throw new Error("the copy isn't at the path");
      // (what the path holds now is ours: so a later pass can tell)
      if (now2.etag) await d.db.prepare(`UPDATE mcp_upload_part SET copy_etag = ? WHERE token_hash = ? AND title = ?`).bind(now2.etag, x.linkHash, p.title).run();
      p.copy_etag = now2.etag || null;
      // 3. Counted: the new file, then the trash copy (put's limits on the new one)
      try {
        await files.adopt(p.title, o.size);
      } catch (e) {
        if (!(e instanceof FilesError) || e.status === 503) throw e;
        // (room went meanwhile: the path as it was, the trash copy gone)
        if (copied) {
          await copyKey(copied.key, p.r2_key);
          await bucket.delete(copied.key);
        } else await bucket.delete(p.r2_key);
        await setTrash(p, null);
        await refuse(p, "refused", `${e.message.replace(/\.$/, "")}: deleted`);
        return;
      }
      if (copied && app) {
        // (an app's: no trash, the copy goes)
        await bucket.delete(copied.key).catch(() => {});
        await setTrash(p, "");
        copied = null;
        writes++;
      } else if (copied) {
        await files.keepTrashCopy(copied);
        addTrash(d.sql, { id: copied.id, kind: "file", name: trashedFileName(copied), data: { scope: copied.scope, path: copied.path, key: copied.key, size: copied.size, contentType: copied.contentType }, by: "mcp" });
        await setTrash(p, copied.id);
      } else await setTrash(p, "");
      // 4. Saved, then its staging goes
      if (await move(p, "adopting", "saved", { size: o.size })) {
        added++;
        writes += 2 + (copied ? 1 : 0);
        if (copied) addedTrash++;
      }
      await bucket.delete(p.staging_key).catch(() => {});
    } catch (e) {
      // R2 or the index didn't answer: as it was, the next /done (or pass)
      // tries again (a trash copy made before the path changed goes)
      retry = true;
      if (!earlier && !marked) {
        // (the path never changed: its trash copy and any mark go, so the
        // next pass looks at the path afresh)
        if (copied) await bucket.delete(copied.key).catch(() => {});
        await setTrash(p, null).catch(() => {});
      }
      await move(p, "adopting", "signed", { reason: p.reason }).catch(() => {});
      console.error("large upload: not adopted", String((e as Error)?.message || e).slice(0, 200));
    }
  };
  for (const [i, p] of todo.entries()) {
    // The time this /done may take (a copy of 5 GB takes a while): the rest next time
    if (i >= PASS_HEADS || (i > 0 && Date.now() - started >= (x.budgetMs ?? DONE_BUDGET_MS))) {
      for (const q of todo.slice(i)) pending.add(q.title);
      retry = true;
      break;
    }
    // One pass at a path at a time (another link's /done, the normal
    // upload): two links for one path that each found it empty would both
    // copy over it, and the first file would be gone without a trash entry
    const outOfTime = await onePathAtATime(d.companyId, p.title, async () => {
      if (i > 0 && Date.now() - started >= (x.budgetMs ?? DONE_BUDGET_MS)) return true;
      await adoptPart(p);
      return false;
    }, x.only === undefined ? PATH_WAIT_MS : undefined);
    if (outOfTime === null) {
      if (x.only !== undefined) throw new FilesError(409, FILE_BUSY);
      // (busy with another pass: this one next time, the others now)
      pending.add(p.title);
      retry = true;
      continue;
    }
    if (outOfTime) {
      for (const q of todo.slice(i)) pending.add(q.title);
      retry = true;
      break;
    }
  }
  if (addedTrash) d.onDataChange?.("trash");
  // R2's class A writes of what was saved, as an app's env.FILES.put is
  // metered (app-files.ts): its PUT never passed the Worker
  if (writes) {
    try {
      await d.apps?.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: app?.app ?? "", env: app?.env ?? "production", m: { r2_class_a: writes } }] } as any);
    } catch (e) {
      console.error("large upload: writes not metered", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  if (added && app) d.onDataChange?.("files");
  else if (added) {
    const where = folder ? noteValue(folder + "/") : "company files";
    if (chatNote(d.sql, `${MCP_NOTE_LABEL} uploaded ${plural(added, "file")} to ${where}${addedTrash ? ` and moved ${plural(addedTrash, "earlier version")} to the trash` : ""}.`, "mcp")) d.onDataChange?.("chat");
    d.onDataChange?.("files");
  }
  let closed = false;
  if (x.final && !retry && x.only === undefined) {
    await d.db.prepare(`UPDATE mcp_upload SET closed_at = ? WHERE token_hash = ?`).bind(Date.now(), x.linkHash).run();
    closed = true;
    // (its URLs have all expired: what a late or re-signed PUT left goes)
    await deleteLinkStaging(bucket, d.companyId, x.linkHash).catch((e) => console.error("large upload: staging not cleared", String((e as Error)?.message || e).slice(0, 200)));
  }
  return summary(await read(), { added, ...(closed ? { closed: true } : {}) });
}

// ---------- Apps' visitors: env.FILES.uploadUrl and confirm ----------
//
// An app's env.FILES.uploadUrl(path, {size, contentType}) (app-files.ts)
// signs one PUT, as /sign does, to a staging key of the company's; its
// Content-Type and Content-Length signed, valid APP_URL_SECONDS. The limits
// of a put of that size (files.ts: the path rules, maxFileBytes by tier,
// the budget's stop, without a card the daily writes and FILE_FREE_BYTES,
// counted with the links still valid and not saved yet, each path once;
// a replace counts only what it adds), checked
// before anything is written; at most APP_URLS_PER_HOUR links an hour per
// app environment. Each link is a part of the app's session of the hour
// (mcp_upload with scope "app:<app>:<env>", migration 0194; its token is
// no one's, so no /sign or /done reaches it), so env.FILES.confirm(path) is
// /done for that one file (adopted into <companyId>/apps/<app>/<env>/<path>,
// replacing what it held, as a put does: an app's files have no trash; the
// path's file is copied aside until the new one is counted, then goes), and
// the cron's pass saves what was never confirmed. A path signed again later
// (the next hour's session) is that link's once it is saved or being saved:
// the older one goes; until then the older one's file is saved (and the
// newer, if it lands, replaces it). A PUT to a link after its confirm
// changes nothing (the part is saved; what it wrote goes with the link's
// rows, pruneMcpUploads). An app deleted or
// moved to another company meanwhile keeps nothing here (finishLargeUpload).

/** How long an app's signed link works */
export const APP_URL_SECONDS = 3600;
/** Links an app (one environment) may hand out in an hour */
export const APP_URLS_PER_HOUR = MAX_SESSION_FILES;
const HOUR = 3600_000;
interface AppScope {
  app: string;
  env: FilesEnv;
}
function appScopeOf(scope: string | null): AppScope | null {
  const m = /^app:([^:]+):(preview|production)$/.exec(scope || "");
  return m ? { app: m[1], env: m[2] as FilesEnv } : null;
}
function appScopedFiles(d: McpDeps, tier: FilesTier, a: AppScope): MovableFiles {
  if (!d.env?.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new MovableFiles({ bucket: d.env.FILES, db: d.db, companies: d.env.COMPANY_DO, companyId: d.companyId, tier, scope: { kind: "app", app: a.app, env: a.env }, onSize: (delta) => d.apps?.noteFilesDelta(delta) });
}
const APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export interface AppUploadUrl {
  url: string;
  method: "PUT";
  /** Send exactly these with the PUT (they are signed) */
  headers: { "Content-Type": string };
  path: string;
  size: number;
  expiresAt: string;
}

/** env.FILES.uploadUrl in the company DO. Throws FilesError when refused.
 *  One link at a time per path (the newer one replaces the older one's
 *  staging file); many visitors' at once don't wait for each other. */
export async function signAppUpload(d: McpDeps, x: { app: string; env: string; path: string; size: number; contentType?: string }): Promise<AppUploadUrl> {
  const url = await oneAtATime(`sign ${d.companyId}/${x.app}/${x.env}/${String(x.path).normalize("NFC")}`, () => signAppLocked(d, x));
  if (!url) throw new FilesError(503, SIGN_BUSY);
  return url;
}
async function signAppLocked(d: McpDeps, x: { app: string; env: string; path: string; size: number; contentType?: string }): Promise<AppUploadUrl> {
  const env = d.env;
  if (!env?.FILES || !r2S3Ready(env)) throw new FilesError(503, "Upload links aren't available here: send the file to your own route and env.FILES.put it.");
  if (!APP_NAME.test(String(x.app)) || (x.env !== "preview" && x.env !== "production")) throw new FilesError(400, "Files aren't available for this app.");
  const a: AppScope = { app: x.app, env: x.env };
  const tier: FilesTier = d.paid ? "paid" : "free";
  const files = appScopedFiles(d, tier, a);
  if (!Number.isSafeInteger(x.size) || x.size < 0) throw new FilesError(400, "uploadUrl needs the file's size in bytes: { size: file.size }.");
  const signed = files.signable(x.path, x.size, x.contentType);
  const blocked = await storageBlocked(d.db, d.companyId);
  if (blocked) throw new FilesError(507, blockedText(blocked));
  const scope = `app:${a.app}:${a.env}`;
  const now = Date.now();
  // The app's session of this hour (made by its first link that passes the
  // checks); open 2 hours, so a link signed at its end still works
  const hour = Math.floor(now / HOUR) * HOUR;
  const hash = await sha256Hex(`app-upload:${d.companyId}:${scope}:${hour}`);
  const quota = fileQuotaBytes(tier);
  // The two limits that other links count for: looked at first, for the
  // answer, and again in the INSERT that adds this link (?1 the session, ?2
  // the hour's limit, ?3 the quota, ?4 the company, ?5 the path's key, ?6
  // now, ?7 the bytes with this file), so many at once can't pass them together
  const LINKS = `(SELECT COUNT(*) FROM mcp_upload_part WHERE token_hash = ?1)`;
  // (what the company's open app links may still add, each path once: its
  // latest link; one not used while it could be: nothing)
  const OPEN = `(SELECT COALESCE(SUM(declared), 0) FROM (SELECT p.r2_key, p.declared, ROW_NUMBER() OVER (PARTITION BY p.r2_key ORDER BY p.signed_at DESC) AS k FROM mcp_upload_part p JOIN mcp_upload u ON u.token_hash = p.token_hash
           WHERE u.company_id = ?4 AND u.scope IS NOT NULL AND u.closed_at IS NULL AND (p.state = 'adopting' OR (p.state = 'signed' AND p.valid_until > ?6)) AND p.r2_key != ?5) WHERE k = 1)`;
  const limits = async () => {
    let bytes = 0;
    if (quota !== null) {
      // (a file the path holds is replaced: only the difference counts)
      const index = fileIndex({ DB: d.db, COMPANY_DO: env.COMPANY_DO }, d.companyId);
      const held = Number((await index.rows([signed.key]))[0]?.size || 0);
      bytes = (await index.total()) - held + x.size;
    }
    const binds = [hash, APP_URLS_PER_HOUR, quota, d.companyId, signed.key, now, bytes];
    const r = await d.db.prepare(`SELECT ${LINKS} >= ?2 AS links, ?3 IS NOT NULL AND ?7 + ${OPEN} > ?3 AS bytes`).bind(...binds).first<{ links: number; bytes: number }>();
    if (r?.links) throw new FilesError(429, `An app can hand out at most ${APP_URLS_PER_HOUR} upload links an hour: try again later.`);
    if (r?.bytes) throw new FilesError(507, `The files of this company would be over ${sizeLabel(quota!)}: delete files first.`, "storage");
    return binds;
  };
  const binds = await limits();
  // Today's write, last (a refused link takes none)
  await files.op("write");
  await d.db
    .prepare(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, replace, created_at, expires_at, session_until, scope) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?6, ?7) ON CONFLICT(token_hash) DO NOTHING`)
    .bind(hash, `app:${a.app}`, d.companyId, `apps/${a.app}/${a.env}`, new Date(now).toISOString(), hour + 2 * HOUR, scope)
    .run();
  const region = await companyRegion(env, d.companyId);
  const expires = Math.min(APP_URL_SECONDS, Math.floor((hour + 2 * HOUR - now) / 1000));
  const staging = stagingKey(d.companyId, hash);
  const url = await presignUrl({ method: "PUT", url: objectUrl(env, region, staging), accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expires, headers: { "content-type": signed.contentType, "content-length": String(x.size) } });
  const before = await d.db.prepare(`SELECT staging_key, state FROM mcp_upload_part WHERE token_hash = ? AND title = ?`).bind(hash, signed.path).first<{ staging_key: string; state: string }>();
  const added = await d.db
    .prepare(
      `INSERT INTO mcp_upload_part (token_hash, title, rel, r2_key, staging_key, declared, signed_at, valid_until, state) SELECT ?1, ?8, ?8, ?5, ?9, ?10, ?6, ?11, 'signed' WHERE ${LINKS} < ?2 AND (?3 IS NULL OR ?7 + ${OPEN} <= ?3)
       ON CONFLICT(token_hash, title) DO UPDATE SET staging_key = ?9, declared = ?10, signed_at = ?6, valid_until = ?11, state = 'signed', trash_id = NULL, copy_etag = NULL, claimed_at = NULL, size = NULL, reason = NULL
       RETURNING 1 AS x`
    )
    .bind(...binds, signed.path, staging, x.size, now + expires * 1000)
    .first();
  // (others took the last room since the look: which one it was)
  if (!added) {
    await limits();
    throw new FilesError(503, SIGN_BUSY);
  }
  // (the path's earlier link of this hour: not this file any more)
  if (before?.staging_key && before.state !== "saved") await env.FILES.delete(before.staging_key).catch(() => {});
  return { url, method: "PUT", headers: { "Content-Type": signed.contentType }, path: signed.path, size: x.size, expiresAt: new Date(now + expires * 1000).toISOString() };
}

/** env.FILES.confirm in the company DO: /done for the path's latest link.
 *  The file as saved; throws FilesError when it isn't there or may not stay. */
export async function confirmAppUpload(d: McpDeps, x: { app: string; env: string; path: string }): Promise<{ path: string; size: number }> {
  if (!APP_NAME.test(String(x.app)) || (x.env !== "preview" && x.env !== "production")) throw new FilesError(400, "Files aren't available for this app.");
  const path = typeof x.path === "string" ? x.path.normalize("NFC").replace(/^\/+/, "") : "";
  const row = await d.db
    .prepare(`SELECT p.token_hash, p.valid_until FROM mcp_upload_part p JOIN mcp_upload u ON u.token_hash = p.token_hash WHERE u.company_id = ? AND u.scope = ? AND p.title = ? ORDER BY p.signed_at DESC LIMIT 1`)
    .bind(d.companyId, `app:${x.app}:${x.env}`, path)
    .first<{ token_hash: string; valid_until: number }>();
  if (!row) throw new FilesError(404, `No upload link was made for ${path}: call env.FILES.uploadUrl first.`);
  const a = await finishLargeUpload(d, { linkHash: row.token_hash, final: false, only: path });
  const saved = a.saved.find((p) => p.path === path);
  if (saved) return { path, size: saved.bytes };
  const refused = a.refused.find((p) => p.path === path);
  if (refused) {
    // (refused for its size or room: 413; discarded, a newer link's: 410)
    const state = (await d.db.prepare(`SELECT state FROM mcp_upload_part WHERE token_hash = ? AND title = ?`).bind(row.token_hash, path).first<{ state: string }>())?.state;
    throw new FilesError(state === "missing" ? 410 : 413, `${path}: ${refused.reason}.`);
  }
  if (a.missing.includes(path) || Date.now() > Number(row.valid_until) + 60_000) throw new FilesError(410, `${path} never arrived, and its upload link has expired: get a new one with env.FILES.uploadUrl.`);
  const waiting = a.waiting.find((p) => p.path === path);
  throw new FilesError(waiting?.reason ? 507 : 404, waiting?.reason || `${path} hasn't arrived yet: PUT the file to its upload URL first (then confirm again).`);
}

/** A refusal as {error, status} for the company DO's RPC (it keeps only an
 *  error's message); anything else is thrown on. */
export function asRefusal(e: unknown): { error: string; status: number } {
  if (e instanceof FilesError) return { error: e.message, status: e.status };
  throw e;
}

// ---------- uploadLink's answer ----------

/** The one shell command for large or many files (uploadLink's answer),
 *  run in the folder to upload: BSD (macOS) and GNU tools alike, paths
 *  with spaces; no file of its own (the list stays in a variable). */
export function largeUploadCommand(link: string): string {
  return [
    `cd '<your folder>' && { L='${link}'`,
    `S=$(find . -type f ! -name .DS_Store ! -name '._*' -exec wc -c {} + | curl -sS --data-binary @- "$L/sign")`,
    `printf '%s\\n' "$S" | grep '^put' | cut -f2- | tr '\\t\\n' '\\000\\000' | xargs -0 -r -n 3 -P 4 sh -c 'curl -sSf -o /dev/null -H "Content-Type: $1" -T "$0" "$2" || echo "failed: $0"'`,
    `if printf '%s\\n' "$S" | grep -q '^doc'; then printf '%s\\n' "$S" | grep '^doc' | cut -f2 | tr '\\n' '\\000' | COPYFILE_DISABLE=1 tar czf - --null -T - | curl -sS -T - "$L"; echo; fi`,
    `printf '%s\\n' "$S" | grep -E '^(no|error)' | cut -f2-`,
    `if printf '%s\\n' "$S" | grep -q '^put'; then n=0; while :; do R=$(curl -sS -X POST "$L/done"); n=$((n+1)); case "$R" in "${PENDING_LINE}"*) if [ $n -lt 30 ]; then sleep 2; continue; fi;; esac; printf '%s\\n' "$R"; break; done; fi; }`
  ].join("; ");
}
