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
// company-do.ts and llm-operator.ts.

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
 *  company. */
export const DELETE_LIMITS = { apps: 3, repos: 1, documents: 100, files: 20 } as const;
export type DeleteBudget = { -readonly [K in keyof typeof DELETE_LIMITS]: number };
export const newDeleteBudget = (): DeleteBudget => ({ ...DELETE_LIMITS });
const KIND_WORDS: Record<keyof typeof DELETE_LIMITS, string> = { apps: "apps", repos: "repo", documents: "documents", files: "files" };
/** Why this run may not delete `n` more of a kind, or null (and counts them). */
export function spendDeletes(budget: DeleteBudget | undefined, kind: keyof typeof DELETE_LIMITS, n = 1): string | null {
  if (!budget) return null;
  if (n > budget[kind]) {
    return `Not deleted: one run may delete at most ${DELETE_LIMITS[kind]} ${KIND_WORDS[kind]}${budget[kind] < DELETE_LIMITS[kind] ? ` (${budget[kind]} left in this one)` : ""}. Ask the founder in the chat whether to delete more; once they say so in a new message, delete the rest then.`;
  }
  budget[kind] -= n;
  return null;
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
export type RestoreResult = { restored: string; note?: string; [k: string]: unknown } | { error: string; keep?: boolean };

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
        if (d.extended) return { error: `${out.error} It is deleted for good on ${row.purge_at.slice(0, 10)}.` };
        const until = new Date(Math.max(Date.parse(row.purge_at), Date.now()) + TRASH_DAYS * 86400_000).toISOString();
        this.sql.exec("UPDATE trash SET purge_at = ?, data = ? WHERE id = ?", until, JSON.stringify({ ...d, extended: true }), row.id);
        return { error: `${out.error} It stays in the trash ${TRASH_DAYS} days longer, until ${until.slice(0, 10)}; tell the founder.` };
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

/** The source of a downloaded document (bash-routes.ts) travels with it:
 *  a restored download is still marked as from outside. */
function sourceOf(sql: any, id: string): string | null {
  try {
    const r = [...sql.exec("SELECT host FROM document_source WHERE id = ?", id)][0] as { host: string } | undefined;
    return r ? String(r.host) : null;
  } catch {
    return null;
  }
}

/** deleteDocuments: documents by id and/or every document in a folder go
 *  to the trash together (one entry, restored together). */
export function trashDocuments(
  sql: any,
  input: { ids?: string[]; folder?: string },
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
): { trashed: Trashed[]; deleted: string[]; restoreUntil: string; missing?: string[] } | { error: string } {
  const ids = [...new Set((input.ids || []).map((s) => String(s || "").trim()).filter(Boolean))];
  const folder = String(input.folder || "").trim().replace(/^\/+|\/+$/g, "");
  if (!ids.length && !folder) return { error: "Give the documents' ids, or a folder (e.g. apps/old-app)." };
  const rows = new Map<string, { id: string; title: string; content: string; created_at: string }>();
  const missing: string[] = [];
  for (const id of ids) {
    const d = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE id = ?", id)][0] as any;
    if (d) rows.set(d.id, d);
    else missing.push(id);
  }
  if (folder) {
    for (const d of [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")] as any[]) rows.set(d.id, d);
  }
  if (!rows.size) return { error: folder ? `No documents in ${folder}/${missing.length ? ` and no document with id ${missing.join(", ")}` : ""}.` : `No document with id ${missing.join(", ")}.` };
  if (rows.size > MAX_TRASH_DOCUMENTS) return { error: `That is ${rows.size} documents; delete at most ${MAX_TRASH_DOCUMENTS} at once.` };
  if (opts.max !== undefined && rows.size > opts.max) return { error: `That is ${rows.size} documents. ${spendDeletes({ ...DELETE_LIMITS, documents: opts.max }, "documents", rows.size)}` };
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
    deleted: titles.slice(0, 50),
    restoreUntil: item.purgeAt,
    ...(missing.length ? { missing } : {})
  };
}

export const DOCUMENT_TRASH: (sql: any) => TrashHandler = (sql) => ({
  restore(row) {
    const docs = [...sql.exec("SELECT * FROM trash_document WHERE trash_id = ? ORDER BY title", row.id)] as any[];
    const data = trashData(row);
    if (data.replace) {
      // The undo of a Git restore: the versions it wrote go, the ones it
      // replaced come back
      for (const id of Array.isArray(data.added) ? data.added : []) sql.exec("DELETE FROM document WHERE id = ?", String(id));
      for (const d of docs) sql.exec("DELETE FROM document WHERE title = ? AND id != ?", d.title, d.id);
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
      restored: data.replace ? `the ${docs.length} document${docs.length === 1 ? "" : "s"} from before the restore` : docs.length === 1 ? `document ${docs[0].title}` : `${docs.length} documents`,
      ids: docs.slice(0, 50).map((d) => d.id),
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

export function trashPromptSection(sql: any): string {
  let items: TrashView[] = [];
  try {
    items = listTrash(sql).slice(0, 10);
  } catch {}
  return `Deleting: you delete things yourself, no card and no approval needed: deleteApp (an app), deleteDocuments (documents by id, or a whole folder), deleteRepo (a Git repo), and in bash curl -X DELETE on the files API (a company or app file). Everything you delete goes to the trash for ${TRASH_DAYS} days (an app keeps its code, data, files and domain, but stops serving), then it is deleted for good. restoreFromTrash puts it back; listTrash shows what is there. After deleting, tell the founder in one line what you deleted and that it can be undone for ${TRASH_DAYS} days (they also have an Undo button). When the founder asks you to delete something, or it is clearly yours to clean up (a draft, a temporary file, an app you replaced), just delete it; never make a card to ask. When they didn't ask and it is their work or something customers use, ask in the chat first. Never delete to work around a problem you can fix.${
    items.length ? `\nIn the trash:\n${items.map((t) => `  ${t.line} (id ${t.id}, deleted for good at ${t.purgeAt.slice(0, 16).replace("T", " ")} UTC)`).join("\n")}` : ""
  }`;
}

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
        `Delete documents: by id, or every document in a folder (e.g. "apps/old-app"). They go to the trash for ${TRASH_DAYS} days together (restoreFromTrash puts them back); no approval needed. At most ${DELETE_LIMITS.documents} per run. ` +
        "Deleting a file in bash (rm) doesn't delete its document: use this.",
      inputSchema: z.object({
        ids: z.array(z.string()).max(MAX_TRASH_DOCUMENTS).optional().describe("Document ids"),
        folder: z.string().optional().describe("Delete every document in this folder, e.g. apps/old-app")
      }),
      execute: async ({ ids, folder }) => {
        const out = trashDocuments(sql, { ids, folder }, "ai", { max: budget?.documents });
        if ("error" in out) return out;
        if (budget) budget.documents -= out.deleted.length;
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

/** Tools that change something (a free-plan chat reply using one costs a credit). */
export const TRASH_WRITE_TOOLS = ["deleteDocuments", "restoreFromTrash"];
