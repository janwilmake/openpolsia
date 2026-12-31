// Tests for AI, screenshots and PDFs in apps (app-ai.ts, app-ai-catalog.ts
// and app-ai-gateway.ts: every model in Cloudflare's catalog, Workers AI's
// on the binding and other makers' through AI Gateway; app-browser.ts) and
// how a worker app gets them (openpolsia.json "ai" and "browser",
// sandboxBindings and withBindings in app-serve.ts, deployApp in apps.ts),
// and the agent's screenshotPage over MCP (an image in the answer,
// mcp-tools.ts). Workers AI, AI Gateway and Browser Rendering are mocks:
// what they answer was recorded from Cloudflare (16 Dec 2026: the catalog
// in scripts/fixtures/ai-catalog.json, the neurons Workers AI reports).
// D1 is Node's SQLite; the app's code really runs (scripts/app-fakes.ts).
// Run: node scripts/check.mjs app-platform
import { COMPUTER_COMPANY, COMPUTER_MAY_OPEN } from "../src/capabilities/computer/computer-work";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { AI_DAILY_NEURONS, AI_HOLD_USD, AppAI, NEURON_USD, aiDpaCheck, aiModelList, estimateTokens, failureText, runAppAi, type AiDeps } from "../src/capabilities/hosting/app-ai";
import { BUILT_IN, LICENCE_EXCLUDED, aiCatalog, aiLate, aliasesIn, forgetAiCatalog, markUnmetered, type AiModelInfo } from "../src/capabilities/hosting/app-ai-catalog";
import { kindOf, parseGateway, parseWorkersAi, refreshAiCatalog } from "../src/capabilities/hosting/app-ai-catalog-read";
import { mostUsd, textMostUsd, tokenPrices } from "../src/capabilities/hosting/app-ai-price";
import { COST_WAITS_MS, UNIFIED_BILLING_FEE, gatewayConfig } from "../src/capabilities/hosting/app-ai-gateway";
import {
  AppBrowser,
  BROWSER_DAILY,
  BROWSER_MAX_OUTPUT,
  DEVICES,
  REJECT_REQUESTS,
  renderBody,
  renderPage,
  renderUrlBlockReason,
  restRenderer
} from "../src/capabilities/hosting/app-browser";
import { screenshotPageTool } from "../src/capabilities/hosting/app-browser-tool";
import { MCP_IMAGE } from "../src/capabilities/files/shown-image";
import { forgetSwitch } from "../src/platform/subprocessors";
import { USAGE_MARKUP_BPS, USAGE_PRICES, markupOf, usageCost } from "../src/platform/usage";
import { withBindings, sandboxBindings } from "../src/capabilities/hosting/app-serve";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { mcpRunTool } from "../src/mcp/mcp-tools";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { trialArgsProblem } from "../src/mcp/trial-rules";
import { fakeCompany } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);

/** D1 on Node's SQLite, with the daily_cap table. */
function fakeD1(customerData = false) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))");
  // The company switch "holds customer data" (subprocessors.ts)
  db.exec("CREATE TABLE company (id TEXT PRIMARY KEY, customer_data_at TEXT)");
  db.prepare("INSERT INTO company (id, customer_data_at) VALUES ('c1', ?)").run(customerData ? "2026-12-16" : null);
  const stmt = (q: string, args: any[]) => ({ first: async () => (db.prepare(q).get(...args) as any) ?? null, all: async () => ({ results: db.prepare(q).all(...args) }), run: async () => db.prepare(q).run(...args) });
  const d1 = { prepare: (q: string) => ({ ...stmt(q, []), bind: (...args: any[]) => stmt(q, args) }), batch: async (ss: { run(): Promise<unknown> }[]) => { const out = []; for (const x of ss) out.push(await x.run()); return out; } } as unknown as D1Database;
  const count = (key: string, day?: string) =>
    Number(((day ? db.prepare("SELECT n FROM daily_cap WHERE kind = ? AND day = ?").get(key, day) : db.prepare("SELECT SUM(n) AS n FROM daily_cap WHERE kind = ?").get(key)) as any)?.n ?? 0);
  return { d1, count, raw: db };
}

// ---------- env.AI: Cloudflare's catalog ----------

/** Cloudflare's two catalog answers, recorded 16 Dec 2026 (a part of each) */
const FIXTURE = JSON.parse(readFileSync("scripts/fixtures/ai-catalog.json", "utf8")) as { workersAi: any[]; gateway: any[] };
const CATALOG = [...parseWorkersAi(FIXTURE.workersAi), ...parseGateway(FIXTURE.gateway)];
const byId = new Map(CATALOG.map((m) => [m.id, m]));
/** The catalog's tables (migration 0171) */
const MIGRATION = readFileSync("migrations/0171_ai_catalog.sql", "utf8");

const TEXT = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const FLUX = "@cf/black-forest-labs/flux-1-schnell";
const LUCID = "@cf/leonardo/lucid-origin";
const PHOENIX = "@cf/leonardo/phoenix-1.0";
const GPT_IMAGE = "openai/gpt-image-2";
const GROK_IMAGE = "xai/grok-imagine-image";
const VEO = "google/veo-3.1";
/** A Workers AI model without a price that reports no neurons */
const QUIET = "@cf/acme/quiet-image";
const caller = { companyId: "c1", tier: "paid" as const };
const neurons = (usd: number) => usd / NEURON_USD;
const fee = 1 + UNIFIED_BILLING_FEE;

/** A platform: Workers AI answering `cf`, the gateway answering `gateway`
 *  (its log answering `cost`), the company's budget remembering what each
 *  call held and was billed. */
function platform(o: { cf?: (model: string, inputs: any) => unknown; gateway?: (url: string, body: any) => Response; cost?: number | null; customerData?: boolean; noGateway?: boolean; now?: number; db?: D1Database } = {}) {
  forgetSwitch();
  const fake = fakeD1(o.customerData);
  const catalog = new Map([...byId, [QUIET, { id: QUIET, kind: "image", via: "workers-ai", maker: "acme" } as AiModelInfo]]);
  const held = new Map<string, number>();
  const holds: number[] = [];
  const settled: number[] = [];
  const unmetered: string[] = [];
  const sent: { url: string; body: any; headers: Record<string, string> }[] = [];
  const deps: AiDeps = {
    ai: { run: async (model: string, inputs: any, opts?: any) => (sent.push({ url: "binding", body: { model, inputs, opts }, headers: {} }), o.cf!(model, inputs)) },
    db: o.db ?? fake.d1,
    catalog: async () => catalog,
    region: async () => null,
    meter: () => assert.fail("held in the budget, not metered"),
    budget: { hold: async (id, n) => (held.set(id, n), holds.push(n), null), settle: async (id, n) => void (held.delete(id) && settled.push(n)) },
    ...(o.noGateway ? {} : { gateway: { gatewayId: "gw", accountId: "acc", token: "tok" } }),
    ...(o.now ? { now: () => o.now! } : {}),
    fetch: (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/logs/")) return o.cost === null || o.cost === undefined ? new Response("{}", { status: 404 }) : Response.json({ result: { cost: o.cost } });
      if (String(url).startsWith("https://images.example/")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]));
      const body = JSON.parse(String(init?.body));
      sent.push({ url: String(url), body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return o.gateway!(String(url), body);
    }) as any,
    wait: async () => {},
    unmetered: async (id) => {
      unmetered.push(id);
      catalog.set(id, { ...catalog.get(id)!, unmetered: true });
    }
  };
  return { deps, held, holds, settled, sent, unmetered, count: fake.count, d1: fake.d1, catalog };
}
/** A raw Workers AI answer, as the binding gives it with returnRawResponse */
const raw = (body: unknown, neurons?: string, type = "application/json") =>
  new Response(body instanceof Uint8Array ? body : JSON.stringify(body), { headers: { "content-type": type, ...(neurons !== undefined ? { "cf-ai-neurons": neurons } : {}) } });

await test("AI catalog: Cloudflare's two lists parsed: Workers AI's tasks and USD prices, the gateway's makers, modalities and prices; byok-only models and Workers AI's own rows in the gateway's list left out; the licence exception on both", () => {
  assert.deepEqual(byId.get(TEXT), { id: TEXT, kind: "text", via: "workers-ai", maker: "mistralai", price: { "per M input tokens": 0.351, "per M output tokens": 0.555 } });
  assert.equal(byId.get(FLUX)!.kind, "image");
  assert.equal(byId.get(FLUX)!.price, undefined, "the catalog gives FLUX schnell no price (16 Dec 2026)");
  assert.deepEqual(byId.get(LUCID)!.price, { "per 512 by 512 tile": 0.007, "per step": 0.000132 });
  assert.equal(byId.get("@cf/openai/whisper-large-v3-turbo")!.kind, "speech");
  assert.equal(byId.get("@cf/deepgram/aura-2-en")!.kind, "audio");
  assert.equal(byId.get("@cf/baai/bge-m3")!.kind, "other");
  assert.deepEqual({ ...byId.get(GPT_IMAGE)!, price: undefined }, { id: GPT_IMAGE, kind: "image", via: "gateway", maker: "openai", price: undefined });
  assert.equal(byId.get(GPT_IMAGE)!.price!["Output image tokens (per 1M)"], 30);
  assert.equal(byId.get(VEO)!.kind, "video");
  assert.equal(byId.get("anthropic/claude-haiku-5.5")!.kind, "text");
  assert.ok(!byId.has("@cf/cloudflare/clairic") || byId.get("@cf/cloudflare/clairic")!.via === "workers-ai", "Workers AI's rows come from its own list");
  assert.ok(!CATALOG.some((m) => m.id === "acme/byok-only-model"), "only with one's own key: not offered");
  for (const [task, kind] of [["Text Generation", "text"], ["Image-to-Text", "text"], ["Text-to-Image", "image"], ["image-to-image", "image"], ["Image Classification", "other"], ["text-to-video", "video"], ["music-generation", "audio"], ["Automatic Speech Recognition", "speech"], ["Text Embeddings", "other"]] as const) assert.equal(kindOf(task), kind, task);
  for (const id of ["@cf/meta/llama-3.2-11b-vision-instruct", "@cf/meta/llama-4-scout-17b-16e-instruct", "meta/llama-4-maverick", "meta/llama-3.2-90b-vision-instruct", "fireworks/meta-llama/llama-4-scout"]) assert.ok(LICENCE_EXCLUDED.test(id), id);
  for (const id of [TEXT, "meta/muse-spark-1.3", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"]) assert.ok(!LICENCE_EXCLUDED.test(id), id);
});

await test("AI prices: token prices by tier (long context from 100k unless the maker's start is known: Haiku 100k, OpenAI 272k; Gemini's own 200k), Workers AI's per M; no output price: none; the most a call of each kind can cost from its inputs", () => {
  const HAIKU = "anthropic/claude-haiku-5.5";
  const haiku = byId.get(HAIKU)!.price;
  near(tokenPrices(haiku, 1000, HAIKU)!.input, 0.1 / 1e6, "Claude, short");
  near(tokenPrices(haiku, 300_000, HAIKU)!.output, 2.5 / 1e6, "Claude, long");
  const at150k = tokenPrices(haiku, 150_000, HAIKU)!;
  near(at150k.input, 0.5 / 1e6, "Haiku at 150k tokens in: the long price");
  near(at150k.output, 2.5 / 1e6, "Haiku at 150k tokens in: the long output price");
  near(tokenPrices(haiku, 100_000, HAIKU)!.input, 0.5 / 1e6, "from 100k on");
  near(tokenPrices(haiku, 99_999, HAIKU)!.input, 0.1 / 1e6, "below 100k: short");
  near(tokenPrices(haiku, 150_000, "anthropic/claude-new")!.input, 0.5 / 1e6, "a maker's start not known: long from 100k, never below cost");
  near(tokenPrices(haiku, 150_000)!.input, 0.5 / 1e6, "no model named: long from 100k");
  const LUNA = "openai/gpt-6-luna";
  const luna = byId.get(LUNA)!.price;
  near(tokenPrices(luna, 150_000, LUNA)!.input, 0.1 / 1e6, "OpenAI: short up to 272k");
  near(tokenPrices(luna, 272_000, LUNA)!.output, 0.75 / 1e6, "OpenAI: long from 272k");
  near(tokenPrices(haiku, "most")!.input, 0.5 / 1e6, "the dearest tier");
  near(tokenPrices(haiku, 1000)!.cacheRead, 0.01 / 1e6, "cached");
  near(tokenPrices(haiku, 1000)!.cacheWriteLong, 0.2 / 1e6, "an hour's cache write: twice the input");
  const gemini = { "Input <=200k (per 1M)": 2, "Output <=200k (per 1M)": 12, "Input >200k (per 1M)": 4, "Output >200k (per 1M)": 18 };
  near(tokenPrices(gemini, 200_000)!.output, 12 / 1e6, "<=200k");
  near(tokenPrices(gemini, 200_001)!.output, 18 / 1e6, ">200k");
  const grok = byId.get("xai/grok-4.3")!.price;
  near(tokenPrices(grok, 199_999)!.input, 1.25 / 1e6, "<200k");
  near(tokenPrices(grok, 200_000)!.input, 2.5 / 1e6, ">=200k");
  near(tokenPrices(byId.get(TEXT)!.price, 10)!.output, 0.555 / 1e6, "Workers AI");
  assert.equal(tokenPrices({ "per 512 by 512 tile": 1 }, 10), null, "no token price");
  assert.equal(tokenPrices({ "per M input tokens": 0.24 }, 10), null, "no output price: not billed by its tokens");
  assert.equal(textMostUsd({ "per M input tokens": 0.24 }, 10, 10), null);
  near(textMostUsd(byId.get(TEXT)!.price, 1000, 2048)!, (1000 * 0.351 + 2048 * 0.555) / 1e6, "a text call: prompt and max_tokens");
  // Every other kind, from the catalog's own units
  const m = (id: string) => byId.get(id)!;
  near(mostUsd(m(LUCID), { prompt: "x", width: 1024, height: 1024, steps: 20 }, 5)!, 4 * 0.007 + 20 * 0.000132, "tiles and steps");
  near(mostUsd(m(LUCID), { prompt: "x" }, 5)!, 9 * 0.007 + 50 * 0.000132, "sizes not given: 1120 px, 50 steps");
  near(mostUsd(m(GPT_IMAGE), { prompt: "x", n: 2 }, 100)!, 2 * 8000 * 30e-6 + 100 * 8e-6, "image tokens: 8,000 an image");
  near(mostUsd({ kind: "image", price: { "Per image": 0.04 } }, { prompt: "x", n: 3 }, 5)!, 0.12, "per image");
  near(mostUsd(m(VEO), { prompt: "x" }, 5)!, 0.6 * 10, "per second, 10 s when not given");
  near(mostUsd(m(VEO), { prompt: "x", duration: 4 }, 5)!, 0.6 * 4, "4 s");
  near(mostUsd(m(VEO), { prompt: "x", seconds: "8s" }, 5)!, 0.6 * 8, "seconds as a string");
  near(mostUsd(m(LUCID), { prompt: "x", width: "1024", height: "1024", steps: "20" }, 5)!, 4 * 0.007 + 20 * 0.000132, "sizes as strings");
  near(mostUsd(m("@cf/deepgram/aura-2-en"), { text: "a".repeat(2000) }, 5)!, 0.06, "per 1k characters");
  near(mostUsd(m("@cf/openai/whisper-large-v3-turbo"), { audio: "A".repeat(160_000) }, 5)!, 2 * 0.000513, "audio minutes from its size");
  assert.equal(mostUsd(m("@cf/openai/whisper-large-v3-turbo"), { audio: new ReadableStream() }, 5), null, "a stream's size isn't known");
  near(mostUsd(m("@cf/baai/bge-m3"), { text: ["a"] }, 1000)!, 1000 * 0.0118e-6, "embeddings: input tokens");
  assert.equal(mostUsd({ kind: "video", price: undefined }, {}, 5), null);
});

await test("AI catalog: read once a day into D1 with the gateway's token (every page by result_info); a failed read, or one with far fewer priced models, keeps the stored one; none at all: the built-in models", async () => {
  const { d1, raw: db } = fakeD1();
  db.exec(MIGRATION);
  const env = { DB: d1, AI_GATEWAY_ID: "gw", AI_GATEWAY_ACCOUNT_ID: "acc", AI_GATEWAY_TOKEN: "tok" };
  const asked: string[] = [];
  let fail = false;
  let few = false;
  const many = Array.from({ length: 130 }, (_, i) => ({ ...FIXTURE.workersAi[0], name: `@cf/test/m${i}` }));
  const cf = (async (url: string, init: RequestInit) => {
    asked.push(url);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer tok");
    if (fail) return new Response("no", { status: 500 });
    const page = Number(new URL(url).searchParams.get("page"));
    // models/search's total_count counts more than it lists (348 for 54, 16 Dec 2026)
    const search = url.includes("/ai/models/search");
    const list = search ? (few ? many.slice(0, 10) : many) : FIXTURE.gateway;
    return Response.json({ success: true, result: list.slice((page - 1) * 100, page * 100), result_info: search ? { page, per_page: 100, total_count: 348 } : { page, total_pages: 1 } });
  }) as typeof fetch;
  const got = await refreshAiCatalog(env, cf, 1000);
  assert.equal(got.filter((m) => m.via === "workers-ai").length, 130, "two pages of Workers AI");
  assert.equal(asked.filter((u) => u.includes("/search")).length, 3, "the empty third page ends it");
  assert.equal(asked.filter((u) => !u.includes("/search")).length, 1, "total_pages: 1");
  assert.ok(asked.every((u) => u.startsWith("https://api.cloudflare.com/client/v4/accounts/acc/ai/models")));
  forgetAiCatalog();
  assert.equal((await aiCatalog(env, 2000)).size, got.length, "from D1");
  fail = true;
  await assert.rejects(refreshAiCatalog(env, cf, 3000), /catalog wasn't read/);
  fail = false;
  few = true;
  const logged: string[] = [];
  const error = console.error;
  console.error = (s: string) => void logged.push(String(s));
  try {
    await assert.rejects(refreshAiCatalog(env, cf, 3500), /kept the stored one/);
  } finally {
    console.error = error;
  }
  assert.match(logged.join(), /ai_catalog_shrunk/);
  forgetAiCatalog();
  assert.equal((await aiCatalog(env, 4000)).size, got.length, "the stored one is kept");
  await assert.rejects(refreshAiCatalog({ DB: d1 }, cf), /AI_GATEWAY_ACCOUNT_ID/);
  // Nothing stored: the first call reads it, through the Worker's second part (entry.ts sets aiLate)
  assert.match(readFileSync("src/entry.ts", "utf8"), /aiLate\.refresh = async \(env, doFetch, now\) => \(await late\(\)\)\.refreshAiCatalog\(env, doFetch, now\);/);
  aiLate.refresh = refreshAiCatalog;
  few = false;
  const fresh = fakeD1();
  fresh.raw.exec(MIGRATION);
  forgetAiCatalog();
  assert.equal((await aiCatalog({ ...env, DB: fresh.d1 }, 4500, cf)).size, got.length, "read on the spot");
  // The first read fails and nothing is stored: env.AI runs on the built-in models
  const empty = fakeD1();
  empty.raw.exec(MIGRATION);
  forgetAiCatalog();
  fail = true;
  console.error = () => {};
  try {
    const builtIn = await aiCatalog({ ...env, DB: empty.d1 }, 5000, cf);
    assert.deepEqual([...builtIn.keys()], BUILT_IN.map((m) => m.id));
    assert.ok(builtIn.get(TEXT)!.price);
  } finally {
    console.error = error;
  }
  // Answers without neurons: refused after 3 from 2 companies in 24 hours, for a day
  db.prepare("UPDATE ai_catalog SET models = ?").run(JSON.stringify(CATALOG));
  const H = 3600_000;
  const off = async (now: number) => {
    forgetAiCatalog();
    return (await aiCatalog(env, now)).get(FLUX)!.unmetered === true;
  };
  console.error = () => {};
  try {
    for (const t of [1, 2, 3]) await markUnmetered(d1, FLUX, "c1", t * H);
    assert.equal(await off(4 * H), false, "one company alone can't switch a model off");
    await markUnmetered(d1, FLUX, "c2", 5 * H);
    assert.equal(await off(6 * H), true, "3 answers, 2 companies");
    assert.equal(await off(25.5 * H), true, "while 3 of them are under 24 hours old");
    assert.equal(await off(26.5 * H), false, "after that: tried again");
    await markUnmetered(d1, FLUX, "c3", 28 * H);
    assert.ok(Number((db.prepare("SELECT COUNT(*) AS n FROM ai_unmetered").get() as any).n) <= 2, "older rows deleted");
  } finally {
    console.error = error;
  }
  forgetAiCatalog();
});

await test("AI text: held at (prompt + max_tokens) x the catalog's price before it runs; max_tokens (2,048 when not named, at most 4,096) and the input capped; billed the neurons Cloudflare reports", async () => {
  const p = platform({ cf: () => raw({ choices: [{ message: { content: "Hi!" } }], usage: { prompt_tokens: 3, completion_tokens: 5, neurons: 0.161623 } }, "0.16") });
  const inputs = { messages: [{ role: "user", content: "Hello" }] };
  const out: any = await runAppAi(p.deps, caller, TEXT, inputs);
  assert.equal(out.response, "Hi!");
  assert.deepEqual(p.sent[0].body.opts, { returnRawResponse: true }, "the raw answer, for its header");
  assert.equal(p.sent[0].body.inputs.max_tokens, 2048, "max_tokens set: the hold is the most");
  const inTokens = estimateTokens(JSON.stringify(inputs));
  assert.equal(p.holds[0], Math.ceil(neurons((inTokens * 0.351 + 2048 * 0.555) / 1e6)));
  near(p.settled[0], 0.161623, "the answer's own count over the header's two decimals");
  await assert.rejects(runAppAi(p.deps, caller, TEXT, { prompt: "x", max_tokens: 5000 }), /max_tokens must be a whole number from 1 to 4,096/);
  await assert.rejects(runAppAi(p.deps, caller, TEXT, { prompt: "x".repeat(100_001) }), /at most 100,000 per call/);
  const image = { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(100) } };
  await assert.rejects(runAppAi(p.deps, caller, TEXT, { messages: [{ role: "user", content: [image, image, image, image, image] }] }), /At most 4 images/);
  // No neurons in the answer: its tokens at the catalog's price
  const q = platform({ cf: () => raw({ response: "ok", usage: { prompt_tokens: 1000, completion_tokens: 100 } }) });
  await runAppAi(q.deps, caller, TEXT, { prompt: "x", max_tokens: 100 });
  near(q.settled[0], neurons((1000 * 0.351 + 100 * 0.555) / 1e6), "tokens x price");
  // Speech: the header's neurons
  const s = platform({ cf: () => raw(new Uint8Array([0xff, 0xf3, 1, 2]), "30.00", "audio/mpeg") });
  const mp3: any = await runAppAi(s.deps, caller, "@cf/deepgram/aura-2-en", { text: "Hello" });
  assert.ok(mp3 instanceof Uint8Array && mp3.length === 4, "speech comes back as bytes");
  near(s.settled[0], 30, "the header's neurons");
  assert.equal(s.held.size, 0);
});

await test("AI: a Workers AI model without a price runs when it reports neurons (billed those); one that reports none is billed its hold, and refused once marked unmetered (3 answers, 2 companies); a gateway model whose price we can't read is refused; not in the catalog, the licence exception; old ids run on their alias", async () => {
  const p = platform({ cf: (m) => (m === QUIET ? raw(new Uint8Array([0xff, 0xd8, 0xff]), undefined, "image/jpeg") : raw({ image: "aGk=", usage: { neurons: 96 } }, "96.00")) });
  const flux: any = await runAppAi(p.deps, caller, FLUX, { prompt: "a red bicycle", steps: 2 });
  assert.equal(flux.contentType, "application/octet-stream");
  assert.equal(p.holds[0], Math.ceil(neurons(AI_HOLD_USD.image)), "no price: the fixed hold");
  assert.equal(p.settled[0], 96, "billed the neurons it reported");
  assert.ok((await aiModelList(p.deps)).some((m) => m.id === FLUX), "offered");
  const warn = console.warn;
  console.warn = () => {};
  try {
    await runAppAi(p.deps, caller, QUIET, { prompt: "x" });
  } finally {
    console.warn = warn;
  }
  assert.equal(p.settled[1], Math.ceil(neurons(AI_HOLD_USD.image)), "billed its hold");
  assert.deepEqual(p.unmetered, [QUIET]);
  await assert.rejects(runAppAi(p.deps, caller, QUIET, { prompt: "x" }), (e: any) => /^No price known for @cf\/acme\/quiet-image yet: Cloudflare's catalog gives none and the model doesn't report its cost/.test(e.message) && e.status === 404);
  assert.ok(!(await aiModelList(p.deps)).some((m) => m.id === QUIET));
  await assert.rejects(runAppAi(p.deps, caller, "@cf/acme/nothing", { prompt: "x" }), /isn't in Cloudflare's catalog/);
  await assert.rejects(runAppAi(p.deps, caller, "@cf/meta/llama-4-scout-17b-16e-instruct", { prompt: "x" }), /Meta's licence doesn't grant/);
  await assert.rejects(runAppAi(p.deps, caller, TEXT, "hello"), /second argument of env.AI.run is an object/);
  // A gateway model whose price we can't read can't be billed: refused, never a fixed hold
  p.catalog.set("acme/odd-text", { id: "acme/odd-text", kind: "text", via: "gateway", maker: "openai", price: { "Per request": 0.01 } });
  await assert.rejects(runAppAi(p.deps, caller, "acme/odd-text", { prompt: "x" }), /No price known for acme\/odd-text yet: Cloudflare's catalog gives no price for it that we can read/);
  const TTS = "openai/gpt-4o-mini-tts";
  p.catalog.set(TTS, { id: TTS, kind: "audio", via: "gateway", maker: "openai", price: { "Input text tokens (per 1M)": 0.6, "Output audio tokens (per 1M)": 12 } });
  const before = p.holds.length;
  await assert.rejects(runAppAi(p.deps, caller, TTS, { input: "Hello" }), /No price known for openai\/gpt-4o-mini-tts yet/);
  assert.equal(p.holds.length, before, "nothing held");
  assert.ok(!(await aiModelList(p.deps)).some((m) => m.id === TTS), "not offered");
  // Ids Cloudflare dropped
  const old = platform({ cf: () => raw({ response: "ok", usage: { neurons: 1 } }) });
  await runAppAi(old.deps, caller, "@cf/meta/llama-3.2-3b-instruct", { prompt: "x" });
  await runAppAi(old.deps, caller, "@cf/meta/llama-3.1-8b-instruct-fp8", { prompt: "x" });
  assert.deepEqual(old.sent.map((s) => s.body.model), [TEXT, TEXT]);
  assert.deepEqual(aliasesIn('env.AI.run("@cf/meta/llama-3.2-3b-instruct", {})'), ["@cf/meta/llama-3.2-3b-instruct → " + TEXT]);
  const listed = (await aiModelList(p.deps)).map((m) => m.id);
  assert.ok(listed.includes(TEXT) && listed.includes(GPT_IMAGE) && listed.includes(LUCID));
  assert.ok(!["@cf/meta/llama-4-scout-17b-16e-instruct", GROK_IMAGE, VEO].some((id) => listed.includes(id)), "refused ones aren't offered (video: later)");
  const off = platform({ noGateway: true });
  assert.ok(!(await aiModelList(off.deps)).some((m) => m.id === GPT_IMAGE), "no gateway: only Workers AI");
  await assert.rejects(runAppAi(off.deps, caller, GPT_IMAGE, { prompt: "x" }), /need the AI Gateway, which is off/);
});

await test("AI images: Workers AI's base64 or bytes and the gateway's link all come back as { image: Uint8Array, contentType }; held at the catalog's price for the inputs; phoenix (no neurons) billed its catalog price", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
  const p = platform({ cf: (m) => (m === LUCID ? raw({ image: Buffer.from(jpeg).toString("base64") }, "3617.58") : raw(jpeg, undefined, "image/jpeg")) });
  const a: any = await runAppAi(p.deps, caller, LUCID, { prompt: "a product photo of a mug", width: 1024, height: 1024, steps: 10 });
  assert.deepEqual([...a.image], [...jpeg]);
  assert.equal(a.contentType, "image/jpeg");
  assert.equal(p.holds[0], Math.ceil(neurons(4 * 0.007 + 10 * 0.000132)));
  near(p.settled[0], 3617.58, "billed the neurons Cloudflare reported");
  const b: any = await runAppAi(p.deps, caller, PHOENIX, { prompt: "an og image", num_steps: 4 });
  assert.equal(b.contentType, "image/jpeg");
  near(p.settled[1], neurons(9 * 0.00583 + 4 * 0.00011), "no neurons: its tiles and steps at the catalog's price");
  assert.deepEqual(p.unmetered, [], "priced: never refused for it");
  const g = platform({ gateway: () => Response.json({ success: true, result: { image: "https://images.example/1.png", state: "Completed" } }, { headers: { "cf-aig-log-id": "log9" } }), cost: 0.04 });
  const c: any = await runAppAi(g.deps, caller, GPT_IMAGE, { prompt: "an og image for a bakery", quality: "low" });
  assert.equal(c.contentType, "image/png");
  assert.equal(c.image.length, 6);
  assert.equal(g.sent[0].url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/run");
  assert.deepEqual(g.sent[0].body, { model: GPT_IMAGE, input: { prompt: "an og image for a bakery", quality: "low" } });
  assert.equal(g.sent[0].headers["cf-aig-gateway-id"], "gw");
  assert.equal(g.sent[0].headers["cf-aig-collect-log-payload"], "false");
  assert.deepEqual(JSON.parse(g.sent[0].headers["cf-aig-metadata"]), { companyId: "c1", app: "", zdr: "no" });
});

await test("AI gateway (not text): billed the cost its log gives + 5%, the wallet adds 10% above the included amount; no cost in time: its catalog price for the inputs; an answer that can't be read is still billed; a refusal gives the hold back", async () => {
  const ok = () => Response.json({ result: { image: "aGVsbG8=" } }, { headers: { "cf-aig-log-id": "log1" } });
  const p = platform({ gateway: ok, cost: 0.2 });
  await runAppAi(p.deps, caller, GPT_IMAGE, { prompt: "x" });
  const inTokens = estimateTokens(JSON.stringify({ prompt: "x" }));
  const most = 8000 * 30e-6 + inTokens * 8e-6;
  assert.equal(p.holds[0], Math.ceil(neurons(most * fee)), "held: 8,000 image tokens + the prompt, with the fee");
  near(p.settled[0], neurons(0.2 * fee), "the logged cost plus 5%, in neurons");
  const cost = p.settled[0] * USAGE_PRICES.ai_neurons;
  near(cost, 0.21, "USD at cost");
  near(markupOf({ total: cost, byMetric: { ai_neurons: cost } }, 0, true), cost * (USAGE_MARKUP_BPS / 10_000), "the wallet's 10% on it");
  assert.equal(USAGE_MARKUP_BPS, 1000);
  const late = platform({ gateway: ok, cost: null });
  await runAppAi(late.deps, caller, GPT_IMAGE, { prompt: "x" });
  near(late.settled[0], neurons(most * fee), "no cost in the log: the catalog's price for it");
  assert.ok(COST_WAITS_MS.reduce((a, b) => a + b, 0) < 25_000, "read within the 30 s after the answer");
  const unread = platform({ gateway: () => new Response("not json", { headers: { "cf-aig-log-id": "log2" } }), cost: 0.05 });
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(runAppAi(unread.deps, caller, GPT_IMAGE, { prompt: "x" }), /the answer couldn't be read/);
  } finally {
    console.error = error;
  }
  near(unread.settled[0], neurons(0.05 * fee), "it ran: billed, not given back");
  const no = platform({ gateway: () => Response.json({ errors: [{ message: "Model 'openai/gpt-image-2' has been deprecated. Please use 'openai/gpt-image-2.6-sunburst' instead.", code: 7010 }] }, { status: 410 }) });
  await assert.rejects(runAppAi(no.deps, caller, GPT_IMAGE, { prompt: "x" }), (e: any) => /Please use 'openai\/gpt-image-2.6-sunburst' instead/.test(e.message) && e.status === 404);
  assert.equal(no.count("app_ai:c1"), 0);
  assert.equal(no.held.size, 0);
});

await test("AI customer data: with the switch on, a maker without a DPA is refused (saying which are allowed); Cloudflare's and DPA makers' models still run; other makers wait for their notice", async () => {
  const ok = () => Response.json({ result: { image: "aGVsbG8=" } }, { headers: { "cf-aig-log-id": "log1" } });
  const on = platform({ customerData: true, gateway: ok, cost: 0.01, cf: () => raw({ response: "ok", usage: { neurons: 1 } }) });
  const xai: AiModelInfo = { id: "xai/grok-imagine-image", kind: "image", via: "gateway", maker: "xai" };
  await assert.rejects(aiDpaCheck(on.deps, "c1", xai), (e: any) => e.code === "dpa_required" && /xai has none yet\. Allowed: Cloudflare's models \(@cf\/\.\.\.\) and anthropic\/\.\.\., openai\/\.\.\., google\/\.\.\./.test(e.message));
  await aiDpaCheck(on.deps, "c1", byId.get(GPT_IMAGE)!);
  await aiDpaCheck(on.deps, "c1", byId.get(TEXT)!);
  await runAppAi(on.deps, caller, GPT_IMAGE, { prompt: "x" });
  await runAppAi(on.deps, caller, TEXT, { prompt: "x" });
  const off = platform({ gateway: ok });
  await aiDpaCheck(off.deps, "c1", xai);
  // Before the notice (AI_MAKERS_FROM): no company's app may use them yet
  await assert.rejects(runAppAi(off.deps, caller, GROK_IMAGE, { prompt: "x" }), /xai's models aren't available yet/);
});

await test("AI: the daily allowance caps: calls are held before they run and refused once the hold doesn't fit; one call costing more than its hold passes the limit by that call only; video is refused (one is more than a day); the next day is new; a failure gives the hold back", async () => {
  let runs = 0;
  const free = { companyId: "f1", tier: "free" as const };
  const p = platform({ cf: () => (runs++, raw({ image: "aGk=" }, "3000")) });
  const hold = Math.ceil(neurons(mostUsd(byId.get(LUCID)!, { prompt: "x" }, 0)!));
  let refused: any = null;
  let ok = 0;
  for (let i = 0; i < 10 && !refused; i++) {
    try {
      await runAppAi(p.deps, free, LUCID, { prompt: "x" });
      ok++;
    } catch (e) {
      refused = e;
    }
  }
  let fits = 0;
  while (3000 * fits + hold <= AI_DAILY_NEURONS.free) fits++;
  assert.equal(ok, fits);
  assert.match(refused.message, /daily AI limit \(10,000 neurons, about \$0\.11\) is reached/);
  assert.equal(refused.status, 429);
  assert.equal(runs, ok, "the refused call never ran");
  // A video: even 4 s of veo at $0.60 is more than a paid day ($2.20), so video waits
  assert.ok(mostUsd(byId.get(VEO)!, { duration: 4 }, 0)! * fee > AI_DAILY_NEURONS.paid * NEURON_USD);
  await assert.rejects(runAppAi(p.deps, caller, VEO, { prompt: "x" }), /Video isn't available yet: one video costs more than a company's daily AI limit/);
  assert.equal(runs, ok, "never ran");
  // One call that cost more than it held: the day's count passes the limit by that call, and the next is refused
  const over = platform({ cf: () => raw({ image: "aGk=" }, "12000") });
  await runAppAi(over.deps, free, LUCID, { prompt: "x" });
  assert.equal(over.count("app_ai:f1"), 12000);
  await assert.rejects(runAppAi(over.deps, free, LUCID, { prompt: "x" }), /is reached/);
  const tomorrow = platform({ cf: () => raw({ image: "aGk=" }, "100"), now: Date.now() + 86_400_000, db: p.deps.db });
  await runAppAi(tomorrow.deps, free, LUCID, { prompt: "x" });
  const broken = platform({});
  (broken.deps.ai as any).run = async () => new Response(JSON.stringify({ internalCode: 5006, message: "AiError: Bad input: required properties at '/' are 'prompt'" }), { status: 400, headers: { "content-type": "application/json" } });
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(runAppAi(broken.deps, caller, LUCID, {}), (e: any) => e.message === "@cf/leonardo/lucid-origin: Bad input: required properties at '/' are 'prompt'" && e.status === 400);
  } finally {
    console.error = error;
  }
  assert.equal(broken.count("app_ai:c1"), 0);
  assert.equal(broken.held.size, 0);
});

await test("AI errors: the app gets the status or code only for a failure; a refused input in the model's own words", () => {
  assert.equal(failureText("5007: model overloaded with your prompt 'secret'"), "AI: the model failed (5007). Try again, or try another model.");
  assert.equal(failureText("weird"), "AI: the model failed. Try again, or try another model.");
});

await test("AppAI (env.AI): props fix company and app; errors reach the app as our words; models() from the catalog; the hold goes to the company's budget", async () => {
  const { d1, raw: db } = fakeD1();
  db.exec(MIGRATION);
  await d1.prepare("INSERT INTO ai_catalog (id, models, at) VALUES (1, ?, 0)").bind(JSON.stringify(CATALOG)).run();
  forgetAiCatalog();
  const holds: any[] = [];
  const settled: any[] = [];
  let quiet = false;
  const env = {
    DB: d1,
    AI: { run: async () => (quiet ? raw(new Uint8Array([1]), undefined, "image/jpeg") : raw({ response: "ok", usage: { prompt_tokens: 1000, completion_tokens: 1000, neurons: 12.5 } }, "12.50")) },
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ appAiHold: async (app: string, env: string, h: string, n: number) => (holds.push({ id, app, env, h, n }), null), appAiSettle: async (h: string, n: number) => void settled.push({ id, h, n }) }) }
  };
  const waits: Promise<unknown>[] = [];
  const e = new (AppAI as any)();
  e.env = env;
  e.ctx = { props: { companyId: "c9", app: "chat", env: "preview", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
  assert.equal((await e.run(TEXT, { prompt: "hello" })).response, "ok");
  const models = await e.models();
  assert.ok(models.some((m: any) => m.id === TEXT && m.kind === "text" && m.price["per M input tokens"] === 0.351));
  assert.ok(models.every((m: any) => m.id.startsWith("@cf/")), "no gateway set: Workers AI's only");
  await Promise.all(waits);
  assert.equal(holds[0].n, Math.ceil(neurons((estimateTokens(JSON.stringify({ prompt: "hello" })) * 0.351 + 2048 * 0.555) / 1e6)));
  assert.deepEqual({ ...holds[0], h: "", n: 0 }, { id: "c9", app: "chat", env: "preview", h: "", n: 0 });
  assert.deepEqual(settled, [{ id: "c9", h: holds[0].h, n: 12.5 }]);
  // FLUX (no price) runs as long as it reports neurons; this one doesn't: refused after 3 such answers from 2 companies, in D1
  quiet = true;
  const other = new (AppAI as any)();
  other.env = env;
  other.ctx = { props: { companyId: "c8", app: "chat", env: "live", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
  const warn = [console.warn, console.error];
  console.warn = console.error = () => {};
  try {
    await e.run(FLUX, { prompt: "x" });
    await e.run(FLUX, { prompt: "x" });
    await other.run(FLUX, { prompt: "x" });
  } finally {
    [console.warn, console.error] = warn;
  }
  assert.equal(Number((db.prepare("SELECT COUNT(DISTINCT company_id) AS n FROM ai_unmetered WHERE model = ?").get(FLUX) as any).n), 2);
  await assert.rejects(e.run(FLUX, { prompt: "x" }), (err: Error) => err.constructor === Error && /No price known/.test(err.message));
  const none = new (AppAI as any)();
  none.env = env;
  none.ctx = { props: {} };
  await assert.rejects(none.run(TEXT, { prompt: "x" }), /isn't available for this app/);
  assert.equal(gatewayConfig({ AI_GATEWAY_ID: "gw", AI_GATEWAY_ACCOUNT_ID: "acc" }), undefined, "a half-done setup stays off");
  forgetAiCatalog();
});

// ---------- env.BROWSER: what may be rendered ----------

await test("Browser: only http(s) with a public host name; no IP addresses, private names, metadata or OpenPolsia's site; the companies' apps are fine", () => {
  for (const u of [
    "file:///etc/passwd",
    "ftp://example.com/",
    "javascript:alert(1)",
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://[::1]/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/",
    "http://localhost:8787/",
    "http://printer.local/",
    "http://127.0.0.1.nip.io/",
    "https://user:pw@example.com/",
    "https://example.com:8443/",
    "https://openpolsia.com/admin",
    "https://firmkit.cc/dashboard",
    "https://x.workers.dev/"
  ]) {
    assert.ok(renderUrlBlockReason(u), `refused: ${u}`);
  }
  for (const u of ["https://example.com/", "http://example.com/page?x=1", "https://site--preview-abc123def--acme.openpolsia.app/", "https://acme.firmkit.cloud/pricing"]) {
    assert.equal(renderUrlBlockReason(u), null, `allowed: ${u}`);
  }
});

await test("Browser: options become Browser Rendering's body with our limits; unknown options refused", () => {
  const pdf = renderBody("pdf", { html: "<h1>Invoice</h1>", margin: { top: "2cm" } });
  assert.ok(!("error" in pdf));
  if (!("error" in pdf)) {
    assert.equal(pdf.contentType, "application/pdf");
    assert.deepEqual(pdf.body.pdfOptions, { format: "a4", landscape: false, printBackground: true, margin: { top: "2cm" }, timeout: 20_000 });
    assert.deepEqual(pdf.body.gotoOptions, { waitUntil: "networkidle2", timeout: 20_000 });
    assert.deepEqual(pdf.body.rejectRequestPattern, REJECT_REQUESTS);
  }
  const shot = renderBody("screenshot", { url: "https://example.com", device: "phone" });
  assert.ok(!("error" in shot));
  if (!("error" in shot)) {
    assert.equal(shot.contentType, "image/png");
    assert.deepEqual(shot.body.viewport, DEVICES.phone);
    assert.deepEqual(shot.body.screenshotOptions, { type: "png", fullPage: false });
  }
  const jpeg = renderBody("screenshot", { html: "<p>x</p>", type: "jpeg", quality: 60, width: 800, height: 600 });
  assert.ok(!("error" in jpeg) && jpeg.contentType === "image/jpeg");
  for (const [kind, bad] of [
    ["pdf", { url: "https://example.com", html: "x" }],
    ["pdf", {}],
    ["pdf", { html: "x", cookies: [] }],
    ["pdf", { html: "x", setExtraHTTPHeaders: { a: "b" } }],
    ["pdf", { html: "x", margin: { top: "2cm; evil" } }],
    ["pdf", { html: "x", format: "huge" }],
    ["pdf", { url: "http://127.0.0.1/" }],
    ["pdf", { html: "x".repeat(2 * 1024 * 1024 + 1) }],
    ["screenshot", { html: "x", quality: 50 }],
    ["screenshot", { html: "x", width: 10_000 }],
    ["screenshot", { html: "x", device: "tv" }],
    ["screenshot", { html: "x", addScriptTag: [{ url: "https://evil" }] }]
  ] as const) {
    assert.ok("error" in renderBody(kind, bad), `${kind} ${JSON.stringify(bad).slice(0, 60)}`);
  }
});

await test("Browser: the page's own requests to files, localhost and private ranges (100.64/10 too) are blocked however Cloudflare reads the patterns; nothing public is", () => {
  // Three readings: "/re/" as a regex literal, the string as plain regex
  // source, and the first and last character cut off
  const literal = (p: string) => (p.startsWith("/") && p.endsWith("/") ? [new RegExp(p.slice(1, -1))] : [new RegExp(p)]);
  const plain = (p: string) => [new RegExp(p)];
  const cut = (p: string) => [new RegExp(p.slice(1, -1))];
  const blocked = ["file:///etc/passwd", "http://localhost:3000/x", "http://127.0.0.1/", "https://10.1.2.3/a.png", "http://0.0.0.0/", "http://169.254.169.254/latest", "http://192.168.1.1/", "http://172.16.0.1/", "http://172.31.255.255/", "http://100.64.0.1/", "http://100.127.255.254/", "http://[::1]/", "http://[fd00::1]/"];
  const allowed = ["https://example.com/", "https://cdn.example.com/10.0.0.1.png", "http://100.63.255.255/", "http://100.128.0.1/", "http://172.32.0.1/", "https://site--acme.openpolsia.app/", "data:image/png;base64,AAAA", "https://example.com/?u=http://10.0.0.1/"];
  for (const [name, read] of [["regex literal", literal], ["plain source", plain], ["cut", cut]] as const) {
    const res = REJECT_REQUESTS.flatMap((p) => read(p));
    for (const u of blocked) assert.ok(res.some((r) => r.test(u)), `${name}: blocks ${u}`);
    for (const u of allowed) assert.ok(!res.some((r) => r.test(u)), `${name}: lets ${u} through`);
  }
});

await test("Browser: the address sent is the one checked, parsed (u.href), never the raw text", () => {
  const b = renderBody("screenshot", { url: "HTTPS://Example.COM/a b?x=1#top" });
  assert.ok(!("error" in b));
  if (!("error" in b)) assert.equal(b.body.url, "https://example.com/a%20b?x=1#top");
  assert.ok("error" in renderBody("pdf", { url: "not a url" }));
});

// ---------- env.BROWSER: rendering, the daily cap, metering ----------

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pngRenderer = (sent: any[] = [], ms = "1234") => async (kind: string, body: any) => {
  sent.push({ kind, body });
  return new Response(PNG, { headers: { "content-type": "image/png", "x-browser-ms-used": ms } });
};

await test("Browser: a render answers the bytes and meters Browser Rendering's own milliseconds; REST API with the platform token", async () => {
  const { d1, count } = fakeD1();
  const sent: any[] = [];
  const metered: number[] = [];
  const out = await renderPage({ render: pngRenderer(sent), db: d1, meter: (ms) => metered.push(ms) }, caller, "screenshot", { url: "https://example.com" });
  assert.deepEqual([...out.bytes], [...PNG]);
  assert.equal(out.contentType, "image/png");
  assert.deepEqual(metered, [1234]);
  assert.equal(count("browser:c1"), 1);
  assert.equal(sent[0].kind, "screenshot");
  near(USAGE_PRICES.browser_ms * 3_600_000, 0.09, "$0.09 per browser hour");
  // The REST call: account, token, path
  assert.equal(restRenderer({}), null, "no secrets: not available");
  const calls: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, init });
    return new Response(PNG, { headers: { "content-type": "image/png" } });
  }) as any;
  try {
    const r = restRenderer({ CF_ACCOUNT_ID: "acc1", CF_BROWSER_TOKEN: "tok" })!;
    await r("pdf", { html: "x" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc1/browser-rendering/pdf");
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0].init.body), { html: "x" });
  assert.ok(calls[0].init.signal, "a time limit");
});

await test("Browser: errors in our words, the daily limit per company, files over 10 MB refused, nothing without the token", async () => {
  const { d1 } = fakeD1();
  const deps = (render: any) => ({ render, db: d1, meter: () => {} });
  await assert.rejects(renderPage(deps(null), caller, "pdf", { html: "x" }), /aren't available right now/);
  await assert.rejects(renderPage(deps(pngRenderer()), caller, "pdf", { url: "http://10.1.2.3/" }), /isn't rendered: IP addresses/);
  const failing = async () => Response.json({ success: false, errors: [{ message: "Navigation timeout of 20000 ms exceeded" }] }, { status: 422 });
  await assert.rejects(renderPage(deps(failing), caller, "pdf", { url: "https://example.com" }), /couldn't be rendered: Navigation timeout/);
  const busy = async () => Response.json({ success: false, errors: [{ message: "Rate limit exceeded" }] }, { status: 429 });
  await assert.rejects(renderPage(deps(busy), caller, "pdf", { url: "https://example.com" }), /busy/);
  const huge = async () => new Response(new Uint8Array(BROWSER_MAX_OUTPUT + 1), { headers: { "content-type": "application/pdf" } });
  await assert.rejects(renderPage(deps(huge), caller, "pdf", { html: "x" }), /larger than 10 MB/);
  const timeout = async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  await assert.rejects(renderPage(deps(timeout), caller, "pdf", { html: "x" }), /longer than 45 seconds/);
  // Free: 10 a day (refused calls count too: they started a browser)
  const free = { companyId: "f1", tier: "free" as const };
  for (let i = 0; i < BROWSER_DAILY.free; i++) await renderPage(deps(pngRenderer()), free, "screenshot", { html: "x" });
  await assert.rejects(renderPage(deps(pngRenderer()), free, "screenshot", { html: "x" }), /daily limit of 10 screenshots and PDFs is reached/);
  await renderPage(deps(pngRenderer()), { companyId: "f2", tier: "free" }, "screenshot", { html: "x" });
});

await test("AppBrowser (env.BROWSER): pdf and screenshot answer bytes; errors as our words; usage to the company", async () => {
  const { d1 } = fakeD1();
  const reports: any[] = [];
  const calls: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(new TextEncoder().encode("%PDF-1.7"), { headers: { "content-type": "application/pdf", "x-browser-ms-used": "900" } });
  }) as any;
  const waits: Promise<unknown>[] = [];
  try {
    const e = new (AppBrowser as any)();
    e.env = { DB: d1, CF_ACCOUNT_ID: "acc", CF_BROWSER_TOKEN: "t", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appEdgeReport: async (r: any) => reports.push(r) }) } };
    e.ctx = { props: { companyId: "c5", app: "invoices", env: "production", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
    const pdf = await e.pdf({ html: "<h1>Invoice 1</h1>" });
    assert.equal(new TextDecoder().decode(pdf), "%PDF-1.7");
    assert.match(calls[0].url, /\/browser-rendering\/pdf$/);
    await assert.rejects(e.screenshot({ url: "http://192.168.1.1/" }), (err: Error) => err.constructor === Error && /IP addresses/.test(err.message));
    await Promise.all(waits);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(reports[0].usage[0].app, "invoices");
  assert.equal(reports[0].usage[0].m.browser_ms, 900);
});

// ---------- screenshotPage (MCP) ----------

await test("screenshotPage: an app's preview or live address, or any public page; the image as MCP image content, metered for the company", async () => {
  const desc = String((screenshotPageTool({} as any, null) as any).description);
  assert.match(desc, /10 without a saved card, 200 with one, shared with the company's apps/);
  assert.deepEqual(TOOL_META.screenshotPage.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  const { d1 } = fakeD1();
  const added: any[] = [];
  const realFetch = globalThis.fetch;
  const asked: any[] = [];
  globalThis.fetch = (async (_url: string, init: any) => {
    asked.push(JSON.parse(init.body));
    return new Response(PNG, { headers: { "content-type": init && JSON.parse(init.body).screenshotOptions.type === "jpeg" ? "image/jpeg" : "image/png", "x-browser-ms-used": "700" } });
  }) as any;
  const ctx: any = {
    sql: { exec: () => [] },
    db: d1,
    env: { CF_ACCOUNT_ID: "acc", CF_BROWSER_TOKEN: "t" },
    companyId: "c1",
    companySlug: "acme",
    companyName: "Acme",
    resendApiKey: "",
    paidSubscriber: true,
    apps: {
      list: () => [
        { name: "site", previewUrl: "https://site--preview-abc123def--acme.openpolsia.app", liveUrl: "https://acme.openpolsia.app" },
        { name: "shop", previewUrl: "https://shop--preview-abc123def--acme.openpolsia.app", liveUrl: null }
      ],
      usage: { add: (app: string, m: any) => added.push({ app, m }) }
    },
    mcp: { grantId: "g", origin: "https://openpolsia.com" }
  };
  try {
    const r: any = await mcpRunTool(ctx, "screenshotPage", { app: "site", path: "/pricing?x=1", device: "phone" });
    assert.equal(r.isError, false);
    assert.equal(r.content.length, 2);
    assert.equal(r.content[0].type, "text");
    const meta = JSON.parse(r.content[0].text);
    assert.equal(meta.url, "https://site--preview-abc123def--acme.openpolsia.app/pricing?x=1");
    assert.equal(meta.device, "phone");
    assert.ok(!(MCP_IMAGE in meta), "the image isn't in the text");
    assert.deepEqual(r.content[1], { type: "image", data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" });
    assert.deepEqual(asked[0].viewport, DEVICES.phone);
    assert.deepEqual(added, [{ app: "", m: { browser_ms: 700 } }], "the company as a whole");
    const live: any = await mcpRunTool(ctx, "screenshotPage", { app: "site", env: "production", fullPage: true });
    assert.equal(JSON.parse(live.content[0].text).url, "https://acme.openpolsia.app/");
    assert.deepEqual(asked[1].screenshotOptions, { type: "jpeg", fullPage: true, quality: 70 }, "a whole page as JPEG");
    assert.equal(live.content[1].mimeType, "image/jpeg");
    const url: any = await mcpRunTool(ctx, "screenshotPage", { url: "https://example.com/" });
    assert.equal(url.isError, false);
    for (const [args, re] of [
      [{ app: "shop", env: "production" }, /isn't live yet/],
      [{ app: "nope" }, /There is no app/],
      [{}, /Give app/],
      [{ app: "site", url: "https://example.com" }, /Give app/],
      [{ url: "http://169.254.169.254/" }, /isn't rendered/],
      [{ app: "site", path: "pricing" }, /path starts with/]
    ] as const) {
      const bad: any = await mcpRunTool(ctx, "screenshotPage", args);
      assert.equal(bad.isError, true, JSON.stringify(args));
      assert.equal(bad.content.length, 1);
      assert.match(bad.content[0].text, re);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("writeFile screenshotOf: an app's live page at 1200 x 630 saved as a company file through the upload path (no card needed); only a .png; a refused upload gives the render back", async () => {
  const { d1, count } = fakeD1();
  const realFetch = globalThis.fetch;
  const asked: any[] = [];
  globalThis.fetch = (async (_url: string, init: any) => (asked.push(JSON.parse(init.body)), new Response(PNG, { headers: { "content-type": "image/png", "x-browser-ms-used": "500" } }))) as any;
  const uploads: any[] = [];
  let answer: any = { status: 200, body: { saved: ["apps/site/og.png"] } };
  const ctx: any = {
    sql: { exec: () => [] },
    db: d1,
    env: { CF_ACCOUNT_ID: "acc", CF_BROWSER_TOKEN: "t" },
    companyId: "c1",
    companySlug: "acme",
    paidSubscriber: false,
    apps: { list: () => [{ name: "site", previewUrl: "https://site--preview-abc123def--acme.openpolsia.app", liveUrl: "https://acme.openpolsia.app" }, { name: "shop", previewUrl: "https://shop--preview-abc123def--acme.openpolsia.app" }], usage: { add: () => {} } },
    mcp: { grantId: "g", origin: "https://openpolsia.com", saveFiles: async (u: any, entries: any[]) => (uploads.push({ u, entries }), answer) }
  };
  const shot = (args: object, c = ctx) => mcpRunTool(c, "writeFile", { title: "apps/site/og.png", ...args }) as Promise<any>;
  try {
    const r = await shot({ screenshotOf: "site" });
    assert.equal(r.isError, false, r.content[0].text);
    const meta = JSON.parse(r.content[0].text);
    assert.deepEqual([meta.url, meta.saved, meta.size], ["https://acme.openpolsia.app", ["apps/site/og.png"], "1200 x 630"]);
    assert.deepEqual([asked[0].url, asked[0].viewport.width, asked[0].viewport.height, asked[0].screenshotOptions], ["https://acme.openpolsia.app/", 1200, 630, { type: "png", fullPage: false }], "the link preview's size");
    assert.deepEqual(uploads[0].u, { folder: "", replace: false });
    assert.deepEqual([uploads[0].entries[0].path, Buffer.from(uploads[0].entries[0].bytes).equals(Buffer.from(PNG))], ["apps/site/og.png", true]);
    assert.equal(count("browser:c1"), 1, "one of the company's daily renders");
    // A public address, as screenshotPage's url
    assert.equal((await shot({ screenshotOf: "https://example.com/" })).isError, false);
    assert.equal(asked[1].url, "https://example.com/");
    assert.equal(count("browser:c1"), 2);
    // What the upload refuses (its own checks and limits) says why, and the render isn't counted
    answer = { status: 200, body: { saved: [], notSaved: [{ path: "apps/site/og.png", reason: "the company's uploads for today are used up" }] } };
    const refused = await shot({ screenshotOf: "site" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Not saved: the company's uploads for today are used up/);
    assert.equal(count("browser:c1"), 2, "a refused upload gives its render back");
    const n = asked.length;
    for (const [args, re] of [
      [{ title: "apps/site/og.jpg", screenshotOf: "site" }, /saves a \.png/],
      [{ title: "../og.png", screenshotOf: "site" }, /Not saved/],
      [{ screenshotOf: "site", content: "x" }, /no content, fromUrl or id/],
      [{ screenshotOf: "nope" }, /there is no app/],
      [{ screenshotOf: "shop" }, /isn't live yet/]
    ] as const) {
      const bad = await shot(args);
      assert.equal(bad.isError, true, JSON.stringify(args));
      assert.match(bad.content[0].text, re);
    }
    assert.match((await shot({ screenshotOf: "site" }, { ...ctx, mcp: { grantId: "g", origin: "https://openpolsia.com" } })).content[0].text, /connected agents/);
    assert.equal(asked.length, n, "a refused screenshotOf renders nothing");
    // screenshotPage stays a read: no question before each screenshot
    assert.equal(TOOL_META.screenshotPage.annotations.readOnlyHint, true);
    // Trials not at all
    assert.equal(trialArgsProblem("writeFile", { title: "apps/site/og.png", screenshotOf: "site" }), "Saving a screenshot (screenshotOf)");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- openpolsia.json and the sandbox ----------

await test("openpolsia.json: \"ai\" and \"browser\" are true or false; they can't share a name with a secret", () => {
  assert.deepEqual(parseAppSettings('{"ai": true, "browser": true}'), { secrets: [], crons: [], ai: true, browser: true });
  assert.deepEqual(parseAppSettings('{"ai": false}'), { secrets: [], crons: [] });
  assert.match((parseAppSettings('{"ai": "yes"}') as any).error, /"ai" in openpolsia.json is true or false/);
  assert.match((parseAppSettings('{"ai": true, "secrets": ["AI"]}') as any).error, /sets env.AI itself/);
  assert.match((parseAppSettings('{"vectorize": true}') as any).error, /only "secrets", "crons", "stripe", "email", "ai", "browser", "auth", "meet", "sitemap", "phone", "places", "domains", "source", "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects", "entry" and "open" are read/);
});

await test("withBindings: env.AI and env.BROWSER only for a sandbox whose code asks for them; a secret of that name never replaces them", () => {
  const made: string[] = [];
  const exports: any = {
    AppGateway: () => ({ gw: true }),
    AppAI: (o: any) => (made.push("ai:" + o.props.app), { ai: o.props }),
    AppBrowser: (o: any) => (made.push("browser:" + o.props.app), { browser: o.props })
  };
  const p = { companyId: "c1", app: "x", env: "preview" as const, tier: "paid" as const };
  const code = { compatibilityDate: "2025-01-01", mainModule: "m.js", modules: {}, env: { AI: "a secret" } };
  const plain = withBindings(code, sandboxBindings(exports, false, p));
  assert.equal(plain.env!.AI, "a secret", "not asked for: the env as it is");
  assert.equal(plain.env!.BROWSER, undefined);
  assert.deepEqual(made, [], "nothing made");
  const asked = withBindings({ ...code, uses: { ai: true, browser: true } }, sandboxBindings(exports, false, p));
  assert.deepEqual(asked.env!.AI, { ai: p });
  assert.deepEqual(asked.env!.BROWSER, { browser: p });
  // A script's sandbox (files: {}, the gateway only) gets neither
  const script = withBindings({ ...code, env: {}, uses: { ai: true } }, { files: {}, gateway: null });
  assert.equal(script.env!.AI, undefined);
});

await test("\"computer\": env.COMPUTER only for the platform's own app: refused at the deploy for another name or company; closed (\"owner\") it sells nothing; \"open\" is refused until the platform allows it", async () => {
  const c = fakeCompany();
  const o: any = (c.apps as any).o;
  const was = o.companyId;
  const props: any[] = [];
  c.hosts.exports.AppComputer = (o: any) => (props.push(o.props), { call: async () => ({ ok: 1 }) });
  try {
    const put = (name: string, computer: string) => {
      c.write(`apps/${name}/index.js`, "export default { fetch: async (r, env) => Response.json({ has: typeof env.COMPUTER, a: env.COMPUTER ? await env.COMPUTER.call() : null }) }");
      c.write(`apps/${name}/openpolsia.json`, JSON.stringify({ computer, open: { free: { firmkit: 5 }, price: 60 } }));
    };
    const open = async () => (await (c.apps as any).record("computer", "preview")).version.open;
    put("other", "owner");
    assert.match(String(((await c.apps.deploy({ name: "other" }, "acme")) as any).error), /only for the platform's own app/);
    put("computer", "owner");
    assert.match(String(((await c.apps.deploy({ name: "computer" }, "acme")) as any).error), /only for the platform's own app/);
    assert.equal(props.length, 0);
    o.companyId = () => COMPUTER_COMPANY;
    const d: any = await c.apps.deploy({ name: "computer" }, "acme");
    assert.ok(!d.error, d.error);
    assert.deepEqual(JSON.parse(((await c.apps.test({ name: "computer", path: "/" }, "acme")) as any).body), { has: "object", a: { ok: 1 } });
    assert.deepEqual([props[0].companyId, props[0].app, props[0].env, props[0].access], [COMPUTER_COMPANY, "computer", "preview", "owner"]);
    assert.deepEqual(await open(), { free: { firmkit: 5 }, price: 0 }, "nobody's card is charged for an app that refuses them");
    put("computer", "open");
    assert.equal(COMPUTER_MAY_OPEN, false, "only once Cloudflare said in writing that others may pay for a container's time");
    assert.match(String(((await c.apps.deploy({ name: "computer" }, "acme")) as any).error), /"open" isn't allowed yet/);
    assert.deepEqual(await open(), { free: { firmkit: 5 }, price: 0 }, "the closed version stays");
  } finally {
    o.companyId = was;
    c.cleanup();
  }
});

await test("deployApp: a worker app with \"ai\" and \"browser\" gets env.AI and env.BROWSER in its sandbox (preview too); others don't; a static app can't ask", async () => {
  const c = fakeCompany();
  const props: any[] = [];
  c.hosts.exports.AppAI = (o: any) => {
    props.push(o.props);
    return { run: async (model: string, inputs: any) => ({ response: `${model}:${inputs.prompt}` }) };
  };
  c.hosts.exports.AppBrowser = () => ({ pdf: async () => new TextEncoder().encode("%PDF") });
  try {
    c.write(
      "apps/helper/index.js",
      `export default { async fetch(request, env) {
        if (new URL(request.url).pathname === "/pdf") return new Response(await env.BROWSER.pdf({ html: "<p>x</p>" }), { headers: { "content-type": "text/plain" } });
        const out = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", { prompt: "hi" });
        return Response.json({ ai: typeof env.AI, browser: typeof env.BROWSER, out });
      } }`
    );
    c.write("apps/helper/openpolsia.json", '{"ai": true, "browser": true}');
    const d: any = await c.apps.deploy({ name: "helper" }, "acme");
    assert.ok(!d.error, d.error);
    assert.match(d.ai, /env\.AI\.run\(model, inputs\)/);
    assert.equal(d.aiModels, undefined, "no old model ids");
    assert.match(d.browser, /env\.BROWSER\.pdf/);
    const t: any = await c.apps.test({ name: "helper", path: "/" }, "acme");
    assert.equal(t.status, 200, t.body + (t.error || ""));
    assert.deepEqual(JSON.parse(t.body), { ai: "object", browser: "object", out: { response: "@cf/mistralai/mistral-small-3.1-24b-instruct:hi" } });
    assert.deepEqual(props[0], { companyId: "c1", app: "helper", env: "preview", tier: "paid" }, "props fixed by OpenPolsia");
    const pdf: any = await c.apps.test({ name: "helper", path: "/pdf" }, "acme");
    assert.equal(pdf.body, "%PDF");
    // Code that names a model Cloudflare dropped: the deploy says which runs in its place
    c.write("apps/old/index.js", `export default { fetch: async (r, env) => Response.json(await env.AI.run("@cf/meta/llama-3.2-3b-instruct", { prompt: "hi" })) }`);
    c.write("apps/old/openpolsia.json", '{"ai": true}');
    const old: any = await c.apps.deploy({ name: "old" }, "acme");
    assert.match(old.aiModels, /@cf\/meta\/llama-3\.2-3b-instruct → @cf\/mistralai\/mistral-small-3\.1-24b-instruct/);
    // Without the settings: neither
    c.write("apps/plain/index.js", `export default { async fetch(request, env) { return Response.json({ ai: typeof env.AI, browser: typeof env.BROWSER }); } }`);
    assert.ok(!(await c.apps.deploy({ name: "plain" }, "acme")).error);
    assert.deepEqual(JSON.parse(((await c.apps.test({ name: "plain", path: "/" }, "acme")) as any).body), { ai: "undefined", browser: "undefined" });
    // A static app can't ask for them
    c.write("apps/page/index.html", "<p>hi</p>");
    c.write("apps/page/openpolsia.json", '{"ai": true}');
    assert.match(String((await c.apps.deploy({ name: "page" }, "acme")).error), /asks for "ai", but only worker apps \(index\.js\) run code/);
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
