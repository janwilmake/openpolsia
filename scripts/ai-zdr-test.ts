// Zero data retention (ZDR) for EU companies' calls to other makers' models
// (app-ai-zdr.ts, app-ai.ts gatewayFor, app-ai-gateway.ts zdrProblem): those
// that offer it only through the gateway that has it on, else refused and
// nothing sent; the others, and other companies, as before. The gateway and its
// settings are played; what Cloudflare really does with the setting is
// proven live (research/ai-zdr.md).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { aiDeps, runAppAi, type AiDeps } from "../src/capabilities/hosting/app-ai";
import { APP_AI_KEY, handleAppAiApi } from "../src/capabilities/hosting/app-ai-api";
import { parseGateway, parseWorkersAi, type AiModelInfo } from "../src/capabilities/hosting/app-ai-catalog";
import { ZDR_SETTINGS_MS, ZDR_UNREAD_MS, forgetZdrSettings, gatewayConfig, keptBy, zdrGatewayConfig } from "../src/capabilities/hosting/app-ai-gateway";
import { ZDR_MODELS } from "../src/capabilities/hosting/app-ai-zdr";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  forgetZdrSettings();
  const error = console.error;
  console.error = () => {};
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  } finally {
    console.error = error;
  }
}

const FIXTURE = JSON.parse(readFileSync("scripts/fixtures/ai-catalog.json", "utf8"));
const HAIKU = "anthropic/claude-haiku-5.5";
const OPUS = "anthropic/claude-opus-5.6";
const IMAGE = "openai/gpt-image-2";
const NEW_IMAGE = "openai/gpt-image-2.6-flare";
const TEXT = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const list = [...parseWorkersAi(FIXTURE.workersAi), ...parseGateway(FIXTURE.gateway)];
const like = (id: string, of: string): AiModelInfo => ({ ...list.find((m) => m.id === of)!, id });
const CATALOG = new Map([...list, like(OPUS, HAIKU), like(NEW_IMAGE, IMAGE)].map((m) => [m.id, m]));
const caller = { companyId: "c1", tier: "paid" as const, app: "chat" };
const GOOD = { id: "gw-zdr", zdr: true, cache_ttl: 0, collect_logs: true, logpush: false, otel: null, multiprovider_enabled: false };

type Sent = { url: string; headers: Record<string, string> };
function platform(o: { region?: "eu" | null | Error; settings?: () => Response; noZdr?: boolean; blocked?: string } = {}) {
  const sent: Sent[] = [];
  const holds: number[] = [];
  let settingsRead = 0;
  let now = 1_000_000;
  const waits: Promise<unknown>[] = [];
  const deps: AiDeps = {
    ai: { run: async () => Response.json({ response: "hi", usage: { prompt_tokens: 1, completion_tokens: 1, neurons: 1 } }) },
    db: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 1 }), run: async () => ({ meta: { changes: 1 } }) }) }) } as unknown as D1Database,
    catalog: async () => CATALOG,
    meter: () => {},
    budget: { hold: async (_, n) => o.blocked ?? (holds.push(n), null), settle: async () => {} },
    gateway: { gatewayId: "gw", accountId: "acc", token: "tok" },
    ...(o.noZdr ? {} : { zdrGateway: { gatewayId: "gw-zdr", accountId: "acc", token: "tok", zdr: true as const } }),
    region: async () => {
      if (o.region instanceof Error) throw o.region;
      return o.region === undefined ? "eu" : o.region;
    },
    now: () => now,
    fetch: (async (url: string, init?: RequestInit) => {
      if (/\/gateways\/[^/]+$/.test(url)) {
        settingsRead++;
        return o.settings ? o.settings() : Response.json({ result: GOOD });
      }
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      sent.push({ url, headers });
      if (url.includes("/logs/")) return Response.json({ result: { cost: 0.001 } });
      if (url.endsWith("/ai/run")) return Response.json({ result: { image: "aGVsbG8=" } }, { headers: { "cf-aig-log-id": "log1" } });
      if (url.endsWith("/messages")) return Response.json({ id: "m", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }, { headers: { "cf-aig-log-id": "log1" } });
      return Response.json({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }, { headers: { "cf-aig-log-id": "log1" } });
    }) as unknown as typeof fetch,
    waitUntil: (p) => void waits.push(p),
    wait: async () => {}
  };
  const post = async (path: string, model: string) => {
    const claude = path === "/v1/messages";
    const res = await handleAppAiApi(
      new Request(`https://api.${claude ? "anthropic" : "openai"}.com${path}`, { method: "POST", headers: { "x-api-key": APP_AI_KEY }, body: JSON.stringify({ model, ...(path === "/v1/responses" ? { input: "SECRET" } : { max_tokens: 1024, messages: [{ role: "user", content: "SECRET" }] }) }) }),
      {} as any,
      { ...caller, env: "production" },
      (p) => void waits.push(p),
      deps
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  return { deps, sent, holds, post, settingsRead: () => settingsRead, later: (ms: number) => (now += ms), done: () => Promise.all(waits) };
}
const models = (s: Sent[]) => s.filter((x) => !x.url.includes("/logs/"));

await test("EU company: text, images and the libraries' three formats go through the ZDR gateway only for models that offer it, asked per call too, no cache, no bodies in the log; the cost is read there as well", async () => {
  const p = platform();
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  await runAppAi(p.deps, caller, IMAGE, { prompt: "x" });
  assert.equal((await p.post("/v1/messages", "claude-haiku-5-5")).status, 200);
  assert.equal((await p.post("/v1/chat/completions", "openai/gpt-6-luna")).status, 200);
  assert.equal((await p.post("/v1/responses", "openai/gpt-6-luna")).status, 200);
  await p.done();
  assert.equal(models(p.sent).length, 5);
  for (const s of models(p.sent)) {
    assert.equal(s.headers["cf-aig-gateway-id"], "gw-zdr");
    assert.equal(s.headers["cf-aig-zdr"], "true");
    assert.equal(s.headers["cf-aig-skip-cache"], "true");
    assert.equal(s.headers["cf-aig-collect-log-payload"], "false");
    assert.equal(JSON.parse(s.headers["cf-aig-metadata"]).zdr, "asked", "the log says it");
  }
  const logs = p.sent.filter((x) => x.url.includes("/logs/"));
  assert.ok(logs.length >= 1 && logs.every((x) => x.url.includes("/gateways/gw-zdr/logs/")));
  assert.equal(p.settingsRead(), 1, "its settings read once for all of them");
});

/** Through the ordinary gateway, as before this existed, and said so in its log */
const ordinary = (p: ReturnType<typeof platform>, n: number) => {
  assert.equal(models(p.sent).length, n);
  for (const s of models(p.sent)) assert.deepEqual([s.headers["cf-aig-gateway-id"], s.headers["cf-aig-zdr"], s.headers["cf-aig-skip-cache"], JSON.parse(s.headers["cf-aig-metadata"]).zdr], ["gw", undefined, undefined, "no"]);
};

await test("EU company: a model without ZDR works as before, through the ordinary gateway, also when the ZDR gateway is broken; the log says it went without", async () => {
  const p = platform({ settings: () => new Response("{}", { status: 404 }) });
  await runAppAi(p.deps, caller, OPUS, { prompt: "x" });
  await runAppAi(p.deps, caller, NEW_IMAGE, { prompt: "x" });
  assert.equal((await p.post("/v1/messages", "claude-opus-5-6")).status, 200);
  ordinary(p, 3);
  assert.equal(p.settingsRead(), 0);
});

await test("other companies: every model through the ordinary gateway, without the settings read", async () => {
  const p = platform({ region: null, settings: () => new Response("{}", { status: 404 }) });
  for (const [m, i] of [HAIKU, OPUS, IMAGE].entries()) await runAppAi(p.deps, caller, i, { prompt: "x" + m });
  ordinary(p, 3);
  assert.equal(p.settingsRead(), 0);
});

await test("the secret unset: not in use yet, all as before", async () => {
  const p = platform({ noZdr: true });
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  await runAppAi(p.deps, caller, OPUS, { prompt: "x" });
  ordinary(p, 2);
});

const bad: Record<string, () => Response> = {
  "zdr off": () => Response.json({ result: { ...GOOD, zdr: false } }),
  "zdr not said": () => Response.json({ result: { ...GOOD, zdr: undefined } }),
  "cache on": () => Response.json({ result: { ...GOOD, cache_ttl: 300 } }),
  logpush: () => Response.json({ result: { ...GOOD, logpush: true } }),
  traces: () => Response.json({ result: { ...GOOD, otel: [{ url: "https://x.example" }] } }),
  "other providers": () => Response.json({ result: { ...GOOD, multiprovider_enabled: true } }),
  "no gateway": () => new Response("{}", { status: 404 })
};
const unread: Record<string, () => Response> = {
  "no access": () => new Response("{}", { status: 403 }),
  down: () => new Response("{}", { status: 500 }),
  "not JSON": () => new Response("<html>"),
  "no answer": () => {
    throw new Error("network");
  }
};
const refused = (e: any) => e.status === 503 && /couldn't be confirmed just now, so nothing was sent/.test(e.message);

await test("EU company: a model with ZDR never falls back: the gateway missing, set wrong or never read: refused in every format, nothing sent or held; Workers AI goes on", async () => {
  for (const [name, settings] of Object.entries({ ...bad, ...unread })) {
    forgetZdrSettings();
    const p = platform({ settings });
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused, name);
    await assert.rejects(runAppAi(p.deps, caller, IMAGE, { prompt: "x" }), refused, name);
    for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) assert.equal((await p.post(path, HAIKU)).status, 503, name + path);
    assert.deepEqual([p.sent.length, p.holds.length], [0, 0], name);
    assert.equal(((await runAppAi(p.deps, caller, TEXT, { prompt: "x" })) as any).response, "hi");
  }
  assert.equal(keptBy(GOOD), null);
});

await test("read again after 5 minutes: set wrong stops the calls at once; not readable goes by the last good reading for an hour, then stops them", async () => {
  for (const settings of Object.values(bad)) {
    forgetZdrSettings();
    let now = () => Response.json({ result: GOOD });
    const p = platform({ settings: () => now() });
    await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
    now = settings as typeof now;
    p.later(ZDR_SETTINGS_MS + 1);
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
    // ... and what was good before doesn't count any more
    now = unread.down as typeof now;
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
    now = () => Response.json({ result: GOOD });
    await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  }
  for (const settings of Object.values(unread)) {
    forgetZdrSettings();
    let now = () => Response.json({ result: GOOD });
    const p = platform({ settings: () => now() });
    await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
    now = settings as typeof now;
    p.later(ZDR_SETTINGS_MS + 1);
    await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
    await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
    assert.equal(p.settingsRead(), 2, "not asked again with every call");
    assert.ok(models(p.sent).every((s) => s.headers["cf-aig-gateway-id"] === "gw-zdr"));
    p.later(ZDR_UNREAD_MS);
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
  }
});

await test("where the company is can't be known: a model with ZDR is refused, never taken for outside the EU", async () => {
  const p = platform({ region: new Error("moving") });
  await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
  assert.equal(p.sent.length, 0);
});

await test("an EU company whose founder didn't say yes, or whose owner blocks AI: every model refused at the hold (CompanyApps.aiHold), with or without ZDR, nothing sent", async () => {
  const p = platform({ blocked: "Not done: https://firmkit.example/outside-eu/c1#outside-eu" });
  for (const m of [HAIKU, OPUS, IMAGE, NEW_IMAGE, TEXT]) await assert.rejects(runAppAi(p.deps, caller, m, { prompt: "x" }), (e: any) => e.status === 403 && e.code === "outside_eu", m);
  assert.equal(p.sent.length, 0);
});

await test("the setup: AI_GATEWAY_ZDR_ID beside the gateway's account and token; the deployed worker reads the company's region", async () => {
  const env = { AI_GATEWAY_ID: "gw", AI_GATEWAY_ZDR_ID: "gw-zdr", AI_GATEWAY_ACCOUNT_ID: "acc", AI_GATEWAY_TOKEN: "tok" };
  assert.deepEqual(zdrGatewayConfig(env), { gatewayId: "gw-zdr", accountId: "acc", token: "tok", zdr: true });
  assert.equal(gatewayConfig(env)!.gatewayId, "gw");
  assert.equal(zdrGatewayConfig({ ...env, AI_GATEWAY_ZDR_ID: undefined }), undefined);
  const deps = aiDeps({ ...env, DB: { prepare: () => { throw new Error("no database"); } } } as any, { companyId: "c-unknown", app: "a", env: "production", tier: "paid" }, () => {});
  assert.equal(deps.zdrGateway!.gatewayId, "gw-zdr");
  await assert.rejects(deps.region(), "not known: throws");
});

await test("the list: no model known not to offer it; every maker's model our skills name is in it", () => {
  for (const id of [OPUS, "anthropic/claude-fable-5.2", NEW_IMAGE, "google/nano-banana-3"]) assert.ok(!ZDR_MODELS.has(id), id);
  const named = new Set<string>();
  for (const f of readdirSync("skills", { recursive: true, encoding: "utf8" })) {
    if (!/\.(md|js|json)$/.test(f)) continue;
    for (const [id] of readFileSync(join("skills", f), "utf8").matchAll(/(?<![@\w/])(anthropic\/claude|openai\/gpt|google\/(gemini|nano-banana))-[a-z0-9.-]*[a-z0-9]/g)) named.add(id);
  }
  assert.ok(named.has(HAIKU));
  assert.deepEqual([...named].filter((id) => !ZDR_MODELS.has(id) && !/gpt-oss/.test(id)), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
