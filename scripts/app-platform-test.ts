// Tests for AI, screenshots and PDFs in apps (src/app-ai.ts and
// app-ai-frontier.ts: text, vision, embeddings, speech to text, text to
// speech, frontier models through AI Gateway;
// src/app-browser.ts) and how a worker app gets them (openpolsia.json
// "ai" and "browser", sandboxBindings and withBindings in
// src/app-serve.ts, deployApp in src/apps.ts), and the agent's
// screenshotPage over MCP (an image in the answer, src/mcp-tools.ts).
// Workers AI and Browser Rendering are mocks: what they really answer was
// read from Cloudflare's docs (the prices: app-ai.ts, app-browser.ts).
// D1 is Node's SQLite; the app's code really runs (scripts/app-fakes.ts).
// Run: node scripts/check.mjs app-platform
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  AI_DAILY_NEURONS,
  AI_DEFAULT_MAX_TOKENS,
  AI_MAX_TEXTS,
  AI_MODELS,
  AppAI,
  NEURON_USD,
  aiModelList,
  availableModels,
  failureText,
  AI_AUDIO_CONCURRENCY,
  checkAiInputs,
  neuronsFor,
  REPLACED_MODELS,
  runAppAi,
  usedAmount,
  readAudioInputs,
  sniffAudio,
  audioMinutesAtMost,
  AI_MAX_AUDIO_BYTES,
  AI_MAX_IMAGES,
  AI_MAX_IMAGE_BYTES,
  AI_IMAGE_TOKENS,
  AI_MAX_TTS_CHARS,
  AI_REASONING_MAX_TOKENS,
  AUDIO_BYTES_PER_MINUTE,
  estimateTokens,
  toBase64
} from "../src/capabilities/hosting/app-ai";
import {
  FRONTIER_MIN_MAX_TOKENS,
  FRONTIER_MODELS,
  UNIFIED_BILLING_FEE,
  bindingBody,
  frontierConfig,
  frontierNeurons,
  frontierUsd,
  parseFrontierOutput
} from "../src/capabilities/hosting/app-ai-frontier";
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
import { MCP_IMAGE, screenshotPageTool } from "../src/capabilities/hosting/app-browser-tool";
import { USAGE_PRICES, usageCost } from "../src/platform/usage";
import { withBindings, sandboxBindings } from "../src/capabilities/hosting/app-serve";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { mcpRunTool } from "../src/mcp/mcp-tools";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { BUILD_CLIENT_ID, buildRefuses } from "../src/mcp/mcp-oauth";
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
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))");
  const d1 = {
    prepare: (q: string) => ({
      bind: (...args: any[]) => ({
        first: async () => (db.prepare(q).get(...args) as any) ?? null,
        run: async () => db.prepare(q).run(...args)
      })
    })
  } as unknown as D1Database;
  const count = (key: string, day?: string) =>
    Number(((day ? db.prepare("SELECT n FROM daily_cap WHERE kind = ? AND day = ?").get(key, day) : db.prepare("SELECT SUM(n) AS n FROM daily_cap WHERE kind = ?").get(key)) as any)?.n ?? 0);
  return { d1, count };
}

const TEXT = "@cf/meta/llama-3.2-3b-instruct";
const EMBED = "@cf/baai/bge-base-en-v1.5";
const VISION = "@cf/google/gemma-4-26b-a4b-it";
const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const NOVA = "@cf/deepgram/nova-3";
const AURA = "@cf/deepgram/aura-2-en";
const caller = { companyId: "c1", tier: "paid" as const };
/** Neurons of a token call */
const nf = (model: string, inTokens: number, outTokens: number) => neuronsFor(model, { inTokens, outTokens });

// ---------- env.AI: what may be asked ----------

await test("AI: only the allowed models, each with a price for its kind; image generation, deprecated models and a stream of embeddings refused", () => {
  for (const m of Object.values(AI_MODELS)) {
    if (m.kind === "text" || m.kind === "vision") assert.ok(m.inPerM > 0 && m.outPerM > 0);
    else if (m.kind === "embeddings") assert.ok(m.inPerM > 0 && m.dimensions > 0);
    else if (m.kind === "stt") assert.ok(m.perMinute > 0);
    else assert.ok(m.perKChars > 0 && m.speakers.length > 0);
  }
  const img = checkAiInputs("@cf/black-forest-labs/flux-1-schnell", { prompt: "a cat" });
  assert.ok("error" in img && /isn't available\. Image generation isn't available/.test(img.error), "no image models");
  assert.ok(!Object.keys(AI_MODELS).some((k) => /flux|diffusion|lucid|phoenix|nano-banana|veo|lyria/i.test(k)), "no generation of images, video or music");
  assert.deepEqual(
    [...new Set(Object.values(AI_MODELS).map((m) => m.kind))].sort(),
    ["embeddings", "stt", "text", "tts", "vision"],
    "the five kinds"
  );
  // Deprecated by Cloudflare (gemma-3 on 30 May 2026, melotts on 20 Nov
  // 2026), or not licensed for EU companies (Llama's vision models)
  for (const gone of ["@cf/google/gemma-3-12b-it", "@cf/myshell-ai/melotts", "@cf/meta/llama-3.2-11b-vision-instruct", "@cf/meta/llama-4-scout-17b-16e-instruct"]) {
    assert.ok("error" in checkAiInputs(gone, { prompt: "x" }), gone);
  }
  const stream = checkAiInputs("@cf/baai/bge-m3", { text: "hi", stream: true });
  assert.ok("error" in stream && /Only text models stream/.test(stream.error));
  const raw = checkAiInputs(TEXT, { prompt: "hi", raw: true, lora: "x" });
  assert.ok("error" in raw && /Not available: raw, lora/.test(raw.error));
  const both = checkAiInputs(TEXT, { prompt: "hi", messages: [{ role: "user", content: "x" }] });
  assert.ok("error" in both && /one of them/.test(both.error));
  const image = checkAiInputs(TEXT, { messages: [{ role: "user", content: [{ type: "image_url" }] }] });
  assert.ok("error" in image && /reads text only\. For images use .*gemma-4/.test(image.error), image as any);
  const badRole = checkAiInputs(TEXT, { messages: [{ role: "admin", content: "x" }] });
  assert.ok("error" in badRole);
});

await test("AI: max_tokens defaults to 512 and is at most 4096; the input at most 100,000 characters; embeddings at most 100 texts", () => {
  const ok = checkAiInputs(TEXT, { messages: [{ role: "user", content: "Hello there" }] });
  assert.ok(!("error" in ok));
  if (!("error" in ok)) {
    assert.equal(ok.inputs.max_tokens, AI_DEFAULT_MAX_TOKENS);
    assert.equal(ok.most.outTokens, 512);
    assert.ok(ok.most.inTokens! > 0);
  }
  for (const n of [0, 4097, 1.5, "10"]) assert.ok("error" in checkAiInputs(TEXT, { prompt: "x", max_tokens: n }), `max_tokens ${n}`);
  assert.ok("error" in checkAiInputs(TEXT, { prompt: "x".repeat(100_001) }));
  const e = checkAiInputs(EMBED, { text: "one" });
  assert.ok(!("error" in e) && Array.isArray(e.inputs.text) && e.most.outTokens === undefined, "a string becomes a list");
  assert.ok("error" in checkAiInputs(EMBED, { text: Array(AI_MAX_TEXTS + 1).fill("x") }));
  assert.ok("error" in checkAiInputs(EMBED, { text: ["x"], messages: [] }));
  assert.ok("error" in checkAiInputs(EMBED, { text: [1] }));
});

await test("AI: neurons by Cloudflare's numbers per million tokens; the model's own count wins over the estimate", () => {
  near(nf(TEXT, 1e6, 0), 4625, "input");
  near(nf(TEXT, 0, 1e6), 30475, "output");
  near(nf(EMBED, 1e6, 1e6), 6058, "embeddings have no output");
  assert.deepEqual(usedAmount(TEXT, { inTokens: 99 }, { response: "x", usage: { prompt_tokens: 10, completion_tokens: 20 } }), { inTokens: 10, outTokens: 20 });
  assert.deepEqual(usedAmount(TEXT, { inTokens: 99 }, { response: "123456789" }), { inTokens: 99, outTokens: 3 }, "3 bytes a token");
  assert.equal(estimateTokens("日本語"), 3, "a CJK character is 3 bytes: one token, not a quarter");
  assert.equal(estimateTokens("🙂"), 2, "an emoji is 4 bytes");
  assert.deepEqual(usedAmount(EMBED, { inTokens: 7 }, { shape: [1, 768], data: [[0]] }), { inTokens: 7, outTokens: 0 });
  near(USAGE_PRICES.ai_neurons * 1000, 0.011, "$0.011 per 1,000 neurons");
  near(usageCost({ ai_neurons: 1000 }).total, 0.011, "in the budget");
  const list = aiModelList();
  const llama = list.find((m) => m.id === TEXT) as any;
  assert.equal(llama.usdPerMillionInputTokens, 0.051);
  assert.equal(llama.usdPerMillionOutputTokens, 0.335);
  assert.equal((list.find((m) => m.id === EMBED) as any).dimensions, 768);
  near(AI_DAILY_NEURONS.paid * NEURON_USD, 2.2, "paid: about $2.20 a day");
});

// ---------- env.AI: running, the daily cap, metering ----------

await test("AI: a call reserves its most, runs, meters what it used and gives the rest back", async () => {
  const { d1, count } = fakeD1();
  const metered: number[] = [];
  const asked: any[] = [];
  const ai = {
    run: async (model: string, inputs: any) => {
      asked.push({ model, inputs });
      return { response: "Hi!", usage: { prompt_tokens: 100, completion_tokens: 50 } };
    }
  };
  const out: any = await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, caller, TEXT, { messages: [{ role: "user", content: "Hello" }] });
  assert.equal(out.response, "Hi!");
  assert.equal(asked[0].inputs.max_tokens, 512, "the model gets the max_tokens that was reserved");
  const want = nf(TEXT, 100, 50);
  near(metered[0], want, "metered by the model's count");
  assert.equal(count("app_ai:c1"), Math.ceil(want), "the daily count holds what was used");
});

await test("AI: the daily cap per company refuses a call before it runs; a failed call gives everything back", async () => {
  const { d1, count } = fakeD1();
  let runs = 0;
  const ai = {
    run: async () => {
      runs++;
      return { response: "x".repeat(12_000) };
    }
  };
  const free = { companyId: "c2", tier: "free" as const };
  const big = { prompt: "x", max_tokens: 4096 };
  // Free: 10,000 neurons a day; each call reserves 4096 output tokens' worth (~107 neurons)
  const each = Math.ceil(nf(TEXT, Math.ceil(JSON.stringify({ ...big }).length / 4), 4096));
  let ok = 0;
  let refused: Error | null = null;
  for (let i = 0; i < 200 && !refused; i++) {
    try {
      await runAppAi({ ai, db: d1, meter: () => {} }, free, TEXT, big);
      ok++;
    } catch (e) {
      refused = e as Error;
    }
  }
  assert.ok(refused && /daily AI limit \(10,000 neurons, about \$0\.11\) is reached/.test(refused.message), String(refused));
  assert.ok(ok > 10 && count("app_ai:c2") <= AI_DAILY_NEURONS.free, `${ok} calls, ${count("app_ai:c2")} neurons`);
  assert.equal(runs, ok, "the refused call never ran");
  assert.ok(each > 0);
  // Another company has its own
  await runAppAi({ ai, db: d1, meter: () => {} }, { companyId: "c3", tier: "free" }, TEXT, { prompt: "x" });
  // A failure gives the reservation back
  const before = count("app_ai:c3");
  const broken = {
    run: async () => {
      throw new Error("5007: model overloaded");
    }
  };
  await assert.rejects(runAppAi({ ai: broken, db: d1, meter: () => assert.fail("not metered") }, { companyId: "c3", tier: "free" }, TEXT, { prompt: "x" }), /AI: the model failed \(5007\). Try again/);
  assert.equal(count("app_ai:c3"), before);
  // The largest call there can be fits in a free day many times over
  const most = nf("@cf/meta/llama-3.3-70b-instruct-fp8-fast", 100_000 / 4, 4096);
  assert.ok(most < AI_DAILY_NEURONS.free / 5, `${most}`);
  await assert.rejects(runAppAi({ ai: undefined, db: d1, meter: () => {} }, caller, TEXT, { prompt: "x" }), /isn't available right now/);
});

await test("AI: when the model's own count is over the reservation, the day's count gets the difference (past the limit); a call settles on the day it reserved", async () => {
  const { d1, count } = fakeD1();
  // 99,000 CJK characters: 297,000 bytes, so about 99,000 tokens estimated
  // (characters / 4 would have said 24,750); the model says 150,000
  const text = "漢".repeat(99_000);
  const real = 150_000;
  const checked = checkAiInputs(TEXT, { prompt: text, max_tokens: 1 });
  assert.ok(!("error" in checked));
  if (!("error" in checked)) assert.ok(checked.most.inTokens! >= 99_000, `${checked.most.inTokens!} tokens estimated`);
  const ai = { run: async () => ({ response: "好", usage: { prompt_tokens: real, completion_tokens: 1 } }) };
  const metered: number[] = [];
  const free = { companyId: "o1", tier: "free" as const };
  await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, free, TEXT, { prompt: text, max_tokens: 1 });
  const used = nf(TEXT, real, 1);
  near(metered[0], used, "metered by the model's count");
  assert.equal(count("app_ai:o1"), Math.ceil(used), "the day's count holds all of it, not the estimate");
  // Past the limit too: a free day (10,000) after a few of these
  for (let i = 0; i < 20; i++) {
    try {
      await runAppAi({ ai, db: d1, meter: () => {} }, free, TEXT, { prompt: text, max_tokens: 1 });
    } catch {
      break;
    }
  }
  assert.ok(count("app_ai:o1") > AI_DAILY_NEURONS.free - Math.ceil(used), `${count("app_ai:o1")}`);
  await assert.rejects(runAppAi({ ai, db: d1, meter: () => {} }, free, TEXT, { prompt: text, max_tokens: 1 }), /daily AI limit/);
  // Reserved at 23:59:59 UTC: settled on that day, not the next
  const late = Date.parse("2026-01-01T23:59:59Z");
  const small = { run: async () => ({ response: "ok", usage: { prompt_tokens: 10, completion_tokens: 10 } }) };
  await runAppAi({ ai: small, db: d1, meter: () => {}, now: () => late }, { companyId: "o2", tier: "paid" }, TEXT, { prompt: "hi" });
  assert.equal(count("app_ai:o2", "2026-01-01"), Math.ceil(nf(TEXT, 10, 10)));
  assert.equal(count("app_ai:o2"), Math.ceil(nf(TEXT, 10, 10)), "no other day touched");
});

await test("AI: a model Cloudflare switched off runs on its replacement, at the replacement's price, and isn't listed", async () => {
  const { d1 } = fakeD1();
  const metered: number[] = [];
  const asked: string[] = [];
  const ai = { run: async (m: string) => (asked.push(m), { response: "ok", usage: { prompt_tokens: 100, completion_tokens: 10 } }) };
  for (const [old, now] of Object.entries(REPLACED_MODELS)) {
    await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, caller, old, { prompt: "x" });
    assert.equal(asked.pop(), now);
    near(metered.pop()!, nf(now, 100, 10), "the price of what ran");
    assert.ok(AI_MODELS[now] && !AI_MODELS[old]);
  }
});

await test("AppAI (env.AI): props fix company and app; errors reach the app as our words; usage goes to the company's budget", async () => {
  const { d1 } = fakeD1();
  const reports: any[] = [];
  const env = {
    DB: d1,
    AI: { run: async () => ({ response: "ok", usage: { prompt_tokens: 1000, completion_tokens: 1000 } }) },
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ appEdgeReport: async (r: any) => reports.push({ id, r }), appAiHold: async (app: string, env: string, hold: string, n: number) => (holds.push({ id, app, env, hold, n }), null), appAiSettle: async (hold: string, n: number) => void settled.push({ id, hold, n }) }) }
  };
  const holds: any[] = [];
  const settled: any[] = [];
  const waits: Promise<unknown>[] = [];
  const e = new (AppAI as any)();
  e.env = env;
  e.ctx = { props: { companyId: "c9", app: "chat", env: "preview", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
  assert.equal((await e.run(TEXT, { prompt: "hello" })).response, "ok");
  await assert.rejects(e.run("@cf/stabilityai/stable-diffusion-xl-base-1.0", { prompt: "x" }), (err: Error) => err.constructor === Error && /Image generation isn't available/.test(err.message));
  assert.equal((await e.models()).length, availableModels().length, "read aloud off without AI_TTS");
  await Promise.all(waits);
  assert.equal(reports.length, 0, "a text model's use goes with its hold, not in a report");
  assert.equal(holds.length, 1);
  assert.deepEqual({ ...holds[0], hold: "", n: 0 }, { id: "c9", app: "chat", env: "preview", hold: "", n: 0 });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].id, "c9");
  assert.equal(settled[0].hold, holds[0].hold);
  near(settled[0].n, nf(TEXT, 1000, 1000), "metered for the app");
  const none = new (AppAI as any)();
  none.env = env;
  none.ctx = { props: {} };
  await assert.rejects(none.run(TEXT, { prompt: "x" }), /isn't available for this app/);
});

// ---------- env.AI: vision, speech to text, text to speech ----------

const png = (bytes: number) => "data:image/png;base64," + toBase64(new Uint8Array(bytes).fill(7));
const imageMsg = (...urls: string[]) => ({ messages: [{ role: "user", content: [{ type: "text", text: "What is on it?" }, ...urls.map((url) => ({ type: "image_url", image_url: { url } }))] }] });

await test("AI vision: images as data URLs in a user message, at most 4 of 4 MB; each taken at 3,200 tokens before the call; their bytes don't count toward the 100,000 characters", () => {
  const ok = checkAiInputs(VISION, imageMsg(png(3 * 1024 * 1024), png(1000)));
  assert.ok(!("error" in ok), (ok as any).error);
  if (!("error" in ok)) {
    assert.ok(ok.most.inTokens! >= 2 * AI_IMAGE_TOKENS && ok.most.inTokens! < 2 * AI_IMAGE_TOKENS + 100, `${ok.most.inTokens} tokens`);
    assert.equal(ok.most.outTokens, AI_REASONING_MAX_TOKENS, "a model that thinks first gets 2048 by default");
    assert.equal((ok.inputs.messages as any)[0].content[1].image_url.url.length > 4_000_000, true, "the image goes to the model whole");
  }
  const mistral = checkAiInputs("@cf/mistralai/mistral-small-3.1-24b-instruct", imageMsg(png(10)));
  assert.ok(!("error" in mistral) && mistral.most.outTokens === 512, "Mistral reads images too, default max_tokens");
  const refuse = (inputs: unknown, re: RegExp) => {
    const r = checkAiInputs(VISION, inputs);
    assert.ok("error" in r && re.test(r.error), `${JSON.stringify(r).slice(0, 200)} vs ${re}`);
  };
  refuse(imageMsg("https://example.com/cat.jpg"), /data URL.*Links to images aren't accepted/);
  refuse(imageMsg("data:image/svg+xml;base64,PHN2Zz4="), /data URL/);
  refuse(imageMsg(png(AI_MAX_IMAGE_BYTES + 1)), /at most 4 MB/);
  refuse(imageMsg(...Array(AI_MAX_IMAGES + 1).fill(png(10))), /At most 4 images/);
  refuse(imageMsg("data:image/png;base64,not base64!"), /must be base64/);
  refuse({ messages: [{ role: "system", content: [{ type: "image_url", image_url: { url: png(10) } }] }] }, /Images go in a user message/);
  refuse({ messages: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }] }, /Each part of a message/);
  refuse({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: png(10) }, text: "x" }] }] }, /Each part of a message/);
  refuse({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: png(10), detail: "max" } }] }] }, /detail/);
  refuse({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: png(10) } }] }], max_tokens: 5000 }, /max_tokens/);
  // The text around the images still counts
  refuse({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(100_001) }] }] }, /100,000 per call/);
});

await test("AI vision: an answer in OpenAI's shape also gets response; metered by the model's own count (images included)", async () => {
  const { d1, count } = fakeD1();
  const metered: number[] = [];
  const ai = { run: async () => ({ choices: [{ message: { role: "assistant", content: "A receipt for $12." } }], usage: { prompt_tokens: 900, completion_tokens: 40 } }) };
  const out: any = await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, caller, VISION, imageMsg(png(50_000)));
  assert.equal(out.response, "A receipt for $12.");
  assert.equal(out.choices[0].message.content, "A receipt for $12.", "the model's own answer kept");
  near(metered[0], nf(VISION, 900, 40), "by usage");
  assert.equal(count("app_ai:c1"), Math.ceil(nf(VISION, 900, 40)));
  // gpt-oss may answer in the Responses shape: response too
  const oss = { run: async () => ({ output: [{ type: "reasoning", content: [] }, { type: "message", content: [{ type: "output_text", text: "42" }] }], usage: { input_tokens: 10, output_tokens: 5 } }) };
  const o2: any = await runAppAi({ ai: oss, db: d1, meter: (n) => metered.push(n) }, caller, "@cf/openai/gpt-oss-120b", { prompt: "6 x 7?" });
  assert.equal(o2.response, "42");
  near(metered[1], nf("@cf/openai/gpt-oss-120b", 10, 5), "input_tokens and output_tokens");
  // No usage: the estimate (3,200 a image) and the answer's text with its thinking
  const used = usedAmount(VISION, { inTokens: 3300 }, { choices: [{ message: { content: "123", reasoning_content: "456789" } }] });
  assert.deepEqual(used, { inTokens: 3300, outTokens: 3 });
});


const wav = (seconds: number, opts: { sampleRate?: number; blockAlign?: number; byteRate?: number; format?: number } = {}) => {
  const sampleRate = opts.sampleRate ?? 16_000;
  const blockAlign = opts.blockAlign ?? 2;
  const byteRate = opts.byteRate ?? sampleRate * blockAlign;
  const b = new Uint8Array(44 + Math.round(seconds * sampleRate * blockAlign));
  const dv = new DataView(b.buffer);
  b.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
  b.set([..."WAVE"].map((c) => c.charCodeAt(0)), 8);
  b.set([..."fmt "].map((c) => c.charCodeAt(0)), 12);
  dv.setUint16(20, opts.format ?? 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, blockAlign, true);
  return b;
};
const mp3 = (bytes: number) => {
  const b = new Uint8Array(bytes);
  b.set([0x49, 0x44, 0x33], 0);
  return b;
};

await test("AI speech to text (Whisper): bytes, ArrayBuffer, base64 or a stream; given to the model as base64; at most 5 MB; only Whisper's own options", async () => {
  const bytes = mp3(2000);
  for (const audio of [bytes, bytes.buffer, toBase64(bytes), "data:audio/mpeg;base64," + toBase64(bytes)]) {
    const r = checkAiInputs(WHISPER, { audio, language: "nl", task: "transcribe" });
    assert.ok(!("error" in r), (r as any).error);
    if (!("error" in r)) assert.equal(r.inputs.audio, toBase64(bytes));
  }
  // A stream (request.body, an env.FILES object's body) is read first
  const fromStream: any = await readAudioInputs(WHISPER, { audio: new Response(bytes).body });
  assert.ok(fromStream.audio instanceof Uint8Array && fromStream.audio.length === 2000);
  await assert.rejects(readAudioInputs(WHISPER, { audio: new Response(new Uint8Array(AI_MAX_AUDIO_BYTES + 1)).body }), /over 5 MB/);
  assert.match((checkAiInputs(WHISPER, { audio: new Uint8Array(AI_MAX_AUDIO_BYTES + 1) }) as any).error, /over 5 MB: send it in parts/);
  assert.match((checkAiInputs(WHISPER, { audio: "not base64!" }) as any).error, /base64/);
  assert.match((checkAiInputs(WHISPER, { audio: [1, 2, 3] }) as any).error, /recording's bytes/);
  assert.match((checkAiInputs(WHISPER, {}) as any).error, /Give audio/);
  assert.match((checkAiInputs(WHISPER, { audio: new Uint8Array(0) }) as any).error, /empty/);
  assert.match((checkAiInputs(WHISPER, { audio: bytes, task: "summarize" }) as any).error, /transcribe" or "translate/);
  assert.match((checkAiInputs(WHISPER, { audio: bytes, diarize: true }) as any).error, /Not available: diarize/);
  assert.match((checkAiInputs(WHISPER, { audio: bytes, vad_filter: "yes" }) as any).error, /vad_filter must be a boolean/);
  // Through runAppAi: the model gets base64, the call is metered by its duration
  const { d1, count } = fakeD1();
  const metered: number[] = [];
  const asked: any[] = [];
  const ai = {
    run: async (model: string, inputs: any) => {
      asked.push(inputs);
      return { text: "Hallo", transcription_info: { language: "nl", duration: 90 }, segments: [{ start: 0, end: 88, text: "Hallo" }] };
    }
  };
  const out: any = await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, caller, WHISPER, { audio: new Response(bytes).body, language: "nl" });
  assert.equal(out.text, "Hallo");
  assert.equal(asked[0].audio, toBase64(bytes));
  near(metered[0], 1.5 * 46.63, "90 seconds at 46.63 neurons a minute");
  assert.equal(count("app_ai:c1"), Math.ceil(1.5 * 46.63));
});

await test("AI speech to text: minutes before the call from the size (5 kbit/s) or a consistent WAV header (a forged one can't shrink it); after it, the model's duration, else the larger of the estimate and the last word's end", () => {
  near(audioMinutesAtMost(1_200_000, mp3(64)), 1_200_000 / AUDIO_BYTES_PER_MINUTE, "MP3: by size");
  assert.equal(AUDIO_BYTES_PER_MINUTE, 37_500, "5 kbit/s");
  const w = wav(30);
  near(audioMinutesAtMost(w.length, w.subarray(0, 64)), 0.5, "WAV: 30 seconds exactly");
  const ok = checkAiInputs(WHISPER, { audio: w });
  assert.ok(!("error" in ok) && Math.abs(ok.most.audioMinutes! - 0.5) < 1e-9);
  // Forged or odd headers: the size at 5 kbit/s
  const bySize = (b: Uint8Array) => b.length / AUDIO_BYTES_PER_MINUTE;
  for (const [what, b] of [
    ["a byteRate that doesn't add up", wav(30, { byteRate: 384_000 })],
    ["a huge byteRate", wav(1, { sampleRate: 384_000, blockAlign: 8 })],
    ["a tiny byteRate", wav(30, { sampleRate: 2000, blockAlign: 2 })],
    ["not PCM", wav(30, { format: 0x55 })]
  ] as const) {
    near(audioMinutesAtMost(b.length, b.subarray(0, 64)), bySize(b), what);
  }
  near(neuronsFor(WHISPER, { audioMinutes: 1 }), 46.63, "Whisper: 46.63 neurons a minute");
  near(neuronsFor(NOVA, { audioMinutes: 1 }), 472.73, "Nova-3: 472.73 neurons a minute");
  assert.deepEqual(usedAmount(NOVA, { audioMinutes: 9 }, { metadata: { duration: 120 } }), { audioMinutes: 2 }, "the model's duration");
  const words = { results: { channels: [{ alternatives: [{ transcript: "hi there", words: [{ word: "hi", end: 1.5 }, { word: "there", end: 30 }] }] }] } };
  assert.deepEqual(usedAmount(NOVA, { audioMinutes: 9 }, words), { audioMinutes: 9 }, "no duration: never below the estimate");
  assert.deepEqual(usedAmount(NOVA, { audioMinutes: 0.2 }, words), { audioMinutes: 0.5 }, "the last word later than the estimate");
  assert.deepEqual(usedAmount(WHISPER, { audioMinutes: 9 }, { text: "?" }), { audioMinutes: 9 }, "no duration: the estimate");
  assert.deepEqual(usedAmount(WHISPER, { audioMinutes: 4 }, { text: "Hallo", transcription_info: { duration: 0 } }), { audioMinutes: 4 }, "0 seconds with words heard is no duration");
  assert.deepEqual(usedAmount(WHISPER, { audioMinutes: 4 }, { text: "", transcription_info: { duration: 0 } }), { audioMinutes: 0 }, "silence: 0");
  // Many words: no spread (a stack overflow at a few hundred thousand)
  const many = { results: { channels: [{ alternatives: [{ transcript: "x", words: Array.from({ length: 300_000 }, (_, i) => ({ end: i / 10 })) }] }] } };
  near(usedAmount(NOVA, { audioMinutes: 0 }, many).audioMinutes!, 29_999.9 / 60, "the last word");
  assert.equal(sniffAudio(wav(0)), "audio/wav");
  assert.equal(sniffAudio(new Uint8Array([0x4f, 0x67, 0x67, 0x53])), "audio/ogg");
  assert.equal(sniffAudio(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), null);
});

await test("AI speech to text (Nova-3): { body, contentType } or bytes (type from the first bytes); a stream reaches the model; add-ons with their own price and raw audio refused", async () => {
  const bytes = mp3(3000);
  const given = checkAiInputs(NOVA, { audio: { body: bytes, contentType: "audio/mpeg" }, diarize: true, smart_format: true });
  assert.ok(!("error" in given) && (given.inputs.audio as any).contentType === "audio/mpeg" && (given.inputs.audio as any).body === bytes);
  const sniffed = checkAiInputs(NOVA, { audio: bytes });
  assert.ok(!("error" in sniffed) && (sniffed.inputs.audio as any).contentType === "audio/mpeg");
  assert.match((checkAiInputs(NOVA, { audio: new Uint8Array(100).fill(1) }) as any).error, /Unknown audio type/);
  assert.match((checkAiInputs(NOVA, { audio: { body: bytes, contentType: "text/html" } }) as any).error, /contentType/);
  for (const k of ["mip_opt_out", "topics", "sentiment", "custom_intent", "interim_results", "multichannel", "encoding", "channels"]) {
    assert.match((checkAiInputs(NOVA, { audio: bytes, [k]: k === "encoding" ? "linear16" : k === "channels" ? 2 : true }) as any).error, new RegExp(`Not available: ${k}`), k);
  }
  const { d1 } = fakeD1();
  const metered: number[] = [];
  let body: any;
  const ai = {
    run: async (_m: string, inputs: any) => {
      body = inputs.audio;
      return { results: { channels: [{ alternatives: [{ transcript: "hi", words: [{ word: "hi", start: 0, end: 59 }] }] }] }, metadata: { duration: 60 } };
    }
  };
  await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, caller, NOVA, { audio: { body: new Response(bytes).body, contentType: "audio/mpeg" }, diarize: true });
  assert.equal(typeof body.body.getReader, "function", "Deepgram gets a stream");
  assert.equal(body.contentType, "audio/mpeg");
  assert.equal((await new Response(body.body).arrayBuffer()).byteLength, 3000);
  near(metered[0], 472.73, "one minute");
});

await test("AI speech to text: a call that never ends (its visitor left and it was stopped) gives its place back after 3 minutes", async () => {
  const { d1 } = fakeD1();
  const who = { companyId: "left", tier: "paid" as const };
  const gone = { ai: { run: () => new Promise<unknown>(() => {}) }, db: d1, meter: () => {} };
  const fine = { ai: { run: async () => ({ text: "ok", transcription_info: { duration: 1 } }) }, db: d1, meter: () => {} };
  const realNow = Date.now;
  // (what is gone has no timers either)
  const realTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => (ms === 3 * 60_000 ? 0 : realTimeout(fn, ms, ...a));
  for (let i = 0; i < 2; i++) runAppAi(gone, who, WHISPER, { audio: mp3(100) }).catch(() => {});
  await assert.rejects(runAppAi(fine, who, WHISPER, { audio: mp3(100) }), /At most 2 recordings/);
  try {
    Date.now = () => realNow() + 3 * 60_000 + 5000;
    for (let i = 0; i < 3; i++) await runAppAi(fine, who, WHISPER, { audio: mp3(100) });
  } finally {
    globalThis.setTimeout = realTimeout;
    Date.now = realNow;
  }
});

await test("AI speech to text: a slow upload gets 15 minutes and takes no model place; the model gets 3: then it is stopped with a clear error, nothing charged, its place free", async () => {
  const { d1 } = fakeD1();
  const who = { companyId: "long", tier: "paid" as const };
  const metered: number[] = [];
  const signals: AbortSignal[] = [];
  const hangs = { ai: { run: (_m: string, _i: any, o?: any) => (signals.push(o.signal), new Promise<unknown>(() => {})) }, db: d1, meter: (n: number) => void metered.push(n) };
  const fine = { ai: { run: async () => ({ text: "ok", transcription_info: { duration: 1 } }) }, db: d1, meter: () => {} };
  const realTimeout = globalThis.setTimeout;
  const realNow = Date.now;
  let later = 0;
  const stops: { ms: number; stop: () => void }[] = [];
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => (ms && ms >= 60_000 ? (stops.push({ ms, stop: fn }), 0) : realTimeout(fn, ms, ...a));
  Date.now = () => realNow() + later;
  const tick = () => new Promise((r) => realTimeout(r, 5));
  const uploading = () => {
    const u = { cancelled: false } as { cancelled: boolean; send: ReadableStreamDefaultController<Uint8Array>; body: ReadableStream<Uint8Array> };
    u.body = new ReadableStream<Uint8Array>({ start: (c) => void (u.send = c), cancel: () => void (u.cancelled = true) });
    return u;
  };
  try {
    // Uploads of 190 and 600 seconds, and one that never ends; others are transcribed meanwhile
    const ups = [uploading(), uploading(), uploading()];
    const [a, b, c] = ups.map((u) => runAppAi(fine, who, WHISPER, { audio: u.body }).catch((e) => e));
    await tick();
    assert.deepEqual(stops.map((x) => x.ms / 60_000), [15, 15, 15]);
    for (const [i, at] of [190_000, 600_000].entries()) {
      later = at;
      await runAppAi(fine, who, WHISPER, { audio: mp3(100) });
      ups[i].send.enqueue(mp3(100));
      ups[i].send.close();
    }
    assert.deepEqual([(await a).text, (await b).text], ["ok", "ok"]);
    later = 900_000;
    stops[2].stop();
    assert.match((await c).message, /^Uploading the audio took over 15 minutes and was stopped/);
    assert.equal(ups[2].cancelled, true, "the rest isn't read");
    // At most 8 uploads at once
    const many = Array.from({ length: 8 }, uploading);
    const all = many.map((u) => runAppAi(fine, who, WHISPER, { audio: u.body }));
    await assert.rejects(runAppAi(fine, who, WHISPER, { audio: uploading().body }), /At most 8 recordings are uploaded at once/);
    // The model's 3 minutes: from its start; until then it holds its place
    for (const u of many) u.send.enqueue(mp3(100));
    for (const [i, u] of many.entries()) {
      u.send.close();
      assert.equal(((await all[i]) as any).text, "ok");
    }
    stops.length = 0;
    const slow = [1, 2].map(() => runAppAi(hangs, who, WHISPER, { audio: mp3(100) }).catch((e) => e));
    await tick();
    later += 179_000;
    await assert.rejects(runAppAi(fine, who, WHISPER, { audio: mp3(100) }), /At most 2 recordings are transcribed/);
    later += 1_000;
    for (const x of stops) if (x.ms === 3 * 60_000) x.stop();
    for (const e of await Promise.all(slow)) {
      assert.match(e.message, /^The transcription took over 3 minutes and was stopped: send a shorter recording/);
      assert.deepEqual([e.status, e.code], [504, "timeout"]);
    }
    assert.ok(signals.length === 2 && signals.every((x) => x.aborted), "the model's calls are told to stop");
    assert.equal(((await runAppAi(fine, who, WHISPER, { audio: mp3(100) })) as any).text, "ok", "places free");
    assert.deepEqual(metered, []);
  } finally {
    globalThis.setTimeout = realTimeout;
    Date.now = realNow;
  }
});

await test("AI speech to text: at most 2 recordings at once per company (memory); the slot comes back after each call, failed ones too", async () => {
  const { d1 } = fakeD1();
  const gates: (() => void)[] = [];
  const slow = { run: () => new Promise<unknown>((r) => gates.push(() => r({ text: "ok", transcription_info: { duration: 1 } }))) };
  const deps = { ai: slow, db: d1, meter: () => {} };
  const a = runAppAi(deps, caller, WHISPER, { audio: mp3(100) });
  const b = runAppAi(deps, caller, NOVA, { audio: mp3(100) });
  await assert.rejects(runAppAi(deps, caller, WHISPER, { audio: mp3(100) }), /At most 2 recordings are transcribed at once/);
  assert.equal(AI_AUDIO_CONCURRENCY, 2);
  // Another company, and text, aren't held up
  const other = runAppAi(deps, { companyId: "other", tier: "paid" }, WHISPER, { audio: mp3(100) });
  await runAppAi({ ai: { run: async () => ({ response: "x" }) }, db: d1, meter: () => {} }, caller, TEXT, { prompt: "hi" });
  while (gates.length < 3) await new Promise((r) => setTimeout(r, 1));
  gates.forEach((g) => g());
  await Promise.all([a, b, other]);
  // Free again; a refused call (too big) gives its slot back too
  await assert.rejects(runAppAi(deps, caller, WHISPER, { audio: new Uint8Array(AI_MAX_AUDIO_BYTES + 1) }), /over 5 MB/);
  await assert.rejects(runAppAi(deps, caller, WHISPER, { audio: new Uint8Array(AI_MAX_AUDIO_BYTES + 1) }), /over 5 MB/);
  const c = runAppAi(deps, caller, WHISPER, { audio: mp3(100) });
  while (gates.length < 4) await new Promise((r) => setTimeout(r, 1));
  gates[3]();
  await c;
});

await test("AI errors: the app gets the status or code only; our logs too (a provider's message can quote the prompt)", async () => {
  assert.equal(failureText("5007: model overloaded, internal host gpu-17"), "AI: the model failed (5007). Try again, or try another model.");
  assert.equal(failureText("529: {\"error\":\"overloaded\"}"), "AI: the model failed (529). Try again, or try another model.");
  assert.equal(failureText("something odd at /internal/path"), "AI: the model failed. Try again, or try another model.");
  const { d1 } = fakeD1();
  const errors: string[] = [];
  const orig = console.error;
  console.error = (s: string) => void errors.push(String(s));
  try {
    await assert.rejects(
      runAppAi({ ai: { run: async () => { throw new Error("3010: Invalid input at internal-host-9"); } }, db: d1, meter: () => {} }, { ...caller, app: "chat" }, TEXT, { prompt: "x" }),
      (e: Error) => !/internal-host/.test(e.message) && /\(3010\)/.test(e.message)
    );
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((l) => l.includes('"3010"') && l.includes('"app":"chat"')), "the code in our logs");
  assert.ok(!errors.some((l) => l.includes("internal-host-9")), "not the message");
});

await test("AI text to speech (Aura 2): off until AI_TTS; then text up to 2,000 characters, its speakers, encodings, sample and bit rates; metered per character; the audio comes back as bytes", async () => {
  // Off: refused like any unknown model, not listed
  assert.match((checkAiInputs(AURA, { text: "hi" }) as any).error, /isn't available/);
  assert.ok(!(checkAiInputs(AURA, { text: "hi" }) as any).error.split("Models:")[1].includes("aura"), "not offered in the list either");
  assert.ok(!aiModelList().some((m: any) => m.kind === "tts"));
  const { d1, count } = fakeD1();
  await assert.rejects(runAppAi({ ai: { run: async () => assert.fail("must not run") }, db: d1, meter: () => {} }, caller, AURA, { text: "hi" }), /isn't available/);
  // On
  const on = { tts: true };
  const tts = (inputs: unknown, model = AURA) => checkAiInputs(model, inputs, on);
  const ok = tts({ text: "Hello there", speaker: "luna", encoding: "mp3", sample_rate: 24000, bit_rate: 48000 });
  assert.ok(!("error" in ok) && ok.most.chars === 11, (ok as any).error);
  assert.ok(!("error" in tts({ text: "x".repeat(AI_MAX_TTS_CHARS) })));
  assert.match((tts({ text: "x".repeat(AI_MAX_TTS_CHARS + 1) }) as any).error, /at most 2,000 characters/);
  assert.match((tts({ text: "hi", speaker: "aquila" }) as any).error, /speaker is one of/);
  assert.ok(!("error" in tts({ text: "hola", speaker: "aquila" }, "@cf/deepgram/aura-2-es")), "Spanish speakers on the Spanish model");
  assert.match((tts({ text: "hi", encoding: "wma" }) as any).error, /encoding is one of/);
  assert.match((tts({ text: "hi", sample_rate: 12345 }) as any).error, /sample_rate is one of/);
  assert.match((tts({ text: "hi", sample_rate: 1e9 }) as any).error, /sample_rate is one of/);
  assert.match((tts({ text: "hi", bit_rate: 1e9 }) as any).error, /bit_rate is a whole number from 4,000 to 192,000/);
  assert.match((tts({ text: "  " }) as any).error, /words to read aloud/);
  assert.match((tts({ prompt: "hi" }) as any).error, /Not available: prompt/);
  near(neuronsFor(AURA, { chars: 1000 }), 2727.27, "2,727.27 neurons per 1,000 characters ($0.03)");
  const metered: number[] = [];
  const audio = new Uint8Array([0xff, 0xfb, 1, 2, 3]);
  const ai = { run: async () => new Response(audio).body };
  const out = await runAppAi({ ai, db: d1, meter: (n) => metered.push(n), tts: true }, caller, AURA, { text: "Héllo 🙂" });
  assert.ok(out instanceof Uint8Array && out.length === 5, "bytes, ready for new Response(out)");
  near(metered[0], (7 * 2727.27) / 1000, "7 characters (an emoji is one)");
  assert.equal(count("app_ai:c1"), Math.ceil((7 * 2727.27) / 1000));
  assert.ok(aiModelList(undefined, on).some((m: any) => m.id === AURA));
});

await test("AI budget per kind: a call that could cost more than the day allows is refused before it runs (audio, images, speech alike)", async () => {
  const { d1 } = fakeD1();
  let runs = 0;
  const ai = {
    run: async () => {
      runs++;
      return { text: "x" };
    }
  };
  const free = { companyId: "f1", tier: "free" as const };
  // 1 MB of MP3 is taken at 26.7 minutes (5 kbit/s): 12,607 neurons with Nova-3, over a free day
  const nova = Math.ceil((1_000_000 / AUDIO_BYTES_PER_MINUTE) * 472.73);
  assert.equal(nova, 12_607);
  await assert.rejects(runAppAi({ ai, db: d1, meter: () => {} }, free, NOVA, { audio: mp3(1_000_000) }), /could use 12,607 neurons, more than the daily 10,000/);
  // 5 MB with Whisper is 6,520
  await runAppAi({ ai, db: d1, meter: () => {} }, free, WHISPER, { audio: mp3(AI_MAX_AUDIO_BYTES) });
  assert.equal(runs, 1, "the refused call never ran");
  // Text to speech: 2,000 characters is 5,455 neurons; the second of the day is refused
  const tts = { run: async () => new Uint8Array(1) };
  await runAppAi({ ai: tts, db: d1, meter: () => {}, tts: true }, { companyId: "f2", tier: "free" }, AURA, { text: "x".repeat(2000) });
  await assert.rejects(runAppAi({ ai: tts, db: d1, meter: () => {}, tts: true }, { companyId: "f2", tier: "free" }, AURA, { text: "x".repeat(2000) }), /daily AI limit/);
});


await test("AI models(): every model with the price of its kind", () => {
  const list = aiModelList(undefined, { tts: true }) as any[];
  assert.equal(list.length, Object.keys(AI_MODELS).length, "no frontier models while the gateway is off");
  assert.equal(aiModelList().length, availableModels().length, "read aloud only with AI_TTS");
  const by = (id: string) => list.find((m) => m.id === id);
  assert.equal(by(WHISPER).usdPerAudioMinute, 0.00051);
  assert.equal(by(NOVA).usdPerAudioMinute, 0.0052);
  assert.equal(by(AURA).usdPer1000Characters, 0.03);
  assert.ok(by(AURA).speakers.includes("luna"));
  assert.equal(by(VISION).kind, "vision");
  assert.equal(by(VISION).usdPerMillionInputTokens, 0.1);
  assert.equal(by(VISION).usdPerMillionOutputTokens, 0.3);
  assert.ok(by(VISION).usdPerImageAtMost > 0 && by(VISION).usdPerImageAtMost < 0.001);
  assert.equal(by("@cf/openai/gpt-oss-120b").usdPerMillionInputTokens, 0.35);
  assert.equal(by("@cf/openai/gpt-oss-120b").usdPerMillionOutputTokens, 0.75);
});

// ---------- env.AI: frontier models through AI Gateway (off until set up) ----------

const SONNET = "anthropic/claude-sonnet-5.5";
const HAIKU = "anthropic/claude-haiku-5.5";
const GPT = "openai/gpt-5.5";
const GEMINI = "google/gemini-3.1-pro";

await test("AI frontier: off unless AI_GATEWAY_ID is set (and a half-done other-account setup stays off); then listed with the provider's price plus 5%", async () => {
  assert.equal(frontierConfig({}), undefined);
  assert.equal(frontierConfig({ AI_GATEWAY_ID: " " }), undefined);
  assert.deepEqual(frontierConfig({ AI_GATEWAY_ID: "apps" }), { gatewayId: "apps" });
  assert.equal(frontierConfig({ AI_GATEWAY_ID: "apps", AI_GATEWAY_ACCOUNT_ID: "acc" }), undefined, "an account without its token");
  assert.deepEqual(frontierConfig({ AI_GATEWAY_ID: "apps", AI_GATEWAY_ACCOUNT_ID: "acc", AI_GATEWAY_TOKEN: "t" }), { gatewayId: "apps", accountId: "acc", token: "t" });
  // Off: not listed, refused like any unknown model, nothing runs
  const { d1 } = fakeD1();
  const ai = { run: async () => assert.fail("must not run") };
  await assert.rejects(runAppAi({ ai, db: d1, meter: () => {} }, caller, SONNET, { prompt: "hi" }), /isn't available/);
  assert.ok(!aiModelList().some((m: any) => m.id === SONNET));
  // On: listed with the fee
  const list = aiModelList({ gatewayId: "apps" }) as any[];
  const sonnet = list.find((m) => m.id === SONNET);
  assert.equal(sonnet.usdPerMillionInputTokens, 2.1);
  assert.equal(sonnet.usdPerMillionOutputTokens, 10.5);
  const haiku = list.find((m) => m.id === HAIKU);
  assert.equal(haiku.longPromptFromTokens, 100_000);
  assert.equal(haiku.longUsdPerMillionOutputTokens, 2.625);
  for (const id of Object.keys(FRONTIER_MODELS)) assert.ok(list.some((m) => m.id === id), id);
});

await test("AI frontier: priced per million tokens from the providers' pages, long prompts at the long price, plus Unified Billing's 5%, in neurons", () => {
  near(frontierUsd(SONNET, 1e6, 1e6, false), 12, "Sonnet 5.5: $2 in, $10 out");
  near(frontierUsd(SONNET, 1e6, 1e6), 12.6, "with the 5% fee");
  near(frontierUsd(HAIKU, 100_000, 1e6, false), 0.01 + 0.5, "Haiku 5.5 at 100,000 tokens: the short price");
  near(frontierUsd(HAIKU, 100_001, 0, false), (100_001 * 0.5) / 1e6, "over 100,000: the long price");
  near(frontierUsd(GPT, 272_000, 0, false), 1.36, "GPT-5.5 up to 272K: $5");
  near(frontierUsd(GPT, 272_001, 1e6, false), (272_001 * 10) / 1e6 + 45, "past it: $10 and $45");
  near(frontierUsd(GEMINI, 200_001, 0, false), (200_001 * 4) / 1e6, "Gemini 3.1 Pro over 200k: $4");
  near(frontierNeurons(SONNET, 1e6, 0), (2 * 1.05) / NEURON_USD, "in neurons");
  assert.equal(UNIFIED_BILLING_FEE, 0.05);
});

await test("AI frontier (binding): the gateway and the company's metadata on the call; Claude gets Anthropic's shape; the answer reads like a Workers AI text model; metered and reconciled", async () => {
  const { d1, count } = fakeD1();
  const metered: number[] = [];
  const asked: any[] = [];
  const logs: string[] = [];
  const origLog = console.log;
  const waits: Promise<unknown>[] = [];
  const ai: any = {
    // Another call in this isolate set the shared id: never read
    aiGatewayLogId: "someone-elses-log",
    run: async (model: string, inputs: any, options: any) => {
      asked.push({ model, inputs, options });
      return Response.json({ content: [{ type: "text", text: "Hello from Claude" }], usage: { input_tokens: 1000, output_tokens: 500 } }, { headers: { "cf-aig-log-id": "log-1" } });
    },
    gateway: (id: string) => ({ getLog: async (logId: string) => (assert.equal(id, "apps"), assert.equal(logId, "log-1"), { cost: 0.0069 }) })
  };
  console.log = (s: string) => void logs.push(String(s));
  try {
    const out: any = await runAppAi(
      { ai, db: d1, meter: (n) => metered.push(n), frontier: { gatewayId: "apps" }, waitUntil: (p) => waits.push(p), wait: async () => {} },
      { ...caller, app: "chat" },
      SONNET,
      { messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }], max_tokens: 800 }
    );
    await Promise.all(waits);
    assert.equal(out.response, "Hello from Claude");
    assert.deepEqual(out.usage, { prompt_tokens: 1000, completion_tokens: 500 });
    assert.deepEqual(asked[0].options, { gateway: { id: "apps", metadata: { companyId: "c1", app: "chat" } }, returnRawResponse: true, extraHeaders: { "cf-aig-collect-log-payload": "false" } });
    // 800 is raised to the floor: room for the thinking before the answer
    assert.deepEqual(asked[0].inputs, { messages: [{ role: "user", content: "Hi" }], system: "Be brief.", max_tokens: FRONTIER_MIN_MAX_TOKENS });
    const usd = (1000 * 2 + 500 * 10) / 1e6;
    near(metered[0], (usd * 1.05) / NEURON_USD, "the provider's price plus 5%, in neurons");
    assert.equal(count("app_ai:c1"), Math.ceil((usd * 1.05) / NEURON_USD));
    const line = JSON.parse(logs.find((l) => l.includes("ai_gateway_cost"))!).ai_gateway_cost;
    assert.deepEqual(line, { model: SONNET, company: "c1", app: "chat", log: "log-1", ours_usd: 0.007, gateway_usd: 0.0069, diff_usd: 0.0001 });
    assert.equal(metered.length, 1, "the gateway's cost is logged, never billed");
  } finally {
    console.log = origLog;
  }
  // OpenAI: max_completion_tokens; temperature refused (its reasoning models take only the default)
  const gpt: any[] = [];
  const oa = { run: async (_m: string, inputs: any) => (gpt.push(inputs), Response.json({ success: true, result: { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } })) };
  const out2: any = await runAppAi({ ai: oa, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, GPT, { prompt: "hi" });
  assert.equal(out2.response, "ok");
  assert.deepEqual(gpt[0], { messages: [{ role: "user", content: "hi" }], max_completion_tokens: 1024 });
  await assert.rejects(runAppAi({ ai: oa, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, GPT, { prompt: "hi", temperature: 1 }), /temperature isn't available for OpenAI/);
  // Claude 5.5 takes only the default temperature and top_p too (else the provider's 400): refused before anything runs
  const never = { run: async () => assert.fail("must not run") };
  for (const id of [SONNET, HAIKU]) {
    await assert.rejects(runAppAi({ ai: never, db: d1, meter: () => assert.fail("not metered"), frontier: { gatewayId: "apps" } }, caller, id, { prompt: "hi", temperature: 0.2 }), /temperature isn't available for Claude's models: leave it out/);
    await assert.rejects(runAppAi({ ai: never, db: d1, meter: () => assert.fail("not metered"), frontier: { gatewayId: "apps" } }, caller, id, { prompt: "hi", top_p: 0.9 }), /top_p isn't available for Claude's models: leave it out/);
  }
  // Gemini takes them; a max_tokens above the floor is kept
  const gem: any[] = [];
  const gg = { run: async (_m: string, inputs: any) => (gem.push(inputs), Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } })) };
  await runAppAi({ ai: gg, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, GEMINI, { prompt: "hi", temperature: 0.2, top_p: 0.9, max_tokens: 2000 });
  assert.deepEqual(gem[0], { messages: [{ role: "user", content: "hi" }], temperature: 0.2, top_p: 0.9, max_tokens: 2000 });
  // A small max_tokens can't leave no room for the answer after the thinking: raised to the floor (every provider)
  await runAppAi({ ai: oa, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, GPT, { prompt: "hi", max_tokens: 20 });
  assert.equal(gpt[gpt.length - 1].max_completion_tokens, FRONTIER_MIN_MAX_TOKENS);
  assert.equal(FRONTIER_MIN_MAX_TOKENS, 1024);
  const listed = (aiModelList({ gatewayId: "apps" }) as any[]).filter((m) => Object.prototype.hasOwnProperty.call(FRONTIER_MODELS, m.id));
  assert.ok(listed.length === Object.keys(FRONTIER_MODELS).length && listed.every((m) => m.minMaxTokens === FRONTIER_MIN_MAX_TOKENS), "models() says so");
  // Only text, only these keys
  await assert.rejects(runAppAi({ ai: oa, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, SONNET, { prompt: "hi", tools: [] }), /Not available: tools/);
  await assert.rejects(runAppAi({ ai: oa, db: d1, meter: () => {}, frontier: { gatewayId: "apps" } }, caller, SONNET, imageMsg(png(10))), /content is text/);
  // Gemini's own shape is read too
  const g = parseFrontierOutput(GEMINI, { candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "Answer" }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 7 } });
  assert.deepEqual(g, { response: "Answer", usage: { prompt_tokens: 10, completion_tokens: 10 }, model: GEMINI });
  // Gemini over chat completions: thinking left out of completion_tokens is in total_tokens
  assert.equal(parseFrontierOutput(GEMINI, { choices: [{ message: { content: "A" } }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 40 } }).usage.completion_tokens, 30);
  assert.equal(parseFrontierOutput(GEMINI, { choices: [{ message: { content: "A" } }], usage: { prompt_tokens: 10, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 20 } } }).usage.completion_tokens, 23);
  assert.equal(parseFrontierOutput(GPT, { choices: [{ message: { content: "A" } }], usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40, completion_tokens_details: { reasoning_tokens: 20 } } }).usage.completion_tokens, 30, "OpenAI counts reasoning in already");
  assert.equal(bindingBody(GEMINI, { messages: [{ role: "user", content: "x" }], max_tokens: 5 }).max_tokens, 5);
});

await test("AI frontier (another account): the REST API with the token, gateway and metadata headers; the log id from the answer; a failure gives the reservation back; the daily limit applies", async () => {
  const { d1, count } = fakeD1();
  const calls: { url: string; init: any }[] = [];
  const logs: string[] = [];
  const origLog = console.log;
  const fakeFetch = (async (url: string, init: any) => {
    calls.push({ url, init });
    if (url.includes("/ai-gateway/gateways/")) return Response.json({ success: true, result: { cost: 0.01 } });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }), { headers: { "cf-aig-log-id": "L9" } });
  }) as unknown as typeof fetch;
  const cfg = { gatewayId: "apps", accountId: "acc1", token: "tok" };
  const waits: Promise<unknown>[] = [];
  console.log = (s: string) => void logs.push(String(s));
  try {
    // No AI binding needed on this path
    const out: any = await runAppAi({ ai: undefined, db: d1, meter: () => {}, frontier: cfg, fetch: fakeFetch, waitUntil: (p) => waits.push(p), wait: async () => {} }, { ...caller, app: "bot" }, SONNET, { prompt: "hi" });
    await Promise.all(waits);
    assert.equal(out.response, "Hi");
  } finally {
    console.log = origLog;
  }
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc1/ai/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer tok");
  assert.equal(calls[0].init.headers["cf-aig-gateway-id"], "apps");
  assert.equal(calls[0].init.headers["cf-aig-collect-log-payload"], "false", "no prompts or answers kept in the gateway's log");
  assert.deepEqual(JSON.parse(calls[0].init.headers["cf-aig-metadata"]), { companyId: "c1", app: "bot" });
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: SONNET, messages: [{ role: "user", content: "hi" }], max_tokens: 1024 });
  assert.equal(calls[1].url, "https://api.cloudflare.com/client/v4/accounts/acc1/ai-gateway/gateways/apps/logs/L9");
  const line = JSON.parse(logs.find((l) => l.includes("ai_gateway_cost"))!).ai_gateway_cost;
  assert.equal(line.gateway_usd, 0.01);
  near(line.ours_usd, (100 * 2 + 10 * 10) / 1e6, "ours, without the fee");
  // A token without AI Gateway Read: the cost check is skipped at once (one try), the call is fine
  const noRead: string[] = [];
  let logReads = 0;
  const forbidden = (async (url: string) => {
    if (url.includes("/ai-gateway/gateways/")) return logReads++, new Response("forbidden", { status: 403 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { headers: { "cf-aig-log-id": "L10" } });
  }) as unknown as typeof fetch;
  const waits2: Promise<unknown>[] = [];
  console.log = (s: string) => void noRead.push(String(s));
  try {
    const out: any = await runAppAi({ ai: undefined, db: d1, meter: () => {}, frontier: cfg, fetch: forbidden, waitUntil: (p) => waits2.push(p), wait: async () => {} }, caller, SONNET, { prompt: "hi" });
    await Promise.all(waits2);
    assert.equal(out.response, "Hi");
  } finally {
    console.log = origLog;
  }
  assert.equal(logReads, 1, "no retry on 403");
  const skipped = JSON.parse(noRead.find((l) => l.includes("ai_gateway_cost"))!).ai_gateway_cost;
  assert.equal(skipped.gateway_usd, null);
  assert.match(skipped.skipped, /AI Gateway Read/);
  // A failure: everything given back
  const before = count("app_ai:c1");
  const failing = (async () => new Response("overloaded", { status: 529 })) as unknown as typeof fetch;
  await assert.rejects(runAppAi({ ai: undefined, db: d1, meter: () => assert.fail("not metered"), frontier: cfg, fetch: failing }, caller, SONNET, { prompt: "hi" }), /AI: the model failed \(529\). Try again/);
  assert.equal(count("app_ai:c1"), before);
  // Free: 100,000 characters to Sonnet with 4,096 out is over a free day
  await assert.rejects(
    runAppAi({ ai: undefined, db: d1, meter: () => {}, frontier: cfg, fetch: fakeFetch }, { companyId: "f9", tier: "free" }, SONNET, { prompt: "x".repeat(99_000), max_tokens: 4096 }),
    /more than the daily 10,000/
  );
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
  assert.match(desc, /10 on the free plan, 200 on a paid plan, shared with the company's apps/);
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
    // A Build connection (Jan builds v1): only the site's own page; trials not at all
    const build = (a: object) => buildRefuses({ client_id: BUILD_CLIENT_ID }, "writeFile", { title: "apps/site/og.png", ...a });
    assert.deepEqual([build({ screenshotOf: "site" }), build({ screenshotOf: "https://example.com/" })], [false, true]);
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
  assert.match((parseAppSettings('{"vectorize": true}') as any).error, /only "secrets", "crons", "stripe", "email", "ai", "browser", "auth", "meet", "sitemap", "phone", "places", "domains", "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects" and "entry" are read/);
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
    assert.match(d.browser, /env\.BROWSER\.pdf/);
    const t: any = await c.apps.test({ name: "helper", path: "/" }, "acme");
    assert.equal(t.status, 200, t.body + (t.error || ""));
    assert.deepEqual(JSON.parse(t.body), { ai: "object", browser: "object", out: { response: "@cf/mistralai/mistral-small-3.1-24b-instruct:hi" } });
    assert.deepEqual(props[0], { companyId: "c1", app: "helper", env: "preview", tier: "paid" }, "props fixed by OpenPolsia");
    const pdf: any = await c.apps.test({ name: "helper", path: "/pdf" }, "acme");
    assert.equal(pdf.body, "%PDF");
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
