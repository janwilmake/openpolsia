// Streaming, tools and the openai, @anthropic-ai/sdk and ai-sdk libraries
// for apps' AI (app-ai-api.ts, app-ai-wire.ts, app-ai-responses.ts): the
// libraries unchanged against handleAppAiApi, the providers played by
// recorded streams; metering when a visitor leaves, a stream breaks or
// nobody reads; held at the most a call can cost, billed what it used
// (Workers AI's neurons, the gateway's token counts at the catalog's price,
// checked against its log); the company's budget holds (CompanyApps.aiHold).
// Run: node scripts/check.mjs app-ai-api
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { generateText, streamText, tool, stepCountIs } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { NEURON_USD, aiDeps, runAppAi, type AiDeps } from "../src/capabilities/hosting/app-ai";
import { APP_AI_KEY, aiKeyEnv, handleAppAiApi, gptTools, isAppAiRequest, resolveModel, tokenNeurons } from "../src/capabilities/hosting/app-ai-api";
import { parseGateway, parseWorkersAi } from "../src/capabilities/hosting/app-ai-catalog-read";
import { UsageMeter, checkChat, checkMessages, pumpStream, type WireLimits } from "../src/capabilities/hosting/app-ai-wire";
import { AI_HOLD_MS, USAGE_PRICES, companySink, usageBuffer } from "../src/platform/usage";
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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}
const near = (a: number, b: number, what = "") => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);

const CF = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const HAIKU = "anthropic/claude-haiku-5.5";
const LUNA = "openai/gpt-6-luna";
const P = { companyId: "c1", app: "chat", env: "production" as const, tier: "paid" as const };
/** Cloudflare's catalog, a part of it as recorded 16 Dec 2026 */
const FIXTURE = JSON.parse(readFileSync("scripts/fixtures/ai-catalog.json", "utf8"));
const CATALOG = new Map([...parseWorkersAi(FIXTURE.workersAi), ...parseGateway(FIXTURE.gateway)].map((m) => [m.id, m]));
/** A GPT that takes tools on the Responses API only (Luna's prices: the fixture is older) */
const SOL = "openai/gpt-6.2-sol";
CATALOG.set(SOL, { ...CATALOG.get(LUNA)!, id: SOL });
/** A text call's tokens as billed (the gateway's with its 5% fee), in neurons */
const use = (o: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite" | "cacheWriteLong", number>>) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, ...o });
const billed = (model: string, o: Parameters<typeof use>[0]) => tokenNeurons(CATALOG.get(model)!, use(o))!;
/** The gateway's limits (app-ai-api.ts GATEWAY_LIMITS), for a prompt's estimate */
const GW: WireLimits = { provider: "openai", images: true, maxChars: 400_000, defaultTokens: 4096, minTokens: 1024, maxTokens: 16_384 };

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))");
  const d1 = { prepare: (q: string) => ({ bind: (...a: any[]) => ({ first: async () => (db.prepare(q).get(...a) as any) ?? null, run: async () => db.prepare(q).run(...a) }) }) } as unknown as D1Database;
  return { d1, count: () => Number((db.prepare("SELECT SUM(n) AS n FROM daily_cap").get() as any).n ?? 0) };
}

const enc = new TextEncoder();
/** Server-sent events as bytes, cut at odd places; `then`: never ends, or errors. */
function sse(text: string, then: "end" | "hang" | "error" = "end", onCancel?: () => void): ReadableStream<Uint8Array> {
  const bytes = enc.encode(text);
  let at = 0;
  return new ReadableStream({
    async pull(c) {
      if (at < bytes.length) {
        const n = Math.min(37, bytes.length - at);
        c.enqueue(bytes.slice(at, (at += n)));
        return;
      }
      if (then === "end") c.close();
      else if (then === "error") c.error(new Error("socket closed"));
      else await new Promise(() => {});
    },
    cancel: () => onCancel?.()
  });
}
const data = (...o: unknown[]) => o.map((x) => `data: ${typeof x === "string" ? x : JSON.stringify(x)}\n\n`).join("");
const events = (...o: any[]) => o.map((x) => `event: ${x.type}\ndata: ${JSON.stringify(x)}\n\n`).join("");

/** As Workers AI streams (recorded, 10 Dec 2026): usage in every chunk, the
 *  prompt in the first, what each added after; a legacy event at the end. */
const cfChunk = (delta: any, finish: string | null, usage: any) => ({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1797021856, model: "mistral-v2", choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage });
const u = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const CF_TEXT = data(
  cfChunk({ role: "assistant", content: "" }, null, u(40, 0)),
  cfChunk({ content: "Good " }, null, u(0, 2)),
  cfChunk({ content: "morning" }, null, u(0, 3)),
  cfChunk({ content: "" }, "stop", u(0, 1)),
  { response: "", usage: { ...u(40, 6), neurons: 1.25 } },
  "[DONE]"
);
const CF_TOOL = (name: string, args: string) =>
  data(
    cfChunk({ role: "assistant", content: "" }, null, u(60, 0)),
    cfChunk({ tool_calls: [{ index: 0, id: "call_" + name, type: "function", function: { name, arguments: "" } }] }, null, u(0, 3)),
    cfChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] }, null, u(0, 2)),
    cfChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] }, null, u(0, 2)),
    cfChunk({}, "tool_calls", u(0, 1)),
    { response: "", usage: { ...u(60, 8), neurons: 2 } },
    "[DONE]"
  );
/** Claude's documented events */
const CLAUDE = (blocks: any[], stop: string) =>
  events(
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 1 } } },
    { type: "ping" },
    ...blocks.flatMap((b, index) => [
      { type: "content_block_start", index, content_block: b.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: b.id, name: b.name, input: {} } },
      ...(b.type === "text" ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } }] : JSON.stringify(b.input) === "{}" ? [] : [{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }]),
      { type: "content_block_stop", index }
    ]),
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30 } },
    { type: "message_stop" }
  );

/** A platform with a company budget that remembers, the gateway played by `frontier`, Workers AI by `cf`. */
function platform(o: { frontier?: (url: string, body: any, init: RequestInit) => Response | Promise<Response>; cf?: (body: any, model: string) => unknown; budget?: string | null; gatewayUsd?: number } = {}) {
  o = { gatewayUsd: 0.0001, ...o };
  const { d1, count } = fakeD1();
  const held = new Map<string, number>();
  const holds: number[] = [];
  const settled: number[] = [];
  const sent: { url: string; body: any }[] = [];
  const waits: Promise<unknown>[] = [];
  const deps: AiDeps = {
    ai: { run: async (model: string, body: any) => (sent.push({ url: "binding", body }), o.cf!(body, model)) } as any,
    db: d1,
    catalog: async () => CATALOG,
    meter: () => assert.fail("a text model is metered by its hold"),
    budget: {
      hold: async (id, n) => (o.budget ? o.budget : (held.set(id, n), holds.push(n), null)),
      settle: async (id, n) => {
        if (held.delete(id)) settled.push(n);
      }
    },
    gateway: { gatewayId: "gw", accountId: "acc", token: "gateway-token" },
    region: async () => null,
    fetch: (async (url: string, init: RequestInit) => {
      if (String(url).includes("/logs/")) return Response.json({ result: { cost: o.gatewayUsd } });
      const body = JSON.parse(String(init.body));
      sent.push({ url: String(url), body });
      return o.frontier!(String(url), body, init);
    }) as any,
    waitUntil: (p) => void waits.push(p),
    wait: async () => {}
  };
  const api = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    assert.ok(isAppAiRequest(req), `the gateway answers ${req.url}`);
    return handleAppAiApi(req, {} as any, P, (p) => void waits.push(p), deps);
  }) as typeof fetch;
  return { deps, held, holds, settled, sent, count, api, done: async () => {
      // (work after the answer may add work of its own)
      for (let n = -1; n !== waits.length; ) {
        n = waits.length;
        await Promise.all(waits);
      }
    } };
}
const stream = (text: string, headers: Record<string, string> = {}) => new Response(sse(text), { headers: { "content-type": "text/event-stream", "cf-aig-log-id": "log1", ...headers } });
const env = aiKeyEnv([]) as { OPENAI_API_KEY: string; ANTHROPIC_API_KEY: string };

const TOOLS = {
  weather: { description: "The weather in a city", schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } },
  time: { description: "The time now", schema: { type: "object", properties: {} } }
};
const openAiTools = Object.entries(TOOLS).map(([name, t]) => ({ type: "function" as const, function: { name, description: t.description, parameters: t.schema } }));

// ---------- the libraries, unchanged ----------

await test("openai: a streamed chat on Workers AI; the usage only when asked for; billed the neurons of its last count", async () => {
  const p = platform({ cf: () => sse(CF_TEXT) });
  const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api, maxRetries: 0 });
  const chunks = [];
  for await (const c of await client.chat.completions.create({ model: CF, messages: [{ role: "user", content: "Hi" }], stream: true })) chunks.push(c);
  assert.equal(chunks.map((c) => c.choices[0]?.delta.content ?? "").join(""), "Good morning");
  assert.ok(chunks.every((c) => c.usage === undefined && c.model === CF && c.choices.length === 1));
  const asked = await client.chat.completions.create({ model: CF, messages: [{ role: "user", content: "Hi" }], stream: true, stream_options: { include_usage: true } });
  let usage: any;
  for await (const c of asked) if (c.usage) usage = c.usage;
  assert.deepEqual([usage.prompt_tokens, usage.completion_tokens], [40, 6]);
  await p.done();
  assert.equal(p.held.size, 0);
  assert.equal(p.settled.length, 2);
  for (const n of p.settled) near(n, 1.25, "Workers AI's neurons");
  assert.equal(p.count(), 2 * Math.ceil(p.settled[0]), "the day's count holds what was used");
});

await test("openai: an agent loop with two tools on Claude (chat completions translated to Messages and back)", async () => {
  let turn = 0;
  const p = platform({
    frontier: (url, body) => {
      assert.match(url, /\/accounts\/acc\/ai\/v1\/messages$/);
      turn++;
      if (turn === 1) return stream(CLAUDE([{ type: "text", text: "Let me look." }, { type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Breda" } }, { type: "tool_use", id: "toolu_2", name: "time", input: {} }], "tool_use"));
      assert.equal(body.system, "Be brief.");
      assert.deepEqual(body.messages.map((m: any) => m.role), ["user", "assistant", "user"]);
      assert.deepEqual(body.messages[1].content.map((b: any) => b.type), ["text", "tool_use", "tool_use"]);
      assert.deepEqual(body.messages[2].content, [
        { type: "tool_result", tool_use_id: "toolu_1", content: "rain in Breda" },
        { type: "tool_result", tool_use_id: "toolu_2", content: "12:00" }
      ]);
      return stream(CLAUDE([{ type: "text", text: "Rain, at noon." }], "end_turn"));
    }
  });
  const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api, maxRetries: 0 });
  const run: Record<string, (a: any) => string> = { weather: (a) => `rain in ${a.city}`, time: () => "12:00" };
  const messages: any[] = [{ role: "system", content: "Be brief." }, { role: "user", content: "Weather in Breda, and the time?" }];
  let text = "";
  for (let i = 0; i < 5; i++) {
    const answer = await client.chat.completions.stream({ model: "claude-haiku-5-5", messages, tools: openAiTools, stream_options: { include_usage: true } }).finalChatCompletion();
    // (the library takes the usage only from a chunk with an id)
    assert.deepEqual([answer.usage?.prompt_tokens, answer.usage?.completion_tokens], [1250, 30]);
    const m = answer.choices[0].message;
    messages.push(m);
    if (!m.tool_calls?.length) {
      text = m.content!;
      break;
    }
    assert.equal(answer.choices[0].finish_reason, "tool_calls");
    for (const c of m.tool_calls as any[]) messages.push({ role: "tool", tool_call_id: c.id, content: run[c.function.name](JSON.parse(c.function.arguments)) });
  }
  assert.equal(text, "Rain, at noon.");
  await p.done();
  // Billed Claude's own counts at the catalog's prices (cache reads and writes at theirs), plus the fee
  assert.equal(p.settled.length, 2);
  for (const n of p.settled) near(n, billed(HAIKU, { input: 50, cacheRead: 1000, cacheWrite: 200, output: 30 }), "Claude's tokens");
});

await test("@anthropic-ai/sdk: messages.stream and a tool loop, Claude's events passed as they are", async () => {
  let turn = 0;
  const p = platform({ frontier: () => stream(++turn === 1 ? CLAUDE([{ type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Breda" } }], "tool_use") : CLAUDE([{ type: "text", text: "Rain." }], "end_turn")) });
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, fetch: p.api, maxRetries: 0 });
  const tools = [{ name: "weather", description: "x", input_schema: TOOLS.weather.schema as any }];
  const messages: any[] = [{ role: "user", content: "Weather?" }];
  const first = await client.messages.stream({ model: "claude-haiku-5-5", max_tokens: 64_000, messages, tools }).finalMessage();
  const call: any = first.content.find((b) => b.type === "tool_use");
  assert.deepEqual(call.input, { city: "Breda" });
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "rain" }] });
  const last = await client.messages.stream({ model: "claude-haiku-5-5", max_tokens: 64_000, messages, tools }).finalMessage();
  assert.equal((last.content[0] as any).text, "Rain.");
  assert.equal(p.sent[0].body.model, HAIKU);
  assert.equal(p.sent[0].body.max_tokens, 16_384, "a library's own maximum is lowered to ours");
  await p.done();
  assert.equal(p.settled.length, 2);
});

const aiTools = {
  weather: tool({ description: "x", inputSchema: z.object({ city: z.string() }), execute: async ({ city }) => `rain in ${city}` }),
  time: tool({ description: "x", inputSchema: z.object({}), execute: async () => "12:00" })
};

await test("ai-sdk as its docs say: openai(\"gpt-...\") (the Responses API), openai.chat(any model), anthropic(\"claude-...\"): streamed text and two tools, the whole conversation sent back", async () => {
  const ways: [string, (o: any, a: any) => any][] = [["gpt-6-luna", (o) => o("gpt-6-luna")], ["gpt-6-luna", (o) => o.chat("gpt-6-luna")], [CF, (o) => o.chat(CF)], [HAIKU, (o) => o.chat(HAIKU)], [HAIKU, (_, a) => a("claude-haiku-5-5")]];
  for (const [model, how] of ways) {
    let turn = 0;
    const next = () => (++turn === 1 ? CF_TOOL("weather", '{"city":"Breda"}') : turn === 2 ? CF_TOOL("time", "{}") : CF_TEXT);
    const claude = () => (++turn === 1 ? CLAUDE([{ type: "text", text: "Hm." }, { type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Breda" } }], "tool_use") : turn === 2 ? CLAUDE([{ type: "tool_use", id: "toolu_2", name: "time", input: {} }], "tool_use") : CLAUDE([{ type: "text", text: "Good morning" }], "end_turn"));
    const p = platform({ cf: () => sse(next()), frontier: () => stream(model === HAIKU ? claude() : next()) });
    const openai = createOpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api });
    const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY, fetch: p.api });
    if (model !== "gpt-6-luna") await assert.rejects(generateText({ model: openai(model), prompt: "x", maxRetries: 0 }), /use openai\.chat\("/);
    const r = streamText({ model: how(openai, anthropic), system: "Be brief.", prompt: "Weather in Breda, and the time?", tools: aiTools, stopWhen: stepCountIs(5), maxRetries: 0, onError: () => {} });
    let text = "";
    for await (const t of r.textStream) text += t;
    const steps = await r.steps;
    assert.equal(steps.length, 3, `${model}: ${text}`);
    assert.equal(steps[2].text, "Good morning");
    assert.deepEqual(steps[0].toolResults.map((x: any) => x.output), ["rain in Breda"]);
    assert.ok((await r.totalUsage).outputTokens! > 0);
    // The whole conversation went back each time
    assert.equal(p.sent.length, 3);
    if (model !== HAIKU) assert.deepEqual(p.sent[2].body.messages.slice(1).map((m: any) => m.role), ["user", "assistant", "tool", "assistant", "tool"]);
    else assert.equal(p.sent[2].body.messages[1].content[0].text, "Hm.");
    await p.done();
    assert.equal(p.settled.length, 3);
    assert.equal(p.held.size, 0);
  }
});

/** The Responses API's documented events: it thinks, then these items */
const RESPONSES = (items: any[], o: { status?: string; why?: string } = {}) => {
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 120 };
  const whole = { id: "resp_1", object: "response", created_at: 1797021856, status: o.status ?? "completed", incomplete_details: o.why ? { reason: o.why } : null, error: null, output: [{ type: "reasoning", id: "rs_1", summary: [] }, ...items], usage };
  const text = events(
    { type: "response.created", response: { ...whole, status: "in_progress", output: [], usage: null } },
    { type: "response.output_item.added", output_index: 0, item: whole.output[0] },
    { type: "response.output_item.done", output_index: 0, item: whole.output[0] },
    ...items.flatMap((item, i) => {
      const at = { output_index: i + 1 };
      if (item.type === "message") return [{ type: "response.output_item.added", ...at, item: { ...item, content: [] } }, ...item.content[0].text.match(/.{1,5}/g).map((delta: string) => ({ type: "response.output_text.delta", ...at, content_index: 0, delta })), { type: "response.output_item.done", ...at, item }];
      // (no pieces for "{}": only the whole item says it)
      const pieces = item.arguments === "{}" ? [] : item.arguments.match(/.{1,5}/g);
      return [{ type: "response.output_item.added", ...at, item: { ...item, arguments: "" } }, ...pieces.map((delta: string) => ({ type: "response.function_call_arguments.delta", ...at, delta })), { type: "response.output_item.done", ...at, item }];
    }),
    { type: `response.${whole.status}`, response: whole }
  );
  return { whole, text };
};
const fc = (id: string, name: string, args: string) => ({ type: "function_call", id: "fc_" + id, call_id: "call_" + id, name, arguments: args });
const said = (text: string) => ({ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });

await test("tools on a GPT that takes them only on the Responses API (GPT-6.2 Sol): there and back, for openai, ai-sdk and env.AI, streamed or whole; billed its own counts; without tools chat completions as before", async () => {
  const turns = [[fc("1", "weather", '{"city":"Breda"}'), fc("2", "time", "{}")], [said("Rain, at noon.")]];
  const make = () => {
    let turn = 0;
    return platform({
      frontier: (url, body) => {
        assert.match(url, /\/accounts\/acc\/ai\/v1\/responses$/);
        const r = RESPONSES(turns[turn++]);
        return body.stream ? stream(r.text) : Response.json(r.whole, { headers: { "cf-aig-log-id": "log1" } });
      }
    });
  };
  const back = [
    { type: "function_call", call_id: "call_1", name: "weather", arguments: '{"city":"Breda"}' },
    { type: "function_call", call_id: "call_2", name: "time", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: "rain in Breda" },
    { type: "function_call_output", call_id: "call_2", output: "12:00" }
  ];
  const check = async (p: ReturnType<typeof platform>, way: string) => {
    await p.done();
    assert.equal(p.sent.length, 2, way);
    const [a, b] = p.sent.map((s) => s.body);
    for (const body of [a, b]) {
      assert.equal(body.model, SOL);
      assert.equal(body.store, false, "OpenAI keeps nothing");
      assert.ok(body.max_output_tokens >= 1024);
      for (const k of ["messages", "reasoning", "reasoning_effort", "max_completion_tokens", "stream_options"]) assert.ok(!(k in body), `${way}: ${k}`);
      assert.deepEqual(body.tools.map((t: any) => [t.type, t.name, t.strict]), [["function", "weather", false], ["function", "time", false]]);
    }
    assert.deepEqual(b.input.filter((i: any) => i.type), back, way);
    assert.equal(p.held.size, 0);
    assert.equal(p.settled.length, 2);
    for (const n of p.settled) near(n, billed(SOL, { input: 30, cacheRead: 60, cacheWrite: 10, output: 20 }), `${way}: its own counts, the thinking in them`);
  };
  const messages = [{ role: "system" as const, content: "Be brief." }, { role: "user" as const, content: "Weather in Breda, and the time?" }];
  const results = [{ role: "tool" as const, tool_call_id: "call_1", content: "rain in Breda" }, { role: "tool" as const, tool_call_id: "call_2", content: "12:00" }];
  for (const streamed of [true, false]) {
    const p = make();
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api, maxRetries: 0 });
    const ask = async (m: any[]) => (streamed ? client.chat.completions.stream({ model: "gpt-6.2-sol", messages: m, tools: openAiTools, stream_options: { include_usage: true } }).finalChatCompletion() : client.chat.completions.create({ model: "gpt-6.2-sol", messages: m, tools: openAiTools }));
    const first = await ask(messages);
    assert.equal(first.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(first.choices[0].message.tool_calls!.map((c: any) => [c.id, c.function.name, c.function.arguments]), [["call_1", "weather", '{"city":"Breda"}'], ["call_2", "time", "{}"]]);
    assert.deepEqual([first.usage?.prompt_tokens, first.usage?.completion_tokens], [100, 20]);
    const last = await ask([...messages, first.choices[0].message, ...results]);
    assert.deepEqual([last.choices[0].message.content, last.choices[0].finish_reason], ["Rain, at noon.", "stop"]);
    await check(p, `openai, streamed ${streamed}`);
    assert.deepEqual(p.sent[0].body.input, messages);
  }
  for (const how of [(o: any) => o("gpt-6.2-sol"), (o: any) => o.chat("gpt-6.2-sol")]) {
    const p = make();
    const r = streamText({ model: how(createOpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api })), prompt: "Weather in Breda, and the time?", tools: aiTools, stopWhen: stepCountIs(5), maxRetries: 0, onError: () => {} });
    assert.equal(await r.text, "Rain, at noon.");
    await p.done();
    assert.equal(p.settled.length, 2);
  }
  const p = make();
  const first: any = await runAppAi(p.deps, P, SOL, { messages, tools: openAiTools });
  assert.deepEqual(first.tool_calls.map((c: any) => [c.id, c.name, c.arguments]), [["call_1", "weather", { city: "Breda" }], ["call_2", "time", {}]]);
  const last: any = await runAppAi(p.deps, P, SOL, { messages: [...messages, first.choices[0].message, ...results], tools: openAiTools });
  assert.equal(last.response, "Rain, at noon.");
  await check(p, "env.AI");
  // No tools: as every GPT
  const q = platform({ frontier: (url) => (assert.match(url, /chat\/completions$/), Response.json({ choices: [{ message: { content: "Hi" }, finish_reason: "stop" }], usage: u(5, 2) })) });
  assert.equal(((await runAppAi(q.deps, P, SOL, { prompt: "Hi" })) as any).response, "Hi");
  await q.done();
});

await test("the Responses API's other ends: too long, failed, broken off, and a whole answer that failed: said, and billed", async () => {
  const run = async (answer: () => Response, streamed: boolean) => {
    const p = platform({ frontier: answer });
    const r = await p.api("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${APP_AI_KEY}` }, body: JSON.stringify({ model: "gpt-6.2-sol", messages: [{ role: "user", content: "x" }], tools: openAiTools, stream: streamed }) });
    const text = await r.text();
    await p.done();
    assert.equal(p.held.size, 0);
    return { text, settled: p.settled, status: r.status };
  };
  const full = billed(SOL, { input: 30, cacheRead: 60, cacheWrite: 10, output: 20 });
  const long = RESPONSES([said("Half an")], { status: "incomplete", why: "max_output_tokens" });
  let r = await run(() => stream(long.text), true);
  assert.match(r.text, /"finish_reason":"length"[\s\S]*\[DONE\]/);
  near(r.settled[0], full);
  r = await run(() => Response.json(long.whole), false);
  assert.equal(JSON.parse(r.text).choices[0].finish_reason, "length");
  near(r.settled[0], full);
  const begun = long.text.slice(0, long.text.indexOf("event: response.incomplete"));
  for (const end of ["", events({ type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "server_error", message: "secret detail" }, usage: null } }), events({ type: "error", code: "server_error", message: "secret detail" })]) {
    r = await run(() => stream(begun + end), true);
    assert.match(r.text, /broke off/);
    assert.doesNotMatch(r.text, /secret detail|\[DONE\]/);
    assert.ok(r.settled[0] > 0, "what was written is billed");
  }
  r = await run(() => Response.json({ id: "resp_1", object: "response", status: "failed", output: [], error: { code: "server_error", message: "secret detail" }, usage: null }), false);
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.text, /secret detail/);
  r = await run(() => Response.json({ ...long.whole, status: "failed" }), false);
  assert.equal(r.status, 502);
  near(r.settled[0], full, "failed after it counted");
});

await test("ai-sdk: openai.chat(model), anthropic(model) and generateText with a whole answer", async () => {
  const whole = { id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "Hello", refusal: null, tool_calls: [] }, finish_reason: "stop" }], usage: { ...u(10, 5), prompt_tokens_details: { cached_tokens: 4 }, neurons: 0.5 } };
  const p = platform({ cf: () => whole, frontier: (url) => (url.endsWith("/messages") ? stream(CLAUDE([{ type: "text", text: "Hello" }], "end_turn")) : Response.json(whole, { headers: { "cf-aig-log-id": "log2" } })) });
  const openai = createOpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api });
  const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY, fetch: p.api });
  assert.equal((await generateText({ model: openai.chat(CF), prompt: "x" })).text, "Hello");
  const g = await generateText({ model: openai("gpt-6-luna"), prompt: "x" });
  assert.equal(g.text, "Hello");
  assert.equal(g.usage.inputTokens, 10);
  let text = "";
  for await (const t of streamText({ model: anthropic("claude-haiku-5-5"), prompt: "x" }).textStream) text += t;
  assert.equal(text, "Hello");
  await p.done();
  const want = [0.5, billed(LUNA, { input: 6, cacheRead: 4, output: 5 }), billed(HAIKU, { input: 50, cacheRead: 1000, cacheWrite: 200, output: 30 })];
  assert.deepEqual(p.settled.map((n) => +n.toFixed(6)).sort(), want.map((n) => +n.toFixed(6)).sort(), "Workers AI's neurons, each gateway call's tokens");
});

await test("env.AI.run: stream gives Workers AI's own events as bytes; a frontier model's tools and images answer in the same shape", async () => {
  const p = platform({ cf: (b) => (assert.equal(b.stream, true), sse(CF_TEXT)), frontier: (url, b) => (b.stream ? stream(CLAUDE([{ type: "text", text: "Hi" }], "end_turn")) : Response.json({ id: "m", type: "message", content: [{ type: "text", text: "A cat." }, { type: "tool_use", id: "t1", name: "weather", input: { city: "Breda" } }], stop_reason: "tool_use", usage: { input_tokens: 9, output_tokens: 4 } }, { headers: { "cf-aig-log-id": "log3" } })) });
  const s: any = await runAppAi(p.deps, P, CF, { messages: [{ role: "user", content: "x" }], stream: true });
  assert.equal(await new Response(s).text(), CF_TEXT, "as it came");
  const f: any = await runAppAi(p.deps, P, HAIKU, { prompt: "x", stream: true });
  assert.match(await new Response(f).text(), /"delta":\{"content":"Hi"\}[\s\S]*"usage":\{[\s\S]*data: \[DONE\]/);
  const image = { type: "image_url", image_url: { url: "data:image/jpg;base64,AAAA" } };
  const w: any = await runAppAi(p.deps, P, HAIKU, { messages: [{ role: "user", content: [{ type: "text", text: "What?" }, image] }], tools: openAiTools });
  assert.equal(w.response, "A cat.");
  assert.deepEqual(w.tool_calls, [{ id: "t1", name: "weather", arguments: { city: "Breda" } }]);
  assert.deepEqual(w.usage.total_tokens, 13);
  assert.equal(p.sent[2].body.messages[0].content[1].source.media_type, "image/jpeg");
  await assert.rejects(async () => runAppAi(p.deps, P, HAIKU, { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x.com/a.png" } }] }] }), /data URL/);
  await p.done();
  assert.equal(p.settled.length, 3);
});

// ---------- metering when things go wrong ----------

const limits = { drainMs: 30, idleMs: 60, totalMs: 2000 };
const pump = (upstream: ReadableStream<Uint8Array>, o: Partial<Parameters<typeof pumpStream>[0]> = {}) => {
  const out: any[] = [];
  let aborted = 0;
  const r = pumpStream({ upstream, provider: "workers-ai", model: CF, shape: "chat", wantsUsage: false, promptEstimate: 500, abort: () => void aborted++, settle: async (x) => void out.push(x), limits, ...o });
  return { ...r, out, aborted: () => aborted };
};

await test("a visitor who leaves halfway, and an app that never reads: the answer is read to its end and counted", async () => {
  const left = pump(sse(CF_TEXT));
  const reader = left.stream.getReader();
  await reader.read();
  await reader.cancel();
  await left.done;
  assert.deepEqual([left.out[0].use.input, left.out[0].use.output, left.out[0].exact, left.out[0].cut], [40, 6, true, false]);
  const never = pump(sse(CF_TEXT));
  await never.done;
  assert.equal(never.out[0].use.output, 6);
  assert.equal(never.out.length, 1, "once");
});

await test("a model still writing long after the visitor left is stopped, and what it wrote is counted", async () => {
  let cancelled = false;
  const p = pump(sse(CF_TEXT.slice(0, CF_TEXT.indexOf("morning") + 60 + 120), "hang", () => (cancelled = true)));
  const r = p.stream.getReader();
  await r.read();
  await r.cancel();
  const t = Date.now();
  await p.done;
  assert.ok(Date.now() - t < 1000);
  assert.ok(cancelled && p.aborted() === 1 && p.out[0].cut);
  assert.equal(p.out[0].use.input, 40);
  assert.ok(p.out[0].use.output >= 2);
});

await test("a stream that breaks or goes silent: the app gets an error in its format, and what came is counted", async () => {
  for (const [how, shape, want] of [["error", "chat", /"code":"stream_broken"/], ["hang", "chat", /"code":"stream_broken"/], ["end", "responses", /event: response\.failed/]] as const) {
    const cut = pump(sse(CF_TEXT.slice(0, how === "end" ? 10 : CF_TEXT.indexOf("morning")), how), { shape });
    const text = await new Response(cut.stream).text();
    assert.match(text, want);
    assert.ok(!text.includes("[DONE]"));
    await cut.done;
    assert.equal(cut.out.length, 1);
  }
  const claude = pump(sse(CLAUDE([{ type: "text", text: "Hello there" }], "end_turn").split("event: content_block_stop")[0], "error"), { provider: "anthropic", shape: "messages", model: HAIKU });
  assert.match(await new Response(claude.stream).text(), /event: error\ndata: \{"type":"error"/);
  await claude.done;
  assert.deepEqual([claude.out[0].use.input, claude.out[0].use.cacheRead, claude.out[0].exact], [50, 1000, false]);
  assert.ok(claude.out[0].use.output >= 4, "the text that came, estimated");
});

/** Our logs while `f` runs */
async function logged(f: () => Promise<unknown>): Promise<string> {
  const keep = { warn: console.warn, error: console.error, log: console.log };
  const lines: string[] = [];
  console.warn = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await f();
  } finally {
    Object.assign(console, keep);
  }
  return lines.join("\n");
}

await test("a stream cut off without its count: billed the tokens counted so far, at least its prompt (never the hold); the gateway's log only checks it", async () => {
  const p = platform({ gatewayUsd: 0.002, frontier: () => new Response(sse(data({ id: "1", choices: [{ index: 0, delta: { content: "Hel" } }] }), "error"), { headers: { "cf-aig-log-id": "l" } }) });
  const body = { model: LUNA, stream: true, messages: [{ role: "user", content: "x" }] };
  const logs = await logged(async () => {
    const res = await p.api("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${APP_AI_KEY}` }, body: JSON.stringify(body) });
    await res.text();
    await p.done();
  });
  const inTokens = (checkChat(body, GW) as any).inTokens;
  near(p.settled[0], billed(LUNA, { input: inTokens, output: 1 }), "the prompt and the 3 characters heard");
  assert.ok(p.settled[0] < p.holds[0]);
  assert.match(logs, /"ai_gateway_mismatch":\d+,"ours":\d+,"gateway":191/, "the log's $0.002 differs: said, not billed");
});

await test("a whole answer that can't be read: billed its prompt at least, not given back", async () => {
  for (const gatewayUsd of [0.002, undefined]) {
    const p = platform({ gatewayUsd, frontier: () => new Response("not json", { headers: { "cf-aig-log-id": "l" } }) });
    const body = { model: LUNA, max_tokens: 10_000, messages: [{ role: "user", content: "x" }] };
    await logged(async () => {
      const res = await p.api("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${APP_AI_KEY}` }, body: JSON.stringify(body) });
      assert.equal(res.status, 502);
      await p.done();
    });
    assert.equal(p.held.size, 0);
    near(p.settled[0], billed(LUNA, { input: (checkChat(body, GW) as any).inTokens }), "the prompt's tokens");
  }
});

await test("the hold: the whole prompt and max_tokens at the catalog's dearest price (Claude's long context), with the fee; a library's max_tokens is capped first", async () => {
  const p = platform({ frontier: () => stream(CLAUDE([{ type: "text", text: "Hi" }], "end_turn")) });
  const body = { model: "claude-haiku-5-5", max_tokens: 64_000, messages: [{ role: "user", content: "Hello" }] };
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, fetch: p.api, maxRetries: 0 });
  await client.messages.stream(body).finalMessage();
  await p.done();
  // 16,384 tokens out at the long context's $2.50 a million, and a few dozen in at its $0.50
  const out = ((16_384 * 2.5) / 1e6) * 1.05 / NEURON_USD;
  assert.ok(p.holds[0] > out && p.holds[0] < out + ((100 * 0.5) / 1e6) * 1.05 / NEURON_USD, String(p.holds[0]));
  assert.equal(p.sent[0].body.max_tokens, 16_384, "capped");
  // Without a saved card: no gateway model at all (review of #704), refused before it runs
  const free = platform({ frontier: () => assert.fail("must not run") });
  const req = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": APP_AI_KEY }, body: JSON.stringify({ ...body, model: "claude-sonnet-5-5" }) });
  const res = await handleAppAiApi(req, {} as any, { ...P, tier: "free" }, () => {}, free.deps);
  assert.equal(res.status, 402);
  assert.match(((await res.json()) as any).error.message, /runs through AI Gateway .*needs a saved card .*use a Workers AI model \(its id starts with @cf\/\)/);
});

await test("Workers AI through the libraries: the neurons in the raw answer's header; none: its tokens at the catalog's price, never the hold", async () => {
  const whole = (usage: object) => ({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }], usage });
  const header = platform({ cf: () => new Response(JSON.stringify(whole(u(10, 5))), { headers: { "content-type": "application/json", "cf-ai-neurons": "7.50" } }) });
  const tokens = platform({ cf: () => whole(u(1000, 100)) });
  for (const p of [header, tokens]) {
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, fetch: p.api, maxRetries: 0 });
    assert.equal((await client.chat.completions.create({ model: CF, messages: [{ role: "user", content: "Hi" }] })).choices[0].message.content, "Hi");
    await p.done();
  }
  assert.deepEqual(header.sent.length, 1);
  near(header.settled[0], 7.5, "the header's");
  near(tokens.settled[0], ((1000 * 0.351 + 100 * 0.555) / 1e6) / NEURON_USD, "tokens x the catalog's price");
});

await test("each provider's counts: OpenAI's cached tokens are in the prompt, Claude's aren't, Gemini's thinking is output", () => {
  const read = (provider: any, ...o: unknown[]) => {
    const m = new UsageMeter(provider);
    o.forEach((x) => m.add(x));
    return { ...m.use(1), exact: m.exact };
  };
  assert.deepEqual(read("openai", { choices: [{ delta: { content: "x" } }], usage: null }, { choices: [], usage: { ...u(100, 20), prompt_tokens_details: { cached_tokens: 60 } } }), { input: 40, output: 20, cacheRead: 60, cacheWrite: 0, cacheWriteLong: 0, exact: true });
  assert.equal(read("google", { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 115 } }).output, 105);
  assert.deepEqual(read("anthropic", { type: "message", usage: { input_tokens: 5, output_tokens: 7, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 20 } } }), { input: 5, output: 7, cacheRead: 0, cacheWrite: 10, cacheWriteLong: 20, exact: true });
  const cf = new UsageMeter("workers-ai");
  cf.add({ usage: { ...u(40, 0), neurons: 0.2 } });
  cf.add({ usage: { ...u(40, 6), neurons: 1.25 } });
  assert.equal(cf.neurons, 1.25, "Workers AI's neurons: its last count");
});

// ---------- limits, keys, errors ----------

await test("only what can be metered and runs in the app: no provider tools, links to images, several answers or unknown fields", () => {
  const l: WireLimits = { provider: "openai", images: true, maxChars: 1000, defaultTokens: 4096, minTokens: 1024, maxTokens: 16_384 };
  const messages = [{ role: "user", content: "x" }];
  const no = (body: any, re: RegExp, limits = l) => assert.match((checkChat({ messages, ...body }, limits) as any).error, re);
  no({ tools: [{ type: "web_search" }] }, /Only function tools/);
  no({ n: 2 }, /one answer/);
  no({ web_search_options: {} }, /Not available: web_search_options/);
  no({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://a.b/c.png" } }] }] }, /data URL/);
  no({ messages: [{ role: "user", content: "x".repeat(1001) }] }, /at most 1,000/);
  no({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] }, /text only/, { ...l, images: false });
  const ok: any = checkChat({ messages, service_tier: "priority", user: "ann@example.com", max_tokens: 10, stream: true }, l);
  assert.deepEqual(ok.body, { messages, max_completion_tokens: 1024, stream: true, stream_options: { include_usage: true } });
  const c: WireLimits = { ...l, provider: "anthropic" };
  const cached: any = checkChat({ messages, cache_control: { type: "ephemeral" } }, c);
  assert.deepEqual(cached.body.cache_control, { type: "ephemeral" });
  assert.ok(!("cache_control" in (checkChat({ messages, cache_control: { type: "ephemeral" } }, l) as any).body));
  const claude = (body: any) => (checkMessages({ messages, max_tokens: 10, ...body }, c) as any).error;
  assert.match(claude({ tools: [{ type: "web_search_20260318", name: "web_search" }] }), /Only your own tools/);
  assert.match(claude({ speed: "fast" }), /Not available: speed/);
  assert.match(claude({ inference_geo: "us" }), /Not available: inference_geo/);
  assert.match(claude({ mcp_servers: [] }), /Not available: mcp_servers/);
  assert.match(claude({ messages: [{ role: "user", content: [{ type: "document" }] }] }), /type document/);
  assert.match(claude({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x" } }] }] }), /base64/);
});

await test("tools on GPT go without reasoning (its chat completions refuse the two together); Gemini's signature goes back, or Google's value when a library lost it", () => {
  const l: WireLimits = { provider: "openai", images: true, maxChars: 10_000, defaultTokens: 4096, minTokens: 1024, maxTokens: 16_384 };
  const ask = { role: "user", content: "x" };
  const body = (b: object, provider: WireLimits["provider"]) => checkChat({ messages: [ask], ...b }, { ...l, provider }) as any;
  assert.equal(body({ tools: openAiTools }, "openai").body.reasoning_effort, "none");
  assert.equal(body({ tools: openAiTools, reasoning_effort: "none" }, "openai").body.reasoning_effort, "none");
  assert.match(body({ tools: openAiTools, reasoning_effort: "high" }, "openai").error, /only without reasoning/);
  assert.equal(body({ reasoning_effort: "high" }, "openai").body.reasoning_effort, "high");
  for (const p of ["openai", "google"] as const) assert.ok(!("reasoning_effort" in body({}, p).body));
  assert.ok(!("reasoning_effort" in body({ tools: openAiTools }, "google").body));
  // By model: older ones refuse "none", some take tools on the Responses API only
  const by = { none: ["gpt-5.1", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"], plain: ["gpt-4.1", "gpt-4o-mini", "gpt-5", "gpt-5-nano", "o3", "o4-mini"], responses: ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"] };
  for (const [way, ids] of Object.entries(by)) for (const id of ids) assert.equal(gptTools("openai/" + id), way, id);
  const gpt = (way: WireLimits["gptTools"], b: object) => checkChat({ messages: [ask], tools: openAiTools, ...b }, { ...l, gptTools: way }) as any;
  assert.ok(!("reasoning_effort" in gpt("plain", {}).body));
  assert.equal(gpt("plain", { reasoning_effort: "high" }).body.reasoning_effort, "high");
  assert.deepEqual(gpt("responses", { reasoning_effort: "high" }).body.reasoning, { effort: "high" });
  assert.deepEqual(gpt("responses", { reasoning_effort: "none" }).body.reasoning, { effort: "low" }, "refuses none");
  const all = gpt("responses", { tool_choice: { type: "function", function: { name: "time" } }, parallel_tool_calls: false, verbosity: "low", response_format: { type: "json_schema", json_schema: { name: "a", schema: {}, strict: true } }, messages: [{ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] }).body;
  assert.deepEqual([all.tool_choice, all.parallel_tool_calls, all.text], [{ type: "function", name: "time" }, false, { format: { type: "json_schema", name: "a", schema: {}, strict: true }, verbosity: "low" }]);
  assert.deepEqual(all.input[0].content, [{ type: "input_text", text: "x" }, { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" }]);
  assert.match(gpt("responses", { seed: 1 }).error, /seed isn't available/);
  const call = (id: string, sig?: string) => ({ id, type: "function", function: { name: "time", arguments: "{}" }, ...(sig ? { extra_content: { google: { thought_signature: sig } } } : {}) });
  const back = (provider: WireLimits["provider"], ...tool_calls: object[]) => body({ tools: openAiTools, messages: [ask, { role: "assistant", content: null, tool_calls }, { role: "tool", tool_call_id: "a", content: "12:00" }] }, provider).body.messages[1].tool_calls.map((c: any) => c.extra_content?.google.thought_signature);
  assert.deepEqual(back("google", call("a", "real"), call("b")), ["real", undefined]);
  assert.deepEqual(back("google", call("a"), call("b")), ["skip_thought_signature_validator", undefined]);
  assert.deepEqual(back("openai", call("a", "real")), [undefined]);
});

await test("only an image's own data is left out of a prompt's size: a tool's field called data or url is text", () => {
  const l: WireLimits = { provider: "anthropic", images: true, maxChars: 10_000, defaultTokens: 4096, minTokens: 1024, maxTokens: 16_384 };
  const big = "A".repeat(20_000);
  const ask = { role: "user", content: "x" };
  const use = (input: object) => ({ max_tokens: 2000, messages: [ask, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "f", input }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }] });
  const schema = { messages: [ask], tools: [{ type: "function", function: { name: "f", parameters: { type: "object", url: "data:" + big } } }] };
  for (const out of [checkMessages(use({ data: big }), l), checkMessages(use({ type: "base64", media_type: "image/png", data: big }), l), checkChat(schema, { ...l, provider: "openai" }), checkChat(schema, l)]) assert.match((out as any).error, /at most 10,000/);
  const image = checkMessages({ max_tokens: 2000, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: big } }] }] }, l) as any;
  const url = checkChat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + big } }] }] }, l) as any;
  for (const c of [image, url]) assert.ok(c.inTokens > 4800 && c.inTokens < 5000 && !c.caches, String(c.inTokens));
  // A prompt that may be written to Claude's cache is held at that price
  const cache_control = { type: "ephemeral" };
  assert.ok((checkChat({ messages: [ask], cache_control }, l) as any).caches);
  assert.ok((checkMessages({ max_tokens: 2000, system: [{ type: "text", text: "x", cache_control }], messages: [ask] }, l) as any).caches);
});

await test("while a deploy rolls out: a company whose object has no holds yet is metered as before", async () => {
  const { d1 } = fakeD1();
  const reports: any[] = [];
  const env: any = { DB: d1, AI: { run: async () => ({ response: "hi", usage: { ...u(40, 6), neurons: 1.25 } }) }, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({
    appAiHold: async () => { throw new TypeError('The RPC receiver does not implement the method "appAiHold".'); },
    appAiSettle: async () => assert.fail("nothing is held"),
    appEdgeReport: async (r: any) => void reports.push(r)
  }) } };
  const waits: Promise<unknown>[] = [];
  const out: any = await runAppAi({ ...aiDeps(env, P, (p) => void waits.push(p)), catalog: async () => CATALOG }, P, CF, { prompt: "Hi" });
  assert.equal(out.response, "hi");
  await usageBuffer.flush(companySink(env));
  await Promise.all(waits);
  near(reports.flatMap((r) => JSON.stringify(r).match(/"ai_neurons":([\d.]+)/)?.[1] ?? []).map(Number).reduce((a, b) => a + b, 0), 1.25, "metered");
});

await test("the key: only with \"ai\", never over the app's own; only our placeholder is answered here", () => {
  assert.deepEqual(aiKeyEnv([]), { OPENAI_API_KEY: APP_AI_KEY, ANTHROPIC_API_KEY: APP_AI_KEY });
  assert.deepEqual(aiKeyEnv(["OPENAI_API_KEY"]), { ANTHROPIC_API_KEY: APP_AI_KEY });
  assert.deepEqual(aiKeyEnv(["OPENAI_BASE_URL", "ANTHROPIC_API_KEY"]), {});
  const req = (url: string, headers: Record<string, string>) => isAppAiRequest(new Request(url, { headers }));
  assert.ok(req("https://api.openai.com/v1/models", { authorization: `Bearer ${APP_AI_KEY}` }));
  assert.ok(req("https://api.anthropic.com/v1/messages", { "x-api-key": APP_AI_KEY }));
  assert.ok(!req("https://api.openai.com/v1/models", { authorization: "Bearer sk-own" }));
  assert.ok(!req("https://api.openai.com.evil.com/v1/models", { authorization: `Bearer ${APP_AI_KEY}` }));
  const all = [CF, "anthropic/claude-sonnet-5.5", "openai/gpt-5.5"];
  assert.equal(resolveModel("claude-sonnet-5-5-20261001", all), "anthropic/claude-sonnet-5.5");
  assert.equal(resolveModel("gpt-5.5", all), "openai/gpt-5.5");
  assert.equal(resolveModel("gpt-5.5-mini", all), null, "never another model than asked");
  assert.equal(resolveModel("toString", all), null);
});

await test("errors in each format, with the provider's words only about the request; a call that didn't run costs nothing; no prompt in our logs", async () => {
  const logs: string[] = [];
  const keep = { error: console.error, log: console.log, warn: console.warn };
  let out: any[] = [];
  const p402 = platform({ frontier: () => Response.json({ errors: [{ code: 2021, message: "Insufficient unified billing credits for account 411" }] }, { status: 402 }) });
  const p400 = platform({ frontier: () => Response.json({ error: { message: "tools.0: 'SECRETPROMPT' is not valid", type: "invalid_request_error" } }, { status: 400 }) });
  const pBudget = platform({ budget: "The company's monthly budget can't cover this call.", frontier: () => assert.fail("must not run") });
  const post = (p: any, url = "https://api.openai.com/v1/chat/completions", body: any = { model: LUNA, messages: [{ role: "user", content: "SECRETPROMPT" }] }) => p.api(url, { method: "POST", headers: { authorization: `Bearer ${APP_AI_KEY}` }, body: JSON.stringify(body) }).then(async (r: Response) => ({ status: r.status, retry: r.headers.get("x-should-retry"), body: await r.json() }));
  for (const k of ["error", "log", "warn"] as const) (console as any)[k] = (...a: any[]) => logs.push(a.join(" "));
  try {
    out = [await post(p402), await post(p400), await post(pBudget), await post(p400, "https://api.openai.com/v1/embeddings"), await post(p400, undefined, { model: "gpt-9", messages: [] }), await post(p400, "https://api.anthropic.com/v1/messages", { model: "claude-haiku-5-5", messages: [{ role: "user", content: "x" }], max_tokens: 5 })];
  } finally {
    Object.assign(console, keep);
  }
  assert.deepEqual(out.map((r) => r.status), [503, 400, 402, 404, 404, 400]);
  assert.ok(!JSON.stringify(out[0].body).includes("411") && out[0].retry === "false", "our account stays ours");
  assert.match(out[1].body.error.message, /is not valid/);
  assert.match(out[2].body.error.message, /monthly budget/);
  assert.match(out[4].body.error.message, /gpt-9.*isn't one of the text models in Cloudflare's catalog/);
  assert.equal(out[5].body.type, "error");
  for (const p of [p402, p400, pBudget]) {
    assert.equal(p.count(), 0, "the day's count is back");
    assert.equal(p.held.size, 0);
    assert.ok(p.settled.every((n: number) => n === 0));
  }
  assert.ok(logs.some((l) => l.includes("ai_gateway_out_of_credits")));
  assert.ok(!logs.some((l) => l.includes("SECRETPROMPT")), logs.join("\n"));
});

// ---------- the company's budget ----------

// In the middle of a month: a call that never reported counts in the month it started
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });
await test("the budget: calls at once can't pass it together; each is settled once; one that never reports counts at its most", async () => {
  const c = fakeCompany();
  try {
    await c.apps.setBudget(1);
    c.write("apps/chat/index.js", "export default { fetch: () => new Response('x') }");
    c.write("apps/chat/openpolsia.json", '{"ai": true}');
    c.write("apps/plain/index.js", "export default { fetch: () => new Response('x') }");
    for (const name of ["chat", "plain"]) assert.ok(!((await c.apps.deploy({ name, goLive: true }, "acme")) as any).error);
    const neurons = (usd: number) => usd / USAGE_PRICES.ai_neurons;
    // A budget of $1: ten calls of up to $0.30 at once, three fit
    const all = await Promise.all([...Array(10)].map((_, i) => c.apps.aiHold("chat", "production", `h${i}`, neurons(0.3))));
    assert.equal(all.filter((x) => x === null).length, 3);
    assert.match(all.find((x) => x)!, /can't cover this call: it could cost up to \$0\.30, and \$0\.\d\d is left next to the calls running now/);
    const cost = async () => (await c.apps.usageStatus(true)).cost;
    const before = await cost();
    const ids = all.flatMap((x, i) => (x === null ? [`h${i}`] : []));
    await Promise.all([c.apps.aiSettle(ids[0], neurons(0.1)), c.apps.aiSettle(ids[0], neurons(0.1))]);
    near(await cost(), before + 0.1, "told twice, counted once");
    await c.apps.aiSettle(ids[1], 0);
    assert.equal(await c.apps.aiHold("chat", "production", "h20", neurons(0.5)), null, "room again");
    // Its worker died: after AI_HOLD_MS it counts at its most
    c.sql.exec("UPDATE usage_hold SET at = at - ?", AI_HOLD_MS + 1000);
    near(await cost(), before + 0.1 + 0.3 + 0.5, "expired at their most");
    await c.apps.aiSettle("h20", neurons(0.1));
    near(await cost(), before + 0.9, "too late: not counted again");
    // Only an app that is there, on, and asks for it
    assert.match((await c.apps.aiHold("plain", "production", "p", 1))!, /"ai": true/);
    assert.match((await c.apps.aiHold("gone", "production", "g", 1))!, /no longer here/);
    c.sql.exec("UPDATE app SET disabled_at = 'now' WHERE name = 'chat'");
    assert.match((await c.apps.aiHold("chat", "production", "off", 1))!, /turned off/);
  } finally {
    c.cleanup();
  }
});
mock.timers.reset();

await test("a worker app with \"ai\" has the keys in its env, and keeps its own", async () => {
  const c = fakeCompany();
  try {
    const app = "export default { fetch: (r, env) => Response.json([env.OPENAI_API_KEY ?? null, env.ANTHROPIC_API_KEY ?? null]) }";
    const keys = async (name: string, settings: object) => {
      c.write(`apps/${name}/index.js`, app);
      c.write(`apps/${name}/openpolsia.json`, JSON.stringify(settings));
      const d: any = await c.apps.deploy({ name }, "acme");
      assert.ok(!d.error, d.error);
      return JSON.parse(((await c.apps.test({ name, path: "/" }, "acme")) as any).body);
    };
    assert.deepEqual(await keys("one", { ai: true }), [APP_AI_KEY, APP_AI_KEY]);
    assert.deepEqual(await keys("two", {}), [null, null]);
    // A version from before the keys (its config says nothing of them): none,
    // until the same code is deployed again
    c.sql.exec("UPDATE app_version SET config = NULL WHERE app = 'one'");
    const read = async () => JSON.parse(((await c.apps.test({ name: "one", path: "/" }, "acme")) as any).body);
    assert.deepEqual(await read(), [null, null]);
    assert.deepEqual(await keys("one", { ai: true }), [APP_AI_KEY, APP_AI_KEY]);
    assert.deepEqual(await keys("three", { ai: true, vars: { OPENAI_API_KEY: "mine" } }), ["mine", APP_AI_KEY]);
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
