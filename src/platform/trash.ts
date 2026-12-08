// The trash: what the AI deletes (an app, a file, a repo, documents) is
// kept for TRASH_DAYS and can be put back, by the AI (restoreFromTrash) and
// by the founder (the Trash box on the dashboard, or "Undo" on the line the
// chat shows). Safety by undo, not by approval: deleting needs no card.
//
// One row per deletion in the company DO (table trash), so a company only
// ever sees, restores or purges its own. What a deletion keeps, by kind:
//
//   app       the app row (its versions, files, logs, script runs, its
//             databases: Durable Objects and facets, its files in R2, its
//             custom domain rows and its live-payment rules stay where they
//             are). The app isn't served: no row in `app`, so visitors,
//             crons and alarms find nothing (an object's alarm waits).
//             apps.ts: deleteApp, restoreTrashedApp, purgeTrashedApp.
//   file      the R2 object, moved to <companyId>/trash/<id> (files.ts).
//   repo      the repo row; the Artifacts repo and its history stay
//             (repos.ts: trashRepo).
//   document  the documents, copied into trash_document (here).
//
// A name in the trash stays taken (an app, a repo) until it is restored or
// purged. Purging (the company DO's alarm, purgeDue) deletes for good what
// was kept, after TRASH_DAYS; a purge that fails is tried again an hour
// later. The founder can also purge one item at once ("Delete now").
//
// This module only knows the table and the documents; each other kind
// brings its own TrashHandler (apps.ts, files.ts, repos.ts), wired in
// tools/context.ts (companyTrash).

import { tool } from "ai";
import { z } from "zod/v4";

export const TRASH_DAYS = 7;
/** A purge that failed is tried again after this long. */
const PURGE_RETRY_MS = 60 * 60_000;
/** Documents one deleteDocuments call may take. */
export const MAX_TRASH_DOCUMENTS = 500;

export const TRASH_KINDS = ["app", "file", "repo", "document"] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export const TRASH_SQL = `
  CREATE TABLE IF NOT EXISTS trash (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    deleted_by TEXT NOT NULL DEFAULT 'ai',
    deleted_at TEXT NOT NULL,
    purge_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS trash_by_purge ON trash (purge_at);
  CREATE INDEX IF NOT EXISTS trash_by_name ON trash (kind, name);
  CREATE TABLE IF NOT EXISTS delete_budget (
    id TEXT PRIMARY KEY,
    apps INTEGER NOT NULL,
    repos INTEGER NOT NULL,
    documents INTEGER NOT NULL,
    files INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trash_document (
    trash_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    source TEXT,
    PRIMARY KEY (trash_id, id)
  );
`;

export interface TrashRow {
  id: string;
  kind: TrashKind;
  name: string;
  data: string;
  deleted_by: string;
  deleted_at: string;
  purge_at: string;
}

/** What a deletion returns to the AI, and what the chat shows as one line
 *  with an Undo button (any tool result with `trashed`, see trash-box.ts). */
export interface Trashed {
  id: string;
  line: string;
}

export const newTrashId = () => crypto.randomUUID();

/** "Deleted app shop", "Deleted 3 documents in apps/old/", "Replaced 2
 *  documents by restoring shop to 1a2b3c4" (a Git restore, repos.ts). */
export function trashLine(kind: TrashKind, name: string): string {
  if (kind === "document" && /^\d+ documents? replaced by /.test(name)) return `Replaced ${name.replace(" replaced by ", " by ")}`;
  return kind === "document" && /^\d+ documents\b/.test(name) ? `Deleted ${name}` : `Deleted ${kind} ${name}`;
}

/** What one run (a chat turn, a task) may delete before it has to ask the
 *  founder in chat: a run that read something hostile can't empty the
 *  company. Tasks a run creates share its budget (task.delete_budget), so
 *  making tasks doesn't make more; a budget row is dropped after
 *  BUDGET_KEEP_DAYS (a routine made by a run then starts afresh). */
export const DELETE_LIMITS = { apps: 3, repos: 1, documents: 100, files: 20 } as const;
export type DeleteKind = keyof typeof DELETE_LIMITS;
const BUDGET_KEEP_DAYS = 30;
export interface DeleteBudget {
  /** Its row in delete_budget (tasks made by the run carry it) */
  id: string;
  left(kind: DeleteKind): number;
  /** Take n; false (nothing taken) when fewer are left */
  take(kind: DeleteKind, n: number): boolean;
  /** Give back n taken for something that then didn't happen */
  give(kind: DeleteKind, n: number): void;
}
/** A budget: kept in the DO's delete_budget when `sql` is given (shared by
 *  every run with that id), else in memory. `unlocked`: the founder
 *  confirmed an unlock link for this connection (delete-unlock.ts): no
 *  count for now. */
export function newDeleteBudget(sql?: any, id: string = crypto.randomUUID(), unlocked = false): DeleteBudget {
  if (unlocked) return { id, left: () => Number.MAX_SAFE_INTEGER, take: () => true, give: () => {} };
  const mem: Record<DeleteKind, number> = { ...DELETE_LIMITS };
  let stored = !!sql;
  let made = false;
  const row = (): Record<DeleteKind, number> | null => {
    if (!stored) return null;
    try {
      if (!made) {
        made = true;
        const now = Date.now();
        sql.exec("DELETE FROM delete_budget WHERE created_at < ?", new Date(now - BUDGET_KEEP_DAYS * 86400_000).toISOString());
        sql.exec(
          "INSERT OR IGNORE INTO delete_budget (id, apps, repos, documents, files, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          id, DELETE_LIMITS.apps, DELETE_LIMITS.repos, DELETE_LIMITS.documents, DELETE_LIMITS.files, new Date(now).toISOString()
        );
      }
      const r = [...sql.exec("SELECT apps, repos, documents, files FROM delete_budget WHERE id = ?", id)][0] as Record<DeleteKind, number> | undefined;
      if (r) return r;
    } catch {}
    // No table here (a test, a stub): in memory
    stored = false;
    return null;
  };
  return {
    id,
    left: (kind) => Number((row() || mem)[kind]) || 0,
    take(kind, n) {
      if (row()) {
        try {
          return [...sql.exec(`UPDATE delete_budget SET ${kind} = ${kind} - ? WHERE id = ? AND ${kind} >= ? RETURNING id`, n, id, n)].length > 0;
        } catch {
          return false;
        }
      }
      if (mem[kind] < n) return false;
      mem[kind] -= n;
      return true;
    },
    give(kind, n) {
      if (row()) {
        try {
          sql.exec(`UPDATE delete_budget SET ${kind} = MIN(${kind} + ?, ?) WHERE id = ?`, n, DELETE_LIMITS[kind], id);
        } catch {}
        return;
      }
      mem[kind] = Math.min(mem[kind] + n, DELETE_LIMITS[kind]);
    }
  };
}
const KIND_WORDS: Record<DeleteKind, string> = { apps: "apps", repos: "repo", documents: "documents", files: "files" };
/** Why `n` more of a kind may not be deleted in this run (it takes them
 *  from the budget when they may), or null. */
/** A delete limit's refusal (limitMessage), as an answer carries it:
 *  nothing was deleted (mcp-tools.ts runs the call again when the founder
 *  unlocked deletes, or adds the unlock link) */
export const DELETE_LIMIT_MARK = /Not deleted: one connection may delete at most/;
export function spendDeletes(budget: DeleteBudget | undefined, kind: DeleteKind, n = 1): string | null {
  if (!budget || budget.take(kind, n)) return null;
  return limitMessage(kind, budget.left(kind));
}
/** The budget is per MCP connection and UTC day (mcp-tools.ts,
 *  deleteBudgetId): a new message doesn't renew it, the next day does. */
function limitMessage(kind: DeleteKind, left: number): string {
  return `Not deleted: one connection may delete at most ${DELETE_LIMITS[kind]} ${KIND_WORDS[kind]} a day (UTC)${left < DELETE_LIMITS[kind] ? `; ${left} left today` : ""}. More can go after 00:00 UTC, or once the founder confirms an unlock link: tell the founder what is still to delete, and don't try again before then.`;
}

export function trashRow(sql: any, id: string): TrashRow | undefined {
  return [...sql.exec("SELECT * FROM trash WHERE id = ?", String(id || ""))][0] as TrashRow | undefined;
}

export function trashData<T = Record<string, any>>(row: Pick<TrashRow, "data">): T {
  try {
    return JSON.parse(row.data || "{}") as T;
  } catch {
    return {} as T;
  }
}

/** The newest trash entry of a kind under this name (an app or a repo
 *  name stays taken while it is in the trash). */
export function inTrash(sql: any, kind: TrashKind, name: string): TrashRow | undefined {
  try {
    return [...sql.exec("SELECT * FROM trash WHERE kind = ? AND name = ? ORDER BY deleted_at DESC LIMIT 1", kind, name)][0] as TrashRow | undefined;
  } catch {
    // No trash table yet (made in ensureInit): nothing is in it
    return undefined;
  }
}

/** Put a deletion in the trash (the thing itself was already set aside by
 *  its module). Synchronous. */
export function addTrash(
  sql: any,
  input: { kind: TrashKind; name: string; data?: Record<string, unknown>; id?: string; by?: string },
  now = Date.now()
): Trashed & { purgeAt: string } {
  const id = input.id || newTrashId();
  const purgeAt = new Date(now + TRASH_DAYS * 86400_000).toISOString();
  sql.exec(
    "INSERT INTO trash (id, kind, name, data, deleted_by, deleted_at, purge_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id,
    input.kind,
    String(input.name).slice(0, 500),
    JSON.stringify(input.data || {}),
    input.by || "ai",
    new Date(now).toISOString(),
    purgeAt
  );
  return { id, line: trashLine(input.kind, input.name), purgeAt };
}

export interface TrashView {
  id: string;
  kind: TrashKind;
  name: string;
  line: string;
  deletedAt: string;
  deletedBy: string;
  purgeAt: string;
}

export function listTrash(sql: any): TrashView[] {
  return ([...sql.exec("SELECT id, kind, name, deleted_by, deleted_at, purge_at FROM trash ORDER BY deleted_at DESC LIMIT 200")] as TrashRow[]).map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    line: trashLine(r.kind, r.name),
    deletedAt: r.deleted_at,
    deletedBy: r.deleted_by,
    purgeAt: r.purge_at
  }));
}

// ---------- Restore and purge ----------

/** keep: refused for a reason that can pass (a plan limit, a name in use):
 *  the item gets more days in the trash, once. */
export type RestoreResult = { restored: string; note?: string; [k: string]: unknown } | { error: string; keep?: boolean; paywall?: string };

/** What a kind does to come back, or to go for good. A purge that throws
 *  is tried again later (the trash row stays). */
export interface TrashHandler {
  restore(row: TrashRow): RestoreResult | Promise<RestoreResult>;
  purge(row: TrashRow): void | Promise<void>;
}
export type TrashHandlers = Partial<Record<TrashKind, TrashHandler>>;

/** Trash ids being restored or purged right now (in this isolate): one at a time. */
const busy = new Set<string>();

export class CompanyTrash {
  constructor(
    private sql: any,
    private handlers: TrashHandlers
  ) {}

  list(): TrashView[] {
    return listTrash(this.sql);
  }

  /** Put one deletion back. The trash row goes only when it worked. */
  async restore(id: string): Promise<RestoreResult & { kind?: TrashKind; name?: string }> {
    const row = trashRow(this.sql, id);
    if (!row) return { error: `Nothing in the trash with id ${String(id || "").slice(0, 60)}: it was restored already, or deleted for good after ${TRASH_DAYS} days.` };
    const h = this.handlers[row.kind];
    if (!h) return { error: `A ${row.kind} can't be restored here.` };
    if (busy.has(row.id)) return { error: "This is being restored or deleted right now." };
    busy.add(row.id);
    try {
      let out: RestoreResult;
      try {
        out = await h.restore(row);
      } catch (e) {
        out = { error: `Restoring failed: ${String((e as Error)?.message || e).slice(0, 300)}` };
      }
      if ("error" in out) {
        if (!out.keep) return out;
        // Not lost meanwhile: 7 more days, once (then it goes as planned)
        const d = trashData(row);
        // A refusal for the plan keeps its marker (paywall.ts)
        const marker: { paywall?: string } = typeof out.paywall === "string" ? { paywall: out.paywall } : {};
        if (d.extended) return { error: `${out.error} It is deleted for good on ${row.purge_at.slice(0, 10)}.`, ...marker };
        const until = new Date(Math.max(Date.parse(row.purge_at), Date.now()) + TRASH_DAYS * 86400_000).toISOString();
        this.sql.exec("UPDATE trash SET purge_at = ?, data = ? WHERE id = ?", until, JSON.stringify({ ...d, extended: true }), row.id);
        return { error: `${out.error} It stays in the trash ${TRASH_DAYS} days longer, until ${until.slice(0, 10)}; tell the founder.`, ...marker };
      }
      // The handler may have removed the row already (an app: in one step
      // with putting it back)
      this.forget(row.id);
      return { ...out, kind: row.kind, name: row.name };
    } finally {
      busy.delete(row.id);
    }
  }

  /** Delete one item for good now (the founder's "Delete now", a due purge). */
  async purge(id: string, now = Date.now()): Promise<{ purged: string } | { error: string }> {
    const row = trashRow(this.sql, id);
    if (!row) return { error: "Nothing in the trash with that id." };
    if (busy.has(row.id)) return { error: "This is being restored or deleted right now." };
    busy.add(row.id);
    try {
      // Without its handler nothing is deleted: the row stays for later
      const h = this.handlers[row.kind];
      if (!h) throw new Error(`no handler for ${row.kind} here`);
      await h.purge(row);
      this.forget(row.id);
      return { purged: trashLine(row.kind, row.name) };
    } catch (e) {
      console.error(JSON.stringify({ trash_purge_failed: row.kind, error: String((e as Error)?.message || e).slice(0, 200) }));
      this.sql.exec("UPDATE trash SET purge_at = ? WHERE id = ?", new Date(now + PURGE_RETRY_MS).toISOString(), row.id);
      return { error: "It couldn't be deleted right now; it is tried again later." };
    } finally {
      busy.delete(row.id);
    }
  }

  /** The alarm: purge what is past its TRASH_DAYS (oldest first). */
  async purgeDue(now = Date.now(), max = 20): Promise<number> {
    const due = [...this.sql.exec("SELECT id FROM trash WHERE purge_at <= ? ORDER BY purge_at LIMIT ?", new Date(now).toISOString(), max)] as { id: string }[];
    let n = 0;
    for (const r of due) if ("purged" in (await this.purge(r.id, now))) n++;
    return n;
  }

  /** The company is deleted: everything in the trash goes now. */
  async purgeAll(): Promise<void> {
    for (const r of [...this.sql.exec("SELECT id FROM trash")] as { id: string }[]) await this.purge(r.id);
  }

  /** When the next purge is due (ms), or null. */
  nextPurgeAt(): number | null {
    const r = [...this.sql.exec("SELECT MIN(purge_at) AS at FROM trash")][0] as { at: string | null } | undefined;
    return r?.at ? Date.parse(r.at) : null;
  }

  private forget(id: string) {
    this.sql.exec("DELETE FROM trash_document WHERE trash_id = ?", id);
    this.sql.exec("DELETE FROM trash WHERE id = ?", id);
  }
}

// ---------- Documents ----------

/** The source of a document (doc-store.ts: one the company AI downloaded,
 *  or one an outside agent wrote) travels with it: a restored one is still
 *  marked as from outside. */
function sourceOf(sql: any, id: string): string | null {
  try {
    const r = [...sql.exec("SELECT host FROM document_source WHERE id = ?", id)][0] as { host: string } | undefined;
    return r ? String(r.host) : null;
  } catch {
    return null;
  }
}

/** deleteDocuments: documents by id, by path (title) and/or every document
 *  in a folder go to the trash together (one entry, restored together). */
export function trashDocuments(
  sql: any,
  input: { ids?: string[]; folder?: string; paths?: string[] },
  by = "ai",
  opts: {
    /** The entry's name instead of the titles or the count */
    name?: string;
    /** Restoring it replaces the documents that now have these titles, and
     *  removes the ones in `added` (an undo of a Git restore) */
    replace?: boolean;
    added?: string[];
    /** At most this many (a run's budget) */
    max?: number;
  } = {}
): { trashed: Trashed[]; count: number; deleted: string[]; restoreUntil: string; missing?: string[] } | { error: string } {
  const ids = [...new Set((input.ids || []).map((s) => String(s || "").trim()).filter(Boolean))];
  const folder = String(input.folder || "").trim().replace(/^\/+|\/+$/g, "");
  const paths = [...new Set((input.paths || []).map((s) => String(s || "").trim().replace(/^\/+/, "")).filter(Boolean))];
  if (!ids.length && !folder && !paths.length) return { error: "Give the documents' paths (as listFiles shows them) or ids, or a folder (e.g. apps/old-app)." };
  const rows = new Map<string, { id: string; title: string; content: string; created_at: string }>();
  const missing: string[] = [];
  for (const id of ids) {
    const d = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE id = ?", id)][0] as any;
    if (d) rows.set(d.id, d);
    else missing.push(id);
  }
  // A path: every document with that title (there may be more than one)
  for (const path of paths) {
    const found = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title = ?", path)] as any[];
    for (const d of found) rows.set(d.id, d);
    if (!found.length) missing.push(path);
  }
  if (folder) {
    for (const d of [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")] as any[]) rows.set(d.id, d);
  }
  if (!rows.size) return { error: folder ? `No documents in ${folder}/${missing.length ? ` and no document ${missing.join(", ")}` : ""}.` : `No document ${missing.join(", ")} (listFiles shows a folder's documents).` };
  if (rows.size > MAX_TRASH_DOCUMENTS) return { error: `That is ${rows.size} documents; delete at most ${MAX_TRASH_DOCUMENTS} at once.` };
  if (opts.max !== undefined && rows.size > opts.max) return { error: `That is ${rows.size} documents. ${limitMessage("documents", opts.max)}` };
  const docs = [...rows.values()].sort((a, b) => (a.title < b.title ? -1 : 1));
  const titles = docs.map((d) => String(d.title));
  const name = opts.name || (docs.length === 1 ? titles[0] : `${docs.length} documents${folder ? ` in ${folder}/` : ""}`);
  const id = newTrashId();
  for (const d of docs) {
    sql.exec(
      "INSERT INTO trash_document (trash_id, id, title, content, created_at, source) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      d.id,
      d.title,
      d.content,
      d.created_at,
      sourceOf(sql, d.id)
    );
    sql.exec("DELETE FROM document WHERE id = ?", d.id);
  }
  const item = addTrash(sql, {
    id,
    kind: "document",
    name,
    data: { count: docs.length, titles: titles.slice(0, 20), ...(opts.replace ? { replace: true, added: (opts.added || []).slice(0, MAX_TRASH_DOCUMENTS) } : {}) },
    by
  });
  return {
    trashed: [{ id: item.id, line: item.line }],
    count: docs.length,
    deleted: titles.slice(0, 50),
    restoreUntil: item.purgeAt,
    ...(missing.length ? { missing } : {})
  };
}

/** One trash entry for what a change replaced (an outside agent's upload or
 *  writeFile, see mcp-upload.ts): `moved` documents leave (as with
 *  trashDocuments); `versions` are the earlier contents of documents that
 *  stay, kept under a new id. Restoring it undoes the change: the
 *  documents in `added` (what the change wrote) go to a trash entry of
 *  their own, the ones it replaced come back (DOCUMENT_TRASH, replace).
 *  The name starts "<n> document(s) replaced by ", or, when the change
 *  only added documents (none moved, no versions), "<n> document(s) added
 *  by ": its restore then only removes those. */
export function trashReplaced(
  sql: any,
  input: { moved: string[]; versions: { id: string; title: string; content: string; created_at: string }[]; added: string[] },
  by: string,
  what: string,
  extra: Record<string, unknown> = {}
): { trashed: Trashed[]; count: number } | { error: string } {
  const moved = [...new Set(input.moved)].map((id) => [...sql.exec("SELECT id, title, content, created_at FROM document WHERE id = ?", id)][0]).filter(Boolean) as any[];
  const count = moved.length + input.versions.length;
  const added = [...new Set(input.added)].slice(0, MAX_TRASH_DOCUMENTS);
  if (!count && !added.length) return { error: "Nothing to put in the trash." };
  if (count > MAX_TRASH_DOCUMENTS) return { error: `That is ${count} documents; at most ${MAX_TRASH_DOCUMENTS} go to the trash at once.` };
  const id = newTrashId();
  const rows = [
    ...moved.map((d) => ({ ...d, keepId: String(d.id), from: String(d.id) })),
    ...input.versions.map((d) => ({ ...d, keepId: crypto.randomUUID() as string, from: String(d.id) }))
  ].sort((a, b) => (String(a.title) < String(b.title) ? -1 : 1));
  for (const d of rows) {
    sql.exec(
      "INSERT INTO trash_document (trash_id, id, title, content, created_at, source) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      d.keepId,
      d.title,
      d.content,
      d.created_at,
      sourceOf(sql, d.from)
    );
  }
  for (const d of moved) sql.exec("DELETE FROM document WHERE id = ?", d.id);
  const titles = rows.map((d) => String(d.title));
  const item = addTrash(sql, {
    id,
    kind: "document",
    name: count ? `${count} document${count === 1 ? "" : "s"} replaced by ${what}` : `${added.length} document${added.length === 1 ? "" : "s"} added by ${what}`,
    data: { ...extra, count, titles: titles.slice(0, 20), replace: true, added },
    by
  });
  return { trashed: [{ id: item.id, line: item.line }], count };
}

export const DOCUMENT_TRASH: (sql: any) => TrashHandler = (sql) => ({
  restore(row) {
    const docs = [...sql.exec("SELECT * FROM trash_document WHERE trash_id = ? ORDER BY title", row.id)] as any[];
    const data = trashData(row);
    let inverse: Trashed[] | undefined;
    if (data.replace) {
      // The undo of a Git restore: the versions it wrote (and whatever
      // was changed since) go, the ones it replaced come back. What goes
      // isn't lost: it is a trash entry of its own, whose Undo redoes this
      const back = new Set(docs.map((d) => String(d.id)));
      const remove = new Set<string>();
      for (const id of Array.isArray(data.added) ? data.added : []) {
        if ([...sql.exec("SELECT 1 FROM document WHERE id = ?", String(id))][0]) remove.add(String(id));
      }
      for (const d of docs) {
        for (const r of [...sql.exec("SELECT id FROM document WHERE title = ?", d.title)] as any[]) if (!back.has(String(r.id))) remove.add(String(r.id));
      }
      if (remove.size) {
        const what = row.name.replace(/^\d+ documents? (replaced|added) by /, "");
        const t = trashDocuments(sql, { ids: [...remove] }, "ai", {
          name: `${remove.size} document${remove.size === 1 ? "" : "s"} replaced by the undo of ${what}`,
          replace: true,
          added: [...back]
        });
        if ("error" in t) return { error: `Not undone: ${t.error}` };
        inverse = t.trashed;
      }
    }
    let again = 0;
    for (const d of docs) {
      if ([...sql.exec("SELECT 1 FROM document WHERE id = ?", d.id)][0]) continue;
      if ([...sql.exec("SELECT 1 FROM document WHERE title = ? LIMIT 1", d.title)][0]) again++;
      sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", d.id, d.title, d.content, d.created_at);
      if (d.source) {
        try {
          sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", d.id, d.source, new Date().toISOString());
        } catch {}
      }
    }
    return {
      restored: data.replace && !docs.length ? "the state from before: the documents it added are gone (into the trash)" : data.replace ? `the ${docs.length} document${docs.length === 1 ? "" : "s"} from before the restore` : docs.length === 1 ? `document ${docs[0].title}` : `${docs.length} documents`,
      ids: docs.slice(0, 50).map((d) => d.id),
      ...(inverse
        ? { trashed: inverse, undoNote: `The versions it replaced (also any changes made since) are in the trash: restoreFromTrash {id: "${inverse[0].id}"} puts them back.` }
        : {}),
      ...(again
        ? { note: `${again} of them ha${again === 1 ? "s" : "ve"} the same title as a newer document; the newer one wins (for an app folder, on the next deploy). Delete the one you don't want.` }
        : {})
    };
  },
  purge(row) {
    sql.exec("DELETE FROM trash_document WHERE trash_id = ?", row.id);
  }
});

// ---------- For the AI ----------

export function trashTools(
  trash: () => CompanyTrash,
  sql: any,
  onChange?: (type: string) => void,
  docChanged?: (...titles: string[]) => void,
  /** This run's deletes so far (see DELETE_LIMITS) */
  budget?: DeleteBudget
) {
  return {
    deleteDocuments: tool({
      description:
        `Delete documents: by path (as listFiles shows them), by id, or every document in a folder (e.g. "apps/old-app"). They go to the trash for ${TRASH_DAYS} days together (restoreFromTrash puts them back); no approval needed. At most ${DELETE_LIMITS.documents} per run.`,
      inputSchema: z.object({
        paths: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe('Document paths, e.g. ["posts/test-image.png"]'),
        ids: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document ids"),
        folder: z.string().optional().describe("Delete every document in this folder, e.g. apps/old-app")
      }),
      execute: async ({ paths, ids, folder }) => {
        const out = trashDocuments(sql, { ids, folder, paths }, "ai", { max: budget?.left("documents") });
        if ("error" in out) return out;
        budget?.take("documents", out.count);
        docChanged?.(...out.deleted);
        onChange?.("document");
        onChange?.("trash");
        return { ...out, note: `In the trash until ${out.restoreUntil.slice(0, 10)}: restoreFromTrash {id: "${out.trashed[0].id}"} puts them back.` };
      }
    }),
    listTrash: tool({
      description: `What is in the trash (deleted apps, files, repos, documents), newest first, with the id to restore it and when it is deleted for good (${TRASH_DAYS} days after deleting).`,
      inputSchema: z.object({}),
      execute: async () => ({ trash: trash().list() })
    }),
    restoreFromTrash: tool({
      description:
        "Undo a deletion: put an app, file, repo or documents from the trash back as they were (an app with its data, files and domain; it serves again at once). Use the id from the delete result or listTrash.",
      inputSchema: z.object({ id: z.string().describe("Trash id") }),
      execute: async ({ id }) => {
        const out = await trash().restore(id);
        if (!("error" in out)) {
          if (out.kind === "document") onChange?.("document");
          if (out.kind === "app") onChange?.("app");
          if (out.kind === "repo") onChange?.("repo");
          if (out.kind === "file") onChange?.("files");
          onChange?.("trash");
        }
        return out;
      }
    })
  };
}

