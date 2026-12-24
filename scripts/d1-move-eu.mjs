// The SQL side of scripts/d1-move-eu.sh (the platform's D1 to its EU
// database, research/eu-region.md step 3). No Cloudflare calls here: the
// shell script runs wrangler, this reads and writes files.
//
//   node scripts/d1-move-eu.mjs prepare <export.sql> <out-dir>
//     The export of `wrangler d1 export` made ready for `wrangler d1 execute
//     --file`: <out-dir>/import.sql (and sequence.sql, the AUTOINCREMENT
//     counters, run after it). What D1 refuses on import goes: BEGIN
//     TRANSACTION and COMMIT statements, Cloudflare's own _cf_ tables.
//     sqlite_sequence goes to sequence.sql (a separate step: if D1 refuses
//     it, the data is in and only the counters of deleted top rows differ).
//     Triggers go last, after every row (so none fires on the import). A
//     statement over D1's 100 KB limit (a big text value) becomes the row
//     with the value empty and UPDATEs that add it in pieces, found by the
//     table's primary key (a marker in the value when there is none). A virtual table
//     (D1 can't export or import it) or a big BLOB stops it.
//   node scripts/d1-move-eu.mjs counts-sql <tables.json>
//     The commands that count every table's rows (50 tables a command), one
//     a line, from `wrangler d1 execute --json` of sqlite_master.
//   node scripts/d1-move-eu.mjs same-export <a.sql> <b.sql> [--no-sequence]
//     Two exports statement for statement, without Cloudflare's _cf_ tables;
//     exit 1 at the first difference (named by table, never its data).
//   node scripts/d1-move-eu.mjs bookmark <time-travel-info.json>
//     The bookmark in `wrangler d1 time-travel info --json`; exit 1 without.
//   node scripts/d1-move-eu.mjs compare <old.json> <new.json>
//     The schema (tables, indexes, triggers by name) and each table's rows,
//     old against new; exit 1 on any difference.
//
// Never deletes anything. Run by scripts/d1-move-eu.sh; checked by
// node scripts/check.mjs d1-move-eu.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** D1's longest statement is 100,000 bytes; ours stay well under it */
export const MAX_STATEMENT_BYTES = 90_000;
/** A piece of a big text value, in bytes of its SQL literal */
export const PIECE_BYTES = 60_000;
const bytes = (s) => Buffer.byteLength(s, "utf8");

/** A statement without the comments and space before it */
export const lead = (s) => s.replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/, "");

/** The statements of a SQL file: split at ; outside strings, quoted names,
 *  comments and a trigger's BEGIN ... END. Each without its ; */
export function splitSql(sql) {
  const out = [];
  let start = 0;
  let depth = 0; // inside a trigger's BEGIN ... END
  let cases = 0; // ... and a CASE ... END in it
  let i = 0;
  const n = sql.length;
  const word = (at) => /^[A-Za-z_]+/.exec(sql.slice(at, at + 20))?.[0]?.toUpperCase() ?? "";
  const isTrigger = () => /^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(lead(sql.slice(start, i)));
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) i += 2;
          else break;
        } else i++;
      }
      i++;
    } else if (c === "[") {
      i = sql.indexOf("]", i) + 1 || n;
    } else if (c === "-" && sql[i + 1] === "-") {
      i = sql.indexOf("\n", i) + 1 || n;
    } else if (c === "/" && sql[i + 1] === "*") {
      i = sql.indexOf("*/", i + 2) + 2 || n;
    } else if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? "")) {
      const w = word(i);
      if (w === "BEGIN" && isTrigger()) depth++;
      else if (w === "CASE" && depth > 0) cases++;
      else if (w === "END" && depth > 0) cases > 0 ? cases-- : depth--;
      i += w.length || 1;
    } else if (c === ";" && depth === 0) {
      const s = sql.slice(start, i).trim();
      if (s) out.push(s);
      start = ++i;
    } else i++;
  }
  const last = sql.slice(start).trim();
  if (last) out.push(last);
  return out;
}

/** The values of `INSERT INTO "t" ("a","b") VALUES(...)`, as their SQL text
 *  and where each is; null for any other statement. */
export function insertValues(stmt) {
  const m = /^INSERT\s+INTO\s+("(?:[^"]|"")+"|\S+)\s*\(([^)]*)\)\s*VALUES\s*\(/i.exec(stmt);
  if (!m) return null;
  const cols = m[2].split(",").map((c) => c.trim());
  const values = [];
  let i = m[0].length;
  while (i < stmt.length) {
    while (/\s/.test(stmt[i])) i++;
    const from = i;
    if (stmt[i] === "'") {
      i++;
      while (i < stmt.length) {
        if (stmt[i] === "'") {
          if (stmt[i + 1] === "'") i += 2;
          else break;
        } else i++;
      }
      i++;
    } else if (/^X'/i.test(stmt.slice(i, i + 2))) {
      i = stmt.indexOf("'", i + 2) + 1;
    } else {
      // a number, NULL, or an expression without strings (a function call: up to its ")")
      let depth = 0;
      while (i < stmt.length && !(depth === 0 && (stmt[i] === "," || stmt[i] === ")"))) {
        if (stmt[i] === "(") depth++;
        else if (stmt[i] === ")") depth--;
        i++;
      }
    }
    values.push({ from, to: i, text: stmt.slice(from, i).trim() });
    while (/\s/.test(stmt[i])) i++;
    if (stmt[i] === ",") i++;
    else break;
  }
  if (stmt.slice(i).trim() !== ")" || values.length !== cols.length) return null;
  return { table: m[1], cols, values };
}

/** A string's SQL literal in pieces of about PIECE_BYTES (never a '' cut). */
function pieces(literal) {
  const inner = literal.slice(1, -1);
  const out = [];
  let at = 0;
  while (at < inner.length) {
    let end = at;
    let size = 0;
    while (end < inner.length && size < PIECE_BYTES) {
      const step = inner[end] === "'" ? 2 : /[\uD800-\uDBFF]/.test(inner[end]) ? 2 : 1;
      size += bytes(inner.slice(end, end + step));
      end += step;
    }
    out.push(`'${inner.slice(at, end)}'`);
    at = end;
  }
  return out;
}

/** A table's name as a key: without quotes, lower case */
const tableKey = (name) => String(name).trim().replace(/^["`[]|["`\]]$/g, "").replace(/""/g, '"').toLowerCase();

/** The primary key's columns of a CREATE TABLE (as the export has it), or
 *  null: a column's PRIMARY KEY or the table's PRIMARY KEY (a, b). */
export function primaryKeyOf(create) {
  const open = create.indexOf("(");
  if (open < 0 || !/^CREATE\s+TABLE/i.test(lead(create))) return null;
  // the definitions: split at commas outside parentheses and quotes
  const body = create.slice(open + 1, create.lastIndexOf(")"));
  const defs = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "'" || c === '"' || c === "`") {
      const q = c;
      i++;
      while (i < body.length && !(body[i] === q && body[i + 1] !== q)) i += body[i] === q ? 2 : 1;
    } else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      defs.push(body.slice(from, i).trim());
      from = i + 1;
    }
  }
  defs.push(body.slice(from).trim());
  const unquote = (n) => n.trim().replace(/^"(.*)"$/s, "$1").replace(/^`(.*)`$/s, "$1").replace(/^\[(.*)\]$/s, "$1").replace(/""/g, '"');
  for (const d of defs) {
    const t = /^(CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]*)\)/i.exec(d);
    if (t) return t[2].split(",").map((c) => unquote(c.trim().split(/\s+/)[0]));
  }
  for (const d of defs) {
    if (/^(CONSTRAINT|UNIQUE|CHECK|FOREIGN)\b/i.test(d)) continue;
    if (/\bPRIMARY\s+KEY\b/i.test(d)) {
      const name = /^("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|\S+)/.exec(d)?.[1];
      return name ? [unquote(name)] : null;
    }
  }
  return null;
}

/** A statement over MAX_STATEMENT_BYTES: the row with its biggest text
 *  values empty, then UPDATEs that add each value in pieces. The UPDATEs
 *  find the row by its primary key (key: its columns, from the table's
 *  CREATE TABLE); without one (or with a NULL in it) by a marker in the
 *  value, which they take away at the end. Throws when that can't make it
 *  fit. */
export function splitBigInsert(stmt, tag = randomBytes(6).toString("hex"), key = null) {
  const ins = insertValues(stmt);
  if (!ins) throw new Error(`a statement of ${bytes(stmt)} bytes that isn't a plain INSERT: ${stmt.slice(0, 80)}`);
  const colAt = (name) => ins.cols.findIndex((c) => tableKey(c) === name.toLowerCase());
  const keyAt = key ? key.map(colAt) : [];
  const byKey = !!key && keyAt.every((k) => k >= 0 && !/^NULL$/i.test(ins.values[k].text) && ins.values[k].text.length < 1000);
  const order = ins.values.map((v, k) => ({ ...v, k })).filter((v) => !(byKey && keyAt.includes(v.k))).sort((a, b) => b.text.length - a.text.length);
  const moved = [];
  let size = bytes(stmt);
  for (const v of order) {
    if (size <= MAX_STATEMENT_BYTES) break;
    if (/^X'/i.test(v.text)) throw new Error(`a BLOB of ${bytes(v.text)} bytes in ${ins.table}.${ins.cols[v.k]}: too big for one statement; move it by hand`);
    if (!v.text.startsWith("'")) throw new Error(`a value of ${bytes(v.text)} bytes in ${ins.table}.${ins.cols[v.k]} that isn't a string`);
    const marker = byKey ? "" : `d1-move-eu:${tag}:${moved.length}:`;
    moved.push({ ...v, marker });
    size += bytes(`'${marker}'`) - bytes(v.text);
  }
  if (size > MAX_STATEMENT_BYTES) throw new Error(`a row of ${ins.table} stays over ${MAX_STATEMENT_BYTES} bytes`);
  let row = "";
  let at = 0;
  for (const v of [...moved].sort((a, b) => a.from - b.from)) {
    row += stmt.slice(at, v.from) + `'${v.marker}'`;
    at = v.to;
  }
  row += stmt.slice(at);
  const out = [row];
  const keyWhere = byKey ? "WHERE " + keyAt.map((k) => `${ins.cols[k]} = ${ins.values[k].text}`).join(" AND ") : "";
  for (const v of moved) {
    const col = ins.cols[v.k];
    const where = byKey ? keyWhere : `WHERE substr(${col}, 1, ${v.marker.length}) = '${v.marker}'`;
    for (const p of pieces(v.text)) out.push(`UPDATE ${ins.table} SET ${col} = ${col} || ${p} ${where}`);
    if (!byKey) out.push(`UPDATE ${ins.table} SET ${col} = substr(${col}, ${v.marker.length + 1}) ${where}`);
  }
  return out;
}

/** The statements of an export that a comparison counts: not those of
 *  Cloudflare's _cf_ tables (and, with sequence false, not sqlite_sequence's) */
export function comparable(sql, { sequence = true } = {}) {
  return splitSql(sql).filter((s) => {
    const head = lead(s.slice(0, 2000)).slice(0, 300);
    if (/^(CREATE\s+TABLE(\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(UNIQUE\s+)?INDEX(\s+IF\s+NOT\s+EXISTS)?\s+\S+\s+ON)\s+"?_cf_/i.test(head)) return false;
    if (!sequence && /^(DELETE\s+FROM|INSERT\s+INTO)\s+"?sqlite_sequence"?\b/i.test(head)) return false;
    return true;
  });
}

/** Two exports, statement by statement (without _cf_): null when the same,
 *  else where they part, without the data (a table's name, a position) */
export function sameExport(a, b, o = {}) {
  const x = comparable(a, o);
  const y = comparable(b, o);
  const what = (s) => (s === undefined ? "nothing" : (/^\s*(INSERT\s+INTO|CREATE\s+\w+(\s+IF\s+NOT\s+EXISTS)?|DELETE\s+FROM)\s+("(?:[^"]|"")+"|\S+)/i.exec(lead(s)) || [])[0]?.slice(0, 80) || "a statement");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `statement ${i + 1} of ${x.length} / ${y.length}: ${what(x[i])} against ${what(y[i])}`;
  return null;
}

/** The export made ready for import (see the top). */
export function prepareImport(sql, tag) {
  const keep = [];
  const triggers = [];
  const sequence = [];
  const notes = { statements: 0, dropped: [], triggers: 0, split: [], longest: 0, beginTransactionInData: 0 };
  const keys = new Map();
  for (const s of splitSql(sql)) {
    notes.statements++;
    const head = lead(s.slice(0, 2000)).slice(0, 300);
    const created = /^CREATE\s+TABLE(\s+IF\s+NOT\s+EXISTS)?\s+("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i.exec(head);
    if (created) keys.set(tableKey(created[2]), primaryKeyOf(s));
    if (/^(BEGIN(\s+(DEFERRED|IMMEDIATE|EXCLUSIVE))?(\s+TRANSACTION)?|COMMIT(\s+TRANSACTION)?|END(\s+TRANSACTION)?)$/i.test(s)) {
      notes.dropped.push(s);
      continue;
    }
    if (/^CREATE\s+VIRTUAL\s+TABLE/i.test(head)) throw new Error(`a virtual table (D1 can't import it): ${head.slice(0, 100)}`);
    if (/^(CREATE\s+TABLE(\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+(UNIQUE\s+)?INDEX(\s+IF\s+NOT\s+EXISTS)?\s+\S+\s+ON)\s+"?_cf_/i.test(head)) {
      notes.dropped.push(head.slice(0, 60));
      continue;
    }
    if (/^(DELETE\s+FROM|INSERT\s+INTO)\s+"?sqlite_sequence"?\b/i.test(head)) {
      sequence.push(s);
      continue;
    }
    if (/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(head)) {
      triggers.push(s);
      notes.triggers++;
      continue;
    }
    if (s.includes("BEGIN TRANSACTION")) notes.beginTransactionInData++;
    if (bytes(s) > MAX_STATEMENT_BYTES) {
      const table = insertValues(s)?.table;
      const key = table ? keys.get(tableKey(table)) ?? null : null;
      const parts = splitBigInsert(s, tag && `${tag}${notes.split.length}`, key);
      notes.split.push({ bytes: bytes(s), into: parts.length, what: head.slice(0, 60), byKey: !!key });
      for (const p of parts) keep.push(p);
    } else keep.push(s);
  }
  const all = [...keep, ...triggers];
  // A loop, not Math.max(...list): a real export has more statements than
  // a function call takes arguments (found in the remote rehearsal).
  notes.longest = 0;
  for (const s of [...all, ...sequence]) notes.longest = Math.max(notes.longest, bytes(s));
  return { importSql: all.map((s) => s + ";").join("\n") + "\n", sequenceSql: sequence.length ? sequence.map((s) => s + ";").join("\n") + "\n" : "", notes };
}

/** Rows of `wrangler d1 execute --json`: every result's rows */
export function rowsOf(json) {
  const list = Array.isArray(json) ? json : [json];
  return list.flatMap((r) => r?.results ?? []);
}

/** The tables to count (no sqlite_ or _cf_ tables) and the queries: one
 *  statement a table, 50 in one command (D1 allows few terms in a compound
 *  SELECT, so no UNION ALL) */
export function countQueries(tables, per = 50) {
  const names = tables.filter((t) => !/^(sqlite_|_cf_)/.test(t)).sort();
  const out = [];
  for (let i = 0; i < names.length; i += per)
    out.push(
      names
        .slice(i, i + per)
        .map((t) => `SELECT '${t.replace(/'/g, "''")}' AS t, count(*) AS n FROM "${t.replace(/"/g, '""')}"`)
        .join("; ")
    );
  return out;
}

/** Old against new: { schema: [type, name] lists, counts: { table: n } } */
export function compare(old, now) {
  const diff = [];
  const key = (o) => `${o.type} ${o.name}`;
  const a = new Set(old.schema.map(key));
  const b = new Set(now.schema.map(key));
  for (const k of a) if (!b.has(k)) diff.push(`missing in the new database: ${k}`);
  for (const k of b) if (!a.has(k)) diff.push(`only in the new database: ${k}`);
  for (const [t, n] of Object.entries(old.counts)) if (now.counts[t] !== n) diff.push(`${t}: ${n} rows in the old database, ${now.counts[t] ?? "none"} in the new`);
  for (const t of Object.keys(now.counts)) if (!(t in old.counts)) diff.push(`${t}: only counted in the new database`);
  return diff;
}

// ---------- The command line ----------

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "prepare") {
  const [input, outDir] = args;
  if (!input || !outDir) throw new Error("prepare <export.sql> <out-dir>");
  mkdirSync(outDir, { recursive: true });
  const { importSql, sequenceSql, notes } = prepareImport(readFileSync(input, "utf8"));
  writeFileSync(join(outDir, "import.sql"), importSql, { flag: "wx" });
  writeFileSync(join(outDir, "sequence.sql"), sequenceSql, { flag: "wx" });
  console.log(
    `prepared: ${notes.statements} statements; dropped ${notes.dropped.length}${notes.dropped.length ? ` (${notes.dropped.join("; ").slice(0, 200)})` : ""}; ${notes.triggers} triggers moved last; ${notes.split.length} big rows split (${notes.split.filter((x) => x.byKey).length} by their primary key); longest statement ${notes.longest} bytes; sqlite_sequence ${sequenceSql ? "in sequence.sql" : "none"}`
  );
  if (notes.beginTransactionInData) console.log(`note: "BEGIN TRANSACTION" is in ${notes.beginTransactionInData} statements' data: wrangler's local import would change it (its remote import doesn't); for a local rehearsal only`);
} else if (cmd === "same-export") {
  // <a.sql> <b.sql> [--no-sequence]: exit 1 when they differ (without _cf_)
  const diff = sameExport(readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8"), { sequence: !args.includes("--no-sequence") });
  if (diff) {
    console.log(`DIFFERENT: ${diff}`);
    process.exit(1);
  }
  console.log("the same, statement for statement (without _cf_ tables)");
} else if (cmd === "bookmark") {
  // <time-travel-info.json>: the bookmark, or nothing (exit 1)
  let b = "";
  try {
    b = String(JSON.parse(readFileSync(args[0], "utf8"))?.bookmark ?? "");
  } catch {}
  if (!/^[\w-]{8,}$/.test(b)) process.exit(1);
  console.log(b);
} else if (cmd === "counts-sql") {
  const tables = rowsOf(JSON.parse(readFileSync(args[0], "utf8"))).filter((r) => r.type === "table").map((r) => r.name);
  for (const q of countQueries(tables)) console.log(q);
} else if (cmd === "compare") {
  const read = (f) => JSON.parse(readFileSync(f, "utf8"));
  const diff = compare(read(args[0]), read(args[1]));
  const old = read(args[0]);
  if (diff.length) {
    console.log(`DIFFERENT (${diff.length}):\n  ` + diff.slice(0, 50).join("\n  "));
    process.exit(1);
  }
  console.log(`the same: ${old.schema.length} tables, indexes and triggers; ${Object.keys(old.counts).length} tables, ${Object.values(old.counts).reduce((s, n) => s + n, 0)} rows`);
} else if (cmd === "summary") {
  // <schema.json> <counts.json>... : the { schema, counts } that compare reads
  const [schemaFile, ...countFiles] = args;
  const schema = rowsOf(JSON.parse(readFileSync(schemaFile, "utf8")))
    .filter((r) => !/^(sqlite_|_cf_)/.test(r.name))
    .map((r) => ({ type: r.type, name: r.name }));
  const counts = {};
  for (const f of countFiles) for (const r of rowsOf(JSON.parse(readFileSync(f, "utf8")))) counts[r.t] = Number(r.n);
  console.log(JSON.stringify({ schema, counts }));
} else if (cmd) {
  throw new Error(`unknown command ${cmd}`);
}
