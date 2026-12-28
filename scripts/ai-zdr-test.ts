// Zero data retention for EU companies' calls to other makers' models
// (app-ai-zdr.ts, app-ai.ts usableModel, app-ai-gateway.ts zdrProblem): only
// models that offer it, only through the gateway that has it on, else
// refused and nothing sent; other companies unchanged. The gateway and its
// settings are played; what Cloudflare really does with the setting is
// proven live (research/ai-zdr.md).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { aiDeps, aiModelList, runAppAi, type AiDeps } from "../src/capabilities/hosting/app-ai";
import { APP_AI_KEY, handleAppAiApi } from "../src/capabilities/hosting/app-ai-api";
import { parseGateway, parseWorkersAi, type AiModelInfo } from "../src/capabilities/hosting/app-ai-catalog";
import { ZDR_SETTINGS_MS, forgetZdrSettings, gatewayConfig, keptBy, zdrGatewayConfig } from "../src/capabilities/hosting/app-ai-gateway";
import { ZDR_MODELS, keepsNothing, zdrInstead } from "../src/capabilities/hosting/app-ai-zdr";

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
const CATALOG = new Map([...list, like(OPUS, HAIKU), like("anthropic/claude-opus-5.5", HAIKU), like("anthropic/claude-opus-4.8", HAIKU), like("anthropic/claude-fable-5.2", HAIKU), like(NEW_IMAGE, IMAGE)].map((m) => [m.id, m]));
const caller = { companyId: "c1", tier: "paid" as const, app: "chat" };
const GOOD = { id: "gw-zdr", zdr: true, cache_ttl: 0, collect_logs: true, logpush: false, otel: null, multiprovider_enabled: false };

type Sent = { url: string; headers: Record<string, string> };
function platform(o: { region?: "eu" | null | Error; settings?: () => Response; noZdr?: boolean } = {}) {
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
    budget: { hold: async (_, n) => (holds.push(n), null), settle: async () => {} },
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

await test("EU company: text, images and the libraries' three formats go through the ZDR gateway only, asked per call too, no cache, no bodies in the log; the cost is read there as well", async () => {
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
  }
  const logs = p.sent.filter((x) => x.url.includes("/logs/"));
  assert.ok(logs.length >= 1 && logs.every((x) => x.url.includes("/gateways/gw-zdr/logs/")));
  assert.equal(p.settingsRead(), 1, "its settings read once for all of them");
});

await test("EU company: a model without ZDR is refused in every format, naming one that has it; nothing is sent or held", async () => {
  const p = platform();
  const no = (instead: string) => (e: any) => e.status === 403 && e.code === "zdr_required" && e.message.includes("zero data retention") && e.message.includes(`Use ${instead} instead`);
  await assert.rejects(runAppAi(p.deps, caller, OPUS, { prompt: "x" }), no("anthropic/claude-opus-5.5"));
  await assert.rejects(runAppAi(p.deps, caller, OPUS, { prompt: "x", stream: true }), no("anthropic/claude-opus-5.5"));
  await assert.rejects(runAppAi(p.deps, caller, NEW_IMAGE, { prompt: "x" }), no(IMAGE));
  for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses"]) {
    const r = await p.post(path, path === "/v1/messages" ? "claude-opus-5-6" : OPUS);
    assert.equal(r.status, 403, path);
    assert.match(r.body.error.message, /claude-opus-5\.6 doesn't offer that\. Nothing was sent\. Use anthropic\/claude-opus-5\.5 instead/);
  }
  assert.deepEqual([p.sent.length, p.holds.length, p.settingsRead()], [0, 0, 0]);
});

await test("the alternative: the same maker's most alike, never one without ZDR; no such maker: one of Workers AI; none: said without a name", () => {
  const m = (id: string) => CATALOG.get(id)!;
  assert.equal(zdrInstead(m(OPUS), CATALOG.values()), "anthropic/claude-opus-5.5");
  assert.match(zdrInstead(m("anthropic/claude-fable-5.2"), CATALOG.values())!, /^anthropic\/claude-(opus|haiku|sonnet)/);
  assert.match(zdrInstead({ ...m(IMAGE), id: "acme/picture", maker: "acme" }, CATALOG.values())!, /^@cf\//);
  assert.equal(zdrInstead(m(OPUS), [m("anthropic/claude-fable-5.2"), m(IMAGE)]), null);
});

await test("EU company: refused, nothing sent, when the ZDR gateway isn't set, is missing, unreadable, or would keep something", async () => {
  const bad: Record<string, () => Response> = {
    "zdr off": () => Response.json({ result: { ...GOOD, zdr: false } }),
    "zdr not said": () => Response.json({ result: { ...GOOD, zdr: undefined } }),
    "cache on": () => Response.json({ result: { ...GOOD, cache_ttl: 300 } }),
    logpush: () => Response.json({ result: { ...GOOD, logpush: true } }),
    traces: () => Response.json({ result: { ...GOOD, otel: [{ url: "https://x.example" }] } }),
    "other providers": () => Response.json({ result: { ...GOOD, multiprovider_enabled: true } }),
    "no gateway": () => new Response("{}", { status: 404 }),
    "no access": () => new Response("{}", { status: 403 }),
    "not JSON": () => new Response("<html>"),
    "no answer": () => {
      throw new Error("network");
    }
  };
  for (const [name, settings] of Object.entries({ ...bad, unset: undefined })) {
    forgetZdrSettings();
    const p = platform(settings ? { settings } : { noZdr: true });
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), (e: any) => e.status === 503 && /couldn't be confirmed just now, so nothing was sent/.test(e.message), name);
    assert.deepEqual([p.sent.length, p.holds.length], [0, 0], name);
    // Workers AI keeps nothing and needs no gateway
    assert.equal(((await runAppAi(p.deps, caller, TEXT, { prompt: "x" })) as any).response, "hi");
  }
  assert.equal(keptBy(GOOD), null);
});

await test("the gateway's settings are read again after a few minutes, so turning zdr off stops the calls", async () => {
  let zdr = true;
  const p = platform({ settings: () => Response.json({ result: { ...GOOD, zdr } }) });
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  zdr = false;
  p.later(ZDR_SETTINGS_MS + 1);
  await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), /couldn't be confirmed/);
  zdr = true;
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  assert.equal(p.settingsRead(), 3, "a refusal isn't kept");
});

await test("where the company is can't be known: refused, never taken for outside the EU", async () => {
  const p = platform({ region: new Error("moving") });
  await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), (e: any) => e.status === 503 && /nothing was sent/.test(e.message));
  await assert.rejects(aiModelList(p.deps), /couldn't be read/);
  assert.equal(p.sent.length, 0);
});

await test("other companies: as before, every model, through the gateway they had, without the settings read or the new headers", async () => {
  const p = platform({ region: null });
  await runAppAi(p.deps, caller, OPUS, { prompt: "x" });
  await runAppAi(p.deps, caller, NEW_IMAGE, { prompt: "x" });
  for (const s of models(p.sent)) assert.deepEqual([s.headers["cf-aig-gateway-id"], s.headers["cf-aig-zdr"], s.headers["cf-aig-skip-cache"]], ["gw", undefined, undefined]);
  assert.equal(models(p.sent).length, 2);
  assert.equal(p.settingsRead(), 0);
  assert.ok((await aiModelList(p.deps)).some((m) => m.id === OPUS));
});

await test("env.AI.models() and GET /v1/models list only what an EU company can use", async () => {
  const get = async (p: ReturnType<typeof platform>) => ((await (await handleAppAiApi(new Request("https://api.openai.com/v1/models", { headers: { authorization: `Bearer ${APP_AI_KEY}` } }), {} as any, { ...caller, env: "production" }, () => {}, p.deps)).json()) as any).data.map((m: any) => m.id) as string[];
  const p = platform();
  for (const ids of [(await aiModelList(p.deps)).map((m) => m.id), await get(p)]) {
    assert.ok(ids.includes(HAIKU) && ids.includes(TEXT) && !ids.includes(OPUS));
    assert.ok(ids.every((id) => id.startsWith("@cf/") || ZDR_MODELS.has(id)));
  }
  assert.ok((await get(platform({ noZdr: true }))).every((id) => id.startsWith("@cf/")));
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
  for (const id of [OPUS, "anthropic/claude-fable-5.2", NEW_IMAGE, "google/nano-banana-3"]) assert.ok(!keepsNothing({ id, via: "gateway" }), id);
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
