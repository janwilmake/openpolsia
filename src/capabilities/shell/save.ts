// What one bash command changed, saved in one go (savePlan), and undone in
// one go (commandTrashHandler: restoreFromTrash of the trash entry the
// command left). Documents and files of R2 together:
//
//   1. what another call changed meanwhile is looked for: then nothing is
//      saved
//   2. the files (R2, over the network): what goes or is replaced to the
//      trash, then the copies and new files, then the moves. Each step can
//      be taken back, and is when a later one fails
//   3. the documents, with 1 again, in one transaction of the object's
//      SQLite
//
// The trash entry (kind "command") holds the documents as they were
// (trash_document), the files (trash keys of their own) and a list of what
// was moved and added. With files it is written before step 2, so a command
// the platform cut off halfway can still be undone. An undo is a plan too:
// what it replaces goes to an entry of its own.
import type { ToolContext } from "../../mcp/tools/context";
import { MCP_DOC_SOURCE, documentSource, type NotSaved } from "../../platform/doc-store";
import { STILL_RUNNING, oneAtATime } from "./queue";
import { addTrash, inTrash, newTrashId, trashData, trashRow, type RestoreResult, type TrashHandler, type Trashed } from "../../platform/trash";
import { MovableFiles, isCopyOf, moveObject } from "../files/copy-object";
import { FilesError, RECONCILE_GRACE_MS, scopePrefix, trashFileKey, type FileScope } from "../files/files";
import { fileTrashHandler } from "../files/files-api";
import { fileIndex } from "../files/file-index";

/** What saving needs of the tools' context */
export type StoreCtx = Pick<ToolContext, "sql" | "db" | "env" | "companyId" | "apps" | "paidSubscriber" | "transact">;

export interface FilePlace {
  scope: FileScope;
  path: string;
}
/** A document's new content: text (an image's as base64), what document
 *  `doc` held before this plan, or what a trash entry keeps under `doc` */
export type DocContent = { text: string } | { doc: string } | { trash: string; doc: string };
export interface Plan {
  docs: {
    remove: string[];
    move: { id: string; title: string }[];
    /** source: where it comes from (documentSource); undefined: the copied
     *  document's own, else the agent's */
    write: { id: string; content: DocContent; source?: string | null }[];
    add: { id: string; title: string; content: DocContent; createdAt?: string; source?: string | null }[];
  };
  files: {
    remove: FilePlace[];
    move: { from: FilePlace; to: FilePlace }[];
    /** New bytes, a copy of a file, or one out of a trash entry (its key's id) */
    put: { to: FilePlace; data?: Uint8Array; copy?: FilePlace; kept?: { id: string; type?: string } }[];
  };
  /** What the plan was made from; without it (an undo) what is in the way
   *  goes to the trash */
  expect?: {
    docs: Map<string, { rev: number; title: string }>;
    /** Paths without a document then */
    free: string[];
    files: Map<string, { ver: string; path: string }>;
  };
}
export const emptyPlan = (): Plan => ({ docs: { remove: [], move: [], write: [], add: [] }, files: { remove: [], move: [], put: [] } });

interface EntryData {
  moves: { id: string; from: string; to: string }[];
  added: string[];
  files: {
    kept: (FilePlace & { id: string; type?: string })[];
    /** ver: which file it is (it keeps it when it moves). parked: the trash
     *  key it waits under while another one leaves its new place */
    moved: { from: FilePlace; to: FilePlace; ver?: string; parked?: string }[];
    made: FilePlace[];
  };
}

export type Saved = { trashed?: Trashed } | { conflicts: NotSaved[] } | { error: string };

const shown = (f: FilePlace) => (f.scope.kind === "app" ? `apps/${f.scope.app}/${f.scope.env}/` : "") + f.path;
const CHANGED = "another call changed it while the command ran";

class Conflict extends Error {
  constructor(public path: string) {
    super(CHANGED);
  }
}

export const fileKey = (companyId: string, f: FilePlace) => scopePrefix(companyId, f.scope) + f.path.normalize("NFC");

/** The company's index of stored files (file-index.ts) */
const indexOf = (ctx: StoreCtx) => fileIndex({ DB: ctx.db, COMPANY_DO: ctx.env?.COMPANY_DO }, ctx.companyId);

/** The stored files at these keys, with their version. */
async function fileVersions(ctx: StoreCtx, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const row of await indexOf(ctx).rows(keys)) out.set(row.key, row.ver);
  return out;
}

/** The documents that aren't as the plan expects (no await in here: what
 *  follows it at once can rely on it). */
function documentConflicts(sql: any, plan: Plan): NotSaved[] {
  const out: NotSaved[] = [];
  if (!plan.expect) return out;
  for (const [id, was] of plan.expect.docs) {
    const r = [...sql.exec("SELECT d.title, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", id)][0] as { title: string; rev: number } | undefined;
    if (!r || Number(r.rev) !== was.rev) out.push({ path: was.title, reason: r ? CHANGED : "another call deleted it while the command ran" });
  }
  for (const title of plan.expect.free) {
    if ([...sql.exec("SELECT 1 FROM document WHERE title = ? LIMIT 1", title)][0]) out.push({ path: title, reason: "another call made it while the command ran" });
  }
  return out;
}

/** Save a plan, or nothing of it. `name`: the trash entry's line. */
export async function savePlan(ctx: StoreCtx, plan: Plan, o: { name: string; by: string; mark: string | null }): Promise<Saved> {
  const { sql } = ctx;
  const { docs, files } = plan;
  const key = (f: FilePlace) => fileKey(ctx.companyId, f);
  const entry = newTrashId();
  const data: EntryData = { moves: [], added: docs.add.map((d) => d.id), files: { kept: [], moved: [], made: [] } };
  const keeps = docs.remove.length + docs.write.length + docs.move.length + files.remove.length + files.move.length > 0;
  const early = documentConflicts(sql, plan);
  if (early.length) return { conflicts: early };

  // ---------- The files ----------
  const back: (() => Promise<unknown>)[] = [];
  let recorded = false;
  /** Take the files' steps back. What can't be stays in the trash entry. */
  const takeBack = async (): Promise<string> => {
    let stuck = false;
    for (const step of back.reverse()) {
      try {
        await step();
      } catch (e) {
        stuck = true;
        console.error("bash: a file step couldn't be taken back", String(e).slice(0, 200));
      }
    }
    if (recorded && !stuck) sql.exec("DELETE FROM trash WHERE id = ?", entry);
    if (!stuck) return "";
    return recorded ? ` Part of it couldn't be taken back: restoreFromTrash {id: "${entry}"} does.` : " Some of the files it wrote couldn't be taken back: listFiles shows them.";
  };
  if (files.remove.length + files.move.length + files.put.length) {
    const bucket = ctx.env?.FILES;
    if (!bucket) return { error: "Files aren't available here." };
    const env = { FILES: bucket, DB: ctx.db, COMPANY_DO: ctx.env?.COMPANY_DO };
    const scoped = (scope: FileScope) =>
      new MovableFiles({ bucket, db: ctx.db, companies: ctx.env?.COMPANY_DO, companyId: ctx.companyId, tier: ctx.paidSubscriber ? "paid" : "free", scope, onSize: (delta) => ctx.apps?.noteFilesDelta(delta) });
    const targets = [...files.put.map((p) => p.to), ...files.move.map((m) => m.to)];
    // The files themselves, before their rows: one written after this isn't
    // the one that is moved below, whatever its row says
    const seen = new Map(await Promise.all([...new Set([...files.remove, ...targets, ...files.move.map((m) => m.from)].map(key))].map(async (k) => [k, await bucket.head(k)] as const)));
    const rows = await indexOf(ctx).rows([...files.remove, ...targets, ...files.move.map((m) => m.from), ...files.put.flatMap((p) => (p.copy ? [p.copy] : []))].map(key).concat(files.put.flatMap((p) => (p.kept ? [trashFileKey(ctx.companyId, p.kept.id)] : []))));
    const now = new Map(rows.map((r) => [r.key, r.ver]));
    // A new row with another size than the file: an upload's, counted and not
    // stored yet. (An old one is only wrong, until the reconcile)
    const uploading = new Set(rows.filter((r) => seen.get(r.key) && seen.get(r.key)!.size !== r.size && Date.now() - Date.parse(r.updated_at) <= RECONCILE_GRACE_MS).map((r) => r.key));
    if (plan.expect) {
      const conflicts: NotSaved[] = [];
      for (const [k, was] of plan.expect.files) if (now.get(k) !== was.ver) conflicts.push({ path: was.path, reason: now.has(k) ? CHANGED : "another call deleted it while the command ran" });
      for (const t of targets) if (now.has(key(t)) && !plan.expect.files.has(key(t))) conflicts.push({ path: shown(t), reason: "another call made it while the command ran" });
      if (conflicts.length) return { conflicts };
    }
    const moving = new Set(files.move.map((m) => key(m.from)));
    const wanted = new Set(targets.map(key));
    const gone = new Map(files.remove.map((f) => [key(f), f]));
    // A file where another one goes: to the trash too
    for (const t of targets) if (now.has(key(t)) && !moving.has(key(t))) gone.set(key(t), t);
    data.files = {
      kept: [...gone.values()].map((f) => ({ scope: f.scope, path: f.path, id: newTrashId() })),
      moved: files.move.map((m) => ({ from: m.from, to: m.to, ver: now.get(key(m.from)), ...(wanted.has(key(m.from)) ? { parked: newTrashId() } : {}) })),
      made: files.put.map((p) => p.to)
    };
    if (keeps || data.files.kept.length) {
      addTrash(sql, { id: entry, kind: "command", name: o.name, data: { ...data, moves: [], added: [], running: true }, by: o.by });
      recorded = true;
    }
    /** Where what was at a key at first is now */
    const at = new Map<string, string>();
    const move = async (from: string, to: string, path: string) => {
      const first = [...at].find(([, now]) => now === from)?.[0] ?? from;
      if (first === from && uploading.has(from)) throw new Conflict(path);
      let done = false;
      back.push(async () => {
        const [was, copy] = await Promise.all([bucket.head(from), bucket.head(to)]);
        // Gone since (another call has it), or not moved after all
        if (!copy || (!done && was && isCopyOf(copy, was))) return;
        const b = await moveObject(env, to, from, { onlyIfAbsent: true });
        if (!b || typeof b === "string") throw new Error("its place was taken meanwhile");
        at.set(first, from);
      });
      // (written or deleted by another call since the look: a conflict)
      const only = first === from ? seen.get(from) : undefined;
      const r = await moveObject(env, from, to, { onlyIfAbsent: true, ver: now.get(first), ...(only ? { only } : {}) });
      if (!r || typeof r === "string") {
        back.pop();
        throw new Conflict(path);
      }
      done = true;
      at.set(first, to);
      return r;
    };
    try {
      for (const f of data.files.kept) {
        // Into the trash: no write of today's limit (a delete; a free app's
        // own writes share that limit, and a big rm would use it up)
        const r = await move(key(f), trashFileKey(ctx.companyId, f.id), shown(f));
        f.type = r.httpMetadata?.contentType;
      }
      for (const m of data.files.moved) if (m.parked) await move(key(m.from), trashFileKey(ctx.companyId, m.parked), shown(m.from));
      for (const p of files.put) {
        const to = scoped(p.to.scope);
        if (p.kept) {
          await move(trashFileKey(ctx.companyId, p.kept.id), key(p.to), shown(p.to));
          continue;
        }
        if (await bucket.head(key(p.to))) throw new Conflict(shown(p.to));
        if (p.data) await to.put(p.to.path, p.data);
        else {
          const from = key(p.copy!);
          if (!(await to.copyKey(at.get(from) ?? from, p.to.path))) throw new Conflict(shown(p.copy!));
        }
        back.push(() => to.delete(p.to.path));
      }
      for (const m of data.files.moved) {
        await scoped(m.to.scope).op("write");
        await move(m.parked ? trashFileKey(ctx.companyId, m.parked) : key(m.from), key(m.to), shown(m.to));
      }
    } catch (e) {
      const rest = await takeBack();
      if (e instanceof Conflict && !rest) return { conflicts: [{ path: e.path, reason: CHANGED }] };
      if (!(e instanceof FilesError || e instanceof Conflict)) console.error("bash: files not saved", String((e as Error)?.stack || e).slice(0, 300));
      return { error: (e instanceof FilesError || e instanceof Conflict ? e.message : "the files couldn't be stored right now, try again") + rest };
    }
  }

  // ---------- The documents (no await from here) ----------
  const conflicts = documentConflicts(sql, plan);
  if (conflicts.length) {
    const rest = await takeBack();
    return rest ? { error: CHANGED + "." + rest } : { conflicts };
  }
  try {
    const write = () => {
      const saved = new Set([...docs.remove, ...docs.write.map((w) => w.id)]);
      const sources = new Map([...new Set([...docs.write, ...docs.add].flatMap((d) => ("doc" in d.content && !("trash" in d.content) ? [d.content.doc] : [])).concat(docs.move.map((m) => m.id)))].map((id) => [id, documentSource(sql, id)]));
      for (const id of saved)
        sql.exec("INSERT INTO trash_document (trash_id, id, title, content, created_at, source) SELECT ?, d.id, d.title, d.content, d.created_at, s.host FROM document d LEFT JOIN document_source s ON s.id = d.id WHERE d.id = ?", entry, id);
      const mark = (id: string, source: string | null) => {
        if (source) sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, source, new Date().toISOString());
      };
      const sourceOf = (d: { content: DocContent; source?: string | null }) => (d.source !== undefined ? d.source : (("doc" in d.content ? sources.get(d.content.doc) : null) ?? o.mark));
      /** The content as an SQL expression, with its values */
      const value = (c: DocContent): [string, unknown[]] =>
        "text" in c
          ? ["?", [c.text]]
          : "trash" in c
            ? ["(SELECT content FROM trash_document WHERE trash_id = ? AND id = ?)", [c.trash, c.doc]]
            : saved.has(c.doc)
              ? ["(SELECT content FROM trash_document WHERE trash_id = ? AND id = ?)", [entry, c.doc]]
              : ["(SELECT content FROM document WHERE id = ?)", [c.doc]];
      for (const id of docs.remove) sql.exec("DELETE FROM document WHERE id = ?", id);
      for (const m of docs.move) {
        const was = [...sql.exec("SELECT title FROM document WHERE id = ?", m.id)][0] as { title: string };
        // (with its old content in the entry, its old title is there too)
        if (!saved.has(m.id)) data.moves.push({ id: m.id, from: String(was.title), to: m.title });
        sql.exec("UPDATE document SET title = ? WHERE id = ?", m.title, m.id);
        mark(m.id, sources.get(m.id) ?? null);
      }
      for (const w of docs.write) {
        const source = sourceOf(w);
        const [q, v] = value(w.content);
        sql.exec(`UPDATE document SET content = ${q} WHERE id = ?`, ...v, w.id);
        mark(w.id, source);
      }
      for (const d of docs.add) {
        const source = sourceOf(d);
        const [q, v] = value(d.content);
        sql.exec(`INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ${q}, ?)`, d.id, d.title, ...v, d.createdAt || new Date().toISOString());
        mark(d.id, source);
      }
      if (recorded) sql.exec("UPDATE trash SET data = ? WHERE id = ?", JSON.stringify(data), entry);
      else if (keeps) addTrash(sql, { id: entry, kind: "command", name: o.name, data: { ...data }, by: o.by });
    };
    if (ctx.transact) ctx.transact(write);
    else write();
  } catch (e) {
    console.error("bash: documents not saved", String((e as Error)?.message || e).slice(0, 300));
    return { error: `the documents couldn't be saved, try again.${await takeBack()}` };
  }
  return recorded || keeps ? { trashed: { id: entry, line: o.name } } : {};
}

// ---------- Undo ----------

/** The trash's handler for what a bash command changed (trash.ts). */
export function commandTrashHandler(ctx: StoreCtx): TrashHandler {
  const { sql } = ctx;
  const read = (row: { data: string }): EntryData => {
    const d = trashData<Partial<EntryData>>(row);
    return { moves: d.moves || [], added: d.added || [], files: { kept: d.files?.kept || [], moved: d.files?.moved || [], made: d.files?.made || [] } };
  };
  const titleOf = (id: string) => ([...sql.exec("SELECT title FROM document WHERE id = ?", id)][0] as { title: string } | undefined)?.title;
  const purgeFile = async (f: FilePlace & { id: string }) => {
    if (!ctx.env?.FILES) throw new Error("Files aren't available right now.");
    const row = { id: f.id, data: JSON.stringify({ key: trashFileKey(ctx.companyId, f.id), scope: f.scope, path: f.path }) };
    await fileTrashHandler({ FILES: ctx.env.FILES, DB: ctx.db, COMPANY_DO: ctx.env.COMPANY_DO }, ctx.companyId, () => true).purge(row as Parameters<TrashHandler["purge"]>[0]);
  };
  type Row = Parameters<TrashHandler["restore"]>[0];
  return {
    // After a command that is being saved, with the entry as it is then
    async restore(row) {
      const undone = await oneAtATime(ctx.companyId, async () => {
        const now = trashRow(sql, row.id);
        return now ? undo(now) : { error: "That command wasn't saved after all: there is nothing to undo." };
      });
      return undone ?? { error: STILL_RUNNING };
    },
    async purge(row) {
      const { kept, moved } = read(row).files;
      for (const f of [...kept, ...moved.flatMap((m) => (m.parked ? [{ ...m.from, id: m.parked }] : []))]) await purgeFile(f);
      sql.exec("DELETE FROM trash_document WHERE trash_id = ?", row.id);
    }
  };
  async function undo(row: Row): Promise<RestoreResult> {
    const d = read(row);
    const plan = emptyPlan();
    const notes: string[] = [];
    const lostFiles: EntryData["files"]["kept"] = [];
    // The files first: what is where now (an undo reads, then savePlan
    // reads again)
    const app = (f: FilePlace) => f.scope.kind !== "app" || !!ctx.apps?.hasApp(f.scope.app);
    const { kept, moved, made } = d.files;
    // A file put back now would outlive its app (files.ts fileTrashHandler)
    for (const f of [...kept, ...moved.map((m) => m.from)]) {
      if (f.scope.kind === "app" && !app(f) && inTrash(sql, "app", f.scope.app)) return { error: `The app ${f.scope.app} is in the trash: restore the app first, then this.` };
    }
    if (kept.length + moved.length + made.length) {
      const bucket = ctx.env?.FILES;
      if (!bucket) return { error: "Files aren't available right now." };
      const key = (f: FilePlace) => fileKey(ctx.companyId, f);
      const trashKey = (id: string) => trashFileKey(ctx.companyId, id);
      const now = await fileVersions(ctx, [...moved.flatMap((m) => [key(m.from), key(m.to)]), ...made.map(key), ...kept.map((k) => trashKey(k.id)), ...moved.flatMap((m) => (m.parked ? [trashKey(m.parked)] : []))]);
      const lost = [...kept, ...moved.map((m) => m.from)].filter((f) => !app(f));
      if (lost.length) notes.push(`${shown(lost[0])}${lost.length > 1 ? ` and ${lost.length - 1} more` : ""} can't come back: the app doesn't exist anymore.`);
      // Cut off before its own step: what is there is still the old file
      const asItWas = new Set(kept.filter((k) => !now.has(trashKey(k.id))).map(key));
      lostFiles.push(...kept.filter((k) => !app(k) && now.has(trashKey(k.id))));
      const stays = new Set(moved.map((m) => key(m.to)));
      for (const f of made) {
        if (!now.has(key(f)) || stays.has(key(f)) || asItWas.has(key(f))) continue;
        if (await bucket.head(key(f))) plan.files.remove.push({ scope: f.scope, path: f.path });
        // Cut off before it was stored: only its count is there
        else await indexOf(ctx).forget([key(f)]);
      }
      for (const m of moved) {
        if (!app(m.from)) continue;
        // Cut off while it waited: from where it waits. Not moved yet: it
        // is still at its place, and another file where it was to go
        if (m.parked && now.has(trashKey(m.parked))) plan.files.put.push({ to: m.from, kept: { id: m.parked } });
        else if (now.has(key(m.to)) && !asItWas.has(key(m.to)) && (now.get(key(m.to)) === m.ver || !now.has(key(m.from)))) plan.files.move.push({ from: m.to, to: m.from });
      }
      for (const k of kept) if (app(k) && now.has(trashKey(k.id))) plan.files.put.push({ to: { scope: k.scope, path: k.path }, kept: { id: k.id, type: k.type } });
    }
    // The documents
    const old = [...sql.exec("SELECT id, title, created_at, source FROM trash_document WHERE trash_id = ?", row.id)] as { id: string; title: string; created_at: string; source: string | null }[];
    const mine = new Set<string>();
    const titles: string[] = [];
    for (const r of old) {
      const now = titleOf(r.id);
      const content = { trash: row.id, doc: r.id };
      mine.add(r.id);
      titles.push(r.title);
      if (now === undefined) plan.docs.add.push({ id: r.id, title: r.title, createdAt: r.created_at, content, source: r.source });
      else {
        if (now !== r.title) plan.docs.move.push({ id: r.id, title: r.title });
        plan.docs.write.push({ id: r.id, content, source: r.source });
      }
    }
    let elsewhere = 0;
    for (const m of d.moves) {
      if (titleOf(m.id) !== m.to) {
        if (titleOf(m.id) !== m.from) elsewhere++;
        continue;
      }
      mine.add(m.id);
      titles.push(m.from);
      plan.docs.move.push({ id: m.id, title: m.from });
    }
    if (elsewhere) notes.push(`${elsewhere} moved document${elsewhere === 1 ? " was" : "s were"} moved or deleted again since: left as ${elsewhere === 1 ? "it is" : "they are"}.`);
    const remove = new Set(d.added.filter((id) => titleOf(id) !== undefined && !mine.has(id)));
    for (const t of titles) for (const r of [...sql.exec("SELECT id FROM document WHERE title = ?", t)] as { id: string }[]) if (!mine.has(String(r.id))) remove.add(String(r.id));
    plan.docs.remove.push(...remove);

    const out = await savePlan(ctx, plan, { name: `Undid: ${row.name}`.slice(0, 300), by: row.deleted_by, mark: null });
    if ("conflicts" in out) return { error: `Not undone: ${out.conflicts[0].path}: ${out.conflicts[0].reason}. Try again.` };
    if ("error" in out) return { error: `Not undone: ${out.error}` };
    for (const f of lostFiles) await purgeFile(f).catch((e) => console.error("bash: a lost file stayed in the trash", String(e).slice(0, 200)));
    return {
      restored: `the files as they were before the command (${row.name})`,
      ...(out.trashed ? { trashed: [out.trashed], undoNote: `What this undo replaced is in the trash: restoreFromTrash {id: "${out.trashed.id}"} puts it back.` } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {})
    };
  }
}

/** The mark for what an agent writes */
export const agentMark = (ctx: Pick<ToolContext, "mcp">) => (ctx.mcp ? MCP_DOC_SOURCE : null);
