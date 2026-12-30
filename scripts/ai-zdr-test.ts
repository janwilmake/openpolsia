// Zero data retention (ZDR) for EU companies' calls to other makers' models
// (app-ai-zdr.ts, app-ai.ts gatewayFor): those
// that offer it only through the gateway that has it on, else refused and
// nothing sent; the others, and other companies, as before. The gateway and its
// settings are played; what Cloudflare really does with the setting is
// proven live (research/ai-zdr.md).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { aiDeps, runAppAi, type AiDeps } from "../src/capabilities/hosting/app-ai";
import { APP_AI_KEY, handleAppAiApi } from "../src/capabilities/hosting/app-ai-api";
import { aiLate, type AiModelInfo } from "../src/capabilities/hosting/app-ai-catalog";
import { parseGateway, parseWorkersAi } from "../src/capabilities/hosting/app-ai-catalog-read";
import { gatewayConfig } from "../src/capabilities/hosting/app-ai-gateway";
import { ZDR_MODELS, ZDR_REFUSED_MS, ZDR_SETTINGS_MS, ZDR_UNREAD_MS, forgetZdrSettings, keptBy, zdrFor, zdrGateway, zdrGatewayConfig } from "../src/capabilities/hosting/app-ai-zdr";
import { unclassified, zdrAlerts } from "../src/capabilities/hosting/app-ai-zdr-alert";
import { forgetAiCatalog } from "../src/capabilities/hosting/app-ai-catalog";
import { MOST_CALLS, MOST_USD, PAIRS, ending, proof } from "./ai-zdr-proof";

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
const GOOD: Record<string, unknown> = { id: "gw-zdr", zdr: true, authentication: true, cache_ttl: 0, collect_logs: true, logpush: false, log_classification: false, otel: null, multiprovider_enabled: false };

type Sent = { url: string; headers: Record<string, string>; body?: any };
function platform(o: { region?: "eu" | null | Error; settings?: () => Response | Promise<Response>; noZdr?: boolean; blank?: boolean; blocked?: string } = {}) {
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
    ...(o.noZdr ? {} : { zdr: (id: string, region: string) => zdrGateway({ gatewayId: o.blank ? "" : "gw-zdr", accountId: "acc", token: "tok", zdr: true }, id, region, deps.fetch!, now) }),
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
      sent.push({ url, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined });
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
  "zdr alone": () => Response.json({ result: { zdr: true } }),
  "no settings": () => Response.json({}),
  "open to anyone": () => Response.json({ result: { ...GOOD, authentication: false } }),
  "logged prompts read": () => Response.json({ result: { ...GOOD, log_classification: true } }),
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
const refused = (e: any) => e.status === 503 && /we ask for zero data retention .* couldn't confirm that setting just now, so nothing was sent/.test(e.message) && !/keeps? nothing/.test(e.message);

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
});

await test("the settings: each one said, and as wanted; one that is missing counts as wrong", () => {
  for (const s of [GOOD, { ...GOOD, cache_ttl: null, otel: [] }]) assert.equal(keptBy(s), null);
  for (const k of ["zdr", "authentication", "cache_ttl", "logpush", "log_classification", "otel", "multiprovider_enabled"]) {
    const { [k]: _, ...without } = GOOD;
    assert.equal(keptBy(without), `not as wanted: ${k} not said`);
    for (const v of ["x", 1, k === "otel" ? [{ url: "https://x.example" }] : !GOOD[k]]) assert.match(keptBy({ ...GOOD, [k]: v })!, new RegExp(`^not as wanted: ${k} `), `${k} ${v}`);
  }
  assert.ok(keptBy({ zdr: true }) && keptBy({}) && keptBy(null));
});

await test("a refusal is remembered for 30 seconds: 50 calls, one read, also when they come at once; then read again", async () => {
  for (const settings of [bad["zdr off"], unread.down, unread["no answer"]]) {
    for (const together of [false, true]) {
      forgetZdrSettings();
      let now: () => Response | Promise<Response> = async () => (await new Promise((r) => setTimeout(r, 5)), settings());
      const p = platform({ settings: () => now() });
      const one = () => assert.rejects(runAppAi(p.deps, caller, IMAGE, { prompt: "x" }), refused);
      if (together) await Promise.all(Array.from({ length: 50 }, one));
      else for (let i = 0; i < 50; i++) await one();
      assert.equal(p.settingsRead(), 1);
      now = () => Response.json({ result: GOOD });
      await one();
      p.later(ZDR_REFUSED_MS + 1);
      await runAppAi(p.deps, caller, IMAGE, { prompt: "x" });
      assert.deepEqual([p.settingsRead(), models(p.sent).length], [2, 1]);
    }
  }
});

await test("a read that never ends (its request was stopped) holds nobody: the next call reads again", async () => {
  let now: () => Response | Promise<Response> = () => new Promise<Response>(() => {});
  const p = platform({ settings: () => now() });
  void runAppAi(p.deps, caller, HAIKU, { prompt: "x" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  now = () => Response.json({ result: GOOD });
  p.later(5001);
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  assert.equal(p.settingsRead(), 2);
});

await test("a refresh that hangs goes by the last good reading within the hour: nobody is refused, and the next calls don't wait; past the hour refused", async () => {
  let now: () => Response | Promise<Response> = () => Response.json({ result: GOOD });
  const p = platform({ settings: () => now() });
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  now = () => new Promise<Response>(() => {});
  p.later(ZDR_SETTINGS_MS + 1);
  await Promise.all([1, 2, 3, 4].map((n) => runAppAi(p.deps, { ...caller, companyId: "c" + n }, HAIKU, { prompt: "x" })));
  const before = Date.now();
  await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
  assert.ok(Date.now() - before < 1000);
  assert.deepEqual([p.settingsRead(), models(p.sent).length], [2, 6]);
  assert.ok(models(p.sent).every((s) => s.headers["cf-aig-gateway-id"] === "gw-zdr"));
  p.later(ZDR_UNREAD_MS);
  await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
});

await test("a blank secret isn't an unset one: a model with ZDR is refused, the others go on", async () => {
  const p = platform({ blank: true });
  await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
  await runAppAi(p.deps, caller, OPUS, { prompt: "x" });
  ordinary(p, 1);
  assert.equal(p.settingsRead(), 0);
});

await test("images: store, metadata, user and the like never reach the maker, in any company; the rest does", async () => {
  for (const region of ["eu", null] as const) {
    const p = platform({ region });
    await runAppAi(p.deps, caller, IMAGE, { prompt: "x", quality: "low", store: true, metadata: { a: "b" }, user: "jo@example.com", safety_identifier: "jo", prompt_cache_retention: "24h" });
    assert.deepEqual(models(p.sent)[0].body, { model: IMAGE, input: { prompt: "x", quality: "low" } });
  }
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
    p.later(ZDR_REFUSED_MS + 1);
    await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }), refused);
    now = () => Response.json({ result: GOOD });
    p.later(ZDR_REFUSED_MS + 1);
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
  for (const blank of ["", " \n"]) assert.equal(zdrGatewayConfig({ ...env, AI_GATEWAY_ZDR_ID: blank })!.gatewayId, "");
  const deps = aiDeps({ ...env, DB: { prepare: () => { throw new Error("no database"); } } } as any, { companyId: "c-unknown", app: "a", env: "production", tier: "paid" }, () => {});
  aiLate.zdr = zdrFor;
  assert.equal(await deps.zdr!(OPUS, "eu"), null);
  await assert.rejects(deps.zdr!(HAIKU, "moving"), refused);
  await assert.rejects(deps.region(), "not known: throws");
  const off = aiDeps({ ...env, AI_GATEWAY_ZDR_ID: undefined } as any, { companyId: "c", app: "a", env: "production", tier: "paid" }, () => {});
  assert.equal(off.zdr, undefined, "the secret unset: not in use");
  assert.match(readFileSync("src/entry.ts", "utf8"), /aiLate\.zdr = async \(env, id, region\) => \(await late\(\)\)\.zdrFor\(env, id, region\);/);
});

await test("the Worker's second part doesn't load: an EU company's call to another maker fails and nothing is sent; Workers AI and other companies go on", async () => {
  for (const region of ["eu", null] as const) {
    const p = platform({ region });
    p.deps.zdr = async () => {
      throw new Error("the second part doesn't load");
    };
    await runAppAi(p.deps, caller, TEXT, { prompt: "x" });
    if (region) await assert.rejects(runAppAi(p.deps, caller, HAIKU, { prompt: "x" }));
    else await runAppAi(p.deps, caller, HAIKU, { prompt: "x" });
    assert.equal(models(p.sent).length, region ? 0 : 1);
  }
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

await test("the emails: a blank secret, a gateway that isn't right, a model in neither list; none when all is well or not in use", async () => {
  let reads = 0;
  const run = (o: { id?: string; settings?: (n: number) => Response; extra?: AiModelInfo[] }) => {
    reads = 0;
    forgetZdrSettings();
    forgetAiCatalog();
    const stored = JSON.stringify([...parseWorkersAi(FIXTURE.workersAi), like(HAIKU, HAIKU), like(OPUS, HAIKU), ...(o.extra ?? [])]);
    const env = { AI_GATEWAY_ID: "gw", AI_GATEWAY_ZDR_ID: "id" in o ? o.id : "gw-zdr", AI_GATEWAY_ACCOUNT_ID: "acc", AI_GATEWAY_TOKEN: "tok", DB: { prepare: () => ({ first: async () => ({ models: stored }), bind: () => ({ all: async () => ({ results: [] }) }) }) } };
    return zdrAlerts(env as any, (async () => (reads++, o.settings ? o.settings(reads) : Response.json({ result: GOOD }))) as unknown as typeof fetch, async () => {});
  };
  assert.deepEqual(await run({}), []);
  assert.deepEqual(await run({ id: undefined, settings: bad["zdr off"], extra: [like("newmaker/new-1", HAIKU)] }), [], "not in use");
  assert.match((await run({ id: " " }))[0].html, /AI_GATEWAY_ZDR_ID is blank/);
  const [wrong] = await run({ settings: bad["open to anyone"] });
  assert.match(wrong.html, /authentication false/);
  assert.equal(wrong.kind, null, "each day");
  assert.deepEqual(await run({ settings: (n) => (n < 3 ? unread.down() : Response.json({ result: GOOD })) }), [], "a hiccup mails nobody");
  assert.equal(reads, 3);
  assert.match((await run({ settings: unread.down }))[0].html, /couldn't be read \(500\)/);
  assert.equal(reads, 3);
  const [fresh, ...more] = await run({ extra: [like("newmaker/<b>new-1", HAIKU)] });
  assert.equal(more.length, 0);
  assert.match(fresh.subject, /1 new model to look at/);
  assert.match(fresh.html, /newmaker\/&lt;b&gt;new-1/);
  assert.ok(fresh.kind && fresh.everyMs! > 6 * 86400_000, "once a week");
  assert.equal((await run({ id: " ", extra: [like("a/b", HAIKU)] })).length, 2);
  forgetAiCatalog();
  assert.deepEqual(unclassified([like(HAIKU, HAIKU), like(OPUS, HAIKU), like("a/b", HAIKU), CATALOG.get(TEXT)!]), ["a/b"]);
});

await test("the proof script, on a played gateway: yes only when the model without ZDR is refused while it is on and answers while it is off, streams too; it never asks per call, and prints no token or account", async () => {
  let sentByLast = 0;
  const run = async (o: { read?: boolean; status?: number; other?: boolean; start?: object; cap?: number }) => {
    let zdr = true;
    const lines: string[] = [];
    const headers: Headers[] = [];
    const t = {
      say: (l: string) => {
        lines.push(l);
        if (l.includes("turn zero data retention")) zdr = / ON /.test(l);
      },
      wait: async () => {},
      fetch: (async (url: string, init: any) => {
        if (!init.body) return Response.json({ result: { ...GOOD, ...o.start, zdr, modified_at: Math.random(), ...(o.other && !zdr ? { logpush: true } : {}) } });
        headers.push(new Headers(init.headers));
        const b = JSON.parse(init.body);
        if (zdr && o.read !== false && !ZDR_MODELS.has(b.model)) {
          const error = { code: 7777, message: "no ZDR for account ACCOUNT, TOKEN" };
          // A stream's refusal after its 200
          return (b.stream ?? b.input?.stream) ? new Response(`event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`) : Response.json({ errors: [error] }, { status: o.status ?? 400 });
        }
        return (b.stream ?? b.input?.stream) ? new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n') : Response.json({ result: {} });
      }) as unknown as typeof fetch
    };
    const ok = await proof({ gatewayId: "gw-zdr", accountId: "ACCOUNT", token: "TOKEN", zdr: true }, t, o.cap).catch((e) => {
      sentByLast = headers.length;
      throw e;
    });
    return { ok, out: lines.join("\n"), headers };
  };
  const good = await run({});
  assert.equal(good.ok, true);
  assert.equal(good.headers.length, MOST_CALLS);
  assert.ok(good.headers.every((h) => h.get("cf-aig-max-attempts") === "1"));
  await assert.rejects(run({ cap: 5 }), /cap of 5 calls/);
  assert.equal(sentByLast, 5);
  assert.ok(good.headers.every((h) => h.get("cf-aig-gateway-id") === "gw-zdr" && !h.has("cf-aig-zdr")));
  assert.match(good.out, /stream, anthropic\/claude-opus-5\.6: refused \(200, code 7777/);
  assert.ok(!/ACCOUNT|TOKEN/.test(good.out));
  const not = await run({ read: false });
  assert.equal(not.ok, false);
  assert.match(not.out, /not shown: the model without ZDR answered while it was on/);
  assert.equal((await run({ status: 429 })).ok, false, "a limit is no refusal");
  await assert.rejects(run({ other: true }), /another setting changed too/);
  await assert.rejects(run({ start: { authentication: false } }), /put the gateway right first/);
  for (const p of PAIRS) assert.deepEqual(p.models.map((m) => ZDR_MODELS.has(m)), [true, false]);
  assert.ok(MOST_USD < 0.5);
});

await test("the proof script's end: says loudly that zdr is off, or that it couldn't be read, and how to turn it on", async () => {
  const end = async (answer: () => Response) => {
    const lines: string[] = [];
    const on = await ending({ gatewayId: "gw-zdr", accountId: "ACCOUNT", token: "TOKEN", zdr: true }, { say: (l) => void lines.push(l), fetch: (async () => answer()) as unknown as typeof fetch });
    return [on, lines.join("\n")] as const;
  };
  assert.deepEqual(await end(() => Response.json({ result: GOOD })), [true, "\nzdr is on at the gateway."]);
  for (const r of [bad["zdr off"], bad["no settings"]]) {
    const [on, out] = await end(r);
    assert.equal(on, false);
    assert.match(out, /ZDR IS OFF at the gateway gw-zdr[^]*Turn it on: /);
  }
  for (const r of [unread.down, unread["no answer"]]) assert.match((await end(r))[1], /ZDR MAY BE OFF/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
