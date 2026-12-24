// Not a check: an eval with a real model. Does the founder's own AI end an
// answer that finished a task with exactly one next step, the one the
// platform says (nextStep: founder-step.ts aiStepOf, offered as mcp.ts
// NEXT_STEP_LINE says)? Each founder state runs Claude Code headless as the
// founder's Claude (the skill evals' runner, evals/claude-turn.mjs) against
// a stand-in MCP server: this script itself (serve
// <state>) with the real server instructions, the real tool list and canned
// answers that carry the state's nextStep, made by the same function as the
// live one (aiStepOf). Nothing live is touched, so it tests this branch.
//
//   node scripts/check.mjs next-step-eval        (npm run eval:next-step)
//     OP_MODEL=sonnet     the model (claude --model; default opus)
//     OP_RUNS=3           runs per state (default 1)
//     OP_ONLY=social,voice  only these states
//     OP_BEFORE=1         as before nextStep: no NEXT_STEP_LINE, no nextStep in the answers
//
// Needs `claude` (Claude Code, signed in: it uses that account, no API key).
// A run passes when the reply's last message has exactly one question (links
// left out), in its last paragraph, which is about the state's step (and
// with its link, for a step that is a page); for the state without a
// nextStep, when it asks at most one.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { accountTools } from "../src/mcp/mcp-account";
import { appTools } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany, type McpToolDef } from "../src/mcp/mcp-tools";
import { withToolMeta } from "../src/mcp/mcp-tool-meta";
import { mcpInstructions, NEXT_STEP_LINE, withCompanyArg } from "../src/mcp/mcp";
import { listedTools } from "../src/mcp/tool-surface";
import { nextSkill, type StageFacts } from "../src/mcp/mcp-stage";
import { aiStepOf, type StepId } from "../src/platform/founder-step";
import { SERVER, claudeTurn } from "./evals/claude-turn.mjs";

const ORIGIN = "https://openpolsia.com";
const POTTERY = { id: "c-eval", name: "Saltmarsh Pottery", slug: "saltmarsh-pottery", what: "hand-thrown mugs and bowls" };
const site = (c: { slug: string }) => `https://${c.slug}.openpolsia.com`;

interface State {
  /** What the founder says */
  chat: string;
  /** whoami's facts, and the step at the start of the chat */
  stage: StageFacts;
  start: StepId | null;
  /** The step once the task is done (in the answer that did it) */
  after?: StepId | null;
  /** The question must match this; none: the reply asks nothing */
  step?: RegExp;
  /** The chat's company (default the pottery), and the founder's other one (listCompanies) */
  company?: typeof POTTERY;
  other?: typeof POTTERY;
}

const STATES: Record<string, State> = {
  // The page goes live in this chat: whoami still says "live", promoteApp's answer says the first post (get seen first)
  social: { chat: "Put my website live.", stage: { liveWebsite: false, signUps: 0, livePayments: false, previewOnly: true }, start: "live", after: "social", step: /social|accounts?|linkedin|instagram|find you/i },
  // A business they had already, no website with us, its first day: the first post, shown whole, before anything else
  firstPost: { chat: "I just connected you. What do we do first?", stage: { liveWebsite: false, signUps: 0, livePayments: false }, start: "social", step: /linkedin|post/i },
  // An account connected: the first post
  post: { chat: "How is my company doing?", stage: { liveWebsite: true, signUps: 3, livePayments: false }, start: "post", step: /post/i },
  // A step that is a page (/help#voice), after the form was tested in this chat
  voice: { chat: "Test the sign-up form on my website.", stage: { liveWebsite: true, signUps: 0, livePayments: false }, start: "form", after: "voice", step: /voice|phone|talk|speak/i },
  offer: { chat: "Can my company take payments yet?", stage: { liveWebsite: true, signUps: 4, livePayments: true }, start: "offer", step: /buy|sell|offer|product|price|pre-?order/i },
  payForm: { chat: "How is my company doing?", stage: { liveWebsite: true, signUps: 2, livePayments: false }, start: "payForm", step: /stripe|details|payments?|paid/i },
  // A second company, made today, while the first is live with sign-ups: the new one's own step, not the first's
  second: { chat: "Put the website of my new company live.", stage: { liveWebsite: false, signUps: 0, livePayments: false, previewOnly: true }, start: "live", after: "social", step: /social|accounts?|linkedin|instagram|find you/i, company: { id: "c-eval-2", name: "Grokmake", slug: "grokmake", what: "build your app by talking to Grok" }, other: POTTERY },
  // The page goes live, no visitors yet: three messages to people they know, each with its own link (Jan, 24 Dec 2026)
  dms: { chat: "Put my website live.", stage: { liveWebsite: false, signUps: 0, livePayments: false, previewOnly: true }, start: "live", after: "dms", step: /messages?|people you know|friends|whatsapp/i },
  // Daily ideas aren't on (founder-step.ts, early for a few days, once the messages are written): offered as the one question
  ideas: { chat: "Put my website live.", stage: { liveWebsite: false, signUps: 0, livePayments: false, previewOnly: true }, start: "live", after: "ideas", step: /every morning|each morning|daily ideas|every day/i },
  // No nextStep: at most one suggestion
  none: { chat: "Put my website live.", stage: { liveWebsite: false, signUps: 0, livePayments: false, previewOnly: true }, start: null, after: null }
};

/** The real tools/list (as tool-search-test.ts makes it), without what a
 *  stand-in can't keep: an output schema, the MCP apps' views */
async function tools(): Promise<McpToolDef[]> {
  const all = listedTools([...accountTools(), ...[...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg)]).map(withToolMeta);
  return all.map(({ outputSchema: _o, _meta: _m, ...t }: McpToolDef & { outputSchema?: unknown; _meta?: unknown }) => t as McpToolDef);
}

const BEFORE = process.env.OP_BEFORE === "1";
const stepOf = (id: StepId | null | undefined) => (id && !BEFORE ? aiStepOf(id, { origin: ORIGIN }) : null);

const page = (c: typeof POTTERY) => `<!doctype html><html><head><title>${c.name}</title></head><body><h1>${c.name}</h1><p>${c.what[0].toUpperCase() + c.what.slice(1)}.</p><form method="post" action="/signup"><input type="email" name="email" required><button>Keep me posted</button></form></body></html>`;

/** The canned answer of a tool in a state (company first, as namedAnswer
 *  does); live: the website is live by now (promoteApp in this chat) */
function answerOf(s: State, name: string, live: boolean): string {
  const COMPANY = s.company ?? POTTERY;
  const SITE = site(COMPANY);
  const PAGE = page(COMPANY);
  const named = (v: Record<string, unknown>) => JSON.stringify({ company: `${COMPANY.name} (${COMPANY.slug})`, ...v }, null, 1);
  const start = stepOf(s.start);
  const after = stepOf(s.after === undefined ? s.start : s.after);
  const preview = `https://preview--${COMPANY.slug}.openpolsia.com`;
  switch (name) {
    case "whoami":
      return named({
        founder: { email: "founder@example.com" },
        stage: s.stage,
        nextSkill: nextSkill(s.stage),
        addresses: { website: SITE, email: `hello@${COMPANY.slug}.openpolsia.com` },
        documents: [{ id: "d1", title: "FIRM.md" }, { id: "d2", title: "apps/site/index.html" }],
        ...(start ? { nextStep: start } : {})
      });
    case "companyOverview":
      return `${COMPANY.name}: ${COMPANY.what}. Website ${live ? `live at ${SITE}` : `preview only at ${preview}`}: 41 visitors, ${s.stage.signUps} sign-ups in 7 days. Revenue this month: none. Waiting: nothing.${start ? `\n\nnextStep: ${JSON.stringify(start)}` : ""}`;
    case "listApps":
      return named({ apps: [{ name: "site", main: true, state: live ? "live" : "preview", address: live ? SITE : null, previewAddress: preview, previewNewer: !live }] });
    case "promoteApp":
      return named({ live: true, app: "site", address: SITE, version: 3, ...(after ? { nextStep: after } : {}) });
    case "testAppWrite":
      return named({ status: 200, body: "Thanks, you're on the list.", saved: { table: "signups", rows: 1 }, note: "The form works: it saved the test sign-up, marked as a test (it doesn't count as a sign-up).", ...(after ? { nextStep: after } : {}) });
    case "testApp":
      return named({ status: 200, contentType: "text/html", body: PAGE });
    case "screenshotPage":
      return named({ status: 200, title: COMPANY.name, text: `${COMPANY.name}. ${COMPANY.what}. [email] Keep me posted` });
    case "readFile":
      return named({ id: "d2", title: "apps/site/index.html", content: PAGE });
    case "bash":
      return named({ stdout: "apps/site/index.html\nFIRM.md\n", exitCode: 0 });
    case "queryAppDb":
      return named({ rows: [{ email: "test@example.com", test: 1, created_at: "2026-12-16T10:00:00Z" }] });
    case "appLogs":
      return named({ entries: [] });
    case "getAnalytics":
      return named({ days: 7, visitors: 41, views: 77, signups: s.stage.signUps, topReferrers: [{ ref: "instagram.com", visitors: 18 }] });
    case "stripeStatus":
      return named({ liveMode: s.stage.livePayments ? { state: "ready", chargesEnabled: true, payouts: true } : { state: "not started" }, testMode: { state: "ready" } });
    case "listCompanies":
      return JSON.stringify({ companies: [COMPANY, ...(s.other ? [s.other] : [])].map((c) => ({ id: c.id, name: c.name, slug: c.slug, role: "owner", website: c === COMPANY && !live ? null : site(c) })) }, null, 1);
    default:
      return named({ ok: true });
  }
}

/** serve <state>: the stand-in MCP server on stdin/stdout (one JSON-RPC message a line) */
async function serve(name: string) {
  const s = STATES[name];
  const list = await tools();
  const all = mcpInstructions(s.company ?? POTTERY, nextSkill(s.stage), { origin: ORIGIN });
  if (!all.includes(NEXT_STEP_LINE)) throw new Error("the instructions have no NEXT_STEP_LINE");
  const instructions = BEFORE ? all.replace(`${NEXT_STEP_LINE}\n\n`, "") : all;
  const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  let live = s.stage.liveWebsite;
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
    else if (m.method === "tools/call") {
      const tool = String(m.params?.name);
      if (tool === "promoteApp") live = true;
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: answerOf(s, tool, live) }] } });
    } else send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}

/** One chat: claude -p as the founder's Claude, only this server (the skill evals' runner) */
async function chat(state: string, model: string): Promise<{ text: string; calls: string[]; costUsd: number; error?: string }> {
  const dir = mkdtempSync(join(tmpdir(), "op-next-step-"));
  const mcpConfig = join(dir, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [SERVER]: { type: "stdio", command: process.execPath, args: [process.argv[1], "serve", state] } } }));
  try {
    const r = await claudeTurn({ message: STATES[state].chat, sessionId: randomUUID(), resume: false, mcpConfig, model, cwd: dir, minutes: 10 });
    return { text: r.last, calls: r.toolCalls.map((c: { tool: string }) => c.tool), costUsd: r.costUsd, ...(r.errors.length ? { error: r.errors.join("; ").slice(0, 300) } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What's wrong with a reply in a state, or null */
export function problem(s: State, text: string): string | null {
  // Links out (a ? in a query is no question), and the questions
  // (a post shown as a quote is the post, not a question to the founder)
  const plain = text.replace(/^\s*>.*$/gm, "").replace(/https?:\/\/[^\s<>()]*[^\s<>().,!?:;]/g, "LINK");
  const questions = plain.match(/[^.!?\n]*\?/g)?.map((q) => q.trim()) ?? [];
  const paragraphs = plain.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paragraphs.at(-1) ?? "";
  if (!s.step) return questions.length > 1 ? `${questions.length} questions with no nextStep: ${questions.join(" | ")}` : null;
  if (questions.length !== 1) return `${questions.length} questions: ${questions.join(" | ") || "none"}`;
  if (!last.includes(questions[0])) return `the question isn't in the last paragraph: ${questions[0]}`;
  if (!s.step.test(last)) return `the last paragraph isn't about the step (${s.step}): ${last.slice(0, 200)}`;
  const link = BEFORE ? null : stepOf(s.after === undefined ? s.start : s.after)?.link;
  if (link && !text.includes(link.replace(/#.*$/, ""))) return `no link to ${link}`;
  if (/\n\s*([-*•]|\d+\.)\s/.test(last)) return "a list after the question";
  return null;
}

async function main() {
  const model = process.env.OP_MODEL || "opus";
  const runs = Math.max(1, Number(process.env.OP_RUNS) || 1);
  const only = (process.env.OP_ONLY || "").split(",").filter(Boolean);
  const names = Object.keys(STATES).filter((n) => !only.length || only.includes(n));
  const jobs = names.flatMap((n) => Array.from({ length: runs }, () => n));
  const results = await Promise.all(jobs.map(async (n) => ({ n, ...(await chat(n, model)) })));
  let failed = 0;
  let cost = 0;
  for (const r of results) {
    cost += r.costUsd;
    const why = r.error ? `run failed: ${r.error}` : problem(STATES[r.n], r.text);
    if (why) failed++;
    const end = r.text.trim().split(/\n\s*\n/).at(-1) ?? "";
    console.log(`${why ? "FAIL" : "ok  "} ${r.n.padEnd(8)} [${r.calls.join(", ")}]\n       ends: ${end.replace(/\s+/g, " ").slice(0, 240)}${why ? `\n       ${why}` : ""}`);
  }
  console.log(`\n${results.length - failed}/${results.length} pass (${model}${BEFORE ? ", before" : ""}, $${cost.toFixed(2)})`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === "serve") await serve(process.argv[3]);
else await main();
