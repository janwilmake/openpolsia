// Company files (R2, files.ts) for outside agents (MCP), as the founder has
// them on the dashboard's Files box: listFiles (the company's files and an
// app's files, with the quota), fileLink (a download link the founder or
// the agent's shell opens), copyFile and deleteFile. Uploads are
// uploadLink's (mcp-upload.ts).
//
// listFiles, copyFile and deleteFile run the files API of the AI's bash
// (handleFilesApi) in the company DO, so the paths, limits and daily
// operations are the same. deleteFile moves the file to the trash (as the
// AI's delete does, not the dashboard's immediate one): restoreFromTrash
// undoes it, and it counts toward the grant's delete budget for the day.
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
import { FILE_QUOTA_BYTES, FilesError, ScopedFiles, download, handleFilesApi, parseFilesTarget, trashedFileName, usedBytes, type FilesTier } from "../capabilities/files/files";
import { addTrash, newDeleteBudget, spendDeletes } from "../platform/trash";
import { b64url, fromB64url } from "../platform/encode";
import { liveGrant } from "./mcp-oauth";
import type { ToolContext } from "./tools/context";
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
function filesApi(ctx: ToolContext, method: string, path: string, headers?: Record<string, string>) {
  const env = ctx.env!;
  const budget = newDeleteBudget(ctx.sql, ctx.deleteBudgetId);
  return handleFilesApi(
    env,
    {
      companyId: ctx.companyId,
      tier: ctx.paidSubscriber ? "paid" : "free",
      hasApp: (name) => !!ctx.apps?.hasApp(name),
      onChange: () => ctx.onDataChange?.("files"),
      trashAllowed: () => spendDeletes(budget, "files"),
      trash: (f) => {
        const item = addTrash(ctx.sql, { id: f.id, kind: "file", name: trashedFileName(f), data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType } });
        ctx.onDataChange?.("trash");
        return item;
      }
    },
    new Request(API + path, { method, headers })
  );
}

/** The error of a files API answer that isn't ok. */
async function apiError(res: Response, fallback: string): Promise<string> {
  return String(((await res.json().catch(() => ({}))) as { error?: string }).error || fallback);
}

export function mcpFileTools(ctx: ToolContext) {
  const noFiles = { error: "Files aren't available here." };
  return {
    listFiles: tool({
      description:
        "List the company's files (large and binary files such as PDF, zip, video: not documents): a folder of company files, or an app's files with apps/<app>/<env>/ (env preview or production). Path, size, type, uploaded; the company's quota. fileLink downloads one.",
      inputSchema: z.object({
        folder: z.string().default("").describe('A folder ending in "/", "" for the top, or apps/<app>/production/ for a live app\'s files'),
        cursor: z.string().optional().describe("From an earlier answer, for the next page")
      }),
      execute: async ({ folder, cursor }) => {
        if (!ctx.env?.FILES) return noFiles;
        const f = String(folder || "").replace(/^\/+/, "");
        const res = await filesApi(ctx, "GET", apiPath(f && !f.endsWith("/") ? f + "/" : f) + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""));
        const out = (await res.json()) as Record<string, unknown>;
        if (!res.ok) return { error: String(out.error || "Couldn't list the files.") };
        const tier: FilesTier = ctx.paidSubscriber ? "paid" : "free";
        return { ...out, usedBytes: await usedBytes(ctx.db, ctx.companyId), quotaBytes: FILE_QUOTA_BYTES[tier] };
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
        const expires = Date.now() + FILE_LINK_TTL_MS;
        const url = await makeFileLink(ctx.env.BETTER_AUTH_SECRET, ctx.mcp.origin, { c: ctx.companyId, g: ctx.mcp.grantId, p, e: expires });
        return { url, path: p, bytes: Number(res.headers.get("content-length")) || undefined, expiresAt: new Date(expires).toISOString(), note: `At most ${FILE_LINK_USES} downloads. The link reads the file only: it is no page, and stops when this connection is revoked.` };
      }
    }),
    copyFile: tool({
      description:
        "Copy one company file or app file to another path, on the server (any size). The way to put a file into a live app: uploads land in an app's preview files and promoteApp copies no files, " +
        "so copy apps/<app>/preview/<path> to apps/<app>/production/<path> (e.g. a product the app sells). A file already at `to` goes to the trash first (restoreFromTrash puts it back).",
      inputSchema: z.object({
        from: z.string().describe('A file from listFiles, e.g. "apps/shop/preview/products/guide.pdf" or "products/guide.pdf"'),
        to: z.string().describe('e.g. "apps/shop/production/products/guide.pdf"')
      }),
      execute: async ({ from, to }) => {
        if (!ctx.env?.FILES) return noFiles;
        const f = String(from || "").replace(/^\/+/, "");
        const t = String(to || "").replace(/^\/+/, "");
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
        // A file at the target: to the trash first (deleteFile's way, counted the same)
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
          ...(trashed ? { trashed } : {}),
          note: dst.scope.kind === "app" ? `The ${live ? "live" : "preview"} app reads it with env.FILES.get("${dst.path}").` : "A company file: the founder sees it on their dashboard."
        };
      }
    }),
    deleteFile: tool({
      description:
        "Delete one company file or app file (a path from listFiles): it goes to the trash for 7 days (still counted in the quota until then); restoreFromTrash puts it back. The live app's own files are its data: delete one only when the founder asked.",
      inputSchema: z.object({ path: z.string().describe('e.g. "reports/q3.pdf" or "apps/shop/preview/old.zip"') }),
      execute: async ({ path }) => {
        if (!ctx.env?.FILES) return noFiles;
        const res = await filesApi(ctx, "DELETE", apiPath(String(path || "")));
        const out = (await res.json()) as Record<string, unknown>;
        return res.ok ? out : { error: String(out.error || "Not deleted.") };
      }
    })
  };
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
  const owner = grant && (await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(String(d.c), grant.user_id).first());
  if (!grant || !owner) return fail(404, "This link doesn't work any more.");
  // Downloads are counted per link, on the day it was made (a link that
  // crosses midnight keeps its count); HEAD only answers headers, uncounted
  if (request.method === "GET" && !(await useFileLink(env.DB, m[2], d.e - FILE_LINK_TTL_MS))) return fail(410, "This link was used up: ask for a new one (fileLink).");
  const t = parseFilesTarget(apiPath(String(d.p)));
  if ("error" in t || t.folder) return fail(404, "This link doesn't work.");
  if (!env.FILES) return fail(503, "Files aren't available right now.");
  const billing = await env.DB.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`).bind(grant.user_id).first<{ subscription_status: string }>().catch(() => null);
  try {
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId: String(d.c), tier: billing?.subscription_status === "active" ? "paid" : "free", scope: t.scope });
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
