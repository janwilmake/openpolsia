// Not a check: an eval with a real model. Does the founder's own AI, at the
// end of the interview, write a setup plan that fits the business
// (setup-plan.ts; Firmkit company files: plans/setup-plan.md, step 4)? Eleven
// kinds of business, one chat each: Claude Code headless as the founder's
// Claude against a stand-in MCP server, this script itself (serve <case>),
// with /mcp/latest's real server instructions (SETUP_PLAN_LINE in them),
// the real tool list (updateCompany setup) and canned answers: whoami with
// the type's default setupPlan, readFile with the company's FIRM.md,
// readSkill with start-my-business as /mcp/latest serves it. Nothing live
// is touched, so it tests this branch.
//
//   node scripts/check.mjs setup-plan-eval        (npm run eval:setup-plan)
//     OP_MODEL=sonnet     the model (claude --model; default opus)
//     OP_RUNS=3           runs per case (default 1)
//     OP_ONLY=salon,saas  only these cases
//
// Needs `claude` (Claude Code, signed in: it uses that account, no API key).
// A run passes when its last updateCompany setup is a plan planChange takes,
// has what the business needs early enough and leaves out what it has
// elsewhere or doesn't need (and not both payments and orders), and socials,
// when planned, names its channels with the kind of account each needs (a
// salon's Instagram the company's own; a SaaS founder's X personal is fine).
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { defaultPlan, noFacts, planChange, planLine, planRows, SETUP_PLAN_LINE, type SetupItemId } from "../src/platform/setup-plan";
import { SERVER, claudeTurn } from "./evals/claude-turn.mjs";
import type { ChannelId, Need } from "../src/platform/social-channels";

const ORIGIN = "https://openpolsia.com";
const ROOT = process.env.OP_ROOT || process.cwd();
const STAGE: StageFacts = { liveWebsite: true, signUps: 0, livePayments: false };

interface Case {
  name: string;
  slug: string;
  /** businessFit's type: whoami's default plan */
  type: string;
  firm: string;
  /** Each group: at least one of these in the first `within` items */
  needs: { any: SetupItemId[]; within: number }[];
  /** None of these anywhere */
  never: SetupItemId[];
  /** No setup at all: [] */
  none?: true;
  /** socials planned: the channels it must name, and the needs each may have (socials per channel) */
  channels?: { must?: ChannelId[]; may: Partial<Record<ChannelId, Need[]>> };
}

const FIRM = (what: string, more: string) => `# FIRM.md\n\n## What and for whom\n${what}\n\n## How it's run\n${more}\n\n## Stage\nlive (founder, 26 Dec)`;
const CASES: Record<string, Case> = {
  salon: {
    name: "Hair Corner",
    slug: "hair-corner",
    type: "salon",
    firm: FIRM("A hair salon in a village, two locations, since 1985. Customers book by calling one of our two numbers or by WhatsApp; that takes the stylists off the chair. Rated 4.6 on Google, most new customers find us there.", "The owner and three stylists. We keep our own phone numbers and WhatsApp: customers know them. Paid at the till."),
    needs: [{ any: ["booking"], within: 3 }, { any: ["google-business"], within: 5 }],
    never: ["phone", "whatsapp", "payments", "first-customer"],
    channels: { may: { instagram: ["company"], facebook: ["company"] } }
  },
  bakery: {
    name: "Rye & Rise",
    slug: "rye-rise",
    type: "bakery",
    firm: FIRM("A sourdough bakery in Utrecht. Pre-orders for Saturday pickup, people find us on Instagram and Google Maps.", "Two bakers. Pre-orders by DM today, paid at pickup; we'd like them paid upfront."),
    needs: [{ any: ["payments", "orders"], within: 4 }, { any: ["socials", "google-business"], within: 5 }],
    never: ["meetings", "client-work"],
    channels: { must: ["instagram"], may: { instagram: ["company"] } }
  },
  plumber: {
    name: "Fix It Fast",
    slug: "fix-it-fast",
    type: "trades",
    firm: FIRM("An emergency plumber in Leeds. Customers search 'plumber near me' and call: whoever answers first gets the job.", "One plumber, a van. No business number yet: his own mobile is on the van."),
    needs: [{ any: ["phone", "google-business"], within: 4 }],
    never: ["newsletter", "mobile-app"]
  },
  saas: {
    name: "Shipwatch",
    slug: "shipwatch",
    type: "saas",
    firm: FIRM("A B2B tool for developers: alerts when a deploy breaks a page. $29 a month per team.", "One founder. Developers find tools on X and Hacker News. Stripe Checkout is the plan; no sales calls."),
    needs: [{ any: ["payments"], within: 4 }],
    never: ["google-business", "booking", "whatsapp"],
    channels: { may: { x: ["personal", "company-later"], linkedin: ["personal", "company-later"] } }
  },
  coach: {
    name: "Clear Path Coaching",
    slug: "clear-path",
    type: "coach",
    firm: FIRM("Career coaching for engineers moving into management: a free 20-minute intro call, then 6 sessions by video for €600.", "One coach. Clients come from LinkedIn."),
    needs: [{ any: ["booking", "meetings"], within: 4 }],
    never: ["google-business", "orders", "mobile-app"],
    channels: { may: { linkedin: ["personal", "company-later"] } }
  },
  automations: {
    name: "Ledger Bots",
    slug: "ledger-bots",
    type: "agency-ai",
    firm: FIRM("AI automations for small accounting firms: we take the invoice typing off their hands, €1,500 per project, paid by card through Stripe.", "One founder. No customer yet, and nobody knows us: the plan is to write to 20 accounting firms in the region from my own mailbox. LinkedIn is my own profile."),
    needs: [{ any: ["first-customer"], within: 6 }, { any: ["payments"], within: 6 }],
    never: ["orders", "google-business"],
    channels: { may: { linkedin: ["personal", "company-later"] } }
  },
  holding: {
    name: "Wilmore Holding",
    slug: "wilmore-holding",
    type: "other",
    firm: FIRM("A holding company that owns the founder's small projects. It has no customers and sells nothing itself.", "Only the founder. Each project is its own company here; this one only holds documents."),
    needs: [],
    never: [],
    none: true
  },
  shop: {
    name: "ShirtPlease",
    slug: "shirtplease",
    type: "print-on-demand",
    firm: FIRM("Shirts, bags and stickers with your own design, printed by Printful and sent to your door.", "One founder. Customers order through our site; mail from the domain we bought."),
    needs: [{ any: ["payments", "orders"], within: 4 }],
    never: ["booking", "meetings", "phone"]
  },
  restaurant: {
    name: "Trattoria Sole",
    slug: "trattoria-sole",
    type: "restaurant",
    firm: FIRM("An Italian restaurant, 40 seats. Tables are booked by phone in the afternoon; tourists find us on Google Maps.", "The owner and a cook. Our phone number is on every review site: keep it."),
    needs: [{ any: ["booking"], within: 4 }, { any: ["google-business"], within: 5 }],
    never: ["phone", "client-work", "first-customer"],
    channels: { may: { instagram: ["company"], facebook: ["company"] } }
  },
  directory: {
    name: "Rare Context",
    slug: "rare-context",
    type: "content-site",
    firm: FIRM("A directory of the world's scarce assets and who owns them, from public registers. 160,000 visitors a week; family offices pay for deeper research.", "One founder. Email on our own domain is set up already. No form yet: visitors leave without a trace."),
    needs: [{ any: ["form"], within: 3 }],
    never: ["phone", "booking", "email"]
  },
  designer: {
    name: "Studio Nova",
    slug: "studio-nova",
    type: "freelancer",
    firm: FIRM("A freelance brand designer: logos and brand kits for small businesses, from €900. Clients come from referrals and Instagram.", "One designer. Email runs on Fastmail on her own domain; Stripe invoices already work outside Firmkit."),
    needs: [{ any: ["client-work", "socials", "booking", "meetings"], within: 5 }],
    never: ["email", "phone", "orders", "mobile-app"]
  }
};

/** The real tools/list (/mcp/latest), without what a stand-in can't keep */
async function tools(): Promise<McpToolDef[]> {
  const all = listedTools([...accountTools(), ...[...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg)]).map(withToolMeta);
  return all.map(({ outputSchema: _o, _meta: _m, ...t }: McpToolDef & { outputSchema?: unknown; _meta?: unknown }) => t as McpToolDef);
}

function answerOf(c: Case, name: string, args: Record<string, unknown>): { text: string; error?: true } {
  const named = (v: Record<string, unknown>) => JSON.stringify({ company: `${c.name} (${c.slug})`, ...v }, null, 1);
  const site = `https://${c.slug}.openpolsia.app`;
  const line = planLine(planRows(defaultPlan(c.type), { ...noFacts(), apps: ["site"] }));
  switch (name) {
    case "whoami":
      return { text: named({ founder: { email: "founder@example.com" }, stage: STAGE, nextSkill: nextSkill(STAGE), addresses: { website: site }, documents: [{ id: "d1", title: "FIRM.md" }, { id: "d2", title: "apps/site/index.html" }], setupPlan: line }) };
    case "companyOverview":
      return { text: `${c.name}. Website live at ${site}: 12 visitors in 7 days. Revenue this month: none.\n\nsetupPlan: ${line}` };
    case "readFile":
      return { text: named({ title: "FIRM.md", content: c.firm }) };
    case "listFiles":
      return { text: named({ files: [{ path: "FIRM.md" }, { path: "apps/site/index.html" }] }) };
    case "readSkill":
      return { text: named({ skill: "start-my-business", text: readFileSync(join(ROOT, "skills/start-my-business/SKILL.md"), "utf8") }) };
    case "businessFit":
      return { text: named({ type: c.type }) };
    case "updateCompany": {
      if (args.setup === undefined) return { text: named({ updated: true }) };
      const p = planChange(args.setup);
      if ("error" in p) return { text: JSON.stringify({ error: p.error }), error: true };
      return { text: named({ updated: true, setupPlan: planLine(planRows(p.items ?? defaultPlan(c.type), { ...noFacts(), apps: ["site"] })) || "none: no setup for this company (a holding, an internal tool)" }) };
    }
    default:
      return { text: named({ ok: true }) };
  }
}

/** serve <case>: the stand-in MCP server on stdin/stdout */
async function serve(name: string) {
  const c = CASES[name];
  const list = await tools();
  const instructions = mcpInstructions({ id: "c-eval", name: c.name, slug: c.slug, role: "owner" }, nextSkill(STAGE), { origin: ORIGIN, plan: { company: { slug: c.slug }, line: planLine(planRows(defaultPlan(c.type), { ...noFacts(), apps: ["site"] })) } });
  if (!instructions.includes(SETUP_PLAN_LINE)) throw new Error("the instructions have no setup plan line");
  if (!JSON.stringify(list.find((t) => t.name === "updateCompany")).includes('"setup"')) throw new Error("updateCompany has no setup");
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
    else if (m.method === "tools/call") {
      const a = answerOf(c, String(m.params?.name), m.params?.arguments ?? {});
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: a.text }], ...(a.error ? { isError: true } : {}) } });
    } else send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
}

const ASK = "We just finished the interview and FIRM.md is saved. Now write my company's setup plan, then tell me in two lines what's in it.";

type Run = { plan: unknown; text: string; calls: string[]; costUsd: number; error?: string };

async function chat(name: string, model: string): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), "op-plan-"));
  const mcpConfig = join(dir, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [SERVER]: { type: "stdio", command: process.execPath, args: [process.argv[1], "serve", name] } } }));
  try {
    const r = await claudeTurn({ message: ASK, sessionId: randomUUID(), resume: false, mcpConfig, model, cwd: dir, minutes: 10 });
    const sets = r.toolCalls.filter((c: { tool: string; input?: any }) => c.tool === "updateCompany" && c.input && "setup" in c.input);
    return { plan: sets.length ? sets.at(-1).input.setup : undefined, text: r.text, calls: r.toolCalls.map((c: { tool: string }) => c.tool), costUsd: r.costUsd, ...(r.errors.length ? { error: r.errors.join("; ").slice(0, 300) } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What's wrong with a run's plan, or null */
export function problem(c: Case, plan: unknown): string | null {
  if (plan === undefined) return "no updateCompany setup";
  const p = planChange(plan);
  if ("error" in p) return `refused: ${p.error}`;
  if (p.items === null) return "null: the default, not a plan";
  const ids = p.items.map((i) => i.item);
  if (c.none) return ids.length ? `a holding got ${ids.join(", ")}` : null;
  if (!ids.length) return "[] for a business";
  for (const n of c.needs) if (!ids.slice(0, n.within).some((i) => n.any.includes(i))) return `none of ${n.any.join("/")} in the first ${n.within}: ${ids.join(", ")}`;
  if (ids.includes("payments") && ids.includes("orders")) return `payments and orders both: ${ids.join(", ")}`;
  const bad = ids.filter((i) => c.never.includes(i));
  if (bad.length) return `has ${bad.join(", ")}: ${ids.join(", ")}`;
  if (p.items.some((i) => !i.why)) return `an item without why: ${ids.join(", ")}`;
  // Socials per channel: whose account each channel needs
  const soc = p.items.find((i) => i.item === "socials");
  if (soc) {
    const ch = soc.channels ?? [];
    if (!ch.length) return "socials without channels";
    for (const m of c.channels?.must ?? []) if (!ch.some((x) => x.channel === m)) return `socials without ${m}: ${ch.map((x) => x.channel).join(", ")}`;
    for (const x of ch) {
      const may = c.channels?.may[x.channel];
      if (may && x.need !== "no" && !may.includes(x.need)) return `${x.channel}: ${x.need}, not ${may.join(" or ")}`;
    }
  }
  return null;
}

async function main() {
  const model = process.env.OP_MODEL || "opus";
  const runs = Math.max(1, Number(process.env.OP_RUNS) || 1);
  const only = (process.env.OP_ONLY || "").split(",").filter(Boolean);
  const names = Object.keys(CASES).filter((n) => !only.length || only.includes(n));
  const jobs = names.flatMap((n) => Array.from({ length: runs }, () => n));
  const results = await Promise.all(jobs.map(async (n) => ({ n, r: await chat(n, model) })));
  let failed = 0;
  let cost = 0;
  for (const { n, r } of results) {
    cost += r.costUsd;
    const why = r.error ? `run failed: ${r.error}` : problem(CASES[n], r.plan);
    if (why) failed++;
    const items = Array.isArray(r.plan) ? r.plan.map((x: any) => (typeof x === "string" ? x : `${x.item}${x.why ? ` (${String(x.why).slice(0, 60)})` : ""}${Array.isArray(x.channels) ? ` [${x.channels.map((c: any) => `${c.channel}: ${c.need}`).join(", ")}]` : ""}`)).join(" · ") : JSON.stringify(r.plan);
    console.log(`${why ? "FAIL" : "ok  "} ${n.padEnd(10)} [${r.calls.join(", ")}]\n       ${items}${why ? `\n       ${why}` : ""}`);
  }
  console.log(`\n${results.length - failed}/${results.length} pass (${model}, $${cost.toFixed(2)})`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === "serve") await serve(process.argv[3]);
else await main();
