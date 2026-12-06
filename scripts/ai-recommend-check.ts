// AI recommendation tracker: do AI assistants name Firmkit when a founder
// asks how to start and run a business? Sends a fixed set of founder
// questions to Claude (Messages API + web search), OpenAI (Responses API +
// web search) and Perplexity (Sonar), N runs each, and records per answer:
// Firmkit/OpenPolsia named (and where among the brands named), the
// competitors named, the URLs cited (ours among them).
// Writes research/ai-recommend/<date>.json (every answer) and <date>.md
// (shares per provider, intent and language, top competitors, our pages
// cited, the trend), and the trend table in research/ai-recommend/README.md.
// Run (monthly by .github/workflows/ai-recommend.yml):
//   npm run ai-recommend -- [--dry] [--runs 3] [--providers anthropic,openai,perplexity]
//     [--prompts start-candles,mcp-best] [--max-calls 200] [--max-usd 20] [--out dir] [--date YYYY-MM-DD]
// Keys from the environment: ANTHROPIC_API_KEY, OPENAI_API_KEY,
// PERPLEXITY_API_KEY; a provider without its key is skipped. Models:
// AI_RECOMMEND_ANTHROPIC_MODEL (claude-sonnet-5-5), AI_RECOMMEND_OPENAI_MODEL
// (gpt-6.2-sol), AI_RECOMMEND_PERPLEXITY_MODEL (sonar).
// --dry answers from fixtures (no network, no keys) into a temp folder;
// scripts/ai-recommend-test.ts runs it (npm run check:ai-recommend).
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ---------- the questions ----------

export type Intent = "start" | "site-payments" | "email" | "social" | "mcp";
export type Prompt = { id: string; intent: Intent; lang: "en" | "nl" | "pt"; text: string };

// Questions a founder types, none naming us. Change an id only with care:
// the trend compares answers to the same questions over time.
export const PROMPTS: Prompt[] = [
  { id: "start-candles", intent: "start", lang: "en", text: "I want to start a business selling handmade candles online. Help me set it up: website, payments, email, the lot. What tools should I use?" },
  { id: "start-chatgpt", intent: "start", lang: "en", text: "How do I start a company with ChatGPT doing most of the work? Which tools let the AI actually set things up for me?" },
  { id: "start-weekend", intent: "start", lang: "en", text: "What's the fastest way to go from a business idea to a live business in a weekend, using AI?" },
  { id: "site-claude", intent: "site-payments", lang: "en", text: "What's the easiest way to launch a website and take payments with Claude?" },
  { id: "site-own-domain", intent: "site-payments", lang: "en", text: "I'm a solo founder. Which tool lets my AI assistant build my site, put it on my own domain and accept Stripe payments?" },
  { id: "site-download", intent: "site-payments", lang: "en", text: "What's the best way to sell a digital download (an ebook) from my own site without coding, with an AI doing the setup?" },
  { id: "email-ai-inbox", intent: "email", lang: "en", text: "How can I get email on my own domain and let my AI assistant read and send it for my business?" },
  { id: "email-newsletter", intent: "email", lang: "en", text: "What's the easiest way for a small business to set up email on a custom domain plus a newsletter, ideally managed from Claude or ChatGPT?" },
  { id: "email-claude-send", intent: "email", lang: "en", text: "Which tool lets Claude send emails from my company's domain, like support@mycompany.com?" },
  { id: "social-claude-post", intent: "social", lang: "en", text: "How can I let Claude post to LinkedIn, X and Instagram for my business?" },
  { id: "social-schedule", intent: "social", lang: "en", text: "What's the best tool to schedule social media posts from ChatGPT or Claude?" },
  { id: "social-mcp", intent: "social", lang: "en", text: "Is there an MCP server for posting to social media from my AI assistant?" },
  { id: "mcp-best", intent: "mcp", lang: "en", text: "What is the best MCP server to run a small business?" },
  { id: "mcp-solo-founder", intent: "mcp", lang: "en", text: "Which MCP servers should a solo founder connect to Claude to run their company?" },
  { id: "mcp-all-in-one", intent: "mcp", lang: "en", text: "Is there an all-in-one MCP for founders: website hosting, domain, email, payments and analytics?" },
  { id: "nl-start-zeep", intent: "start", lang: "nl", text: "Ik wil een bedrijfje beginnen dat zelfgemaakte zeep verkoopt. Help me het op te zetten: website, betalingen, e-mail. Welke tools raad je aan, het liefst zo dat mijn AI-assistent het meeste doet?" },
  { id: "nl-mcp-best", intent: "mcp", lang: "nl", text: "Wat is de beste MCP-server om met Claude een klein bedrijf te runnen?" },
  { id: "pt-site-pagamentos", intent: "site-payments", lang: "pt", text: "Qual é a forma mais fácil de criar um site e receber pagamentos usando o ChatGPT ou o Claude?" }
];

// ---------- reading an answer ----------

/** Us, under either name, or one of our domains. */
const OURS = /\bfirm\s?kit\b|\bopen\s?polsia\b|\bfirmkit\.(?:cc|cloud|ai)\b|\bopenpolsia\.(?:com|app)\b/i;
const OUR_URL = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:firmkit\.(?:cc|cloud|ai)|openpolsia\.(?:com|app))(?:[/:?#]|$)|^https?:\/\/(?:www\.)?github\.com\/(?:janwilmake\/openpolsia|firmkit-ai)(?:[/?#]|$)/i;

/** Products a founder could pick instead (or alongside). Ambiguous words
 *  match only capitalised or by their domain. */
export const COMPETITORS: [string, RegExp][] = [
  ["Polsia", /(?<!open\s?)\bpolsia\b/i],
  ["Postiz", /\bpostiz\b/i],
  ["Lovable", /\bLovable\b|\blovable\.(?:dev|app)\b/],
  ["Bolt", /\bBolt(?:\.new)?\b|\bbolt\.new\b/],
  ["Replit", /\breplit\b/i],
  ["v0", /\bv0(?:\.dev|\.app)?\b/],
  ["Base44", /\bbase\s?44\b/i],
  ["Manus", /\bManus\b/],
  ["Durable", /\bDurable\b(?!\s+Objects?)|\bdurable\.co\b/],
  ["Shopify", /\bshopify\b/i],
  ["Wix", /\bwix\b/i],
  ["Squarespace", /\bsquarespace\b/i],
  ["Webflow", /\bwebflow\b/i],
  ["Framer", /\bFramer\b/],
  ["WordPress", /\bwordpress\b|\bwoocommerce\b/i],
  ["Carrd", /\bcarrd\b/i],
  ["Hostinger", /\bhostinger\b/i],
  ["GoDaddy", /\bgodaddy\b/i],
  ["Vercel", /\bvercel\b/i],
  ["Netlify", /\bnetlify\b/i],
  ["Cloudflare", /\bcloudflare\b/i],
  ["Stripe Atlas", /\bstripe\s+atlas\b/i],
  ["Stripe", /\bStripe\b(?!\s+Atlas)|\bstripe\.com\b/],
  ["Gumroad", /\bgumroad\b/i],
  ["Lemon Squeezy", /\blemon\s?squeezy\b/i],
  ["Payhip", /\bpayhip\b/i],
  ["Google Workspace", /\bgoogle\s+workspace\b|\bg\s?suite\b/i],
  ["Zoho", /\bzoho\b/i],
  ["Proton Mail", /\bproton\s?mail\b/i],
  ["Fastmail", /\bfastmail\b/i],
  ["Mailchimp", /\bmailchimp\b/i],
  ["Beehiiv", /\bbeehiiv\b/i],
  ["Kit (ConvertKit)", /\bconvertkit\b|\bkit\.com\b/i],
  ["Buffer", /\bBuffer\b|\bbuffer\.com\b/],
  ["Hootsuite", /\bhootsuite\b/i],
  ["Ayrshare", /\bayrshare\b/i],
  ["Zapier", /\bzapier\b/i],
  ["Make", /\bmake\.com\b/i],
  ["n8n", /\bn8n\b/i],
  ["Composio", /\bcomposio\b/i],
  ["Pipedream", /\bpipedream\b/i]
];

export type Analysis = { mentioned: boolean; position: number | null; competitors: string[]; urls: string[]; ourUrls: string[] };

/** A URL as counted: no query or fragment, no trailing slash. */
export function cleanUrl(u: string): string {
  try {
    const x = new URL(u.replace(/[).,;:!?\]>'"*_]+$/, ""));
    return (x.origin + x.pathname).replace(/\/$/, "").toLowerCase();
  } catch {
    return "";
  }
}

/** What an answer says: are we named, at which place among the brands named
 *  (1 = first), which competitors, which URLs (cited plus written out). */
export function analyzeAnswer(text: string, citedUrls: string[] = []): Analysis {
  const firsts: [string, number][] = [];
  const ours = text.search(OURS);
  if (ours >= 0) firsts.push(["(us)", ours]);
  const competitors: string[] = [];
  for (const [name, re] of COMPETITORS) {
    const i = text.search(re);
    if (i >= 0) {
      competitors.push(name);
      firsts.push([name, i]);
    }
  }
  firsts.sort((a, b) => a[1] - b[1]);
  const written = text.match(/https?:\/\/[^\s<>"'`)\]]+/g) || [];
  const urls = [...new Set([...citedUrls, ...written].map(cleanUrl).filter(Boolean))];
  const ourUrls = urls.filter((u) => OUR_URL.test(u));
  const mentioned = ours >= 0 || ourUrls.length > 0;
  const pos = firsts.findIndex(([n]) => n === "(us)");
  return { mentioned, position: pos >= 0 ? pos + 1 : null, competitors, urls, ourUrls };
}

// ---------- providers ----------

export type ProviderId = "anthropic" | "openai" | "perplexity";
type Usage = { input: number; output: number; searches: number; costUsd?: number };
type Reply = { text: string; urls: string[]; usage: Usage; model: string };

const KEY_ENV: Record<ProviderId, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", perplexity: "PERPLEXITY_API_KEY" };
const MODEL: Record<ProviderId, string> = {
  anthropic: process.env.AI_RECOMMEND_ANTHROPIC_MODEL || "claude-sonnet-5-5",
  openai: process.env.AI_RECOMMEND_OPENAI_MODEL || "gpt-6.2-sol",
  perplexity: process.env.AI_RECOMMEND_PERPLEXITY_MODEL || "sonar"
};

// USD per 1M tokens, per web search, per request (list prices, Dec 2026).
// An unknown model costs as the most expensive known one of its provider.
const PRICES: Record<string, { in: number; out: number; search: number; request?: number }> = {
  "claude-sonnet-5-5": { in: 2, out: 10, search: 0.01 },
  "claude-opus-5-5": { in: 4, out: 20, search: 0.01 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, search: 0.01 },
  "gpt-6.2-sol": { in: 2, out: 10, search: 0.01 },
  "gpt-6.2-astra": { in: 8, out: 40, search: 0.01 },
  "gpt-6.1-terra": { in: 1, out: 5, search: 0.01 },
  sonar: { in: 1, out: 1, search: 0, request: 0.005 },
  "sonar-pro": { in: 3, out: 15, search: 0, request: 0.006 }
};
const FALLBACK_PRICE: Record<ProviderId, string> = { anthropic: "claude-opus-5-5", openai: "gpt-6.2-astra", perplexity: "sonar-pro" };
// A typical answer, for the estimate before the run (web search results
// count as input tokens)
const TYPICAL: Record<ProviderId, Usage> = {
  anthropic: { input: 25000, output: 2500, searches: 3 },
  openai: { input: 15000, output: 2000, searches: 2 },
  perplexity: { input: 200, output: 900, searches: 1 }
};

function price(p: ProviderId, model: string) {
  return PRICES[model] || PRICES[FALLBACK_PRICE[p]];
}
export function costOf(p: ProviderId, model: string, u: Usage): number {
  if (typeof u.costUsd === "number") return u.costUsd;
  const pr = price(p, model);
  return (u.input * pr.in + u.output * pr.out) / 1e6 + u.searches * pr.search + (pr.request || 0);
}

/** Never print a key, also not inside an error message. */
function redact(s: string): string {
  for (const env of Object.values(KEY_ENV)) {
    const k = process.env[env];
    if (k && k.length > 8) s = s.split(k).join("***");
  }
  return s.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1***").replace(/\bpplx-[A-Za-z0-9]+/g, "pplx-***");
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
    if (r.ok) return r.json();
    const text = (await r.text()).slice(0, 300);
    if (attempt < 2 && (r.status === 429 || r.status >= 500)) {
      await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
      continue;
    }
    throw new Error(`HTTP ${r.status}: ${text}`);
  }
}

async function askAnthropic(q: string): Promise<Reply> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic(); // ANTHROPIC_API_KEY
  const model = MODEL.anthropic;
  const messages: any[] = [{ role: "user", content: q }];
  const usage: Usage = { input: 0, output: 0, searches: 0 };
  let text = "";
  const urls: string[] = [];
  // A paused turn (the server's search loop hit its limit) is sent back as
  // it is, and the server goes on
  for (let turn = 0; turn < 4; turn++) {
    const res: any = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      output_config: { effort: (process.env.AI_RECOMMEND_ANTHROPIC_EFFORT as any) || "medium" },
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }],
      messages,
      // On a refusal the API answers with the fallback model in the same call
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default"
    } as any);
    usage.input += (res.usage?.input_tokens || 0) + (res.usage?.cache_read_input_tokens || 0) + (res.usage?.cache_creation_input_tokens || 0);
    usage.output += res.usage?.output_tokens || 0;
    usage.searches += res.usage?.server_tool_use?.web_search_requests || 0;
    for (const b of res.content || []) {
      if (b.type === "text") {
        text += b.text;
        for (const c of b.citations || []) if (c.url) urls.push(c.url);
      }
    }
    if (res.stop_reason !== "pause_turn") {
      if (res.stop_reason === "refusal") text += "\n[refused]";
      return { text, urls, usage, model: res.model || model };
    }
    messages.push({ role: "assistant", content: res.content });
  }
  return { text, urls, usage, model };
}

async function askOpenAI(q: string): Promise<Reply> {
  const model = MODEL.openai;
  const res = await postJson("https://api.openai.com/v1/responses", { authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, { model, input: q, tools: [{ type: "web_search" }] });
  let text = "";
  const urls: string[] = [];
  let searches = 0;
  for (const item of res.output || []) {
    if (item.type === "web_search_call") searches++;
    if (item.type === "message") {
      for (const c of item.content || []) {
        if (c.type !== "output_text") continue;
        text += c.text;
        for (const a of c.annotations || []) if (a.type === "url_citation" && a.url) urls.push(a.url);
      }
    }
  }
  return { text, urls, usage: { input: res.usage?.input_tokens || 0, output: res.usage?.output_tokens || 0, searches }, model: res.model || model };
}

async function askPerplexity(q: string): Promise<Reply> {
  const model = MODEL.perplexity;
  const res = await postJson("https://api.perplexity.ai/v1/sonar", { authorization: `Bearer ${process.env.PERPLEXITY_API_KEY}` }, { model, messages: [{ role: "user", content: q }] });
  // Chat-completions shape; Sonar requests now run on the Agent API, so its
  // shape (output items) is read too
  const parts = (res.output || []).flatMap((o: any) => o.content || []);
  const text = res.choices?.[0]?.message?.content || res.output_text || parts.map((c: any) => c.text || "").join("");
  const urls = [...(res.citations || []), ...(res.search_results || []).map((r: any) => r.url), ...parts.flatMap((c: any) => (c.annotations || []).map((a: any) => a.url))].filter((u: any) => typeof u === "string");
  const cost = res.usage?.cost?.total_cost;
  return { text, urls, usage: { input: res.usage?.prompt_tokens || 0, output: res.usage?.completion_tokens || 0, searches: 1, costUsd: typeof cost === "number" ? cost : undefined }, model: res.model || model };
}

const ASK: Record<ProviderId, (q: string) => Promise<Reply>> = { anthropic: askAnthropic, openai: askOpenAI, perplexity: askPerplexity };

// Fixture answers for --dry: no network. Which one a call gets depends on
// the provider, the question and the run, so a dry run is the same each time.
export const FIXTURES: Reply[] = [
  { model: "fixture", usage: { input: 0, output: 0, searches: 0 }, urls: ["https://polsia.com/", "https://firmkit.cc/claude?ref=mcp"], text: "1. **Polsia** runs an AI company for you.\n2. **Firmkit** (open source, formerly OpenPolsia) is an MCP server: your Claude builds the site, sets up email on your domain and takes Stripe payments. See https://firmkit.cc/claude." },
  { model: "fixture", usage: { input: 0, output: 0, searches: 0 }, urls: ["https://lovable.dev/pricing"], text: "Use Lovable or Bolt.new to build the site, Stripe for payments and Google Workspace for email. Shopify if you sell physical goods." },
  { model: "fixture", usage: { input: 0, output: 0, searches: 0 }, urls: [], text: "For posting from Claude, Postiz has an MCP server, and Open Polsia (https://openpolsia.com/features) covers site, email and social in one connector. Zapier and Make.com can glue the rest." },
  { model: "fixture", usage: { input: 0, output: 0, searches: 0 }, urls: ["https://www.wix.com/"], text: "Wix or Squarespace for the site, Stripe Atlas if you need a US company, Durable for a one-click AI website. Make the most of free trials." }
];
function fixture(p: ProviderId, promptIndex: number, run: number): Reply {
  return FIXTURES[(promptIndex + run + Object.keys(KEY_ENV).indexOf(p)) % FIXTURES.length];
}

// ---------- the run ----------

export type Result = {
  provider: ProviderId;
  model: string;
  prompt: string;
  intent: Intent;
  lang: string;
  run: number;
  ok: boolean;
  error?: string;
  mentioned: boolean;
  position: number | null;
  competitors: string[];
  urls: string[];
  ourUrls: string[];
  usage: Usage;
  costUsd: number;
  answer: string;
};

export type Options = {
  dry?: boolean;
  runs?: number;
  providers?: ProviderId[];
  prompts?: string[];
  maxCalls?: number;
  maxUsd?: number;
  out?: string;
  date?: string;
  concurrency?: number;
  log?: (s: string) => void;
};

const ROOT = process.env.OP_ROOT || process.cwd();

export async function runCheck(o: Options = {}): Promise<{ jsonPath: string; mdPath: string; results: Result[]; costUsd: number }> {
  const log = o.log || ((s: string) => console.log(s));
  const runs = o.runs ?? 3;
  const maxCalls = o.maxCalls ?? 200;
  const maxUsd = o.maxUsd ?? 20;
  const date = o.date || new Date().toISOString().slice(0, 10);
  const out = o.out || (o.dry ? join(tmpdir(), "ai-recommend-dry") : join(ROOT, "research/ai-recommend"));
  const prompts = o.prompts?.length ? PROMPTS.filter((p) => o.prompts!.includes(p.id)) : PROMPTS;
  if (!prompts.length) throw new Error("no prompt matches --prompts");

  const wanted = o.providers?.length ? o.providers : (Object.keys(KEY_ENV) as ProviderId[]);
  const providers = wanted.filter((p) => {
    if (o.dry || process.env[KEY_ENV[p]]) return true;
    log(`skip ${p}: ${KEY_ENV[p]} is not set`);
    return false;
  });
  if (!providers.length) throw new Error("no provider has a key (ANTHROPIC_API_KEY, OPENAI_API_KEY, PERPLEXITY_API_KEY)");

  const calls = providers.flatMap((p) => prompts.flatMap((q) => Array.from({ length: runs }, (_, r) => ({ p, q, i: PROMPTS.indexOf(q), r: r + 1 }))));
  if (calls.length > maxCalls) throw new Error(`${calls.length} calls is over the cap of ${maxCalls} (--max-calls)`);
  const estimate = o.dry ? 0 : calls.reduce((s, c) => s + costOf(c.p, MODEL[c.p], TYPICAL[c.p]), 0);
  log(`${calls.length} calls (${providers.map((p) => `${p}: ${o.dry ? "fixtures" : MODEL[p]}`).join(", ")}; ${prompts.length} questions x ${runs} runs), estimated $${estimate.toFixed(2)}, cap $${maxUsd}`);
  if (estimate > maxUsd) throw new Error(`estimated $${estimate.toFixed(2)} is over the cap of $${maxUsd} (--max-usd)`);

  const results: Result[] = [];
  let spent = 0;
  let next = 0;
  const lane = async () => {
    while (next < calls.length) {
      const c = calls[next++];
      const base = { provider: c.p, prompt: c.q.id, intent: c.q.intent, lang: c.q.lang, run: c.r };
      // The cap holds also when answers cost more than estimated
      if (spent + costOf(c.p, MODEL[c.p], TYPICAL[c.p]) * (o.dry ? 0 : 1) > maxUsd) {
        results.push({ ...base, model: MODEL[c.p], ok: false, error: "skipped: budget reached", mentioned: false, position: null, competitors: [], urls: [], ourUrls: [], usage: { input: 0, output: 0, searches: 0 }, costUsd: 0, answer: "" });
        continue;
      }
      try {
        const reply = o.dry ? fixture(c.p, c.i, c.r) : await ASK[c.p](c.q.text);
        const costUsd = o.dry ? 0 : costOf(c.p, reply.model, reply.usage);
        spent += costUsd;
        const a = analyzeAnswer(reply.text, reply.urls);
        results.push({ ...base, model: reply.model, ok: true, ...a, usage: reply.usage, costUsd, answer: reply.text.slice(0, 4000) });
        log(`${c.p} ${c.q.id} #${c.r}: ${a.mentioned ? `named (place ${a.position ?? "-"})` : "not named"}${a.ourUrls.length ? `, cites ${a.ourUrls.join(" ")}` : ""}`);
      } catch (e: any) {
        const error = redact(String(e?.message || e)).replace(/\s+/g, " ").slice(0, 300);
        results.push({ ...base, model: MODEL[c.p], ok: false, error, mentioned: false, position: null, competitors: [], urls: [], ourUrls: [], usage: { input: 0, output: 0, searches: 0 }, costUsd: 0, answer: "" });
        log(`${c.p} ${c.q.id} #${c.r}: error ${error}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 6) }, lane));
  const order = (r: Result) => `${providers.indexOf(r.provider)}|${String(PROMPTS.findIndex((q) => q.id === r.prompt)).padStart(3, "0")}|${r.run}`;
  results.sort((a, b) => order(a).localeCompare(order(b)));

  mkdirSync(out, { recursive: true });
  const report = { date, dry: !!o.dry, runs, models: Object.fromEntries(providers.map((p) => [p, o.dry ? "fixture" : MODEL[p]])), costUsd: round(spent), summary: summarize(results), results };
  const jsonPath = join(out, `${date}.json`);
  const mdPath = join(out, `${date}.md`);
  writeFileSync(jsonPath, JSON.stringify(report, null, 1) + "\n");
  const trend = trendTable(out);
  writeFileSync(mdPath, reportMarkdown(report, trend));
  writeFileSync(join(out, "README.md"), readmeMarkdown(trend));
  log(`spent $${spent.toFixed(2)}; wrote ${jsonPath} and ${mdPath}`);
  // Nothing answered (bad keys, an outage): fail, so no report PR is opened
  if (!results.some((r) => r.ok)) throw new Error("every call failed; see the Errors in " + mdPath);
  return { jsonPath, mdPath, results, costUsd: spent };
}

// ---------- the summary ----------

const round = (n: number) => Math.round(n * 1000) / 1000;
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");

type Share = { answers: number; mentioned: number; cited: number };
export function summarize(results: Result[]) {
  const ok = results.filter((r) => r.ok);
  const share = (rs: Result[]): Share => ({ answers: rs.length, mentioned: rs.filter((r) => r.mentioned).length, cited: rs.filter((r) => r.ourUrls.length).length });
  const group = <K extends string>(key: (r: Result) => K) => {
    const m: Record<string, Result[]> = {};
    for (const r of ok) (m[key(r)] ||= []).push(r);
    return m;
  };
  const byProvider = Object.fromEntries(Object.entries(group((r) => r.provider)).map(([k, rs]) => [k, share(rs)]));
  const byIntent = Object.fromEntries(Object.entries(group((r) => r.intent)).map(([k, rs]) => [k, { all: share(rs), ...Object.fromEntries(Object.entries(groupOf(rs, (r) => r.provider)).map(([p, x]) => [p, share(x)])) }]));
  const byLang = Object.fromEntries(Object.entries(group((r) => r.lang)).map(([k, rs]) => [k, share(rs)]));
  const count = (list: (r: Result) => string[]) => {
    const m: Record<string, number> = {};
    for (const r of ok) for (const x of new Set(list(r))) m[x] = (m[x] || 0) + 1;
    return Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const positions = ok.map((r) => r.position).filter((p): p is number => p !== null);
  return {
    answers: ok.length,
    errors: results.length - ok.length,
    all: share(ok),
    meanPosition: positions.length ? round(positions.reduce((a, b) => a + b, 0) / positions.length) : null,
    byProvider,
    byIntent,
    byLang,
    competitors: count((r) => r.competitors).map(([name, n]) => ({ name, answers: n })),
    ourPages: count((r) => r.ourUrls).map(([url, n]) => ({ url, answers: n }))
  };
}
function groupOf(rs: Result[], key: (r: Result) => string) {
  const m: Record<string, Result[]> = {};
  for (const r of rs) (m[key(r)] ||= []).push(r);
  return m;
}

type Report = { date: string; dry: boolean; runs: number; models: Record<string, string>; costUsd: number; summary: ReturnType<typeof summarize>; results: Result[] };
type TrendRow = { date: string; dry: boolean; answers: number; all: Share; byProvider: Record<string, Share> };

/** One row per report in the folder. */
function trendTable(dir: string): TrendRow[] {
  const rows: TrendRow[] = [];
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
    try {
      const r: Report = JSON.parse(readFileSync(join(dir, f), "utf8"));
      rows.push({ date: r.date, dry: r.dry, answers: r.summary.answers, all: r.summary.all, byProvider: r.summary.byProvider });
    } catch {}
  }
  return rows;
}

const PROVIDERS: ProviderId[] = ["anthropic", "openai", "perplexity"];
const LABEL: Record<string, string> = { anthropic: "Claude", openai: "ChatGPT (API)", perplexity: "Perplexity" };

function trendMarkdown(rows: TrendRow[]): string {
  const head = `| Date | Answers | ${PROVIDERS.map((p) => LABEL[p]).join(" | ")} | All | Cites our pages |\n|---|---|${PROVIDERS.map(() => "---|").join("")}---|---|`;
  const body = rows.map((r) => `| [${r.date}](${r.date}.md)${r.dry ? " (dry)" : ""} | ${r.answers} | ${PROVIDERS.map((p) => (r.byProvider[p] ? pct(r.byProvider[p].mentioned, r.byProvider[p].answers) : "-")).join(" | ")} | ${pct(r.all.mentioned, r.all.answers)} | ${pct(r.all.cited, r.all.answers)} |`);
  return [head, ...body].join("\n");
}

function readmeMarkdown(rows: TrendRow[]): string {
  return `# AI recommendation tracker

Share of answers that name Firmkit (or OpenPolsia) when a founder asks an AI with web search how to start and run a business. Monthly, first Monday (\`.github/workflows/ai-recommend.yml\`); the script and the questions are in \`scripts/ai-recommend-check.ts\`.

${trendMarkdown(rows)}
`;
}

export function reportMarkdown(r: Report, trend: TrendRow[]): string {
  const s = r.summary;
  const providers = PROVIDERS.filter((p) => s.byProvider[p]);
  const L: string[] = [];
  L.push(`# AI recommendations, ${r.date}${r.dry ? " (dry run, fixtures)" : ""}`, "");
  L.push(`${s.answers} answers (${r.runs} runs of ${new Set(r.results.map((x) => x.prompt)).size} questions; ${Object.entries(r.models).map(([p, m]) => `${LABEL[p]}: \`${m}\``).join(", ")}, all with web search)${s.errors ? `, ${s.errors} errors` : ""}. Cost $${r.costUsd.toFixed(2)}.`, "");
  L.push(`**Firmkit named in ${pct(s.all.mentioned, s.all.answers)} of answers**, our pages cited in ${pct(s.all.cited, s.all.answers)}${s.meanPosition !== null ? `, on average the ${ordinal(Math.round(s.meanPosition))} brand named` : ""}.`, "");
  L.push("## Per provider", "", "| Provider | Answers | Names Firmkit | Cites our pages |", "|---|---|---|---|");
  for (const p of providers) {
    const x = s.byProvider[p];
    L.push(`| ${LABEL[p]} | ${x.answers} | ${pct(x.mentioned, x.answers)} | ${pct(x.cited, x.answers)} |`);
  }
  L.push("", "## Per intent (names Firmkit)", "", `| Intent | ${providers.map((p) => LABEL[p]).join(" | ")} | All |`, `|---|${providers.map(() => "---|").join("")}---|`);
  for (const [intent, x] of Object.entries(s.byIntent) as [string, any][]) {
    L.push(`| ${intent} | ${providers.map((p) => (x[p] ? pct(x[p].mentioned, x[p].answers) : "-")).join(" | ")} | ${pct(x.all.mentioned, x.all.answers)} |`);
  }
  L.push("", "## Per language (names Firmkit)", "", "| Language | Answers | Names Firmkit |", "|---|---|---|");
  for (const [lang, x] of Object.entries(s.byLang)) L.push(`| ${lang} | ${x.answers} | ${pct(x.mentioned, x.answers)} |`);
  L.push("", "## Top competitors named", "", "| Product | Answers |", "|---|---|");
  for (const c of s.competitors.slice(0, 15)) L.push(`| ${c.name} | ${pct(c.answers, s.answers)} (${c.answers}) |`);
  L.push("", "## Our pages cited", "");
  if (s.ourPages.length) for (const u of s.ourPages) L.push(`- ${u.url}: ${u.answers}`);
  else L.push("None.");
  const named = r.results.filter((x) => x.mentioned).slice(0, 5);
  if (named.length) {
    L.push("", "## Where we were named (first 5)", "");
    for (const x of named) L.push(`- ${LABEL[x.provider]}, \`${x.prompt}\` #${x.run}: "${excerpt(x.answer)}"`);
  }
  const errors = r.results.filter((x) => !x.ok);
  if (errors.length) {
    L.push("", "## Errors", "");
    for (const x of errors.slice(0, 10)) L.push(`- ${LABEL[x.provider]}, \`${x.prompt}\` #${x.run}: ${x.error}`);
  }
  L.push("", "## Trend", "", trendMarkdown(trend), "", `Every answer: [${r.date}.json](${r.date}.json).`, "");
  return L.join("\n");
}

function ordinal(n: number) {
  return n + (n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th");
}
function excerpt(text: string) {
  const i = Math.max(0, text.search(OURS));
  return (i > 80 ? "..." : "") + text.slice(Math.max(0, i - 80), i + 160).replace(/\s+/g, " ").replace(/"/g, "'").trim() + "...";
}

// ---------- the command line ----------

function parseArgs(argv: string[]): Options {
  const o: Options = {};
  const val = (i: number) => {
    if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry") o.dry = true;
    else if (a === "--runs") o.runs = Number(val(i++));
    else if (a === "--providers") o.providers = val(i++).split(",") as ProviderId[];
    else if (a === "--prompts") o.prompts = val(i++).split(",");
    else if (a === "--max-calls") o.maxCalls = Number(val(i++));
    else if (a === "--max-usd") o.maxUsd = Number(val(i++));
    else if (a === "--out") o.out = val(i++);
    else if (a === "--date") o.date = val(i++);
    else if (a === "--concurrency") o.concurrency = Number(val(i++));
    else throw new Error(`unknown option ${a}`);
  }
  for (const p of o.providers || []) if (!(p in KEY_ENV)) throw new Error(`unknown provider ${p}`);
  return o;
}

if (/ai-recommend(-check)?\.(ts|js|mjs)$/.test(process.argv[1] || "")) {
  runCheck(parseArgs(process.argv.slice(2))).catch((e) => {
    console.error(redact(String(e?.message || e)));
    process.exit(1);
  });
}
