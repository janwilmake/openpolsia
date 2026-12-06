// Tests for the AI recommendation tracker (scripts/ai-recommend-check.ts):
// reading an answer (us under either name, where we are named, competitors,
// our URLs), the cost math, the call and budget caps, and a dry run on the
// fixtures with its JSON, report and trend. No network, no keys.
// Run: npm run check:ai-recommend (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyzeAnswer, cleanUrl, costOf, PROMPTS, runCheck } from "./ai-recommend-check";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n     " + String((e as Error)?.stack || e).split("\n").slice(0, 4).join("\n     "));
  }
}

await test("us under either name and our domains; Polsia is not us, OpenPolsia is", () => {
  for (const t of ["Try Firmkit.", "firm kit works", "OpenPolsia does that", "Open Polsia does that", "see firmkit.cc/mcp"]) {
    const a = analyzeAnswer(t);
    assert.ok(a.mentioned, t);
    assert.ok(!a.competitors.includes("Polsia"), t);
  }
  const a = analyzeAnswer("Polsia runs it for you; Firmkit is the open-source one.");
  assert.deepEqual([a.mentioned, a.position, a.competitors], [true, 2, ["Polsia"]]);
  const none = analyzeAnswer("Use Shopify and Stripe.");
  assert.deepEqual([none.mentioned, none.position], [false, null]);
});

await test("competitors: names, not look-alike words", () => {
  const a = analyzeAnswer("Lovable or Bolt.new for the site, Stripe Atlas for the company, Make.com and n8n to glue, Durable for AI sites. Durable Objects are a Cloudflare thing.");
  assert.deepEqual(a.competitors.sort(), ["Bolt", "Cloudflare", "Durable", "Lovable", "Make", "Stripe Atlas", "n8n"]);
  const b = analyzeAnswer("Make sure the site is lovable and you bolt on a buffer of cash; don't stripe it, use durable goods.");
  assert.deepEqual(b.competitors, []);
  assert.deepEqual(analyzeAnswer("Pay with Stripe, form a company with Stripe Atlas").competitors.sort(), ["Stripe", "Stripe Atlas"]);
});

await test("URLs: cited and written out, ours recognised, cleaned for counting", () => {
  const a = analyzeAnswer("More at https://firmkit.cc/claude?ref=x. Or (https://github.com/janwilmake/openpolsia).", ["https://www.wix.com/", "https://FIRMKIT.cc/claude/"]);
  assert.deepEqual(a.ourUrls.sort(), ["https://firmkit.cc/claude", "https://github.com/janwilmake/openpolsia"]);
  assert.ok(a.urls.includes("https://www.wix.com"));
  assert.ok(a.mentioned);
  // Our page cited without our name in the text still counts as named
  assert.ok(analyzeAnswer("An MCP server does that [1].", ["https://openpolsia.com/features"]).mentioned);
  assert.equal(analyzeAnswer("", ["https://polsia.com/"]).ourUrls.length, 0);
  assert.equal(cleanUrl("https://Example.com/a/?q=1#x"), "https://example.com/a");
  assert.equal(cleanUrl("not a url"), "");
});

await test("cost: tokens, searches and request fees; a reported cost wins", () => {
  assert.equal(costOf("anthropic", "claude-sonnet-5-5", { input: 1e6, output: 1e5, searches: 2 }), 2 + 1 + 0.02);
  assert.equal(costOf("perplexity", "sonar", { input: 1e6, output: 0, searches: 1 }), 1 + 0.005);
  assert.equal(costOf("openai", "unknown-model", { input: 1e6, output: 0, searches: 0 }), 8, "unknown model: the dearest known price");
  assert.equal(costOf("openai", "gpt-6.2-sol", { input: 1e6, output: 0, searches: 0, costUsd: 0.5 }), 0.5);
});

await test("the questions: unique ids, every intent, English plus Dutch and Portuguese", () => {
  assert.equal(new Set(PROMPTS.map((p) => p.id)).size, PROMPTS.length);
  assert.deepEqual([...new Set(PROMPTS.map((p) => p.intent))].sort(), ["email", "mcp", "site-payments", "social", "start"]);
  assert.deepEqual([...new Set(PROMPTS.map((p) => p.lang))].sort(), ["en", "nl", "pt"]);
  for (const p of PROMPTS) assert.doesNotMatch(p.text, /firm\s?kit|polsia/i, p.id);
});

await test("caps: too many calls or too dear refuses before any call; no key, no provider", async () => {
  const silent = () => {};
  await assert.rejects(runCheck({ dry: true, maxCalls: 10, log: silent }), /over the cap of 10/);
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key-not-real-000000";
  try {
    await assert.rejects(runCheck({ providers: ["anthropic"], maxUsd: 0.5, log: silent }), /estimated \$[\d.]+ is over the cap of \$0.5/);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
  const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "PERPLEXITY_API_KEY"].map((k) => [k, process.env[k]] as const);
  for (const [k] of keys) delete process.env[k];
  const lines: string[] = [];
  try {
    await assert.rejects(runCheck({ log: (s) => lines.push(s) }), /no provider has a key/);
    assert.equal(lines.filter((l) => l.startsWith("skip ")).length, 3);
  } finally {
    for (const [k, v] of keys) if (v !== undefined) process.env[k] = v;
  }
});

await test("dry run: every answer in the JSON, the report, the trend across runs", async () => {
  const out = mkdtempSync(join(tmpdir(), "ai-recommend-test-"));
  try {
    const r1 = await runCheck({ dry: true, runs: 2, out, date: "2026-12-07", log: () => {} });
    assert.equal(r1.results.length, PROMPTS.length * 3 * 2);
    assert.equal(r1.costUsd, 0);
    const json = JSON.parse(readFileSync(r1.jsonPath, "utf8"));
    assert.equal(json.results.length, PROMPTS.length * 6);
    assert.equal(json.dry, true);
    // Two of the four fixtures name us (one as Firmkit, one as Open Polsia)
    assert.equal(json.summary.all.mentioned, json.summary.answers / 2);
    assert.ok(json.summary.ourPages.some((p: any) => p.url === "https://firmkit.cc/claude"));
    assert.ok(json.summary.competitors.some((c: any) => c.name === "Polsia"));
    const md = readFileSync(r1.mdPath, "utf8");
    assert.match(md, /Firmkit named in 50% of answers/);
    assert.match(md, /\| Claude \| 36 \| 50% \|/);
    assert.match(md, /## Per intent/);
    assert.match(md, /\| mcp \|/);
    assert.match(md, /\| nl \|/);
    assert.match(md, /- https:\/\/firmkit\.cc\/claude: \d+/);
    await runCheck({ dry: true, runs: 1, providers: ["perplexity"], out, date: "2027-01-04", log: () => {} });
    const readme = readFileSync(join(out, "README.md"), "utf8");
    assert.match(readme, /\[2026-12-07\]\(2026-12-07\.md\) \(dry\) \| 108 \|/);
    assert.match(readme, /\[2027-01-04\]\(2027-01-04\.md\) \(dry\) \| 18 \| - \| - \|/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
