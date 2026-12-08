// A survey, not a test: deployApp over a folder of Cloudflare Worker repos
// (one folder each, as checked out or unpacked), to see which deploy as
// they are and why the others don't. Each repo's text files (not .git or
// node_modules) are written into a fake company's app folder, deployed
// with the real deployApp (the real esm.sh for npm packages), and GET / is
// tried on the preview. The result is a table by reason, and a JSON file.
//   OP_SURVEY_DIR=/path/to/repos node scripts/check.mjs app-build-survey
// Options: OP_SURVEY_ONLY=a,b (some repos), OP_SURVEY_OUT=/path/result.json,
// OP_SURVEY_CACHE=/path (esm.sh answers kept on disk, for quick reruns).
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fakeCompany } from "./app-fakes";

const dir = process.env.OP_SURVEY_DIR;
if (!dir) {
  console.error("Set OP_SURVEY_DIR to a folder of worker repos.");
  process.exit(2);
}
// (or a file with one name a line)
const onlyArg = process.env.OP_SURVEY_ONLY;
const only = onlyArg ? new Set((existsSync(onlyArg) ? readFileSync(onlyArg, "utf8") : onlyArg).split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) : null;
const cache = process.env.OP_SURVEY_CACHE;
if (cache) mkdirSync(cache, { recursive: true });

// esm.sh answers on disk (by URL), so a rerun fetches nothing again
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!cache || !url.startsWith("https://esm.sh/")) return realFetch(input as any, init);
  const file = join(cache, createHash("sha1").update(url).digest("hex") + ".json");
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8"));
    return new Response(c.status >= 300 && c.status < 400 ? null : c.body, { status: c.status, headers: c.headers });
  }
  const r = await realFetch(input as any, init);
  const body = r.status >= 300 && r.status < 400 ? "" : await r.text();
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => (headers[k] = v));
  if (r.status < 500) writeFileSync(file, JSON.stringify({ status: r.status, headers, body }));
  return new Response(r.status >= 300 && r.status < 400 ? null : body, { status: r.status, headers });
}) as typeof fetch;

const SKIP_DIRS = new Set([".git", "node_modules", ".wrangler", ".next", ".turbo", ".cache"]);
function readRepo(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d)) {
      if (SKIP_DIRS.has(name) || name === ".done") continue;
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p, rel + name + "/");
      else if (s.size <= 1024 * 1024) {
        const buf = readFileSync(p);
        if (buf.includes(0)) continue; // binary: not a document
        out[rel + name] = buf.toString("utf8");
      }
    }
  };
  walk(root, "");
  return out;
}

/** One line for a reason: the error text with names and paths taken out. */
function reason(e: string): string {
  return e
    .replace(/"[^"]*"/g, '"…"')
    .replace(/\b[\w./@-]+\.(m?[jt]sx?|json|toml)\b(:\d+)?/g, "<file>")
    .replace(/\d+/g, "N")
    .slice(0, 160);
}

const names = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory() && (!only || only.has(n))).sort();
type Row = { repo: string; ok: boolean; error?: string; entry?: string; ts?: string; npm?: string[]; notes?: unknown; get?: number; getError?: string };
const rows: Row[] = [];
let i = 0;
async function one(repo: string) {
  const files = readRepo(join(dir!, repo));
  const c = fakeCompany({ paid: true });
  // An app name: at most 20 characters, single hyphens
  const app = repo.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 20).replace(/-+$/, "") || "app";
  for (const [p, content] of Object.entries(files)) c.write(`apps/${app}/${p}`, content);
  const row: Row = { repo, ok: false };
  try {
    const out = (await Promise.race([c.apps.deploy({ name: app }, "acme"), new Promise((_, rej) => setTimeout(() => rej(new Error("deploy took over 120 s")), 120_000))])) as any;
    if (out.error) row.error = String(out.error);
    else {
      row.ok = true;
      row.entry = out.build?.entry;
      row.ts = out.build?.typescript;
      row.npm = out.build?.npm;
      row.notes = out.notes;
      try {
        const r = (await Promise.race([
          c.apps.serve(app, "preview", new Request(`https://${app}--acme.openpolsia.app/`)),
          new Promise((_, rej) => setTimeout(() => rej(new Error("GET / took over 10 s")), 10_000))
        ])) as any;
        row.get = r.response.status;
        if (r.error) row.getError = String(r.error).slice(0, 300);
        else if (r.response.status >= 500) row.getError = (await r.response.text()).slice(0, 300);
      } catch (e) {
        row.getError = String((e as Error)?.message || e).slice(0, 300);
      }
    }
  } catch (e) {
    row.error = "threw: " + String((e as Error)?.stack || e).slice(0, 400);
  }
  rows.push(row);
  console.log(`${row.ok ? "ok  " : "FAIL"} ${repo}${row.error ? "  " + row.error.slice(0, 200) : `  GET / ${row.get}${row.getError ? " " + row.getError.slice(0, 120) : ""}`}`);
}
await Promise.all(Array.from({ length: 4 }, async () => { while (i < names.length) await one(names[i++]); }));

const tally = new Map<string, string[]>();
for (const r of rows) if (!r.ok) tally.set(reason(r.error!), [...(tally.get(reason(r.error!)) || []), r.repo]);
console.log(`\n${rows.filter((r) => r.ok).length} of ${rows.length} deploy; by reason:`);
for (const [k, v] of [...tally.entries()].sort((a, b) => b[1].length - a[1].length)) console.log(`${String(v.length).padStart(4)}  ${k}`);
const run = rows.filter((r) => r.ok);
console.log(`GET / of the ${run.length} deployed: ${run.filter((r) => r.get && r.get < 500 && !r.getError).length} answer below 500`);
if (process.env.OP_SURVEY_OUT) writeFileSync(process.env.OP_SURVEY_OUT, JSON.stringify(rows, null, 1));
process.exit(0);
