// How many addresses in the companies' activity belong to nobody with an
// account or an open invite (src/platform/forgotten.ts), read from the live
// database now, before any deploy. SELECTs only. Prints numbers, never an
// address. Not the notes about the team: those are in each company's object,
// so only GET /admin/api/forgotten counts them, once deployed.
//
//   node scripts/forgotten-count.mjs
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** What it asks the database: SELECTs without anybody's address in them */
export const QUERIES = {
  entries: `SELECT a.company_id AS c, a.action, a.detail, a.ok FROM company_audit a JOIN "company" c ON c.id = a.company_id WHERE instr(a.detail, '@') > 0`,
  // (the details as one text, read once: not all of them again for each account)
  known: `WITH d AS MATERIALIZED (SELECT group_concat(lower(detail), ' ') AS t FROM company_audit WHERE instr(detail, '@') > 0)
    SELECT lower(u.email) AS e FROM d CROSS JOIN "user" u WHERE instr(d.t, lower(u.email)) > 0
    UNION SELECT lower(i.email) FROM d CROSS JOIN company_invite i WHERE i.email != '' AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > unixepoch() * 1000 AND instr(d.t, lower(i.email)) > 0`
};

/** The numbers over every company: ask(sql) gives the rows */
export function countActivity({ inEntry, tally }, ask) {
  const known = new Set(ask(QUERIES.known).map((r) => r.e));
  const per = new Map();
  for (const r of ask(QUERIES.entries)) per.set(r.c, [...(per.get(r.c) ?? []), inEntry(r)]);
  const total = { companiesNaming: per.size, knownAddresses: known.size };
  for (const lines of per.values())
    for (const [g, n] of Object.entries(tally([], lines, known).counts)) {
      const t = (total[g] ??= { companies: 0, addresses: 0, lines: 0 });
      if (n.addresses) t.companies++, (t.addresses += n.addresses), (t.lines += n.activity);
    }
  return total;
}

// (by its name: bundled into a test, import.meta.url is the test's)
if (basename(process.argv[1] ?? "") === "forgotten-count.mjs") {
  const out = await build({ entryPoints: [join(root, "src/platform/forgotten.ts")], bundle: true, format: "esm", platform: "node", write: false, logLevel: "error", loader: { ".html": "text", ".md": "text" }, external: ["cloudflare:*"] });
  const pure = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  const ask = (sql) => {
    try {
      return JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "openpolsia-db-eu", "--remote", "--json", "--command", sql], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }))[0].results;
    } catch {
      // (not the error itself: it can hold what the database answered)
      console.error("The database couldn't be read.");
      process.exit(1);
    }
  };
  console.log(JSON.stringify(countActivity(pure, ask), null, 2));
}
