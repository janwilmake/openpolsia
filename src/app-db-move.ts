// Moving an app's database out of the company DO (phase 2 of the app
// runtime). Until now a class App's database was a facet of the company DO;
// now it is the facet of its own AppHost, App "main" (app-host.ts). Each app
// environment is moved once (CompanyApps.moveDatabase in apps.ts), started
// by its next request or deploy, or for a whole company from the admin API:
//
//   1. the app environment is marked "moving": visitors' GET and HEAD are
//      still answered from the old facet, anything else gets a 503 ("being
//      upgraded, try again in a minute"), crons, scripts and queries wait;
//   2. the old facet is restarted (requests in flight end), then copied:
//      its tables, indexes, views, triggers, restore points (_openpolsia_*),
//      sqlite_sequence and the key-value API's pairs (copyDatabase below,
//      through the wrapper's export/import operations, app-runtime.ts);
//   3. verified: every table's row count and the number of keys must be the
//      same on both sides;
//   4. switched: the app's record says "host", so the edge sends requests
//      to the AppHost; then the old facet is deleted.
// Any failure rolls back: the AppHost's copy is deleted, the app stays on
// the old facet as before, and the move is tried again after 10 minutes
// (or at once from the admin API). Every attempt is logged (app_db_move).
// Not copied: an alarm the old facet set (facets can't set alarms) and
// virtual tables (full-text search: the move is refused and the app stays).

/** One side of a move: send a move operation (EXPORT_OP, IMPORT_OP,
 *  COUNTS_OP) with a JSON body, get its JSON answer (an `error` field, or
 *  a thrown error, fails the move). */
export interface MoveSide {
  send(op: "export" | "import" | "counts", body: Record<string, unknown>): Promise<any>;
}

export interface MoveResult {
  tables: number;
  rows: number;
  kv: number;
  bytes: number;
}

async function call(side: MoveSide, op: "export" | "import" | "counts", body: Record<string, unknown>, what: string): Promise<any> {
  const out = await side.send(op, body);
  if (!out || typeof out !== "object") throw new Error(`${what}: no answer`);
  if (out.error) throw new Error(`${what}: ${String(out.error).slice(0, 500)}`);
  return out;
}

/** Copy one database from `src` (the old facet) to `dst` (the AppHost's
 *  facet), and verify it. Throws when anything differs. */
export async function copyDatabase(src: MoveSide, dst: MoveSide): Promise<MoveResult> {
  const meta = await call(src, "export", {}, "export");
  const objects: { type: string; name: string; sql: string }[] = Array.isArray(meta.objects) ? meta.objects : [];
  await call(dst, "import", { phase: "begin", objects }, "import");
  let rows = 0;
  const tables = objects.filter((o) => o.type === "table");
  for (const t of tables) {
    let offset: number | null = 0;
    for (let pages = 0; offset !== null; pages++) {
      if (pages > 100_000) throw new Error(`export of ${t.name}: too many pages`);
      const page = await call(src, "export", { table: t.name, offset }, `export of ${t.name}`);
      const got: unknown[] = Array.isArray(page.rows) ? page.rows : [];
      if (got.length) {
        await call(dst, "import", { phase: "rows", table: t.name, columns: page.columns, rows: got }, `import of ${t.name}`);
        rows += got.length;
      }
      offset = typeof page.next === "number" && page.next > offset ? page.next : null;
    }
  }
  let kv = 0;
  let after: string | null = null;
  for (let pages = 0; ; pages++) {
    if (pages > 100_000) throw new Error("export of the key-value pairs: too many pages");
    const page = await call(src, "export", { kv: true, after }, "export of the key-value pairs");
    const entries: unknown[] = Array.isArray(page.entries) ? page.entries : [];
    if (entries.length) {
      await call(dst, "import", { phase: "kv", entries }, "import of the key-value pairs");
      kv += entries.length;
    }
    if (typeof page.next !== "string") break;
    after = page.next;
  }
  await call(dst, "import", { phase: "end", objects, seq: meta.seq || [] }, "import");
  // Verify: the same rows in every table, the same number of keys
  const there = await call(dst, "counts", {}, "verify");
  const want: Record<string, number> = meta.counts || {};
  const have: Record<string, number> = there.counts || {};
  for (const [name, n] of Object.entries(want)) {
    if (Number(have[name]) !== Number(n)) throw new Error(`verify: table ${name} has ${have[name] ?? "no"} rows in the copy, ${n} in the original`);
  }
  if (Number(there.kv) !== Number(meta.kv || 0)) throw new Error(`verify: ${there.kv} key-value pairs in the copy, ${meta.kv} in the original`);
  return { tables: tables.length, rows, kv, bytes: Number(meta.bytes) || 0 };
}
