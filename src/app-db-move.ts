// Moving an app's database out of the company DO (phase 2 of the app
// runtime). Until now a class App's database was a facet of the company DO;
// now it is the facet of its own AppHost, App "main" (app-host.ts). Each app
// environment is moved once (CompanyApps.moveDatabase in apps.ts). For the
// first rollout moves start only from the admin API (POST
// /admin/api/company/:id/apps/move-databases); with APP_DB_MOVES_AUTO =
// "true" they also start on an app's next request or deploy.
//
//   1. the app environment is marked "moving": every visitor request (GET,
//      HEAD and WebSocket upgrades too) gets a 503 with Retry-After, and
//      crons, scripts and queries wait, so nothing can write while it is
//      copied;
//   2. the old facet is restarted (requests in flight end), then copied:
//      its tables (in foreign key order, rows in rowid or primary key order,
//      with the hidden rowid of rowid tables), indexes, views, triggers,
//      restore points (_openpolsia_*), sqlite_sequence and the key-value
//      pairs with their types (copyDatabase below, through the wrapper's
//      export/import operations, app-runtime.ts); foreign keys are checked
//      in the copy;
//   3. verified, still with traffic blocked: per table the row count and a
//      SHA-256 over all its rows in order (each row as SQLite's quote() of
//      its rowid and columns, so a changed type shows), and the same over
//      the key-value pairs, computed in the new facet and in the old one
//      before and after (an old facet that changed during the copy fails);
//   4. switched, synchronously right after that last check: the app's
//      record says "host", so the edge sends requests to the AppHost. The
//      old facet is kept, retired and frozen, for 7 days (the admin API can
//      move the app back to it), then deleted by a sweep.
// Before copying, the old facet is frozen in its own storage (a table the
// wrapper checks, app-runtime.ts): requests, WebSocket messages, RPC calls
// and alarms are refused, only the move's operations pass. A move back
// freezes the AppHost the same way, and it stays frozen.
// Any failure rolls back: the AppHost's copy is deleted, the app stays on
// the old facet as before. Retries back off (10 min, 20, 40) and stop after
// 3 failures until an admin moves it. Every attempt is logged (app_db_move).
// Refused (the app stays): virtual tables (full-text search), and stored
// key-value values that can't be copied exactly (an Error, a class
// instance, a value that refers to itself).

/** One side of a move: send a move operation (EXPORT_OP, IMPORT_OP,
 *  COUNTS_OP, CHECKSUM_OP) with a JSON body, get its JSON answer (an
 *  `error` field, or a thrown error, fails the move). */
export interface MoveSide {
  send(op: "export" | "import" | "counts" | "checksum" | "freeze" | "unfreeze", body: Record<string, unknown>): Promise<any>;
}

export interface MoveResult {
  tables: number;
  rows: number;
  kv: number;
  bytes: number;
  /** The verified checksum of the whole database (both sides) */
  checksum: string;
  /** PRAGMA foreign_key_check in the copy: "ok", or why it couldn't run */
  fkCheck: string;
}

async function call(side: MoveSide, op: "export" | "import" | "counts" | "checksum" | "freeze" | "unfreeze", body: Record<string, unknown>, what: string): Promise<any> {
  const out = await side.send(op, body);
  if (!out || typeof out !== "object") throw new Error(`${what}: no answer`);
  if (out.error) throw new Error(`${what}: ${String(out.error).slice(0, 500)}`);
  return out;
}

/** Tables with the ones they reference (foreign keys) first; a cycle keeps
 *  the original order for what is left. */
export function foreignKeyOrder(tables: string[], deps: Record<string, string[]>): string[] {
  const out: string[] = [];
  const left = new Set(tables);
  while (left.size) {
    const ready = [...left].filter((t) => !(deps[t] || []).some((p) => p !== t && left.has(p)));
    const next = ready.length ? ready : [...left].slice(0, 1);
    for (const t of tables) if (next.includes(t)) {
      out.push(t);
      left.delete(t);
    }
  }
  return out;
}

/** The checksums of one side, as one comparable value. */
function summary(c: any): { tables: Record<string, { rows: number; sha: string }>; kv: { n: number; sha: string } } {
  return { tables: c?.tables || {}, kv: c?.kv || { n: 0, sha: "" } };
}

/** Copy one database from `src` (the old facet) to `dst` (the AppHost's
 *  facet), and verify it: row counts and checksums of every table and of
 *  the key-value pairs must be equal on both sides. Throws otherwise. */
export async function copyDatabase(src: MoveSide, dst: MoveSide, opts: { beforeSwitch?: () => void } = {}): Promise<MoveResult> {
  const meta = await call(src, "export", {}, "export");
  const all: { type: string; name: string; sql: string }[] = Array.isArray(meta.objects) ? meta.objects : [];
  const order = foreignKeyOrder(
    all.filter((o) => o.type === "table").map((o) => o.name),
    meta.deps || {}
  );
  const tables = order.map((n) => all.find((o) => o.type === "table" && o.name === n)!);
  const objects = [...tables, ...all.filter((o) => o.type !== "table")];
  await call(dst, "import", { phase: "begin", objects }, "import");
  // The copy takes nothing but the move until it is verified (its marker
  // went with the wipe above)
  await call(dst, "freeze", {}, "freeze the copy");
  let rows = 0;
  const copied: Record<string, number> = {};
  for (const t of tables) {
    copied[t.name] = 0;
    // Keyset pages: each one starts after the last row's key (the cursor
    // the old side hands back), so no page re-reads the rows before it
    let cursor: unknown = null;
    for (let pages = 0; ; pages++) {
      if (pages > 100_000) throw new Error(`export of ${t.name}: too many pages`);
      const page = await call(src, "export", { table: t.name, after: cursor }, `export of ${t.name}`);
      const got: unknown[] = Array.isArray(page.rows) ? page.rows : [];
      if (got.length) {
        await call(dst, "import", { phase: "rows", table: t.name, columns: page.columns, rows: got }, `import of ${t.name}`);
        rows += got.length;
        copied[t.name] += got.length;
      }
      if (!page.next || typeof page.next !== "object") break;
      if (JSON.stringify(page.next) === JSON.stringify(cursor)) throw new Error(`export of ${t.name}: the page cursor didn't move`);
      cursor = page.next;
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
  const end = await call(dst, "import", { phase: "end", objects, seq: meta.seq || [] }, "import");
  // Verify: the same rows, in the same order, with the same values, in
  // every table; the same key-value pairs with the same types
  const want = summary(await call(src, "checksum", {}, "checksum of the original"));
  const have = summary(await call(dst, "checksum", {}, "checksum of the copy"));
  for (const [name, w] of Object.entries(want.tables)) {
    const h = have.tables[name];
    if (!h) throw new Error(`verify: table ${name} is missing in the copy`);
    if (h.rows !== w.rows) throw new Error(`verify: table ${name} has ${h.rows} rows in the copy, ${w.rows} in the original`);
    if (h.sha !== w.sha) throw new Error(`verify: table ${name} differs from the original (checksum)`);
  }
  for (const name of Object.keys(have.tables)) if (!want.tables[name]) throw new Error(`verify: the copy has a table ${name} the original hasn't`);
  // The checksums read every table in pages too: a page that skipped rows
  // would skip them on both sides alike. So the rows must also be as many
  // as COUNT(*) of the original says, as were copied, and as COUNT(*) of
  // the copy says
  const srcCounts = meta.counts || {};
  const dstCounts = end.counts || {};
  for (const t of tables) {
    const n = [Number(srcCounts[t.name]), want.tables[t.name]?.rows, copied[t.name], Number(dstCounts[t.name])];
    if (!n.every((x) => x === n[0])) {
      throw new Error(`verify: table ${t.name} has ${n[0]} rows in the original, ${n[1]} read by its checksum, ${n[2]} copied, ${n[3]} in the copy`);
    }
  }
  if (have.kv.n !== want.kv.n) throw new Error(`verify: ${have.kv.n} key-value pairs in the copy, ${want.kv.n} in the original`);
  if (have.kv.sha !== want.kv.sha) throw new Error("verify: the key-value pairs differ from the original (checksum)");
  // Verified: the copy takes requests again (writes to it from now on are
  // the app's: it is where the app goes)
  await call(dst, "unfreeze", {}, "unfreeze the copy");
  const text = JSON.stringify(want);
  const checksum = text.length > 64 ? await sha(text) : text;
  // The original once more: nothing may have changed it since the copy
  // began (a write that slipped in would be lost)
  const again = summary(await call(src, "checksum", {}, "checksum of the original, again"));
  if (JSON.stringify(again) !== JSON.stringify(want)) throw new Error("verify: the original changed during the copy");
  // Switch now, synchronously after the last check
  opts.beforeSwitch?.();
  return { tables: tables.length, rows, kv, bytes: Number(meta.bytes) || 0, checksum, fkCheck: String(end.fkCheck || "ok") };
}

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
