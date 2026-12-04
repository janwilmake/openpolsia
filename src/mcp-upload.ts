// Uploads for outside agents with the Build preset (MCP): files never go
// through the agent's context. uploadLink {folder, replace?} gives a
// one-time URL on the platform host; the agent's own shell sends the bytes:
//
//   tar czf - -C ./dist . | curl -sS -T - '<url>'           a folder
//   curl -sS -T hero.jpg '<url>?path=images/hero.jpg'        one file
//
// The link: valid 15 minutes, for one upload, for its grant, company and
// folder; only a hash of its token is stored (mcp_upload, migration 0039).
// The upload (PUT, or POST) is checked in the worker (handleMcpUpload: the
// link, used at once; the grant still live, its user still the owner, Build
// still allowed by the plan), then unpacked in the company DO
// (receiveUpload) with the rules of the AI's bash (bash-sandbox.ts): text
// and .png/.jpg/.jpeg/.webp files become documents (up to
// MAX_SAVED_DOC_BYTES each, an app folder's limits apply); other binary or
// larger files become company files at the same path (files.ts: its quota
// and MAX_FILE_BYTES), or, under apps/<app>/, that app's own files (env.FILES,
// preview and production). Refused: absolute paths, "..", links, devices;
// at most MAX_UPLOAD_ENTRIES entries and MCP_UPLOAD_BYTES_PER_DAY unpacked
// (also per company per day, caps.ts). replace: documents of the folder
// that aren't in the upload go to the trash as one entry. The answer lists
// saved and notSaved ({path, reason}) as justBash does, and the company
// chat gets one note ("Claude Code (MCP) uploaded 12 files to apps/blog/").
import { tool } from "ai";
import { z } from "zod/v4";
import { MCP_UPLOAD_BYTES_PER_DAY, reserveDailyAmount } from "./caps";
import { b64url, sha256Hex } from "./encode";
import { MAX_SAVED_DOC_BYTES, imageKindError, isImagePath, newTitleError, strictUtf8, toBase64, type NotSaved } from "./bash-sandbox";
import { appFolderLimit, sqlDocStore } from "./bash-routes";
import { FilesError, ScopedFiles } from "./files";
import { DELETE_LIMITS, MAX_TRASH_DOCUMENTS, newDeleteBudget, trashDocuments, type Trashed } from "./trash";
import { chatNote } from "./chat-log";
import { ByteReader, TarError, isGzip, isTar, readTar } from "./tar";
import { effectivePreset, issuerOf, liveGrant } from "./mcp-oauth";
import { argsSummary } from "./mcp";
import type { McpCaller, McpDeps } from "./mcp-tools";
import type { OperatorContext } from "./llm-operator";
import type { Env } from "./types";

export const UPLOAD_PATH = "/mcp/upload/";
export const UPLOAD_TTL_MS = 15 * 60_000;
/** One upload: what is sent, and what it unpacks to */
export const MAX_UPLOAD_BYTES = MCP_UPLOAD_BYTES_PER_DAY;
export const MAX_UPLOAD_ENTRIES = 1000;
const MB = 1024 * 1024;
const TOKEN = /^opup_[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => sha256Hex("mcp-upload:" + token);

/** The folder as stored: no slashes around it, "" for the top. */
export function cleanFolder(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^\/+|\/+$/g, "");
}

/** Why this can't be an upload folder, or null. */
export function uploadFolderError(folder: string, replace: boolean): string | null {
  if (!folder) return replace ? "replace needs a folder (e.g. apps/blog/): it would move every other document to the trash." : null;
  if (/\/\//.test(folder)) return 'The folder has an empty part ("//").';
  const bad = newTitleError(folder + "/x");
  return bad ? `Not a folder of documents: ${bad}.` : null;
}

// ---------- The tool ----------

/** uploadLink (MCP Build only): a one-time upload URL for a folder. */
export function uploadLinkTool(ctx: OperatorContext) {
  return tool({
    description:
      "Get a one-time URL to upload files into a folder of the company's documents (apps/<app>/ for an app, or research/, brand/, the top). " +
      "Your shell sends the bytes, never the tool call: a folder as a .tar.gz with `tar czf - -C ./dist . | curl -sS -T - '<url>'`, or one file with `curl -sS -T hero.jpg '<url>?path=images/hero.jpg'`. " +
      `The URL works once, for ${UPLOAD_TTL_MS / 60_000} minutes, up to ${MAX_UPLOAD_BYTES / MB} MB (also ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB a day per company) and ${MAX_UPLOAD_ENTRIES} files. ` +
      `Text and .png/.jpg/.jpeg/.webp files become documents (up to ${Math.round(MAX_SAVED_DOC_BYTES / 1024)} KB each; an app folder's file and size limits apply); other binary or larger files become company files at the same path, or under apps/<app>/ that app's own files (env.FILES, preview and production). ` +
      "replace: true moves the folder's documents that aren't in the upload to the trash (one entry, restoreFromTrash undoes it). The answer of curl lists saved and notSaved (with the reason). Files in an app folder are online after the next deployApp.",
    inputSchema: z.object({
      folder: z.string().describe('Folder of documents, e.g. "apps/blog/" ("" for the top)'),
      replace: z.boolean().optional().describe("Move the folder's documents that aren't in the upload to the trash (default false)")
    }),
    execute: async ({ folder: raw, replace }) => {
      if (!ctx.mcp) return { error: "Uploads are for connected agents (MCP) only." };
      const folder = cleanFolder(raw);
      const bad = uploadFolderError(folder, !!replace);
      if (bad) return { error: bad };
      const token = "opup_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
      const expires = Date.now() + UPLOAD_TTL_MS;
      await ctx.db
        .prepare(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, replace, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(await hashOf(token), ctx.mcp.grantId, ctx.companyId, folder, replace ? 1 : 0, new Date().toISOString(), expires)
        .run();
      const url = `${ctx.mcp.origin}${UPLOAD_PATH}${token}`;
      return {
        url,
        folder: folder ? folder + "/" : "(the top)",
        replace: !!replace,
        expiresAt: new Date(expires).toISOString(),
        folderUpload: `tar czf - -C <your folder> . | curl -sS -T - '${url}'`,
        fileUpload: `curl -sS -T <file> '${url}?path=<path in the folder>'`,
        note: `One upload, within ${UPLOAD_TTL_MS / 60_000} minutes. On macOS, COPYFILE_DISABLE=1 before tar leaves out the ._ files.`
      };
    }
  });
}

// ---------- The upload: the worker's side ----------

export interface UploadRequest {
  folder: string;
  replace: boolean;
  /** One file at this path in the folder (?path=), instead of a tar */
  path?: string | null;
}
export interface UploadAnswer {
  status: number;
  body: Record<string, unknown>;
}
/** The company DO's upload method (company-do.ts). */
export interface UploadStub {
  mcpUpload(caller: McpCaller, u: UploadRequest, body: ReadableStream<Uint8Array>): Promise<UploadAnswer>;
}

const answer = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...extra } });

/** PUT (or POST) /mcp/upload/<token> on the platform host. */
export async function handleMcpUpload(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  if (request.method !== "PUT" && request.method !== "POST") {
    drop();
    return answer({ error: "Upload with PUT: curl -sS -T <file> '<this url>'" }, 405, { Allow: "PUT, POST" });
  }
  const token = url.pathname.slice(UPLOAD_PATH.length);
  if (!TOKEN.test(token)) {
    drop();
    return answer({ error: "Unknown upload link." }, 404);
  }
  const hash = await hashOf(token);
  const now = Date.now();
  // Used at once: a second request with the same link is refused, also while the first runs
  const link = await env.DB.prepare(
    `UPDATE mcp_upload SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING grant_id, company_id, folder, replace`
  )
    .bind(now, hash)
    .first<{ grant_id: string; company_id: string; folder: string; replace: number }>();
  if (!link) {
    drop();
    const row = await env.DB.prepare(`SELECT used_at FROM mcp_upload WHERE token_hash = ?`).bind(hash).first<{ used_at: number | null }>();
    if (!row) return answer({ error: "Unknown upload link." }, 404);
    return answer(
      { error: row.used_at ? "This upload link was used already: each works once. Get a new one with uploadLink." : `This upload link expired (they work ${UPLOAD_TTL_MS / 60_000} minutes). Get a new one with uploadLink.` },
      410
    );
  }
  // The grant as on every MCP request: live, its user still the owner, and Build allowed by the plan now
  const grant = await liveGrant(env.DB, link.grant_id);
  if (!grant || grant.company_id !== link.company_id) {
    drop();
    return answer({ error: "This connection was revoked, or it lost access to the company." }, 403);
  }
  const eff = await effectivePreset(env.DB, grant);
  if (eff.preset !== "build") {
    drop();
    return answer({ error: eff.note || "Uploads need Build access." }, 403);
  }
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > MAX_UPLOAD_BYTES) {
    drop();
    return answer({ error: `An upload can be at most ${MAX_UPLOAD_BYTES / MB} MB.` }, 413);
  }
  if (!request.body || length === "0") return answer({ error: "Nothing was sent: curl -sS -T <file> '<url>'." }, 400);

  const u: UploadRequest = { folder: link.folder, replace: link.replace === 1, path: url.searchParams.get("path") };
  const caller: McpCaller = { userId: grant.user_id, grantId: grant.id, client: grant.client_name, preset: "build", origin: issuerOf(env, url) };
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(grant.company_id)) as unknown as UploadStub;
  const started = Date.now();
  let out: UploadAnswer;
  try {
    out = await stub.mcpUpload(caller, u, request.body);
  } catch (e) {
    console.error("mcp upload failed", String((e as Error)?.message || e).slice(0, 200));
    out = { status: 500, body: { error: "Something went wrong on our side. Get a new link and try again in a minute." } };
  }
  const saved = Array.isArray(out.body.saved) ? out.body.saved.length : 0;
  const notSaved = Array.isArray(out.body.notSaved) ? out.body.notSaved.length : 0;
  // In the call log like a tool call ("upload")
  ctx.waitUntil(
    env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        new Date(started).toISOString(),
        grant.company_id,
        grant.id,
        grant.client_name,
        "upload",
        argsSummary({ folder: u.folder, path: u.path ?? undefined, replace: u.replace, saved, notSaved }),
        out.status < 400 ? 1 : 0,
        Date.now() - started
      )
      .run()
      .catch((e) => console.error("mcp upload log failed", String(e).slice(0, 200)))
  );
  return answer(out.body, out.status);
}

/** The daily cron: links a day after they expired. */
export async function pruneMcpUploads(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM mcp_upload WHERE expires_at < ?`).bind(Date.now() - 86400_000).run();
}

// ---------- The upload: the company DO's side ----------

/** A path in the archive as a path in the folder, or why not (null: skip
 *  it without a word, like "./"). */
function relPath(raw: string): string | { reason: string } | null {
  let p = raw;
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/+$/, "");
  if (!p || p === ".") return null;
  if (p.startsWith("/")) return { reason: "absolute paths aren't uploaded" };
  if (p.split("/").some((s) => s === "..")) return { reason: 'paths with ".." aren\'t uploaded' };
  return p;
}

const utf8Size = (s: string) => new TextEncoder().encode(s).byteLength;

type Planned =
  | { rel: string; title: string; to: "document"; content: string; kind: "text" | "image"; bytes: number }
  | { rel: string; title: string; to: "file"; data: Uint8Array; why: string };

/** Unpack an upload into the folder (see the top of this file). The worker
 *  checked the link and the grant; this runs in the company DO. */
export async function receiveUpload(d: McpDeps, caller: McpCaller, u: UploadRequest, body: ReadableStream<Uint8Array>): Promise<UploadAnswer> {
  const sql = d.sql;
  const folder = cleanFolder(u.folder);
  const fail = (status: number, error: string): UploadAnswer => {
    body.cancel().catch(() => {});
    return { status, body: { error } };
  };
  const bad = uploadFolderError(folder, u.replace);
  if (bad) return fail(400, bad);
  if (u.path != null && u.replace) return fail(400, "replace takes the whole folder as a .tar.gz, not one file with ?path=. Get a link without replace for one file.");

  // 1. What was sent: one file, or a tar (gzipped or not)
  const notSaved: NotSaved[] = [];
  let entries: { path: string; bytes: Uint8Array }[] = [];
  const tooLarge = `An upload can be at most ${MAX_UPLOAD_BYTES / MB} MB.`;
  // What arrives, counted before it is unpacked
  let seen = 0;
  let over = false;
  const counted = body.pipeThrough(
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
    if (u.path != null) {
      const bytes = new Uint8Array(await new Response(counted).arrayBuffer());
      entries = [{ path: u.path, bytes }];
    } else {
      const r = new ByteReader(counted.getReader());
      const head = await r.peek(512);
      if (!head.byteLength) {
        r.cancel();
        return { status: 400, body: { error: "Nothing was sent." } };
      }
      let tarStream: ReadableStream<Uint8Array>;
      if (isGzip(head)) tarStream = r.rest().pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
      else if (isTar(head)) tarStream = r.rest();
      else {
        r.cancel();
        return {
          status: 400,
          body: { error: "Send a .tar.gz of the folder (tar czf - -C <folder> . | curl -sS -T - '<url>'), or one file with ?path=<path in the folder>." }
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
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (base.startsWith("._") || base === ".DS_Store") {
      notSaved.push({ path: rel, reason: "macOS metadata, skipped (COPYFILE_DISABLE=1 before tar leaves it out)" });
      continue;
    }
    const title = folder ? `${folder}/${rel}` : rel;
    const titleBad = newTitleError(title);
    if (titleBad) {
      notSaved.push({ path: rel, reason: titleBad });
      continue;
    }
    if (isImagePath(title)) {
      const wrong = imageKindError(title, e.bytes);
      if (wrong) {
        notSaved.push({ path: rel, reason: wrong });
        continue;
      }
      const content = toBase64(e.bytes);
      planned.set(
        title,
        utf8Size(content) <= MAX_SAVED_DOC_BYTES
          ? { rel, title, to: "document", content, kind: "image", bytes: e.bytes.byteLength }
          : { rel, title, to: "file", data: e.bytes, why: `over the ${Math.round(MAX_SAVED_DOC_BYTES / 1024)} KB a document holds (as base64)` }
      );
      continue;
    }
    const text = strictUtf8(e.bytes);
    if (text === null) planned.set(title, { rel, title, to: "file", data: e.bytes, why: "binary" });
    else if (utf8Size(text) > MAX_SAVED_DOC_BYTES) planned.set(title, { rel, title, to: "file", data: e.bytes, why: `over the ${Math.round(MAX_SAVED_DOC_BYTES / 1024)} KB a document holds` });
    else planned.set(title, { rel, title, to: "document", content: text, kind: "text", bytes: utf8Size(text) });
  }
  if (gitSkipped) notSaved.push({ path: ".git/", reason: "Git metadata isn't uploaded" });
  const plan = [...planned.values()].sort((a, b) => (a.title < b.title ? -1 : 1));
  if (!plan.length) return { status: 400, body: { error: "No file in the upload could be saved.", saved: [], notSaved } };

  // 3. replace: the folder's other documents, within this grant's delete budget for today
  let toTrash: string[] = [];
  const budget = newDeleteBudget(sql, `mcp:${caller.grantId}:${new Date().toISOString().slice(0, 10)}`);
  if (u.replace) {
    const keep = new Set(plan.filter((p) => p.to === "document").map((p) => p.title));
    toTrash = ([...sql.exec("SELECT id, title FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")] as any[])
      .filter((r) => !keep.has(String(r.title)))
      .map((r) => String(r.id));
    const max = Math.min(MAX_TRASH_DOCUMENTS, budget.left("documents"));
    if (toTrash.length > max) {
      return {
        status: 400,
        body: {
          error: `replace would move ${toTrash.length} documents of ${folder}/ to the trash; this connection may delete ${max} more today (at most ${DELETE_LIMITS.documents} a day). Nothing was saved. Upload without replace, or delete with deleteDocuments in steps.`
        }
      };
    }
  }

  // 4. Today's bytes for the company (unpacked)
  const total = plan.reduce((n, p) => n + (p.to === "document" ? p.bytes : p.data.byteLength), 0);
  if (!(await reserveDailyAmount(d.db, `mcp_upload:${d.companyId}`, total, MCP_UPLOAD_BYTES_PER_DAY))) {
    return {
      status: 429,
      body: { error: `This company's uploads would pass ${MCP_UPLOAD_BYTES_PER_DAY / MB} MB today (UTC). Nothing was saved. Try again tomorrow, or upload less.` }
    };
  }

  // 5. The trash first, so the folder's limits count what stays
  let trashed: Trashed[] = [];
  if (toTrash.length) {
    const out = trashDocuments(sql, { ids: toTrash }, "mcp", { name: `${toTrash.length} document${toTrash.length === 1 ? "" : "s"} in ${folder}/ (replaced by an upload)` });
    if ("error" in out) notSaved.push({ path: folder + "/", reason: `replace: ${out.error}` });
    else {
      budget.take("documents", out.count);
      trashed = out.trashed;
    }
  }

  // 6. Documents (as justBash saves them) and files
  const saved: Record<string, unknown>[] = [];
  let unchanged = 0;
  const store = sqlDocStore(sql);
  const folderStats = new Map<string, Map<string, number>>();
  const tier = d.paid ? "paid" : "free";
  for (const p of plan) {
    if (p.to === "document") {
      const existing = [...sql.exec("SELECT id, content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", p.title)][0] as { id: string; content: string } | undefined;
      if (existing && String(existing.content) === p.content) {
        unchanged++;
        continue;
      }
      const limit = appFolderLimit(p.title);
      if (limit) {
        let stats = folderStats.get(limit.folder);
        if (!stats) folderStats.set(limit.folder, (stats = store.folderSizes(limit.folder)));
        const files = new Map(stats);
        files.set(p.title, utf8Size(p.content));
        const sum = [...files.values()].reduce((n, b) => n + b, 0);
        if (files.size > limit.maxFiles) {
          notSaved.push({ path: p.rel, reason: `${limit.folder}/ would have ${files.size} files; an app can have at most ${limit.maxFiles}` });
          continue;
        }
        if (sum > limit.maxBytes) {
          notSaved.push({ path: p.rel, reason: `${limit.folder}/ would be ${Math.round(sum / 1024)} KB; the limit is ${Math.round(limit.maxBytes / MB)} MB` });
          continue;
        }
        folderStats.set(limit.folder, files);
      }
      let id: string;
      if (existing) {
        store.update(String(existing.id), p.content);
        id = String(existing.id);
      } else id = store.create(p.title, p.content);
      saved.push({ path: p.rel, title: p.title, id, bytes: p.bytes, kind: p.kind, created: !existing });
      continue;
    }
    // A file: company files at the same path, or an app's own files
    const bucket = d.env?.FILES;
    if (!bucket) {
      notSaved.push({ path: p.rel, reason: `${p.why}: such files go to company files, which aren't available here` });
      continue;
    }
    try {
      const m = p.title.match(/^apps\/([^/]+)\/(.+)$/);
      if (p.title.startsWith("apps/")) {
        if (!m) throw new FilesError(400, "a file directly in apps/ can't be stored: put it in an app's folder");
        for (const env of ["preview", "production"] as const) {
          await new ScopedFiles({ bucket, db: d.db, companyId: d.companyId, tier, scope: { kind: "app", app: m[1], env } }).put(m[2], p.data);
        }
        saved.push({ path: p.rel, title: p.title, bytes: p.data.byteLength, kind: "file", where: `${m[1]}'s own files, preview and production (${p.why}): env.FILES.get("${m[2]}")` });
      } else {
        await new ScopedFiles({ bucket, db: d.db, companyId: d.companyId, tier, scope: { kind: "company" } }).put(p.title, p.data);
        saved.push({ path: p.rel, title: p.title, bytes: p.data.byteLength, kind: "file", where: `company files (${p.why}), on the founder's dashboard` });
      }
    } catch (e) {
      const msg = e instanceof FilesError ? e.message : `it couldn't be stored (${String((e as Error)?.message || e).slice(0, 120)})`;
      notSaved.push({ path: p.rel, reason: `${p.why}, so it goes to files, but ${msg.charAt(0).toLowerCase() + msg.slice(1)}` });
    }
  }

  // 7. One note in the company chat
  const docs = saved.filter((s) => s.kind !== "file").length;
  const files = saved.length - docs;
  if (saved.length || trashed.length) {
    const where = folder ? `${folder}/` : "the documents";
    const parts = [`uploaded ${saved.length} file${saved.length === 1 ? "" : "s"} to ${where}`];
    if (trashed.length) parts.push(`moved ${toTrash.length} document${toTrash.length === 1 ? "" : "s"} that weren't in the upload to the trash`);
    const client = String(caller.client || "An outside agent").replace(/\s+/g, " ").trim().slice(0, 60);
    if (chatNote(sql, `${client} (MCP) ${parts.join(" and ")}.`, "mcp")) d.onDataChange?.("chat");
  }
  if (docs) d.onDataChange?.("document");
  if (files) d.onDataChange?.("files");
  if (trashed.length) d.onDataChange?.("trash");
  return {
    status: 200,
    body: {
      saved,
      notSaved,
      ...(unchanged ? { unchanged } : {}),
      ...(trashed.length ? { trashed, trashedNote: `restoreFromTrash {id: "${trashed[0].id}"} puts the replaced documents back.` } : {}),
      bytes: total,
      ...(folder.startsWith("apps/") ? { note: "Files in an app folder are online after the next deployApp." } : {})
    }
  };
}
