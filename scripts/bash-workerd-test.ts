// The bash tool in workerd itself (Miniflare, headless): the tool as the
// company's object runs it, with real SQLite and its transactions, real D1,
// R2 and the shell in its own isolate by the Worker Loader. What a command
// does in every detail: bash-test. With BENCH=1: the times.
// Run: node scripts/check.mjs bash
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

// The built shell is what its source and the pinned just-bash make
execFileSync(process.execPath, ["scripts/build-shell.mjs", "--check"], { stdio: "inherit" });

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { mcpContext, mcpRunTool } from "./src/mcp/mcp-tools";
import { companyTrash } from "./src/mcp/tools/context";
import { DOC_REV_SQL } from "./src/platform/doc-store";
import { TRASH_SQL } from "./src/platform/trash";
import { ScopedFiles } from "./src/capabilities/files/files";
import { FileIndexObject } from "./src/capabilities/files/file-index";
import { SHELL_LIMITS, runInShell } from "./src/capabilities/shell/run-shell";
const caller = { userId: "u1", grantId: "g1", client: "Claude", origin: "https://firmkit.test" };
const encoder = new TextEncoder();
export class CompanyDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    for (const s of ["CREATE TABLE IF NOT EXISTS document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)", DOC_REV_SQL, TRASH_SQL,
      "CREATE TABLE IF NOT EXISTS app (name TEXT PRIMARY KEY)", "INSERT OR IGNORE INTO app VALUES ('shop')",
      "CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT, type TEXT, source TEXT, content TEXT, created_at TEXT)"]) sql.exec(s);
  }
  // The index of the files, as CompanyDO has it (file-index.ts): the tool,
  // running in this object, reaches it through its own stub
  fileIndex(companyId, op) {
    this.files ??= new FileIndexObject({ sql: this.ctx.storage.sql, db: this.env.DB, storedCompanyId: async () => "c1", destroyed: async () => false, background: (p) => this.ctx.waitUntil(p), move: () => import("./src/capabilities/files/file-index-move") });
    return this.files.fileIndex(companyId, op);
  }
  fileIndexBackfill(companyId, o) {
    this.fileIndex(companyId, { op: "total" });
    return this.files.fileIndexBackfill(companyId, o);
  }
  deps() {
    const storage = this.ctx.storage;
    const apps = { hasApp: (n) => n === "shop", noteFilesDelta() {}, shownOn() { return this; }, knownOwnDomains: () => ({}), sitesDomain: () => undefined, trashHandler: () => ({ restore: () => ({ error: "no" }), purge() {} }) };
    return { sql: storage.sql, db: this.env.DB, env: this.env, apps, companyId: "c1", companySlug: "acme", companyName: "Acme", paid: true, transact: (fn) => storage.transactionSync(fn) };
  }
  async tool(name, args) {
    const began = performance.now();
    const a = await mcpRunTool(mcpContext(this.deps(), caller), name, args);
    return { ms: performance.now() - began, ...JSON.parse(a.content[0].text) };
  }
  fill(n, bytes) {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM document");
    const line = "The quick brown fox jumps over the lazy dog, as it does in most texts of this kind.\\n";
    for (let i = 0; i < n; i++) sql.exec("INSERT INTO document VALUES (?, ?, ?, ?)", "d" + i, "notes/" + (i % 40) + "/note-" + i + ".md", ("# Note " + i + "\\nneedle\\n" + line.repeat(Math.ceil(bytes / line.length))).slice(0, bytes), new Date(1e12 + i * 1000).toISOString());
  }
  async file(path, size) {
    const files = new ScopedFiles({ bucket: this.env.FILES, db: this.env.DB, companies: this.env.COMPANY_DO, companyId: "c1", tier: "paid", scope: { kind: "company" } });
    await files.put(path, new Uint8Array(size).map((_, i) => (i * 7) % 256));
  }
  async all() {
    const out = {};
    for (const d of this.ctx.storage.sql.exec("SELECT title, content FROM document ORDER BY title")) out[d.title] = d.content;
    for (const o of (await this.env.FILES.list()).objects) out[o.key] = o.size;
    return out;
  }
  // A shell that answers nothing for longer than the object waits
  async hang(command, wallMs) {
    const began = Date.now();
    const out = await runInShell(this.env, "c1", { command, entries: [] }, async () => [], wallMs).then((o) => ({ out: { exitCode: o.exitCode, stopped: o.stopped } }), (e) => ({ error: e.message }));
    return { ms: Date.now() - began, ...out };
  }
  limits() {
    return SHELL_LIMITS;
  }
  // The same with less time than its 20 seconds
  async timed(command, timeMs) {
    const entries = [{ path: "notes.md", size: 4, mtime: 0 }];
    return runInShell(this.env, "t" + timeMs, { command, entries }, async (refs) => refs.map((ref) => ({ ref, bytes: encoder.encode("one\\n") })), 10_000, timeMs).then((o) => ({ out: { exitCode: o.exitCode, stopped: o.stopped, changes: o.changes.length, gone: o.gone.length } }), (e) => ({ error: e.message }));
  }
  async both(slow) {
    const began = Date.now();
    const running = this.tool("bashWrite", { command: slow });
    await scheduler.wait(50);
    const other = await this.tool("readFile", { id: "notes.md" });
    return { otherMs: Date.now() - began, other: other.content, slow: await running };
  }
}
export default {
  async fetch(request, env) {
    const [method, ...args] = await request.json();
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName("c1"));
    return Response.json((await stub[method](...args)) ?? null);
  }
};`;
const built = await build({ stdin: { contents: SOURCE, resolveDir: process.cwd(), loader: "js" }, bundle: true, format: "esm", platform: "browser", conditions: ["workerd", "worker"], write: false, external: ["cloudflare:*", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary" }, logLevel: "error", minify: true, keepNames: true });
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-08-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: built.outputFiles[0].text } } },
        env: { COMPANY_DO: { type: "durable-object", worker: "w", exportName: "CompanyDO" }, LOADER: { type: "worker-loader" }, DB: { type: "d1", id: "db" }, FILES: { type: "r2", name: "files" } },
        exports: { CompanyDO: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
const call = async (...args: unknown[]) => {
  const r = await mf.dispatchFetch("http://x/", { method: "POST", body: JSON.stringify(args) });
  const text = await r.text();
  if (!r.ok) throw new Error(text.slice(0, 500));
  return JSON.parse(text) as any;
};
const look = async (command: string) => call("tool", "bash", { command });
const bash = async (command: string) => call("tool", "bashWrite", { command });
const ok = (a: any) => (assert.equal(a.error, undefined, JSON.stringify(a)), a);

let failed = false;
try {
  const db = (await mf.getD1Database("DB")) as any;
  for (const f of ["0013_daily_caps", "0022_files", "0120_file_total"]) {
    // Statement by statement (a trigger holds semicolons)
    const sql = readFileSync(`migrations/${f}.sql`, "utf8").replace(/^\s*--.*$/gm, "");
    for (const s of sql.match(/\s*CREATE TRIGGER[\s\S]*?END;|[^;]+;/g) || []) if (s.trim()) await db.prepare(s.trim()).run();
  }

  await db.prepare("CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL)").run();

  // ---------- Documents and files, saved and undone ----------
  ok(await bash("printf 'one\\ntwo\\n' > notes.md; echo é > brand/a.md; echo iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg== | base64 -d > brand/logo.png"));
  await call("file", "brand/film.bin", 3_000_000);
  const before = await call("all");
  assert.equal(before["c1/files/brand/film.bin"], 3_000_000);
  const a = ok(await bash("sed -i s/one/ONE/ notes.md; mv brand b2; cp b2/film.bin c.bin; rm b2/a.md; grep -rn ONE ."));
  assert.match(a.stdout, /^<<<UNTRUSTED INPUT.*\nnotes\.md:1:ONE\n/, "what an agent wrote is marked, as in readFile");
  assert.deepEqual([a.changed, a.created, a.deleted, a.moved.length], [["notes.md"], ["c.bin"], ["brand/a.md"], 2], JSON.stringify(a));
  const after = await call("all");
  assert.deepEqual([after["notes.md"], after["c1/files/b2/film.bin"], after["c1/files/c.bin"], after["brand/a.md"]], ["ONE\ntwo\n", 3_000_000, 3_000_000, undefined]);
  ok(await call("tool", "restoreFromTrash", { id: a.trashed[0].id }));
  assert.deepEqual(Object.fromEntries(Object.entries(await call("all")).filter(([k]) => !k.includes("/trash/"))), before);
  console.log("ok   a command on documents, an image and R2 files, saved and undone, in the object's own transaction");

  // The files' index moved into the object (file-index.ts): the same again,
  // the object deciding; D1 gets each change after it
  const movedIndex = await call("fileIndexBackfill", "c1", { pages: 5 });
  assert.equal(movedIndex.mode, "do", JSON.stringify(movedIndex));
  const b = ok(await bash("cp brand/film.bin d.bin; rm brand/a.md"));
  assert.deepEqual([b.created, b.deleted], [["d.bin"], ["brand/a.md"]], JSON.stringify(b));
  ok(await call("tool", "restoreFromTrash", { id: b.trashed[0].id }));
  assert.deepEqual(Object.fromEntries(Object.entries(await call("all")).filter(([k]) => !k.includes("/trash/"))), before);
  const inObject = await call("fileIndex", "c1", { op: "range", from: "c1/", to: "c10", limit: 100 });
  let inD1: unknown[] = [];
  for (let i = 0; i < 50; i++) {
    inD1 = (await db.prepare("SELECT key, size, ver, updated_at FROM file_object WHERE company_id = 'c1' ORDER BY key").all()).results;
    if (JSON.stringify(inD1) === JSON.stringify(inObject)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(inD1, inObject);
  console.log("ok   with the files' index in the object (reached through its own stub): the same, and D1 gets each change after it");

  // bash on the same files: not saved
  const now = await call("all");
  const only = await look("rm notes.md; mv brand b3; echo 1 > n.md");
  assert.match(only.error, /^Nothing was changed: bash only looks, and this command would delete notes\.md, /);
  assert.deepEqual(await call("all"), now);
  console.log("ok   bash only looks");

  // ---------- No network, no secrets ----------
  assert.match(ok(await bash("curl -s https://example.com; echo; env")).stderr, /curl: command not found/);
  console.log("ok   no curl in the shell");

  // ---------- Commands that don't end ----------
  for (const cmd of ["rm notes.md; while true; do :; done", "rm notes.md; yes > y.txt; :(){ :|:& };:", "rm notes.md; awk 'BEGIN{while(1){}}'", "rm notes.md; x=aaaaaaaaaaaaaaaaaa; while true; do x=$x$x; done", "rm notes.md; seq 1 1000000000 | sort | tail -1"]) {
    const r = await bash(cmd);
    assert.match(r.error, /^Nothing was saved: the command was stopped/, cmd);
    assert.ok(r.ms < 15_000, `${cmd}: ${r.ms} ms`);
  }
  assert.equal((await call("all"))["notes.md"], "one\ntwo\n");
  console.log("ok   loops, forks and growing strings stop at a limit, and nothing is saved");

  const h = await call("hang", "sleep 30", 1_000);
  assert.match(h.error, /longer than 1 seconds/);
  assert.ok(h.ms < 3_000);
  assert.deepEqual((await call("hang", "true", 5_000)).out, { exitCode: 0 });
  console.log("ok   a shell that doesn't answer is left behind; the next command has a new one");

  const both = await call("both", "sleep 3; echo slow");
  assert.equal(both.slow.stdout, "slow\n");
  assert.match(both.other, /one\ntwo/);
  assert.ok(both.otherMs < 2_000, `${both.otherMs} ms`);
  console.log("ok   the company's object answers others while a command runs");

  // A command that only computes can hold the object's thread (it does here):
  // it has to stop by itself, soon. cpuMs isn't kept by Miniflare
  assert.ok((await call("limits")).cpuMs <= 3_000);
  for (const cmd of ["rm notes.md; awk 'BEGIN{for(i=0;i<90000;i++)for(j=0;j<90000;j++)x++}'", "rm notes.md; awk 'BEGIN{for(i=0;i<90000;i++){j=0;while(j<90000)j++}}' | cat", "for i in 1 2 3 4 5 6 7 8 9; do awk 'BEGIN{for(i=0;i<900;i++)for(j=0;j<900;j++)x++}'; done; rm notes.md"]) {
    const busy = await call("both", cmd);
    assert.match(busy.slow.error, /^Nothing was saved: the command was stopped, awk/, cmd);
    assert.match(busy.other, /one\ntwo/);
    assert.ok(busy.otherMs < 4_000, `${cmd}: ${busy.otherMs} ms`);
  }
  console.log("ok   a command that only computes is stopped before the object waits long");

  // Its time is up in a subshell, a pipe or a loop: not saved half done
  const late = await Promise.all(["(rm notes.md; sleep 25)", "rm notes.md | sleep 25", "rm notes.md; for i in 1 2 3 4 5 6 7 8 9; do sleep 3; echo $i >> n.md; done"].map((c, i) => call("timed", c, 1_000 + i)));
  for (const r of late) assert.match(r.out?.stopped || "", /it ran longer than/, JSON.stringify(r));
  console.log("ok   a command whose time is up says so, wherever it was");

  // ---------- 2,000 documents ----------
  ok(await bash("rm -r *"));
  await call("fill", 2_000, 4_000);
  const g = ok(await look("grep -rl needle . | wc -l"));
  assert.equal(g.stdout.trim(), "2000");
  const s = ok(await bash("sed -i s/needle/pin/ notes/1/*.md"));
  assert.equal(s.changed.length, 50);
  console.log(`ok   grep -r over 2,000 documents of 4 KB (${Math.round(g.ms)} ms), sed -i on 50 (${Math.round(s.ms)} ms)`);

  if (process.env.BENCH) {
    const ms = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;
    for (const n of [10, 500, 2_000]) {
      await call("fill", n, 4_000);
      const line = [`${n} documents`];
      for (const [name, cmd] of [["ls", "ls -R"], ["grep -r", "grep -rn needle ."], ["sed -i (one)", "sed -i s/needle/pin/ notes/0/note-0.md"], ["sed -i (10)", "sed -i s/brown/red/ notes/*/note-?.md"]]) {
        // A new isolate: as the first command after a while
        await call("hang", "sleep 30", 1);
        const first = ok(await bash(cmd)).ms;
        const more: number[] = [];
        for (let i = 0; i < 5; i++) more.push(ok(await bash(cmd.startsWith("sed") ? cmd.replace(/s\/.*?\/.*?\//, `s/T?he/${i}/`).replace("sed -i", "sed -E -i") : cmd)).ms);
        line.push(`${name}: ${ms(first)}, then ${ms(more.sort((a, b) => a - b)[2])}`);
      }
      console.log(line.join(" | "));
    }
  }
} catch (e) {
  failed = true;
  console.log("FAIL " + String((e as Error)?.stack || e).split("\n").slice(0, 20).join("\n  "));
} finally {
  await mf.dispose();
}
process.exit(failed ? 1 : 0);
