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
//   (PUT each file to its url: curl -T; the small ones in one .tar.gz to
//   <link> as uploadLink's upload: they may be documents, and only the
//   normal upload reads them)
//   POST <link>/done   what landed: indexed and billed, or deleted
//
// The session: the first /sign that signs a file turns the link into one,
// SESSION_MS long, for its grant, company and folder (each /sign and /done
// checks the grant as an upload does: live, its user still the owner). The
// link's one normal upload works as long. /sign may be called again
// (batches), up to MAX_SESSION_FILES files a session. A /sign that signs
// nothing leaves the link as it was.
//
// Per file: today's path rules (relPath, a document title, a file path),
// not under apps/, and the limits of a file put (files.ts): a company with
// a card (tier "paid", billed per MB-day) up to R2_PUT_MAX_BYTES a file and
// no daily cap once it has paid (isPaidCompany, as every upload); refused
// while its budget stops its files from growing (storageBlocked). Without a
// card: MAX_FILE_BYTES a file, FILE_FREE_BYTES in all, the daily
// MCP_UPLOAD_BYTES_PER_DAY and file writes; counted on the declared sizes.
// A file of a document's size (up to MAX_SAVED_DOC_BYTES) is "doc": the
// normal upload decides text or binary from its bytes. The link signs the
// Content-Type (from the name) and the Content-Length (the declared size):
// R2 refuses a PUT whose signed headers differ (SignatureDoesNotMatch).
// What the path held goes to the trash first (as an upload replaces a file;
// a large one is copied by R2 itself: files.ts moveObject's serverCopy).
//
// /done (idempotent; and the cron, SWEEP_AFTER_MS past the session's end,
// so a forgotten /done leaves nothing unindexed or unbilled): R2's head of
// each signed file; there and at most its declared size: indexed and billed
// as a put (ScopedFiles.adopt: the quota and the budget's stop) and one
// class A write metered (a PUT that didn't pass the Worker); larger, or
// over the quota: deleted and said. Not there yet: waits for the next
// /done; at the end, "missing" (what /sign took of the day's limits for it
// given back). The company chat gets one note per /done
// that saved files ("An outside agent (MCP) uploaded 12 files to
// `videos/`."). The cron's pass also looks again at what was saved (a
// second PUT to a link could have replaced it), then closes the session.

import type { Env } from "../platform/types";
import { MAX_SAVED_DOC_BYTES, newTitleError } from "../platform/doc-store";
import { FILE_DAILY_OPS, FilesError, MAX_FILE_BYTES, ScopedFiles, blockedText, filePathError, fileQuotaBytes, forgetObjects, guessContentType, maxFileBytes, sizeLabel, storageBlocked, trashedFileName, type FilesTier } from "../capabilities/files/files";
import { fileIndex } from "../capabilities/files/file-index";
import { addTrash } from "../platform/trash";
import { chatNote } from "../platform/chat-note";
import { MCP_NOTE_LABEL } from "./mcp-note";
import { noteValue, type McpCaller, type McpDeps } from "./mcp-tools";
import { MCP_UPLOAD_BYTES_PER_DAY, MCP_VERSIONS_PER_DAY, capDay, releaseDailyAmount, reserveDailyAmount } from "../platform/caps";
import { dailyLimit, isPaidCompany, payLifts } from "../platform/paid-limits";
import { objectUrl, presignUrl, r2CopyObject, r2S3Ready } from "../platform/r2-presign";
import { companyDo, companyRegion } from "../platform/company-region";
import { REVOKED, cleanFolder, hashOf, isMacFile, linkCaller, relPath, sizeText } from "./mcp-upload";
import { argsSummary, logMcpCall, redactError } from "./mcp";
import { emailOf, recordAudit } from "../platform/audit";
import { readCapped } from "../platform/net-guard";

export const SESSION_MS = 6 * 3600_000;
/** The cron's pass this long after the session's end: a PUT that started
 *  just before it may still be sending (5 GB at 10 Mbit/s: ~70 minutes) */
export const SWEEP_AFTER_MS = 2 * 3600_000;
export const MAX_SESSION_FILES = 1000;
/** /sign's body: a thousand lines of find + wc */
export const MAX_SIGN_BODY = 1024 * 1024;
export const LARGE_UPLOAD = /^(opup_[A-Za-z0-9_-]{43})\/(sign|done)$/;
export const DOC_REASON = "document: send with the normal upload";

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
}
/** The company DO's side (company-do.ts) */
export interface LargeUploadStub {
  mcpUploadSign(caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer>;
  mcpUploadDone(x: { linkHash: string; final: boolean }): Promise<DoneAnswer>;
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
          recordAudit(env.DB, { companyId: who.owned.id, kind: "mcp", actorId: who.grant.user_id, label: await emailOf(env.DB, who.grant.user_id), via: who.grant.client_name, action: "upload", detail: argsSummary({ folder, large: true, ...counts }), ok: true }))()
      );
    }
  }
  return typeof body === "string" ? textAnswer(body, status) : Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Cron (every 15 minutes): sessions SWEEP_AFTER_MS past their end get
 *  /done's pass in their company's object, then are closed. The number
 *  closed. */
export async function sweepLargeUploads(env: Env, max = 20): Promise<number> {
  if (!env.COMPANY_DO) return 0;
  const { results } = await env.DB.prepare(`SELECT token_hash, company_id FROM mcp_upload WHERE session_until IS NOT NULL AND closed_at IS NULL AND session_until < ? ORDER BY session_until LIMIT ?`)
    .bind(Date.now() - SWEEP_AFTER_MS, max)
    .all<{ token_hash: string; company_id: string }>();
  let closed = 0;
  for (const r of results || []) {
    try {
      // A deleted company's files go with it (files.ts cleanup): nothing to index
      const there = await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(r.company_id).first();
      if (!there) {
        await env.DB.prepare(`UPDATE mcp_upload SET closed_at = ? WHERE token_hash = ?`).bind(Date.now(), r.token_hash).run();
        closed++;
        continue;
      }
      const a = await (companyDo(env as Env & { COMPANY_DO: DurableObjectNamespace }, r.company_id) as unknown as LargeUploadStub).mcpUploadDone({ linkHash: r.token_hash, final: true });
      if (a.closed) closed++;
    } catch (e) {
      console.error("large upload sweep: session not closed", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return closed;
}

// ---------- The company DO's side ----------

interface PartRow {
  title: string;
  rel: string;
  r2_key: string;
  declared: number;
  signed_at: number;
  trash_id: string | null;
  state: "signed" | "saved" | "refused" | "missing";
  size: number | null;
  reason: string | null;
}

function companyFiles(d: McpDeps, tier: FilesTier): ScopedFiles {
  if (!d.env?.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new ScopedFiles({ bucket: d.env.FILES, db: d.db, companies: d.env.COMPANY_DO, companyId: d.companyId, tier, scope: { kind: "company" }, onSize: (delta) => d.apps?.noteFilesDelta(delta) });
}

/** /sign in the company DO: each file checked (see the top), the session
 *  started or continued, what the paths held to the trash, the links. */
export async function signLargeUpload(d: McpDeps, caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer> {
  const env = d.env;
  if (!env?.FILES || !r2S3Ready(env)) return { status: 503, error: "Large uploads aren't available here: send the files with the normal upload (up to 25 MB).", lines: [] };
  const link = await d.db.prepare(`SELECT folder, replace, expires_at, used_at, session_until, closed_at FROM mcp_upload WHERE token_hash = ? AND company_id = ?`).bind(x.linkHash, d.companyId).first<LinkRow>();
  if (!link) return { status: 404, error: "Unknown upload link.", lines: [] };
  const folder = cleanFolder(link.folder);
  if (link.replace || folder === "apps" || folder.startsWith("apps/")) return { status: 400, error: "Large uploads go to company files, without replace.", lines: [] };
  const tier: FilesTier = d.paid ? "paid" : "free";
  const max = maxFileBytes(tier);
  const files = companyFiles(d, tier);
  const lines: SignLine[] = [];
  const no = (path: string, reason: string) => lines.push({ path, kind: "no", reason });
  // This session's files so far
  const parts = new Map(((await d.db.prepare(`SELECT title, declared, state FROM mcp_upload_part WHERE token_hash = ?`).bind(x.linkHash).all<{ title: string; declared: number; state: string }>()).results || []).map((p) => [p.title, p]));
  const want: { rel: string; title: string; key: string; size: number }[] = [];
  const seen = new Set<string>();
  for (const f of x.files.slice(0, MAX_SESSION_FILES * 2)) {
    const r = relPath(f.path);
    if (r === null) continue;
    const shown = f.path.replace(/^(\.\/)+/, "");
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
    if (f.size <= MAX_SAVED_DOC_BYTES) {
      lines.push({ path: shown, kind: "doc", reason: DOC_REASON });
      continue;
    }
    const fileBad = filePathError(title);
    if (fileBad) {
      no(shown, fileBad.replace(/\.$/, ""));
      continue;
    }
    if (f.size > max) {
      no(shown, `${sizeLabel(f.size)}: a file can be at most ${sizeLabel(max)}${tier === "free" ? ` for a company without a card (with one: ${sizeLabel(maxFileBytes("paid"))})` : " (R2's largest single upload)"}`);
      continue;
    }
    if (!parts.has(title) && parts.size + want.length >= MAX_SESSION_FILES) {
      no(shown, `a session takes at most ${MAX_SESSION_FILES} files: get a new link with uploadLink for the rest`);
      continue;
    }
    want.push({ rel: shown, title, key: `${d.companyId}/files/${title}`, size: f.size });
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
    for (const [t, p] of parts) if (p.state === "signed" && !seen.has(t)) used += Number(p.declared);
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
  const total = want.reduce((n, w) => n + w.size, 0);
  if (!(await reserveDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, dailyLimit(MCP_UPLOAD_BYTES_PER_DAY, paid), day))) {
    refuseAll(`this company's uploads would pass ${MCP_UPLOAD_BYTES_PER_DAY / 1024 / 1024} MB today (UTC).${payLifts(caller.origin, caller.chatgpt)}`.trim());
    return answer();
  }
  const writes = FILE_DAILY_OPS[tier].write;
  if (!paid && !(await reserveDailyAmount(d.db, `files_write:${d.companyId}`, want.length, writes, day))) {
    await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, day);
    refuseAll(`the daily limit of ${writes} file writes would be passed. Try again tomorrow.${payLifts(caller.origin, caller.chatgpt)}`);
    return answer();
  }

  // The session: started by the first /sign that signs a file, atomic (of
  // two at once on a fresh link, one starts it; both then sign in it)
  const now = Date.now();
  let until = link.session_until;
  if (!until) {
    const start = now + SESSION_MS;
    await d.db.prepare(`UPDATE mcp_upload SET session_until = ?1, expires_at = ?1 WHERE token_hash = ?2 AND session_until IS NULL AND used_at IS NULL AND expires_at > ?3`).bind(start, x.linkHash, now).run();
    until = (await d.db.prepare(`SELECT session_until FROM mcp_upload WHERE token_hash = ?`).bind(x.linkHash).first<{ session_until: number | null }>())?.session_until ?? null;
  }
  const seconds = until ? Math.floor((until - now) / 1000) : 0;
  if (!until || seconds < 60) {
    await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, day);
    if (!paid) await releaseDailyAmount(d.db, `files_write:${d.companyId}`, want.length, day);
    return { status: 410, error: "This upload link was used or expired: get a new one with uploadLink.", lines: [] };
  }

  const region = await companyRegion(env, d.companyId);
  const serverCopy = { minBytes: MAX_FILE_BYTES, copy: (from: string, to: string) => r2CopyObject(env, region, from, to) };
  let trashed = 0;
  for (const w of want) {
    try {
      // What the path holds goes to the trash first (not this session's
      // own earlier upload of it: that is replaced, and /done counts it again)
      let trashId: string | null = null;
      if (!parts.has(w.title) && (await env.FILES.head(w.key))) {
        if (!(await reserveDailyAmount(d.db, `mcp_versions:${caller.grantId}`, 1, MCP_VERSIONS_PER_DAY))) {
          no(w.rel, `a file is already there; it would go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} earlier versions a day`);
          continue;
        }
        const f = await files.trash(w.title, crypto.randomUUID(), serverCopy);
        if (f) {
          trashId = addTrash(d.sql, { id: f.id, kind: "file", name: trashedFileName(f), data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType }, by: "mcp" }).id;
          trashed++;
        }
      }
      const type = guessContentType(w.title);
      const url = await presignUrl({ method: "PUT", url: objectUrl(env, region, w.key), accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expires: seconds, headers: { "content-type": type, "content-length": String(w.size) } });
      await d.db
        .prepare(
          `INSERT INTO mcp_upload_part (token_hash, title, rel, r2_key, declared, signed_at, trash_id, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'signed')
           ON CONFLICT(token_hash, title) DO UPDATE SET rel = ?3, declared = ?5, signed_at = ?6, trash_id = COALESCE(trash_id, ?7), state = 'signed', size = NULL, reason = NULL`
        )
        .bind(x.linkHash, w.title, w.rel, w.key, w.size, now, trashId)
        .run();
      parts.set(w.title, { title: w.title, declared: w.size, state: "signed" });
      lines.push({ path: w.rel, kind: "put", type, url });
    } catch (e) {
      const msg = e instanceof FilesError ? e.message : `it couldn't be signed (${String((e as Error)?.message || e).slice(0, 120)})`;
      no(w.rel, msg.replace(/\.$/, ""));
    }
  }
  if (trashed) d.onDataChange?.("trash");
  return answer(until);
}

/** /done in the company DO (and the cron's pass: final). See the top. */
export async function finishLargeUpload(d: McpDeps, x: { linkHash: string; final: boolean }): Promise<DoneAnswer> {
  const empty: DoneAnswer = { status: 200, saved: [], waiting: [], missing: [], refused: [], trashed: [] };
  const link = await d.db.prepare(`SELECT folder, session_until, closed_at FROM mcp_upload WHERE token_hash = ? AND company_id = ?`).bind(x.linkHash, d.companyId).first<{ folder: string; session_until: number | null; closed_at: number | null }>();
  if (!link) return { ...empty, status: 404, error: "Unknown upload link." };
  const folder = cleanFolder(link.folder);
  const read = async () => ((await d.db.prepare(`SELECT title, rel, r2_key, declared, signed_at, trash_id, state, size, reason FROM mcp_upload_part WHERE token_hash = ? ORDER BY title`).bind(x.linkHash).all<PartRow>()).results || []) as PartRow[];
  const summary = (parts: PartRow[], more: Partial<DoneAnswer> = {}): DoneAnswer => ({
    ...empty,
    folder,
    saved: parts.filter((p) => p.state === "saved").map((p) => ({ path: p.rel, bytes: Number(p.size) })),
    waiting: parts.filter((p) => p.state === "signed").map((p) => ({ path: p.rel, ...(p.reason ? { reason: p.reason } : {}) })),
    missing: parts.filter((p) => p.state === "missing").map((p) => p.rel),
    refused: parts.filter((p) => p.state === "refused").map((p) => ({ path: p.rel, reason: String(p.reason) })),
    trashed: parts.filter((p) => p.trash_id).map((p) => String(p.trash_id)),
    ...(link.session_until ? { sessionUntil: link.session_until } : {}),
    ...(link.closed_at ? { closed: true } : {}),
    ...more
  });
  if (link.closed_at) return summary(await read());
  const env = d.env;
  if (!env?.FILES) return { ...empty, status: 503, error: "Files aren't available right now: POST /done again in a minute." };
  const bucket = env.FILES;
  const tier: FilesTier = d.paid ? "paid" : "free";
  const files = companyFiles(d, tier);
  const index = fileIndex({ DB: d.db, COMPANY_DO: env.COMPANY_DO }, d.companyId);
  const parts = await read();
  const set = (p: PartRow, state: PartRow["state"], size: number | null, reason: string | null) =>
    d.db.prepare(`UPDATE mcp_upload_part SET state = ?, size = ?, reason = ? WHERE token_hash = ? AND title = ?`).bind(state, size, reason, x.linkHash, p.title).run();
  /** An object that may not stay: deleted, with its row (and its bytes off the bill) */
  const drop = async (p: PartRow) => {
    await bucket.delete(p.r2_key);
    const n = await forgetObjects(index, [p.r2_key]);
    if (n) d.apps?.noteFilesDelta(-n);
  };
  let added = 0;
  let landed = 0;
  let addedTrash = 0;
  let retry = false;
  for (const p of parts) {
    // (the last pass looks again at what was saved: a second PUT to its link)
    if (!(p.state === "signed" || (x.final && p.state === "saved"))) continue;
    try {
      const o = await bucket.head(p.r2_key);
      if (!o) {
        if (p.state === "saved") {
          // (deleted meanwhile, by the founder or an app: nothing to bill)
          continue;
        }
        if (x.final) {
          await set(p, "missing", null, "not sent within the session");
          // What /sign took of the day's limits for it, given back
          const day = capDay(Number(p.signed_at));
          await releaseDailyAmount(d.db, `mcp_upload:${d.companyId}`, Number(p.declared), day);
          if (!(await isPaidCompany(d.db, d.companyId))) await releaseDailyAmount(d.db, `files_write:${d.companyId}`, 1, day);
        }
        continue;
      }
      if (p.state === "saved" && o.size === Number(p.size)) continue;
      landed++;
      if (o.size > Number(p.declared)) {
        await drop(p);
        await set(p, "refused", null, `${sizeText(o.size)} arrived, more than the ${sizeText(Number(p.declared))} signed for: deleted`);
        continue;
      }
      try {
        await files.adopt(p.title, o.size);
      } catch (e) {
        if (!(e instanceof FilesError)) throw e;
        // The budget stopped the files growing: kept until the session's
        // end, so a top-up and another /done can still save it
        if (e.status === 507 && tier === "paid" && !x.final) {
          if (p.state === "signed") await set(p, "signed", null, e.message);
          continue;
        }
        if (e.status === 503) throw e;
        await drop(p);
        await set(p, "refused", null, `${e.message.replace(/\.$/, "")}: deleted`);
        continue;
      }
      if (p.state === "signed") {
        added++;
        if (p.trash_id) addedTrash++;
      }
      await set(p, "saved", o.size, null);
    } catch (e) {
      // R2 or the index didn't answer: the next /done (or pass) tries again
      retry = true;
      console.error("large upload: not looked at", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  // Each PUT that landed: one class A write, as an app's env.FILES.put is
  // metered (app-files.ts); it never passed the Worker
  if (landed) {
    try {
      await d.apps?.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "", env: "production", m: { r2_class_a: landed } }] } as any);
    } catch (e) {
      console.error("large upload: writes not metered", String((e as Error)?.message || e).slice(0, 200));
    }
  }
  if (added) {
    const where = folder ? noteValue(folder + "/") : "company files";
    if (chatNote(d.sql, `${MCP_NOTE_LABEL} uploaded ${plural(added, "file")} to ${where}${addedTrash ? ` and moved ${plural(addedTrash, "earlier version")} to the trash` : ""}.`, "mcp")) d.onDataChange?.("chat");
    d.onDataChange?.("files");
  }
  let closed = false;
  if (x.final && !retry) {
    await d.db.prepare(`UPDATE mcp_upload SET closed_at = ? WHERE token_hash = ?`).bind(Date.now(), x.linkHash).run();
    closed = true;
  }
  return summary(await read(), { added, ...(closed ? { closed: true } : {}) });
}

// ---------- uploadLink's answer ----------

/** The one shell command for large or many files (uploadLink's answer),
 *  run in the folder to upload: BSD (macOS) and GNU tools alike, paths
 *  with spaces; no file of its own (the list stays in a variable). */
export function largeUploadCommand(link: string): string {
  return [
    `cd <your folder> && L='${link}'`,
    `S=$(find . -type f ! -name .DS_Store ! -name '._*' -exec wc -c {} + | curl -sS --data-binary @- "$L/sign")`,
    `printf '%s\\n' "$S" | grep '^put' | cut -f2- | tr '\\t\\n' '\\000\\000' | xargs -0 -n 3 -P 4 sh -c 'curl -sSf -o /dev/null -H "Content-Type: $1" -T "$0" "$2" || echo "failed: $0"'`,
    `if printf '%s\\n' "$S" | grep -q '^doc'; then printf '%s\\n' "$S" | grep '^doc' | cut -f2 | tr '\\n' '\\000' | COPYFILE_DISABLE=1 tar czf - --null -T - | curl -sS -T - "$L"; echo; fi`,
    `printf '%s\\n' "$S" | grep -E '^(no|error)' | cut -f2-; curl -sS -X POST "$L/done"`
  ].join("; ");
}
