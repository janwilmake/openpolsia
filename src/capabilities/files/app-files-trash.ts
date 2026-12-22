// deleteFile {folder} on an app's own files (apps/<app>/preview/ or
// production/, env.FILES in R2): they go to the trash within one bash
// command's limits (MAX_FILE_STEPS files, MAX_FILE_STEP_BYTES: each is
// streamed into the trash), as one entry of the kind a bash command leaves
// (shell/save.ts savePlan, kind "command": each file kept under its own
// trash key, all of them back with one restoreFromTrash, gone for good
// after TRASH_DAYS). Until 22 Dec 2026 such a folder answered "No
// documents" (only documents and the app folder's images went), so an app
// with many files couldn't be made smaller from the chat. A folder with
// more: the same call again takes the next ones.
import type { StoreCtx } from "../shell/save";
import { savePlan, emptyPlan } from "../shell/save";
import { MAX_FILE_STEPS, MAX_FILE_STEP_BYTES } from "../shell/plan";
import { STILL_RUNNING, oneAtATime } from "../shell/queue";
import { trashData, trashRow } from "../../platform/trash";
import { parseFilesTarget, scopePrefix, trashFileKey } from "./files";

/** Its answer: what deleteDocuments answers, and more when the folder has
 *  more files than one call takes. */
export type AppFolderTrashed = { trashed: { id: string; line: string }[]; count: number; deleted: string[]; restoreUntil: string; more?: string } | { error: string };

const APP_FILES = /^apps\/[^/]+\/(preview|production)(\/|$)/;

/** The app files in `folder` (up to `max`, and MAX_FILE_STEP_BYTES of them;
 *  one larger file goes on its own) into the trash. Null: the folder isn't
 *  an app's files, or none are there (documents may be). */
export async function trashAppFilesFolder(ctx: StoreCtx, folder: string, by: string, max = MAX_FILE_STEPS): Promise<AppFolderTrashed | null> {
  const f = String(folder || "").trim().replace(/^\/+|\/+$/g, "");
  const bucket = ctx.env?.FILES;
  if (!APP_FILES.test(f) || !bucket) return null;
  const t = parseFilesTarget("/" + (f + "/").split("/").map(encodeURIComponent).join("/"));
  if ("error" in t) return { error: t.error };
  if (t.scope.kind !== "app") return null;
  const scope = t.scope;
  const base = scopePrefix(ctx.companyId, scope);
  const list = await bucket.list({ prefix: base + t.path, limit: Math.min(Math.max(max, 1), MAX_FILE_STEPS) });
  if (!list.objects.length) return null;
  let bytes = 0;
  const taken = list.objects.filter((o, i) => (bytes += o.size) <= MAX_FILE_STEP_BYTES || i === 0);
  const paths = taken.map((o) => o.key.slice(base.length));
  const plan = emptyPlan();
  plan.files.remove = paths.map((path) => ({ scope, path }));
  const shown = (p: string) => `apps/${scope.app}/${scope.env}/${p}`;
  const name = `Deleted ${paths.length === 1 ? shown(paths[0]) : `${paths.length} files in ${f}/`}`;
  // (not between the steps of a bash command: queue.ts)
  const saved = await oneAtATime(ctx.companyId, () => savePlan(ctx, plan, { name, by, mark: null }));
  if (!saved) return { error: STILL_RUNNING };
  if ("error" in saved) {
    // Part of it stayed in the trash (save.ts takeBack): say how much, and the entry that puts it back
    const id = /restoreFromTrash \{id: "([^"]+)"\}/.exec(saved.error)?.[1];
    const row = id ? trashRow(ctx.sql, id) : null;
    if (!row) return { error: `Nothing was deleted: ${saved.error}` };
    const kept = trashData<{ files?: { kept?: { id: string }[] } }>(row).files?.kept ?? [];
    const there = (await Promise.all(kept.map((k) => bucket.head(trashFileKey(ctx.companyId, k.id))))).filter(Boolean).length;
    return { error: `${there} of ${paths.length} files went to the trash before it stopped; the others are still there. restoreFromTrash {id: "${id}"} puts them back. (${saved.error})` };
  }
  if ("conflicts" in saved) return { error: "Nothing was deleted: another call changed files there meanwhile. Try again." };
  if (!saved.trashed) return { error: "Nothing was deleted. Try again." };
  const row = trashRow(ctx.sql, saved.trashed.id);
  return {
    trashed: [saved.trashed],
    count: paths.length,
    deleted: paths.slice(0, 50).map(shown),
    restoreUntil: row?.purge_at ?? new Date().toISOString(),
    ...(list.truncated || taken.length < list.objects.length ? { more: `${f}/ has more files: the same call again puts the next ones in the trash.` } : {})
  };
}
