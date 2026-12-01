#!/usr/bin/env node
// Evals for the company AI: runs the scenarios in scripts/evals/*.json
// against fresh eval companies through the admin API, then prints a table
// and writes a JSON report. Usually started with: scripts/opadmin.sh eval
//
//   node scripts/eval.mjs [scenario-name-or-file ...] [--keep] [--report <file>] [--concurrency <n>, default 2]
//
// Needs OPENPOLSIA_ADMIN_TOKEN (opadmin.sh passes its token) and optionally
// OPENPOLSIA_URL (default https://openpolsia.com). Each scenario gets its own
// eval company (POST /admin/api/eval/company: owned by an internal eval
// user, left out of metrics, billing and email), runs its steps in write
// mode as the founder's chat, is checked, and the company is deleted again
// (--keep keeps it, to look at it on the admin API). The AI calls cost real
// money; the report has the cost per scenario.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseScenario, evaluateChecks, combineRuns } from "./evals/scenario.mjs";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "evals");
const BASE = (process.env.OPENPOLSIA_URL || "https://openpolsia.com").replace(/\/$/, "");
const TOKEN = process.env.OPENPOLSIA_ADMIN_TOKEN || "";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const keep = flag("--keep");
const reportPath = opt("--report") || join(tmpdir(), `openpolsia-eval-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
const concurrency = Math.max(1, Math.min(4, Number(opt("--concurrency")) || 2));

function loadScenarios(names) {
  const files = names.length
    ? names.map((n) => (n.endsWith(".json") ? resolve(n) : join(DIR, `${n}.json`)))
    : readdirSync(DIR).filter((f) => f.endsWith(".json")).sort().map((f) => join(DIR, f));
  return files.map((f) => parseScenario(JSON.parse(readFileSync(f, "utf8")), basename(f)));
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    // Bearer token and JSON, no Origin (admin-guard.ts)
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "openpolsia-eval" },
    body: body === undefined ? (method === "GET" ? undefined : "{}") : JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text.slice(0, 300) };
  }
  return { status: res.status, data };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One step: a chat turn (write mode, stored) or a task (write, waited
 *  for). All AI slots busy (429): wait and try again, up to 10 times. */
async function runStep(companyId, step) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const r =
      step.kind === "chat"
        ? await api("POST", `/admin/api/company/${companyId}/chat?full=1`, { message: step.message, mode: "write", persist: true })
        : await api("POST", `/admin/api/company/${companyId}/task?full=1`, { title: step.title, description: step.description, mode: "write", wait: true });
    if (r.status === 429) {
      await sleep(Number(r.data?.retryAfterMs) || 30_000);
      continue;
    }
    if (r.status !== 200) return { text: "", toolCalls: [], costUsd: 0, durationMs: 0, errors: [`HTTP ${r.status}: ${r.data?.error || "failed"}`] };
    const d = r.data;
    const errors = [...(d.errors || [])];
    if (step.kind === "task" && d.status !== "completed") errors.push(`task ${d.status}${d.timedOut ? " (timed out)" : ""}`);
    return { text: d.text || "", toolCalls: d.toolCalls || [], costUsd: d.costUsd || 0, durationMs: d.durationMs ?? d.waitedMs ?? 0, model: d.model, errors };
  }
  return { text: "", toolCalls: [], costUsd: 0, durationMs: 0, errors: ["all AI slots stayed busy"] };
}

async function runScenario(s) {
  const started = Date.now();
  const out = { scenario: s.name, tier: s.company.tier, pass: false, costUsd: 0, durationMs: 0, failing: [], steps: [], companyId: null };
  const made = await api("POST", "/admin/api/eval/company", s.company);
  if (made.status !== 200 || !made.data?.id) {
    out.failing.push(`eval company not made: HTTP ${made.status} ${made.data?.error || ""}`);
    return out;
  }
  out.companyId = made.data.id;
  out.slug = made.data.slug;
  try {
    const runs = [];
    for (const step of s.steps) {
      const run = await runStep(out.companyId, step);
      runs.push(run);
      const results = evaluateChecks(step.checks, run);
      out.steps.push({ kind: step.kind, input: step.kind === "chat" ? step.message : step.title, ...run, checks: results });
      for (const r of results) if (!r.pass) out.failing.push(`step ${out.steps.length}: ${Object.keys(r.check)[0]}: ${r.detail}`);
    }
    // Documents only when a check needs them (one admin read)
    let documents = [];
    if (s.checks.some((c) => "documentExists" in c || "documentMatches" in c || "documentNotMatches" in c)) {
      const co = await api("GET", `/admin/api/company/${out.companyId}`);
      documents = (co.data?.documents || []).map((d) => ({ title: d.title, content: d.content }));
    }
    const all = combineRuns(runs, documents);
    out.checks = evaluateChecks(s.checks, all);
    for (const r of out.checks) if (!r.pass) out.failing.push(`${Object.keys(r.check)[0]}: ${r.detail}`);
    out.costUsd = all.costUsd;
    out.pass = out.failing.length === 0;
  } finally {
    out.durationMs = Date.now() - started;
    if (!keep) {
      const del = await api("DELETE", `/admin/api/eval/company/${out.companyId}`);
      if (del.status !== 200) out.failing.push(`eval company not deleted: HTTP ${del.status}`);
    }
  }
  return out;
}

function table(rows) {
  const head = ["scenario", "tier", "result", "cost", "time", "failing checks"];
  const lines = rows.map((r) => [
    r.scenario,
    r.tier,
    r.pass ? "PASS" : "FAIL",
    `$${r.costUsd.toFixed(3)}`,
    `${Math.round(r.durationMs / 1000)}s`,
    r.failing.length ? r.failing[0].slice(0, 90) + (r.failing.length > 1 ? ` (+${r.failing.length - 1})` : "") : ""
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (l) => l.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd();
  return [fmt(head), w.map((n) => "-".repeat(n)).join("  "), ...lines.map(fmt)].join("\n");
}

async function main() {
  if (!TOKEN) {
    console.error("OPENPOLSIA_ADMIN_TOKEN is not set: run scripts/opadmin.sh eval (after scripts/opadmin.sh login)");
    process.exit(2);
  }
  const scenarios = loadScenarios(args);
  console.error(`${scenarios.length} scenario(s) against ${BASE}${keep ? " (keeping the eval companies)" : ""}`);
  const results = new Array(scenarios.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, scenarios.length) }, async () => {
      while (next < scenarios.length) {
        const i = next++;
        console.error(`  running ${scenarios[i].name} ...`);
        results[i] = await runScenario(scenarios[i]).catch((e) => ({
          scenario: scenarios[i].name,
          tier: scenarios[i].company.tier,
          pass: false,
          costUsd: 0,
          durationMs: 0,
          failing: [`runner error: ${String(e?.message || e)}`],
          steps: []
        }));
      }
    })
  );
  const report = {
    at: new Date().toISOString(),
    base: BASE,
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    costUsd: results.reduce((n, r) => n + r.costUsd, 0),
    results
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(table(results));
  console.log(`\n${report.passed}/${report.total} passed, $${report.costUsd.toFixed(3)} AI cost. Report: ${reportPath}`);
  process.exit(report.passed === report.total ? 0 : 1);
}

main().catch((e) => {
  console.error(String(e?.stack || e));
  process.exit(2);
});
