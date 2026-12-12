// After migration 0120 (file_total): counts every company that isn't
// counted yet, one statement per company, the small ones first and the
// largest last, with a pause after each. Stops at the first D1 error; run
// it again and it goes on with what is left.
//   node scripts/file-total-backfill.mjs [--env prod] [--pause 2000] [--dry-run]
//   node scripts/file-total-backfill.mjs --check     compares each total with the real sum, writes nothing
// Uses wrangler's login (wrangler d1 execute --command: no import, so D1
// keeps answering the sites meanwhile).
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";

// The statements of src/platform/file-total.ts (files-test compares them;
// package.json is CommonJS, so this module can't import that one)
export const COUNT_COMPANY_SQL = `INSERT INTO file_total (company_id, files, bytes, counted_at)
SELECT ?1, COUNT(*), COALESCE(SUM(size), 0), ?2 FROM file_object WHERE company_id = ?1
ON CONFLICT(company_id) DO UPDATE SET files = excluded.files, bytes = excluded.bytes, counted_at = excluded.counted_at
RETURNING files, bytes`;
export const FILE_COMPANIES_SQL = `WITH RECURSIVE c(company_id) AS (
  SELECT MIN(company_id) FROM file_object
  UNION ALL SELECT (SELECT MIN(company_id) FROM file_object WHERE company_id > c.company_id) FROM c WHERE c.company_id IS NOT NULL
) SELECT company_id FROM c WHERE company_id IS NOT NULL`;

const NEEDED = ["file_total", "file_total_insert", "file_total_update", "file_total_delete"];

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A company's files are counted up to this many to put them in order */
const SIZES = [1_000, 20_000, 400_000];

/** The migration has to run first. */
export class NotReady extends Error {}

/** run(sql): one statement, its rows and how long it took (ms). Throws on
 *  any D1 error. */
export async function backfill(run, o = {}) {
  const { check = false, dryRun = false, pauseMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log } = o;
  // After a long statement a longer rest: D1 gets at most a tenth of its time from us
  const rest = (ms) => sleep(Math.max(pauseMs, ms * 10));
  // Without the triggers a total is wrong from the next write on
  const there = new Set((await run(`SELECT name FROM sqlite_master WHERE (type = 'table' AND name = 'file_total') OR (type = 'trigger' AND tbl_name = 'file_object')`)).rows.map((r) => r.name));
  const lacks = NEEDED.filter((x) => !there.has(x));
  if (lacks.length) throw new NotReady(`the database has no ${lacks.map((x) => (x === "file_total" ? "table " : "trigger ") + x).join(", ")}. Run migrations/0120_file_total.sql first; nothing was counted.`);
  const list = await run(FILE_COMPANIES_SQL);
  const counted = new Set((await run("SELECT company_id FROM file_total")).rows.map((r) => r.company_id));
  const ids = list.rows.map((r) => String(r.company_id));
  for (const id of ids) if (!ID.test(id)) throw new Error(`Unexpected company id ${JSON.stringify(id)}`);
  const missing = ids.filter((id) => !counted.has(id));
  log(`${ids.length} companies with files, ${missing.length} not counted yet`);
  // In order of size, without counting the large ones for it
  const sized = [];
  let left = check ? ids.filter((id) => counted.has(id)) : missing;
  for (const max of SIZES) {
    const over = [];
    for (const id of left) {
      const r = await run(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM file_object WHERE company_id = '${id}' LIMIT ${max + 1})`);
      const n = Number(r.rows[0].n);
      if (n > max) over.push(id);
      else sized.push({ id, n });
      if (max > SIZES[0]) await rest(r.ms);
    }
    left = over;
  }
  sized.sort((a, b) => a.n - b.n);
  for (const id of left) sized.push({ id, n: Infinity });
  const off = [];
  let done = 0;
  for (const { id, n } of sized) {
    const size = n === Infinity ? `over ${SIZES.at(-1)}` : String(n);
    if (dryRun) {
      log(`${id}: ${size} files`);
      continue;
    }
    if (check) {
      // One statement: total and sum of the same moment
      const r = await run(
        `SELECT t.files AS files, t.bytes AS bytes, s.files AS real_files, s.bytes AS real_bytes FROM file_total t, (SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM file_object WHERE company_id = '${id}') s WHERE t.company_id = '${id}'`
      );
      const x = r.rows[0];
      const ok = !!x && x.files === x.real_files && x.bytes === x.real_bytes;
      if (!ok) off.push(id);
      log(`${ok ? "ok " : "OFF"} ${id}: ${x ? `${x.files} files, ${x.bytes} bytes${ok ? "" : `; really ${x.real_files} files, ${x.real_bytes} bytes`}` : "no total"} (${r.ms} ms)`);
      await rest(r.ms);
    } else {
      const r = await run(COUNT_COMPANY_SQL.replaceAll("?1", `'${id}'`).replaceAll("?2", `'${new Date().toISOString()}'`));
      log(`${id}: ${r.rows[0].files} files, ${r.rows[0].bytes} bytes (${r.ms} ms)`);
      await rest(r.ms);
    }
    done++;
  }
  if (!dryRun) log(check ? `${done} checked, ${off.length} off${missing.length ? `, ${missing.length} not counted yet` : ""}` : `${done} counted`);
  return { done, off, missing: missing.length };
}

/** One statement through wrangler. */
export function wrangler(args) {
  return (sql) =>
    new Promise((resolve, reject) => {
      execFile("npx", ["wrangler", "d1", "execute", "openpolsia-db", ...args, "--json", "--command", sql], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        let out;
        try {
          out = JSON.parse(stdout.slice(stdout.indexOf("[")));
        } catch {}
        if (err || !Array.isArray(out) || !out[0]?.success) return reject(new Error(`D1: ${(stdout + "\n" + stderr).trim().slice(-600) || err}`));
        resolve({ rows: out[0].results || [], ms: Math.round(Number(out[0].meta?.duration) || 0) });
      });
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2);
  const value = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
  const run = wrangler([...(value("--env") ? ["--env", value("--env")] : []), a.includes("--local") ? "--local" : "--remote"]);
  try {
    const r = await backfill(run, { check: a.includes("--check"), dryRun: a.includes("--dry-run"), pauseMs: Number(value("--pause", 2000)) });
    if (r.off.length || (a.includes("--check") && r.missing)) process.exitCode = 1;
  } catch (e) {
    console.error(`Stopped: ${e.message}${e instanceof NotReady ? "" : "\nRun it again later: it goes on with the companies that are left."}`);
    process.exitCode = 1;
  }
}
