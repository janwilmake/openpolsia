// The connections without our tools about money: ChatGPT's and Muse's. One
// mechanism for both, used by mcp.ts (the list, the calls, the texts) and
// again in the company DO (mcp-tools.ts). What ChatGPT doesn't get and why:
// mcp-chatgpt.ts.
//
// Muse (Meta's assistant) sets up no connector with payment accounts or a
// stored balance for its user, only one for the non-payment tools (13
// December 2026). So for Muse "no money" is meant to
// the letter: more tools hidden, two tools' money parts taken out, and no
// wallet, billing, price or Stripe in its instructions, descriptions and
// answers (noMoneyTools, museText, museAnswer).
import { CHATGPT_HIDDEN_TOOLS, chatGptRefusal, isChatGptClient, type ClientHints, type NoMoneyApp } from "./mcp-chatgpt";
import type { Grant } from "./grants";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";

/** Muse's: it registers itself (dynamic registration, client_name "Muse")
 *  with the redirect https://agent.meta.ai/api/hatch/oauth/callback. The host
 *  is the sign: any product can be called Muse, but the code of this one
 *  only goes to Meta (agent.meta.ai now forwards to muse.ai, so that too). */
export function isMuseClient(grant: Pick<Grant, "redirect_uris">): boolean {
  try {
    return (JSON.parse(grant.redirect_uris || "[]") as string[]).some((u) => /(^|\.)(meta|muse)\.ai$/.test(new URL(u).hostname));
  } catch {
    return false;
  }
}

/** The app without money tools that a connection is, or null */
export const noMoneyApp = (grant: Pick<Grant, "client_id" | "client_name" | "redirect_uris">, hints: ClientHints = {}): NoMoneyApp | null =>
  isMuseClient(grant) ? "Muse" : isChatGptClient(grant, hints) ? "ChatGPT" : null;

/** Muse's: ChatGPT's, and every other tool that reads or moves money or a
 *  stored balance, or manages a payment account. phone and phoneNumber: a
 *  number and its use are paid from the wallet; phoneCompliance is only the
 *  paperwork to buy one. appUsage: the spending against the wallet. */
export const MUSE_HIDDEN_TOOLS = [
  ...CHATGPT_HIDDEN_TOOLS,
  ...["setupPayments", "stripeStatus", "stripeEvents", "stripeTestEvent", "stripeBranding", "stripeRule"],
  ...["ads", "adCampaign", "adBalance", "phone", "phoneNumber", "phoneCompliance", "appUsage"]
];
const HIDDEN: Record<NoMoneyApp, readonly string[]> = { ChatGPT: CHATGPT_HIDDEN_TOOLS, Muse: MUSE_HIDDEN_TOOLS };
export const hiddenFor = (app: NoMoneyApp | null | undefined, tool: string): boolean => !!app && HIDDEN[app].includes(tool);

/** The skills that are only about those tools */
const MUSE_HIDDEN_SKILLS = ["launch", "bookkeeping", "run-ads", "add-phone"];
export const hiddenSkill = (app: NoMoneyApp | null | undefined, skill: string): boolean => app === "Muse" && MUSE_HIDDEN_SKILLS.includes(skill);

/** The refusal of a call for this app, or null: a hidden tool, or the part
 *  of checkDomain, domains and move that pays (buy; auto-renew charges a year
 *  on; the phone takes its balance along). */
export function noMoneyRefusal(app: NoMoneyApp | null | undefined, tool: string, args: Record<string, unknown>, origin: string): string | null {
  const pays = app === "Muse" && ((tool === "checkDomain" && !!args.buy) || (tool === "domains" && args.action === "autoRenew") || (tool === "move" && args.kind === "phone"));
  return !app || !(pays || hiddenFor(app, tool)) ? null : app === "Muse" ? museRefusal(origin) : chatGptRefusal(origin);
}
/** Where it is instead: the wallet (/billing) and domains are pages of ours;
 *  payments, ads and phone numbers are only in a connection with those tools */
export const museRefusal = (origin: string) => `Not available in Muse. Payments, ads and phone numbers: use another AI such as Claude, with the same account. The wallet and buying a domain: on our website, ${origin}.`;
/** An app's own code reaches money too: one with "stripe" or "phone" in the
 *  settings of the version concerned isn't put live, run or sent a write over
 *  this connection (the one check: mcp-tools.ts mcpRunTool). What is live
 *  stays live. ChatGPT: null, as before. */
export const appMoneyRefusal = (app: NoMoneyApp | null | undefined): string | null =>
  app === "Muse" ? 'Not available in Muse: this app takes payments ("stripe") or uses the phone ("phone"). To put it live, run it or send it a write, use another AI such as Claude, with the same account. What is live stays live.' : null;

/** What names money in our own texts */
const MONEY = /wallet|top[- ]?up|tops up|\bbilling\b|stripe|setupPayments|live payments|auto-?recharge|auto-?charge|\b(saved|company's|the) card with\b|card gate|payment (keys|card)|buyUrl|\bbuy\b|\bpaid (plan|account)|\bpaying compan|\bthe plan\b|\b(ad|phone)(Balance|Campaign|Number|Compliance)\b|(?<!-)\bads\b|appUsage|revenue|\bprice\b.*%|monthly budget/i;

/** A text of ours (never the founder's) without the money in it: the
 *  (asides) and the sentences or ;-parts that name it. */
export function museText(text: string): string {
  let t = text;
  for (let was = ""; was !== t; ) (was = t), (t = t.replace(/ ?\([^()]*\)/g, (x) => (MONEY.test(x) ? "" : x)));
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < t.length; i++) {
    depth += t[i] === "(" ? 1 : t[i] === ")" ? -1 : 0;
    if (depth <= 0 && (t[i] === "\n" || (/[.;!?]/.test(t[i]) && /\s/.test(t[i + 1] ?? "") && !/(e\.g|i\.e)$/.test(t.slice(0, i))))) parts.push(t.slice(from, (from = i + 1)));
  }
  const kept: string[] = [];
  for (const p of [...parts, t.slice(from)]) {
    if (!MONEY.test(p)) kept.push(p);
    // A dropped end of a sentence: the part before it ends it
    else if (!/;\s*$/.test(p) && kept.length) kept[kept.length - 1] = kept[kept.length - 1].replace(/;$/, ".");
  }
  return kept.join("").trim();
}

/** Muse's tools/list: without the hidden tools, the paying arguments and
 *  the texts about money. */
const MUSE_ARGS_OUT: Record<string, string[]> = { checkDomain: ["buy", "years"], domains: ["on"] };
/** What overview doesn't answer (mcp-apps.ts overview), so not in its output schema */
export const MUSE_OVERVIEW_OUT = ["plan", "revenue", "usage"];
/** Where the money is in the middle of a sentence that stays: our words, and
 *  Muse's (mcp-test.ts checks each is still there) */
export const MUSE_SAYS: Record<string, [string, string][]> = {
  exportAccount: [[" the plan, invoices, the wallet, and every company", " and every company"], [", activity, ads, phone)", ", activity)"]],
  deleteAccount: [[", takes them out of others' teams, ends the plan at the end of its paid period and refunds unused wallet credit; invoices are kept 7 years.", " and takes them out of others' teams."], [" (a running ad campaign, a failed payment)", ""]],
  members: [["; apps' use counts against the company's wallet cap)", ")"], ["(one: also money, i.e. live payments, the plan and the wallet; deleting and handing over)", "(one: also deleting and handing over)"], [" Building it for a client? Live payments (setupPayments for) and domains (registrant: the client) set up in their name come along to them; in yours they block.", ""]],
  domains: [[", auto-renew, the renewal price a year (Cloudflare's price + 10%), the app addresses", ", auto-renew, the app addresses"], [` "autoRenew" (domain, on): off = the founder cancels: the domain ends on its date and isn't renewed (website and email on it stop). On needs a card saved for renewals (else the answer has the page where the founder adds one) and time before the charge (35 days before the end).`, ""], [" Buying a domain: checkDomain with a name.", ""]],
  pendingApprovals: [["live Stripe requests and payment rules for apps, ", ""], ["keys to add, Stripe verification, ", "keys to add, "]],
  decideCard: [["allows a kind of payment request for an app, opens Stripe's verification, ", ""], [", except a live Stripe request or a live Stripe rule for an app: approve gives a confirm link for the founder (one use, 15 minutes), and only their click in the browser, signed in, sends the request once or allows the rule.", "."], ["email to customers, post publicly or move real money:", "email to customers or post publicly:"]],
  overview: [[" revenue this month,", ""], [", own domains, this month's usage against the budget, and the plan.", " and own domains."]],
  whoami: [["slug, plan, the", "slug, the"], [" this month's app budget,", ""], [", sign-ups, live payments)", ", sign-ups)"]],
  deployApp: [["(needs the founder's saved card with a monthly top-up or auto-recharge: without one, whoami autoCharge says how; ", "(the first one needs something the founder sets up on our website: the answer says so; "], [", up to 5,000 for paying companies", ""]],
  checkDomain: [["With name (e.g. mybakery.com): whether that domain can be bought here and its price", "With name (e.g. mybakery.com): whether that domain is free to register, which the founder does on our website. Not here: its price"], ["A domain to buy or one bought here,", "A domain,"]],
  sendIdeas: [[", {revenue}, {revenueBefore} become", " become"]],
  setAppEnabled: [["its crons and payment keys stop", "its crons stop"]]
};
export function noMoneyTools(app: NoMoneyApp | null, tools: McpToolDef[]): McpToolDef[] {
  if (!app) return tools;
  const left = tools.filter((t) => !hiddenFor(app, t.name));
  if (app === "ChatGPT") return left;
  return left.map((t) => {
    const says = (text: string) => museText((MUSE_SAYS[t.name] ?? []).reduce((d, [ours, muse]) => d.replace(ours, muse), text));
    const walk = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(walk) : !v || typeof v !== "object" ? v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "description" && typeof x === "string" ? says(x) : walk(x)]));
    const schema = walk(t.inputSchema) as { properties?: Record<string, { enum?: string[] }> };
    for (const k of MUSE_ARGS_OUT[t.name] ?? []) delete schema.properties?.[k];
    if (t.name === "domains" && schema.properties?.action?.enum) schema.properties.action.enum = schema.properties.action.enum.filter((x) => x !== "autoRenew");
    const out = t.outputSchema && (walk(t.outputSchema) as { properties: Record<string, unknown>; required?: string[] });
    if (out && t.name === "overview") {
      for (const k of MUSE_OVERVIEW_OUT) delete out.properties[k];
      out.required = out.required?.filter((k) => !MUSE_OVERVIEW_OUT.includes(k));
    }
    const skills = t.name === "readSkill" ? schema.properties?.skill : null;
    if (skills?.enum) skills.enum = skills.enum.filter((x) => !hiddenSkill(app, x));
    return { ...t, description: says(skills ? t.description.replace(new RegExp(` (${MUSE_HIDDEN_SKILLS.join("|")}),`, "g"), "") : t.description), inputSchema: schema as Record<string, unknown>, ...(out ? { outputSchema: out } : {}) };
  });
}

/** Fields about money in the answers of tools that stay, at any depth */
const MUSE_FIELDS_OUT: Record<string, string[]> = {
  listCompanies: ["plan"],
  createCompany: ["plan"],
  whoami: ["plan", "appBudget", "domainRenewals", "livePaymentsInNameOf", "livePayments"],
  members: ["paidBy", "billing", "nobodyAccepted"],
  checkDomain: ["paidUsd", "renewalPerYearUsd", "renewal", "refunded"],
  domains: ["renewalPerYearUsd", "renewal"],
  dailyIdeas: ["revenue"],
  startIdea: ["revenue"]
};
/** Fields that hold only our own words, at the top of any tool's answer */
const OUR_WORDS = ["error", "note", "next", "why", "means", "warning", "storage", "blockers"];

/** A tool's answer for Muse. What the founder's own files, email and apps
 *  say stays as it is. */
export function museAnswer(tool: string, answer: McpCallAnswer, origin: string): McpCallAnswer {
  if ("unknownTool" in answer || answer.content[0]?.type !== "text") return answer;
  let v: unknown;
  try {
    v = JSON.parse(answer.content[0].text);
  } catch {
    return answer;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return answer;
  const out = MUSE_FIELDS_OUT[tool] ?? [];
  const walk = (x: unknown): unknown => (Array.isArray(x) ? x.map(walk) : !x || typeof x !== "object" ? x : Object.fromEntries(Object.entries(x).filter(([k]) => !out.includes(k)).map(([k, y]) => [k, walk(y)])));
  const o = (out.length ? walk(v) : v) as Record<string, unknown>;
  for (const k of OUR_WORDS) {
    const ours = (text: unknown) => {
      if (typeof text !== "string" || !MONEY.test(text) || text.startsWith("Not available in Muse")) return text;
      const left = museText(text);
      return left ? `${left} The rest isn't available in Muse: the wallet and the card are on our website, ${origin}; payments, ads and phone numbers need another AI such as Claude.` : `This needs something the founder sets up on our website first: ${origin}.`;
    };
    if (o[k] !== undefined) o[k] = Array.isArray(o[k]) ? (o[k] as unknown[]).map(ours) : ours(o[k]);
  }
  return { ...answer, content: [{ type: "text", text: JSON.stringify(o, null, 1) }, ...answer.content.slice(1)] };
}

/** In Muse's instructions, in place of what others get about money */
export const MUSE_MONEY_LINE = (origin: string) =>
  `Money: this connection has no payment tools. For payments, ads and phone numbers the founder uses another AI such as Claude, with the same account; the wallet and buying a domain are on our website, ${origin}. When they ask for one, or a tool says it needs something set up there, say so in one line and go on with the rest. An app that takes payments or uses the phone isn't put live, run or sent a write here; a live one stays live.`;
