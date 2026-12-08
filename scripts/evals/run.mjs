// The skill evals' runner: each scenario (scripts/evals/skill-*.json,
// scenario.mjs) runs Claude Code headless as the founder's Claude, with
// only the OpenPolsia connector, against a fresh eval company on the live
// platform; then its checks, then the company is deleted.
//
//   node scripts/evals/run.mjs skill-client-work-cms [more names or paths]
//   node scripts/evals/run.mjs --all              every skill-*.json
//     --model opus        the model (claude --model)
//     --parallel 3        scenarios at a time
//     --keep              keep the eval companies (to look at them)
//     --out <dir>         where each run's record goes (default: a temp dir)
//   node scripts/evals/run.mjs --recheck <dir>   the scenarios' current checks
//                                                 on the records of an earlier run
//
// Needs: `claude` (Claude Code, signed in; it uses that account, no API key)
// and an admin token (scripts/opadmin.sh login). OPENPOLSIA_URL as in
// opadmin.sh. Per scenario: POST /admin/api/eval/company (the company and
// the skill's files as documents), POST .../mcp-token (a 3-hour token of
// the eval owner, pinned to the company), then one `claude -p` per chat
// step (the later steps resume the session) in an empty folder, with no
// built-in tools, skills, settings or CLAUDE.md: only the connector. Mail
// from eval companies is never sent (evals.ts; member invites and handovers
// of an eval token neither, mcp-members.ts). Task steps (the old company
// AI's) are skipped.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { parseScenario, evaluateChecks, combineRuns } from "./scenario.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.OPENPOLSIA_URL || "https://openpolsia.com";
const SERVER = "op";

function args(argv) {
  const o = { model: "opus", parallel: 3, keep: false, out: "", files: [], stepMinutes: 25, recheck: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model") o.model = argv[++i];
    else if (a === "--parallel") o.parallel = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--keep") o.keep = true;
    else if (a === "--recheck") o.recheck = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--step-minutes") o.stepMinutes = Number(argv[++i]) || 25;
    else if (a === "--all") o.files.push(...readdirSync(HERE).filter((f) => /^skill-.*\.json$/.test(f)).map((f) => join(HERE, f)));
    else o.files.push(existsSync(a) ? resolve(a) : join(HERE, a.endsWith(".json") ? a : a + ".json"));
  }
  return o;
}

function adminToken() {
  const file = join(homedir(), ".openpolsia", "admin-token");
  if (!existsSync(file)) throw new Error("No admin token: run scripts/opadmin.sh login");
  const [token, exp] = readFileSync(file, "utf8").split("\n");
  if (exp && new Date(exp) < new Date()) throw new Error("The admin token expired: run scripts/opadmin.sh login");
  return token.trim();
}

async function admin(method, path, body) {
  // (every write is JSON: the admin guard refuses others)
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${adminToken()}`, ...(method !== "GET" ? { "content-type": "application/json" } : {}) },
    body: method !== "GET" ? JSON.stringify(body ?? {}) : undefined
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

/** A tool result's text as JSON when it is JSON. An image beside it
 *  (screenshotPage) comes as its own block, or in Claude Code's stream as
 *  a line "[Image: source: ...]" after the JSON: the JSON part counts. */
function resultOf(content) {
  const texts = Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => String(c.text)) : [String(content ?? "")];
  const parse = (t) => {
    try {
      return { ok: true, v: JSON.parse(t) };
    } catch {
      return { ok: false };
    }
  };
  for (const t of texts) {
    const whole = parse(t);
    if (whole.ok) return whole.v;
    const head = parse(t.replace(/(\n\[Image: [^\n]*\]?)+[\s\S]*$/, ""));
    if (head.ok) return head.v;
  }
  return texts.join("\n");
}

/** One `claude -p` turn: its stream read into a run ({text, toolCalls,
 *  costUsd, durationMs, errors}). */
function claudeTurn({ message, sessionId, resume, mcpConfig, model, cwd, minutes }) {
  const argv = [
    "-p",
    message,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfig,
    "--tools",
    "",
    "--allowedTools",
    `mcp__${SERVER}`,
    "--disable-slash-commands",
    "--setting-sources",
    "project",
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId])
  ];
  return new Promise((done) => {
    const child = spawn("claude", argv, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const run = { text: "", toolCalls: [], costUsd: 0, durationMs: 0, errors: [] };
    const byId = new Map();
    const texts = [];
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      run.errors.push(`timed out after ${minutes} minutes`);
      child.kill("SIGTERM");
    }, minutes * 60_000);
    const line = (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      if (m.type === "assistant") {
        for (const c of m.message?.content || []) {
          if (c.type === "text" && c.text) texts.push(c.text);
          if (c.type === "tool_use") {
            const call = { tool: String(c.name).replace(new RegExp(`^mcp__${SERVER}__`), ""), input: c.input };
            byId.set(c.id, call);
            run.toolCalls.push(call);
          }
        }
      } else if (m.type === "user") {
        for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (c.type !== "tool_result" || !byId.has(c.tool_use_id)) continue;
          const call = byId.get(c.tool_use_id);
          call.result = resultOf(c.content);
          if (c.is_error) call.error = typeof call.result === "string" ? call.result : JSON.stringify(call.result);
        }
      } else if (m.type === "result") {
        run.costUsd = Number(m.total_cost_usd) || 0;
        run.durationMs = Number(m.duration_ms) || 0;
        if (m.is_error) run.errors.push(`claude: ${m.subtype || "error"} ${String(m.result || "").slice(0, 200)}`);
      }
    };
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => run.errors.push(`claude didn't start: ${e.message}`));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf.trim()) line(buf);
      run.text = texts.join("\n\n");
      if (code && !run.errors.length) run.errors.push(`claude exited ${code}: ${stderr.slice(0, 300)}`);
      done(run);
    });
  });
}

/** The company's documents ({title, content}) after the run, read over MCP
 *  with the same token (skills/ left out). */
async function documentsOf(mcp, token) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "openpolsia-eval-runner", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name, a) => resultOf((await client.callTool({ name, arguments: a })).content);
  const out = [];
  const seen = new Set();
  const walk = async (folder) => {
    if (seen.has(folder) || folder.startsWith("skills/") || seen.size > 60) return;
    seen.add(folder);
    const r = await call("listFiles", { folder });
    for (const d of r?.documents || []) {
      // (SVG is text, read like the rest)
      if (/\.(png|jpe?g|gif|webp|ico)$/i.test(d.path || d.title || "")) continue;
      const doc = await call("readFile", { id: d.id });
      // (documents an MCP client wrote come back marked as outside text)
      const unwrap = (t) => t.replace(/^<<<UNTRUSTED INPUT id=(\w+):[^\n]*>>>\n([\s\S]*)\n<<<END UNTRUSTED INPUT id=\1>>>$/, "$2");
      if (doc && typeof doc === "object" && !doc.error) out.push({ title: doc.title, content: unwrap(String(doc.content ?? "")) });
    }
    for (const f of r?.folders || []) await walk(f.endsWith("/") ? f : f + "/");
  };
  try {
    await walk("");
  } finally {
    await client.close().catch(() => {});
  }
  return out;
}

async function runScenario(file, o) {
  const s = parseScenario(JSON.parse(readFileSync(file, "utf8")), basename(file));
  const started = Date.now();
  const co = await admin("POST", "/admin/api/eval/company", s.company);
  const record = { name: s.name, file: basename(file), company: co, steps: [], checks: [], documents: [] };
  // The token's file goes whatever happens (the company's delete revokes it)
  const cwd = mkdtempSync(join(tmpdir(), `op-eval-${s.name}-`));
  try {
    const { token, mcp } = await admin("POST", `/admin/api/eval/company/${co.id}/mcp-token`);
    const mcpConfig = join(cwd, ".mcp-eval.json");
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [SERVER]: { type: "http", url: mcp, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
    const sessionId = randomUUID();
    const runs = [];
    let chatStarted = false;
    for (const [i, step] of s.steps.entries()) {
      if (step.kind !== "chat") {
        runs.push({ text: "", toolCalls: [], costUsd: 0, errors: [`step ${i + 1}: task steps aren't run here (the company AI is gone)`] });
        continue;
      }
      runs.push(await claudeTurn({ message: step.message, sessionId, resume: chatStarted, mcpConfig, model: o.model, cwd, minutes: o.stepMinutes }));
      chatStarted = true;
    }
    rmSync(mcpConfig, { force: true });
    const docErrors = [];
    record.documents = await documentsOf(mcp, token).catch((e) => (docErrors.push(`documents: ${String(e).slice(0, 200)}`), []));
    for (const [i, step] of s.steps.entries()) {
      record.steps.push({ ...runs[i], checks: evaluateChecks(step.checks, { ...runs[i], documents: record.documents }) });
    }
    record.checks = evaluateChecks(s.checks, { ...combineRuns(runs, record.documents), errors: [...combineRuns(runs).errors, ...docErrors] });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (!o.keep) await admin("DELETE", `/admin/api/eval/company/${co.id}`).catch((e) => console.error(`${s.name}: delete failed: ${e.message}`));
  }
  record.minutes = Math.round((Date.now() - started) / 6000) / 10;
  record.costUsd = record.steps.reduce((n, r) => n + (r.costUsd || 0), 0);
  record.pass = [...record.steps.flatMap((r) => r.checks), ...record.checks].every((c) => c.pass);
  return record;
}

function report(r) {
  const lines = [`${r.pass ? "PASS" : "FAIL"} ${r.name}  ($${r.costUsd.toFixed(2)}, ${r.minutes} min${r.company?.slug ? `, ${r.company.slug}` : ""})`];
  const show = (c, where) => lines.push(`  ${c.pass ? "ok  " : "FAIL"} ${where} ${JSON.stringify(c.check)}${c.pass ? "" : `\n         ${c.detail}`}`);
  r.steps.forEach((st, i) => {
    lines.push(`  step ${i + 1}: ${st.toolCalls.map((c) => c.tool + (c.error ? "!" : "")).join(", ") || "(no tools)"}`);
    st.checks.forEach((c) => show(c, `step ${i + 1}`));
  });
  r.checks.forEach((c) => show(c, "all"));
  return lines.join("\n");
}

/** The scenario's current checks on a saved record (no new run). */
function recheck(record) {
  const s = parseScenario(JSON.parse(readFileSync(join(HERE, record.file), "utf8")), record.file);
  const steps = record.steps.map((st) => ({ ...st, toolCalls: st.toolCalls.map((c) => (typeof c.result === "string" ? { ...c, result: resultOf(c.result) } : c)) }));
  record.steps = steps.map((st, i) => ({ ...st, checks: evaluateChecks(s.steps[i]?.checks || [], { ...st, documents: record.documents }) }));
  record.checks = evaluateChecks(s.checks, combineRuns(steps, record.documents));
  record.pass = [...record.steps.flatMap((r) => r.checks), ...record.checks].every((c) => c.pass);
  return record;
}

async function main() {
  const o = args(process.argv.slice(2));
  if (o.recheck) {
    const records = readdirSync(o.recheck).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(o.recheck, f), "utf8")));
    const done = records.filter((r) => r.file && r.steps?.length).map(recheck);
    for (const r of done) console.log(report(r));
    console.log(`\n${done.filter((r) => r.pass).length}/${done.length} scenarios pass with the current checks`);
    process.exit(done.every((r) => r.pass) ? 0 : 1);
  }
  if (!o.files.length) {
    console.error("Usage: node scripts/evals/run.mjs <scenario name or file>... | --all  [--model opus] [--parallel 3] [--keep] [--out dir]");
    process.exit(2);
  }
  adminToken();
  const out = o.out || mkdtempSync(join(tmpdir(), "op-evals-"));
  mkdirSync(out, { recursive: true });
  const queue = [...o.files];
  const results = [];
  const worker = async () => {
    for (let f; (f = queue.shift()); ) {
      let r;
      try {
        r = await runScenario(f, o);
      } catch (e) {
        r = { name: basename(f, ".json"), pass: false, steps: [], checks: [], costUsd: 0, minutes: 0, error: String(e?.message || e) };
      }
      writeFileSync(join(out, `${r.name}.json`), JSON.stringify(r, null, 1));
      console.log(r.error ? `ERROR ${r.name}: ${r.error}` : report(r));
      results.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.parallel, o.files.length) }, worker));
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} scenarios passed, $${results.reduce((n, r) => n + (r.costUsd || 0), 0).toFixed(2)}; records in ${out}`);
  process.exit(passed === results.length ? 0 : 1);
}

main();
