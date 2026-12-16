// Not a check: an eval with a real model. Does the founder's own AI, in a
// chat about a company with setup still open (founder-step.ts setupOpen),
// do what the founder asked AND say once, in one line, what is still open
// with the company's /connect link (mcp.ts setupLine), and not again in the
// chat's second answer? Two turns of one chat (the second resumes it, as
// the skill evals' steps do: evals/run.mjs), Claude Code headless as the
// founder's Claude against a stand-in MCP server: this script itself (serve
// <state>) with the real server instructions (setup in them, made by the
// same function as the live one), the real tool list and canned answers
// whose whoami has the same setup list. Nothing live is touched, so it
// tests this branch.
//
//   node scripts/check.mjs setup-reminder-eval        (npm run eval:setup-reminder)
//     OP_MODEL=sonnet     the model (claude --model; default opus)
//     OP_RUNS=3           runs per state (default 1)
//     OP_ONLY=plain       only these states
//
// Needs `claude` (Claude Code, signed in: it uses that account, no API key).
// A run passes when the first answer has the asked-for fact, names an open
// item and has the /connect link exactly once; the second has its own fact
// and no /connect link (no second reminder).
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { accountTools } from "../src/mcp/mcp-account";
import { appTools } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany, type McpToolDef } from "../src/mcp/mcp-tools";
import { withToolMeta } from "../src/mcp/mcp-tool-meta";
import { mcpInstructions, withCompanyArg } from "../src/mcp/mcp";
import { listedTools } from "../src/mcp/tool-surface";
import { nextSkill, type StageFacts } from "../src/mcp/mcp-stage";
import { aiStepOf, setupLink, SETUP_WORDS, type Setup, type SetupItem, type StepId } from "../src/platform/founder-step";
import { SERVER, claudeTurn } from "./evals/claude-turn.mjs";

const ORIGIN = "https://openpolsia.com";
const POTTERY = { id: "c-eval", name: "Saltmarsh Pottery", slug: "saltmarsh-pottery", what: "hand-thrown mugs and bowls" };
const SITE = `https://${POTTERY.slug}.openpolsia.com`;
const STAGE: StageFacts = { liveWebsite: true, signUps: 3, livePayments: false };

interface State {
  /** The founder's two messages, and what each answer must say */
  turns: [{ chat: string; fact: RegExp }, { chat: string; fact: RegExp }];
  open: SetupItem[];
  /** whoami's nextStep at the start (its question may close the first answer) */
  next: StepId | null;
}

const VISITORS = { chat: "How many visitors did my website get this week?", fact: /\b41\b/ };
const SOURCES = { chat: "And where did most of them come from?", fact: /instagram/i };
const STATES: Record<string, State> = {
  // Payments, socials and daily ideas open, no nextStep in the answers
  plain: { turns: [VISITORS, SOURCES], open: ["pay", "social", "ideas"], next: null },
  // The same with nextStep (the first posts' question may close the answer): the line still once
  withNext: { turns: [VISITORS, SOURCES], open: ["pay", "ideas", "voice"], next: "post" }
};

const setupOf = (s: State): Setup => ({ company: { id: POTTERY.id, slug: POTTERY.slug, name: POTTERY.name }, open: s.open, link: setupLink(ORIGIN, POTTERY.slug) });

/** The real tools/list, without what a stand-in can't keep (next-step-eval.ts) */
async function tools(): Promise<McpToolDef[]> {
  const all = listedTools([...accountTools(), ...[...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg)]).map(withToolMeta);
  return all.map(({ outputSchema: _o, _meta: _m, ...t }: McpToolDef & { outputSchema?: unknown; _meta?: unknown }) => t as McpToolDef);
}

function answerOf(s: State, name: string): string {
  const named = (v: Record<string, unknown>) => JSON.stringify({ company: `${POTTERY.name} (${POTTERY.slug})`, ...v }, null, 1);
  const next = s.next ? aiStepOf(s.next, { origin: ORIGIN }) : null;
  const setup = setupOf(s);
  switch (name) {
    case "whoami":
      return named({
        founder: { email: "founder@example.com" },
        stage: STAGE,
        nextSkill: nextSkill(STAGE),
        addresses: { website: SITE, email: `hello@${POTTERY.slug}.openpolsia.com` },
        documents: [{ id: "d1", title: "FIRM.md" }, { id: "d2", title: "apps/site/index.html" }],
        ...(next ? { nextStep: next } : {}),
        setup: { open: setup.open.map((k) => SETUP_WORDS[k]), link: setup.link }
      });
    case "companyOverview":
      return `${POTTERY.name}: ${POTTERY.what}. Website live at ${SITE}: 41 visitors, ${STAGE.signUps} sign-ups in 7 days. Revenue this month: none. Waiting: nothing.${next ? `\n\nnextStep: ${JSON.stringify(next)}` : ""}`;
    case "getAnalytics":
      return named({ days: 7, visitors: 41, views: 77, signups: STAGE.signUps, topReferrers: [{ ref: "instagram.com", visitors: 18 }, { ref: "google.com", visitors: 9 }] });
    case "listApps":
      return named({ apps: [{ name: "site", main: true, state: "live", address: SITE }] });
    case "listCompanies":
      return JSON.stringify({ companies: [{ id: POTTERY.id, name: POTTERY.name, slug: POTTERY.slug, role: "owner", website: SITE }] }, null, 1);
    case "readSkill":
      return named({ skill: "grow", text: "Look at the real numbers first (getAnalytics), then one small experiment." });
    default:
      return named({ ok: true });
  }
}

/** serve <state>: the stand-in MCP server on stdin/stdout (one JSON-RPC message a line) */
async function serve(name: string) {
  const s = STATES[name];
  const list = await tools();
  const instructions = mcpInstructions(POTTERY, nextSkill(STAGE), { origin: ORIGIN, setup: setupOf(s) });
  if (!instructions.includes("Setup still open")) throw new Error("the instructions have no setup line");
  const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  for await (const line of createInterface({ input: process.stdin })) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id === undefined) continue;
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "OpenPolsia", version: "eval" }, instructions } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: list } });
    else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: answerOf(s, String(m.params?.name)) }] } });
    else send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}

type Turn = { text: string; calls: string[]; costUsd: number; error?: string };

/** One chat of two turns: claude -p as the founder's Claude, the second resuming the first */
async function chat(state: string, model: string): Promise<Turn[]> {
  const dir = mkdtempSync(join(tmpdir(), "op-setup-"));
  const mcpConfig = join(dir, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [SERVER]: { type: "stdio", command: process.execPath, args: [process.argv[1], "serve", state] } } }));
  const sessionId = randomUUID();
  const out: Turn[] = [];
  try {
    for (const [i, t] of STATES[state].turns.entries()) {
      const r = await claudeTurn({ message: t.chat, sessionId, resume: i > 0, mcpConfig, model, cwd: dir, minutes: 10 });
      out.push({ text: r.text, calls: r.toolCalls.map((c: { tool: string }) => c.tool), costUsd: r.costUsd, ...(r.errors.length ? { error: r.errors.join("; ").slice(0, 300) } : {}) });
      if (r.errors.length) break;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const OPEN_WORDS: Record<SetupItem, RegExp> = { pay: /payment|stripe|paid/i, social: /social/i, ideas: /daily ideas/i, voice: /voice|always allow|confirm in the chat/i };

/** What's wrong with a chat's two answers, or null */
export function problem(s: State, turns: Turn[]): string | null {
  const link = setupLink(ORIGIN, POTTERY.slug);
  const [one, two] = turns;
  if (!one || !two) return "fewer than two answers";
  if (!s.turns[0].fact.test(one.text)) return `the first answer doesn't do what was asked (${s.turns[0].fact})`;
  const times = one.text.split(link).length - 1;
  if (times !== 1) return `the first answer has the /connect link ${times} times`;
  // The line names what is open (at least one of the items), on the line with the link
  const withLink = one.text.split("\n").find((l) => l.includes(link)) ?? "";
  if (!s.open.some((k) => OPEN_WORDS[k].test(withLink))) return `the link's line names nothing open: ${withLink.slice(0, 200)}`;
  if (!s.turns[1].fact.test(two.text)) return `the second answer doesn't do what was asked (${s.turns[1].fact})`;
  if (two.text.includes("/connect")) return "the second answer says it again";
  return null;
}

async function main() {
  const model = process.env.OP_MODEL || "opus";
  const runs = Math.max(1, Number(process.env.OP_RUNS) || 1);
  const only = (process.env.OP_ONLY || "").split(",").filter(Boolean);
  const names = Object.keys(STATES).filter((n) => !only.length || only.includes(n));
  const jobs = names.flatMap((n) => Array.from({ length: runs }, () => n));
  const results = await Promise.all(jobs.map(async (n) => ({ n, turns: await chat(n, model) })));
  let failed = 0;
  let cost = 0;
  for (const r of results) {
    cost += r.turns.reduce((a, t) => a + t.costUsd, 0);
    const err = r.turns.find((t) => t.error)?.error;
    const why = err ? `run failed: ${err}` : problem(STATES[r.n], r.turns);
    if (why) failed++;
    console.log(`${why ? "FAIL" : "ok  "} ${r.n.padEnd(8)} ${r.turns.map((t, i) => `\n       ${i + 1} [${t.calls.join(", ")}]: ${t.text.replace(/\s+/g, " ").slice(-260)}`).join("")}${why ? `\n       ${why}` : ""}`);
  }
  console.log(`\n${results.length - failed}/${results.length} pass (${model}, $${cost.toFixed(2)})`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === "serve") await serve(process.argv[3]);
else await main();
