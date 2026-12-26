// The files API answered in-process (mcp-files.ts in the company DO) and
// the trash's handler for files (trash.ts): only the tools use them, so they
// come with the Worker's second part, not with what serves apps (files.ts).

import { readCapped } from "../../platform/net-guard";
import { MAX_IMAGE_BYTES } from "../../platform/doc-store";
import type { TrashHandler } from "../../platform/trash";
import {
  FILES_API_PATH,
  FilesError,
  MAX_FILE_BYTES,
  MAX_KEY_BYTES,
  MB,
  appFilesSize,
  contentTypeFor,
  download,
  errorResponse,
  filePathError,
  forgetObjects,
  infoJson,
  json,
  parseFilesTarget,
  scopePrefix,
  trashFileKey,
  trashedFileName,
  type FileInfo,
  type FileScope,
  type FilesBindings,
  type FilesTier,
  type TrashedFile
} from "./files";
import { MovableFiles, moveObject } from "./copy-object";
import { fileIndex } from "./file-index";

const tooLargeForApp = (size: number) => `${Math.round(size / 1024)} KB: a file in an app's folder can be at most ${Math.round(MAX_IMAGE_BYTES / 1024)} KB (a deploy keeps it in the app); put a larger one in apps/<app>/preview/ (env.FILES).`;

/** Who calls the files API from bash: one company, decided by the run. */
export interface FilesCaller {
  companyId: string;
  tier: FilesTier;
  /** Only existing apps get files; what is stored under another name can be
   *  listed, read and deleted (a move there refuses until it is gone) */
  hasApp?: (name: string) => boolean;
  /** Company files changed (the dashboard refreshes) */
  onChange?: () => void;
  /** The files' size changed by this many bytes (ScopedFilesOptions.onSize) */
  onSize?: (delta: number) => void;
  /** DELETE moves the file to the trash, and this records it (trash.ts);
   *  without it a DELETE is immediate */
  trash?: (f: TrashedFile) => { id: string; line: string; purgeAt: string };
}

function scoped(env: FilesBindings, caller: Pick<FilesCaller, "companyId" | "tier" | "onSize" | "hasApp">, scope: FileScope): MovableFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new MovableFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId: caller.companyId, tier: caller.tier, scope, onSize: caller.onSize, appGone: () => scope.kind === "app" && !!caller.hasApp && !caller.hasApp(scope.app) });
}

/** A request body as one file: the body itself, or the first file of a
 *  multipart form (curl -F file=@x.pdf). */
async function uploadBody(request: Request, path: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_FILE_BYTES + 64 * 1024) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
  const tooLarge = new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
  const raw = await readCapped(request, MAX_FILE_BYTES + 64 * 1024, () => tooLarge);
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
    } catch {
      throw new FilesError(400, "Couldn't read the form. Upload the file as the body: curl -sS -T /tmp/x.pdf <url>.");
    }
    const file = [...form.values()].find((v): v is File => typeof v === "object" && v !== null && "arrayBuffer" in (v as any));
    if (!file) throw new FilesError(400, "The form has no file. Use curl -sS -T /tmp/x.pdf <url>.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_FILE_BYTES) throw tooLarge;
    return { bytes, contentType: contentTypeFor(path, file.type, false) };
  }
  if (raw.byteLength > MAX_FILE_BYTES) throw tooLarge;
  // curl -d sends form encoding; that's never the file's own type
  const own = type && !type.startsWith("application/x-www-form-urlencoded") ? request.headers.get("content-type") : null;
  return { bytes: raw, contentType: contentTypeFor(path, own, false) };
}

/**
 * The files API, answered in-process for one company (mcp-files.ts calls
 * it in the company DO; the company AI's bash called it with curl):
 *   GET    /api/files/<path>            download (Range: bytes=<first>-<last>: that part, 206)
 *   GET    /api/files/<folder>/         the folder as JSON (?all=1: every file below it)
 *   PUT    /api/files/<path>            upload (the body, or a multipart file)
 *   PUT    /api/files/<path> + X-Copy-From: <path or apps/<app>/<env>/<path>>   copy on the server
 *   DELETE /api/files/<path>
 * and the same under /api/files/apps/<app>/<env>/.
 */
export async function handleFilesApi(env: FilesBindings, caller: FilesCaller, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== FILES_API_PATH && !url.pathname.startsWith(FILES_API_PATH + "/")) return json(404, { error: "Not found." });
  const t = parseFilesTarget(url.pathname.slice(FILES_API_PATH.length) || "/");
  if ("error" in t) return json(400, { error: t.error });
  const appMissing = (s: FileScope) => s.kind === "app" && caller.hasApp && !caller.hasApp(s.app);
  const method = request.method.toUpperCase();
  try {
    if (t.scope.kind === "app" && appMissing(t.scope) && (method === "PUT" || method === "POST" || !(await appFilesSize(env, caller.companyId, t.scope.app)).files)) return json(404, { error: `No app named "${t.scope.app}".` });
    const files = scoped(env, caller, t.scope);
    if (method === "GET" || method === "HEAD") {
      if (t.folder) {
        const all = url.searchParams.get("all") === "1";
        const out = await files.list({ prefix: t.path, cursor: url.searchParams.get("cursor") || undefined, limit: Number(url.searchParams.get("limit")) || undefined, folders: !all });
        return json(200, {
          folder: (t.scope.kind === "app" ? `apps/${t.scope.app}/${t.scope.env}/` : "") + t.path,
          files: out.files.map(infoJson),
          ...(out.folders ? { folders: out.folders } : {}),
          truncated: out.truncated,
          ...(out.cursor ? { cursor: out.cursor, next: `?cursor=${encodeURIComponent(out.cursor)}${all ? "&all=1" : ""}` } : {})
        });
      }
      // One part of it (readFile's pages of a text file, file-read.ts): Range: bytes=<first>-<last>
      const r = method === "GET" ? /^bytes=(\d{1,15})-(\d{1,15})$/.exec(request.headers.get("range") || "") : null;
      const range = r && Number(r[2]) >= Number(r[1]) ? { offset: Number(r[1]), length: Number(r[2]) - Number(r[1]) + 1 } : null;
      const f = method === "HEAD" ? await files.head(t.path) : await files.get(t.path, range ? { range } : {});
      if (!f) return json(404, { error: `No file ${t.path}.` });
      if (range) {
        const n = Math.max(0, Math.min(range.length, f.size - range.offset));
        return new Response("body" in f ? (f.body as ReadableStream) : null, { status: 206, headers: { "Content-Type": f.contentType, "Content-Length": String(n), "Content-Range": `bytes ${range.offset}-${range.offset + n - 1}/${f.size}`, "Cache-Control": "private, no-store" } });
      }
      return download(f, {});
    }
    if (method === "PUT" || method === "POST") {
      if (t.folder) return json(400, { error: "Give a file name to upload to (the path ends with a folder)." });
      const copy = request.headers.get("x-copy-from");
      // An app folder's image, font, PDF or audio (doc-files.ts): a deploy
      // keeps it as base64, so no larger than an upload may make it
      const appBinary = t.scope.kind === "company" && t.path.startsWith("apps/");
      let saved: FileInfo;
      if (copy) {
        request.body?.cancel().catch(() => {});
        const src = parseFilesTarget("/" + copy.trim().replace(/^\/+/, ""));
        if ("error" in src) return json(400, { error: `X-Copy-From: ${src.error}` });
        if (src.folder) return json(400, { error: "X-Copy-From must be a file, not a folder." });
        if (appMissing(src.scope)) return json(404, { error: `No app named "${(src.scope as { app: string }).app}".` });
        const from = scoped(env, caller, src.scope);
        if (appBinary) {
          const size = (await from.head(src.path))?.size ?? 0;
          if (size > MAX_IMAGE_BYTES) return json(413, { error: tooLargeForApp(size) });
        }
        saved = await files.copyFrom(from, src.path, t.path);
      } else {
        const { bytes, contentType } = await uploadBody(request, t.path);
        if (appBinary && bytes.byteLength > MAX_IMAGE_BYTES) return json(413, { error: tooLargeForApp(bytes.byteLength) });
        saved = await files.put(t.path, bytes, { contentType });
      }
      if (t.scope.kind === "company") caller.onChange?.();
      return json(200, {
        saved: infoJson(saved),
        ...(t.scope.kind === "company" ? { note: "Saved in company files: the founder sees it on their dashboard (Documents, Files). Point them there; don't send a public link." } : {})
      });
    }
    if (method === "DELETE") {
      if (t.folder) return json(400, { error: "Delete files one by one (give a file path)." });
      if (caller.trash) {
        if (!(await files.head(t.path))) return json(404, { error: `No file ${t.path}.` });
        const list = caller.trash;
        let item!: ReturnType<typeof list>;
        const moved = await files.trash(t.path, (f) => void (item = list(f)));
        if (!moved) return json(404, { error: `No file ${t.path}.` });
        if (t.scope.kind === "company") caller.onChange?.();
        return json(200, {
          deleted: trashedFileName(moved),
          trashed: [{ id: item.id, line: item.line }],
          note: `In the trash until ${item.purgeAt.slice(0, 10)} (it still counts toward the company's files, and their storage, until then); restoreFromTrash {id: "${item.id}"} puts it back.`
        });
      }
      const deleted = await files.delete(t.path);
      if (!deleted) return json(404, { error: `No file ${t.path}.` });
      if (t.scope.kind === "company") caller.onChange?.();
      return json(200, { deleted: t.path });
    }
    return json(405, { error: "Use GET (download, or list a folder ending in /), PUT (upload: curl -T file), or DELETE." });
  } catch (e) {
    return errorResponse(e);
  }
}

/** The trash's handler for files (trash.ts). Every key it touches is this
 *  company's: the entry's own trash key, and a path in a scope of this
 *  company. `appHere`: the app exists, or is in the trash itself (its
 *  file stays in the trash until the app is back: stored now, it would
 *  outlive the app). */
export function fileTrashHandler(env: FilesBindings, companyId: string, appHere: (name: string) => boolean | "trashed"): TrashHandler {
  const entry = (row: { id: string; data: string }) => {
    let d: any = {};
    try {
      d = JSON.parse(row.data || "{}");
    } catch {}
    const key = trashFileKey(companyId, row.id);
    if (d.key !== key) throw new FilesError(400, "This trash entry isn't a file of this company.");
    const scope = d.scope as FileScope;
    const prefix = scopePrefix(companyId, scope);
    const path = String(d.path || "");
    const bad = filePathError(path);
    if (bad) throw new FilesError(400, bad);
    return { key, scope, prefix, path };
  };
  return {
    async restore(row) {
      if (!env.FILES) return { error: "Files aren't available right now." };
      let e;
      try {
        e = entry(row);
      } catch (err) {
        return { error: String((err as Error)?.message || err) };
      }
      const { scope } = e;
      const refused = () => {
        const here = scope.kind !== "app" || appHere(scope.app);
        if (scope.kind !== "app" || here === true) return null;
        return { error: here ? `The app ${scope.app} is in the trash: restore the app first, then this file.` : `The app ${scope.app} doesn't exist anymore, so its file can't come back.` };
      };
      const no = refused();
      if (no) return no;
      if (!(await env.FILES.head(e.key))) return { error: "The file isn't in the trash anymore." };
      // Its path, or "name (2).ext" when another file took it meanwhile (the
      // write is conditional; the same file there is an earlier try's)
      const slash = e.path.lastIndexOf("/");
      const file = e.path.slice(slash + 1);
      const dot = file.lastIndexOf(".");
      const [base, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, ""];
      for (let n = 1; n <= 20; n++) {
        const path = n === 1 ? e.path : `${e.path.slice(0, slash + 1)}${base} (${n})${ext}`;
        // With " (2)" it may pass a limit: then nobody could open or delete it
        if (filePathError(path) || new TextEncoder().encode(e.prefix + path).byteLength > MAX_KEY_BYTES) return { error: "A newer file has this name, and the name is too long to add a number: rename or delete the newer one first." };
        // (deleted since the start of this restore?)
        const gone = refused();
        if (gone) return gone;
        const moved = await moveObject(env, e.key, e.prefix + path, { onlyIfAbsent: true, resume: true });
        if (moved === "taken") continue;
        if (moved === "changed") return { error: "The file changed in the trash meanwhile. Try again." };
        if (!moved) return { error: "The file isn't in the trash anymore." };
        const name = trashedFileName({ scope: e.scope, path });
        return { restored: `file ${name}`, path: name, ...(path !== e.path ? { note: `A newer file has the old name, so it came back as ${name}.` } : {}) };
      }
      return { error: "There are already many files with this name: rename or delete one first." };
    },
    async purge(row) {
      if (!env.FILES) throw new Error("Files aren't available right now.");
      let key: string;
      try {
        key = entry(row).key;
      } catch {
        // Not a file of this company: nothing of ours to delete
        return;
      }
      await env.FILES.delete(key);
      await forgetObjects(fileIndex(env, companyId), [key]);
    }
  };
}

