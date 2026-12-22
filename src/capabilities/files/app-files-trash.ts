// deleteFile {folder} on an app's own files (apps/<app>/preview/ or
// production/, env.FILES in R2): they go to the trash, MAX_TRASH_DOCUMENTS
// at a time, as one entry of the kind a bash command leaves
// (shell/save.ts savePlan, kind "command": each file kept under its own
// trash key, all of them back with one restoreFromTrash, gone for good
// after TRASH_DAYS). Until 22 Dec 2026 such a folder answered "No
// documents" (only documents and the app folder's images went), so an app
// with many files couldn't be made smaller from the chat. A folder with
// more: the same call again takes the next ones.
import type { StoreCtx } from "../shell/save";
import { savePlan, emptyPlan } from "../shell/save";
import { STILL_RUNNING, oneAtATime } from "../shell/queue";
import { MAX_TRASH_DOCUMENTS, trashRow } from "../../platform/trash";
import { parseFilesTarget, scopePrefix } from "./files";

/** Its answer: what deleteDocuments answers, and more when the folder has
 *  more files than one call takes. */
export type AppFolderTrashed = { trashed: { id: string; line: string }[]; count: number; deleted: string[]; restoreUntil: string; more?: string } | { error: string };

const APP_FILES = /^apps\/[^/]+\/(preview|production)(\/|$)/;

/** The app files in `folder` (up to `max`) into the trash. Null: the folder
 *  isn't an app's files, or none are there (documents may be). */
export async function trashAppFilesFolder(ctx: StoreCtx, folder: string, by: string, max = MAX_TRASH_DOCUMENTS): Promise<AppFolderTrashed | null> {
  const f = String(folder || "").trim().replace(/^\/+|\/+$/g, "");
  const bucket = ctx.env?.FILES;
  if (!APP_FILES.test(f) || !bucket) return null;
  const t = parseFilesTarget("/" + (f + "/").split("/").map(encodeURIComponent).join("/"));
  if ("error" in t) return { error: t.error };
  if (t.scope.kind !== "app") return null;
  const scope = t.scope;
  const base = scopePrefix(ctx.companyId, scope);
  const list = await bucket.list({ prefix: base + t.path, limit: Math.min(Math.max(max, 1), MAX_TRASH_DOCUMENTS) });
  if (!list.objects.length) return null;
  const paths = list.objects.map((o) => o.key.slice(base.length));
  const plan = emptyPlan();
  plan.files.remove = paths.map((path) => ({ scope, path }));
  const shown = (p: string) => `apps/${scope.app}/${scope.env}/${p}`;
  const name = `Deleted ${paths.length === 1 ? shown(paths[0]) : `${paths.length} files in ${f}/`}`;
  // (not between the steps of a bash command: queue.ts)
  const saved = await oneAtATime(ctx.companyId, () => savePlan(ctx, plan, { name, by, mark: null }));
  if (!saved) return { error: STILL_RUNNING };
  if ("error" in saved) return { error: `Nothing was deleted: ${saved.error}` };
  if ("conflicts" in saved) return { error: "Nothing was deleted: another call changed files there meanwhile. Try again." };
  if (!saved.trashed) return { error: "Nothing was deleted. Try again." };
  const row = trashRow(ctx.sql, saved.trashed.id);
  return {
    trashed: [saved.trashed],
    count: paths.length,
    deleted: paths.slice(0, 50).map(shown),
    restoreUntil: row?.purge_at ?? new Date().toISOString(),
    ...(list.truncated ? { more: `${f}/ has more files: the same call again puts the next ${MAX_TRASH_DOCUMENTS} in the trash.` } : {})
  };
}
