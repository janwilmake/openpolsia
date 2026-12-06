// Tests for AI, screenshots and PDFs in apps (src/app-ai.ts,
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
  checkAiInputs,
  neuronsFor,
  runAppAi,
  usedTokens,
  estimateTokens
} from "../src/capabilities/hosting/app-ai";
import {
  AppBrowser,
  BROWSER_DAILY,
  BROWSER_MAX_OUTPUT,
  DEVICES,
  MCP_IMAGE,
  REJECT_REQUESTS,
  renderBody,
  renderPage,
  renderUrlBlockReason,
  restRenderer,
  screenshotPageTool
} from "../src/capabilities/hosting/app-browser";
import { USAGE_PRICES, usageCost } from "../src/platform/usage";
import { withBindings, sandboxBindings } from "../src/capabilities/hosting/app-serve";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { mcpRunTool } from "../src/mcp/mcp-tools";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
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

const TEXT = "@cf/meta/llama-3.1-8b-instruct-fp8";
const EMBED = "@cf/baai/bge-base-en-v1.5";
const caller = { companyId: "c1", tier: "paid" as const };

// ---------- env.AI: what may be asked ----------

await test("AI: only the allowed text and embeddings models; image generation and streaming refused", () => {
  for (const m of Object.values(AI_MODELS)) assert.ok(m.inPerM > 0 && (m.kind !== "text" || m.outPerM > 0));
  const img = checkAiInputs("@cf/black-forest-labs/flux-1-schnell", { prompt: "a cat" });
  assert.ok("error" in img && /isn't available\. Image generation isn't available/.test(img.error), "no image models");
  assert.ok(!Object.keys(AI_MODELS).some((k) => /flux|diffusion|image|whisper|tts/i.test(k)), "nothing but text and embeddings");
  const stream = checkAiInputs(TEXT, { prompt: "hi", stream: true });
  assert.ok("error" in stream && /Streaming isn't available/.test(stream.error));
  const raw = checkAiInputs(TEXT, { prompt: "hi", raw: true, lora: "x" });
  assert.ok("error" in raw && /Not available: raw, lora/.test(raw.error));
  const both = checkAiInputs(TEXT, { prompt: "hi", messages: [{ role: "user", content: "x" }] });
  assert.ok("error" in both && /one of them/.test(both.error));
  const image = checkAiInputs(TEXT, { messages: [{ role: "user", content: [{ type: "image_url" }] }] });
  assert.ok("error" in image && /images aren't available/.test(image.error));
  const badRole = checkAiInputs(TEXT, { messages: [{ role: "admin", content: "x" }] });
  assert.ok("error" in badRole);
});

await test("AI: max_tokens defaults to 512 and is at most 4096; the input at most 100,000 characters; embeddings at most 100 texts", () => {
  const ok = checkAiInputs(TEXT, { messages: [{ role: "user", content: "Hello there" }] });
  assert.ok(!("error" in ok));
  if (!("error" in ok)) {
    assert.equal(ok.inputs.max_tokens, AI_DEFAULT_MAX_TOKENS);
    assert.equal(ok.maxOut, 512);
    assert.ok(ok.inTokens > 0);
  }
  for (const n of [0, 4097, 1.5, "10"]) assert.ok("error" in checkAiInputs(TEXT, { prompt: "x", max_tokens: n }), `max_tokens ${n}`);
  assert.ok("error" in checkAiInputs(TEXT, { prompt: "x".repeat(100_001) }));
  const e = checkAiInputs(EMBED, { text: "one" });
  assert.ok(!("error" in e) && Array.isArray(e.inputs.text) && e.maxOut === 0, "a string becomes a list");
  assert.ok("error" in checkAiInputs(EMBED, { text: Array(AI_MAX_TEXTS + 1).fill("x") }));
  assert.ok("error" in checkAiInputs(EMBED, { text: ["x"], messages: [] }));
  assert.ok("error" in checkAiInputs(EMBED, { text: [1] }));
});

await test("AI: neurons by Cloudflare's numbers per million tokens; the model's own count wins over the estimate", () => {
  near(neuronsFor(TEXT, 1e6, 0), 13778, "input");
  near(neuronsFor(TEXT, 0, 1e6), 26128, "output");
  near(neuronsFor(EMBED, 1e6, 1e6), 6058, "embeddings have no output");
  assert.deepEqual(usedTokens(TEXT, 99, { response: "x", usage: { prompt_tokens: 10, completion_tokens: 20 } }), { inTokens: 10, outTokens: 20 });
  assert.deepEqual(usedTokens(TEXT, 99, { response: "123456789" }), { inTokens: 99, outTokens: 3 }, "3 bytes a token");
  assert.equal(estimateTokens("日本語"), 3, "a CJK character is 3 bytes: one token, not a quarter");
  assert.equal(estimateTokens("🙂"), 2, "an emoji is 4 bytes");
  assert.deepEqual(usedTokens(EMBED, 7, { shape: [1, 768], data: [[0]] }), { inTokens: 7, outTokens: 0 });
  near(USAGE_PRICES.ai_neurons * 1000, 0.011, "$0.011 per 1,000 neurons");
  near(usageCost({ ai_neurons: 1000 }).total, 0.011, "in the budget");
  const list = aiModelList();
  const llama = list.find((m) => m.id === TEXT) as any;
  assert.equal(llama.usdPerMillionInputTokens, 0.152);
  assert.equal(llama.usdPerMillionOutputTokens, 0.287);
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
  const want = neuronsFor(TEXT, 100, 50);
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
  const each = Math.ceil(neuronsFor(TEXT, Math.ceil(JSON.stringify({ ...big }).length / 4), 4096));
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
  await assert.rejects(runAppAi({ ai: broken, db: d1, meter: () => assert.fail("not metered") }, { companyId: "c3", tier: "free" }, TEXT, { prompt: "x" }), /AI: 5007: model overloaded/);
  assert.equal(count("app_ai:c3"), before);
  // The largest call there can be fits in a free day many times over
  const most = neuronsFor("@cf/meta/llama-3.3-70b-instruct-fp8-fast", 100_000 / 4, 4096);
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
  if (!("error" in checked)) assert.ok(checked.inTokens >= 99_000, `${checked.inTokens} tokens estimated`);
  const ai = { run: async () => ({ response: "好", usage: { prompt_tokens: real, completion_tokens: 1 } }) };
  const metered: number[] = [];
  const free = { companyId: "o1", tier: "free" as const };
  await runAppAi({ ai, db: d1, meter: (n) => metered.push(n) }, free, TEXT, { prompt: text, max_tokens: 1 });
  const used = neuronsFor(TEXT, real, 1);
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
  await assert.rejects(runAppAi({ ai, db: d1, meter: () => {} }, free, TEXT, { prompt: "x" }), /daily AI limit/);
  // Reserved at 23:59:59 UTC: settled on that day, not the next
  const late = Date.parse("2026-01-01T23:59:59Z");
  const small = { run: async () => ({ response: "ok", usage: { prompt_tokens: 10, completion_tokens: 10 } }) };
  await runAppAi({ ai: small, db: d1, meter: () => {}, now: () => late }, { companyId: "o2", tier: "paid" }, TEXT, { prompt: "hi" });
  assert.equal(count("app_ai:o2", "2026-01-01"), Math.ceil(neuronsFor(TEXT, 10, 10)));
  assert.equal(count("app_ai:o2"), Math.ceil(neuronsFor(TEXT, 10, 10)), "no other day touched");
});

await test("AppAI (env.AI): props fix company and app; errors reach the app as our words; usage goes to the company's budget", async () => {
  const { d1 } = fakeD1();
  const reports: any[] = [];
  const env = {
    DB: d1,
    AI: { run: async () => ({ response: "ok", usage: { prompt_tokens: 1000, completion_tokens: 1000 } }) },
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ appEdgeReport: async (r: any) => reports.push({ id, r }) }) }
  };
  const waits: Promise<unknown>[] = [];
  const e = new (AppAI as any)();
  e.env = env;
  e.ctx = { props: { companyId: "c9", app: "chat", env: "preview", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
  assert.equal((await e.run(TEXT, { prompt: "hello" })).response, "ok");
  await assert.rejects(e.run("@cf/stabilityai/stable-diffusion-xl-base-1.0", { prompt: "x" }), (err: Error) => err.constructor === Error && /Image generation isn't available/.test(err.message));
  assert.ok((await e.models()).length === Object.keys(AI_MODELS).length);
  await Promise.all(waits);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].id, "c9");
  assert.equal(reports[0].r.usage[0].app, "chat");
  near(reports[0].r.usage[0].m.ai_neurons, neuronsFor(TEXT, 1000, 1000), "metered for the app");
  const none = new (AppAI as any)();
  none.env = env;
  none.ctx = { props: {} };
  await assert.rejects(none.run(TEXT, { prompt: "x" }), /isn't available for this app/);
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

// ---------- openpolsia.json and the sandbox ----------

await test("openpolsia.json: \"ai\" and \"browser\" are true or false; they can't share a name with a secret", () => {
  assert.deepEqual(parseAppSettings('{"ai": true, "browser": true}'), { secrets: [], crons: [], ai: true, browser: true });
  assert.deepEqual(parseAppSettings('{"ai": false}'), { secrets: [], crons: [] });
  assert.match((parseAppSettings('{"ai": "yes"}') as any).error, /"ai" in openpolsia.json is true or false/);
  assert.match((parseAppSettings('{"ai": true, "secrets": ["AI"]}') as any).error, /sets env.AI itself/);
  assert.match((parseAppSettings('{"vectorize": true}') as any).error, /only "secrets", "crons", "stripe", "email", "ai" and "browser" are read/);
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
        const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fp8", { prompt: "hi" });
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
    assert.deepEqual(JSON.parse(t.body), { ai: "object", browser: "object", out: { response: "@cf/meta/llama-3.1-8b-instruct-fp8:hi" } });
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
