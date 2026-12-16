// AI for apps in the formats every AI library speaks. An app with
// "ai": true has env.OPENAI_API_KEY and env.ANTHROPIC_API_KEY, so openai,
// @anthropic-ai/sdk and ai-sdk work as their own docs say, with any text
// model in Cloudflare's catalog (app-ai-catalog.ts):
//
//   const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
//   openai.chat.completions.create({ model: "anthropic/claude-haiku-5.5",
//     messages, tools, stream: true });
//
// The key is a placeholder (APP_AI_KEY), as with email's RESEND_KEY
// (app-mail.ts): AppGateway, which every fetch of an app goes through,
// answers the calls to api.openai.com and api.anthropic.com that carry it,
// for the app its own props name. So it is no secret, works in no other app
// and nowhere else, and stops with the app (aiHold checks it is on). A call
// with any other key (the founder's own) is a normal fetch. An app that has
// its own secret or var of that name keeps that one (aiKeyEnv). A version
// deployed before the keys existed has none until it is deployed again
// (app-config.ts aiKeys).
//
// Endpoints: /v1/chat/completions and /v1/responses (every text model),
// /v1/messages (Claude), /v1/models. env.AI.run of a gateway text model,
// and every stream, run through here too (runWireInputs).
//
// Each call holds a text call's amount in the company's day and budget
// (reserveAi), runs, and is billed what Cloudflare says it cost: Workers
// AI's neurons in the answer (a stream's last count), the gateway's logged
// cost (app-ai-gateway.ts). A stream is read to its end here even when
// nobody reads it (pumpStream). Nothing of a prompt or an answer is logged.

import type { Env } from "../../platform/types";
import { AI_MAX_INPUT_CHARS, AI_MAX_TOKENS, AiError, aiDeps, estimateTokens, logAiFailure, modelRefusal, readAll, reportedNeurons, reserveAi, usableModel, workersAiError, type AiDeps, type AppAIProps } from "./app-ai";
import type { AiModelInfo } from "./app-ai-catalog";
import { errorMessage, gatewayNeurons, openGateway, upstreamError } from "./app-ai-gateway";
import { UsageMeter, chatUsage, checkChat, checkMessages, fromMessages, pumpStream, type WireCall, type WireFormat, type WireLimits, type WireProvider, type WireShape } from "./app-ai-wire";
import { chatOfResponses, responseOfChat } from "./app-ai-responses";

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** The value of OPENAI_API_KEY and ANTHROPIC_API_KEY in an app with "ai". */
export const APP_AI_KEY = "firmkit-ai";
const HOSTS = { "api.openai.com": { key: "OPENAI_API_KEY", base: "OPENAI_BASE_URL" }, "api.anthropic.com": { key: "ANTHROPIC_API_KEY", base: "ANTHROPIC_BASE_URL" } } as const;

/** The placeholder keys of an app with "ai": true, except where it names a
 *  key or another address itself (`own`: its vars, its secrets and the
 *  names it lists, set or not). */
export function aiKeyEnv(own: Iterable<string>): Record<string, string> {
  const names = new Set(own);
  return Object.fromEntries(
    Object.values(HOSTS)
      .filter((h) => !names.has(h.key) && !names.has(h.base))
      .map((h) => [h.key, APP_AI_KEY])
  );
}

/** A call to OpenAI's or Anthropic's API with our placeholder key. */
export function isAppAiRequest(request: Request): boolean {
  let host: string;
  try {
    host = new URL(request.url).hostname;
  } catch {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(HOSTS, host)) return false;
  return request.headers.get("x-api-key") === APP_AI_KEY || /^bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") || "")?.[1] === APP_AI_KEY;
}

// ---------- models ----------

/** The catalog's text models this app can call now. */
async function textModels(deps: AiDeps): Promise<string[]> {
  const out: string[] = [];
  for (const m of (await deps.catalog()).values()) if (m.kind === "text" && (m.via === "gateway" || deps.ai) && !modelRefusal(m, !!deps.gateway, deps.now?.())) out.push(m.id);
  return out;
}

/** The model a library names: our id, or the provider's own name for it
 *  ("claude-sonnet-5-5", "gpt-5.5"). Never another model than asked. */
export function resolveModel(name: unknown, available: string[]): string | null {
  if (typeof name !== "string") return null;
  if (available.includes(name)) return name;
  const plain = (s: string) => s.slice(s.lastIndexOf("/") + 1).toLowerCase().replace(/\./g, "-");
  const asked = plain(name).replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
  return available.find((m) => !m.startsWith("@") && plain(m) === asked) ?? null;
}

/** Who answers, for what differs between formats: Claude's Messages, and
 *  OpenAI's and Gemini's quirks; any other maker as plain chat completions. */
function providerOf(m: AiModelInfo): WireProvider {
  if (m.via === "workers-ai") return "workers-ai";
  return m.maker === "anthropic" || m.maker === "openai" || m.maker === "google" ? m.maker : "gateway";
}

/** The gateway's models think before they answer: a max_tokens under 1,024
 *  is raised to it (only what is used is billed). */
const GATEWAY_LIMITS = { maxChars: 400_000, defaultTokens: 4096, minTokens: 1024, maxTokens: 16_384 };

function limitsOf(m: AiModelInfo, defaultTokens?: number): WireLimits {
  if (m.via === "gateway") return { provider: providerOf(m), images: true, ...GATEWAY_LIMITS, defaultTokens: defaultTokens ?? GATEWAY_LIMITS.defaultTokens };
  return { provider: "workers-ai", images: true, maxChars: AI_MAX_INPUT_CHARS, defaultTokens: AI_MAX_TOKENS, minTokens: 1, maxTokens: AI_MAX_TOKENS };
}

// ---------- running ----------

export type WireAnswer = { stream: ReadableStream<Uint8Array> } | { json: Obj };

/** One checked call: held, run and billed what Cloudflare says it cost. */
export async function runWire(deps: AiDeps, caller: { companyId: string; tier: AppAIProps["tier"]; app?: string }, m: AiModelInfo, call: WireCall, shape: WireShape): Promise<WireAnswer> {
  const model = m.id;
  const provider = providerOf(m);
  const doFetch: typeof fetch = deps.fetch || ((...a) => fetch(...a));
  const held = await reserveAi(deps, caller, "text", model);

  const abort = new AbortController();
  let logId: string | null = null;
  let answer: unknown;
  try {
    if (provider === "workers-ai") {
      try {
        answer = await deps.ai!.run(model, call.body);
      } catch (e) {
        logAiFailure(caller, model, String((e as Error)?.message || e));
        throw workersAiError(model, e);
      }
    } else {
      const res = await openGateway(deps.gateway!, doFetch, provider === "anthropic" ? "messages" : "chat/completions", { model, ...call.body }, { companyId: caller.companyId, app: caller.app || "" }, abort.signal).catch(() => {
        logAiFailure(caller, model, "");
        throw upstreamError(model, 0, "");
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 10_000);
        logAiFailure(caller, model, String(res.status));
        // 402: the gateway's credits are used up (code 2021): every app's calls fail until topped up
        if (res.status === 402) console.error(JSON.stringify({ ai_gateway_out_of_credits: true, model }));
        throw upstreamError(model, res.status, errorMessage(text));
      }
      logId = res.headers.get("cf-aig-log-id");
      answer = call.stream ? res.body : res;
    }
  } catch (e) {
    await held.release();
    throw e;
  }

  /** Billed: Workers AI's neurons (null: unknown, the hold), or the
   *  gateway's logged cost, read after the answer */
  const settle = async (neurons: number | null) => {
    if (provider === "workers-ai") return held.settle(neurons);
    const billed = gatewayNeurons(deps.gateway!, doFetch, logId, deps.wait || ((ms) => new Promise((r) => setTimeout(r, ms)))).then((n) => held.settle(n));
    if (deps.waitUntil) deps.waitUntil(billed.catch((e) => console.error("ai gateway cost failed", String(e).slice(0, 200))));
    else await billed;
  };

  if (call.stream) {
    const upstream = answer instanceof ReadableStream ? answer : answer instanceof Response ? answer.body : null;
    if (!upstream) {
      await settle(null);
      throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
    }
    const { stream, done } = pumpStream({
      upstream,
      provider,
      model,
      shape,
      wantsUsage: call.wantsUsage,
      promptEstimate: call.inTokens,
      abort: () => abort.abort(),
      settle: (r) => settle(r.neurons ?? null)
    });
    const work = done.catch((e) => console.error("app ai stream failed", String((e as Error)?.name || "Error")));
    deps.waitUntil?.(work);
    return { stream };
  }

  let out: Obj;
  try {
    const raw: unknown = answer instanceof Response ? JSON.parse(await answer.text()) : answer;
    // The gateway may wrap the answer ({ result, success })
    out = isObj(raw) && "result" in raw && "success" in raw ? raw.result : raw;
    if (!isObj(out)) throw new Error("no answer");
  } catch {
    await settle(null);
    throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
  }
  await settle(reportedNeurons(out));
  const meter = new UsageMeter(provider);
  meter.add(out);
  const use = meter.use(call.inTokens);
  if (!meter.exact) use.output = Math.max(use.output, estimateTokens(JSON.stringify(out)));
  if (shape === "messages") return { json: { ...out, model } };
  const chat = provider === "anthropic" ? fromMessages(model, out) : wholeChat(model, out);
  chat.usage = chatUsage(use);
  return { json: shape === "responses" ? responseOfChat(chat) : chat };
}

/** A whole answer as a chat completion, with only what the format has. */
function wholeChat(model: string, out: Obj): Obj {
  const choices = Array.isArray(out.choices) && out.choices.length ? out.choices : [{ message: { content: typeof out.response === "string" ? out.response : "" }, finish_reason: "stop" }];
  return {
    id: out.id || `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: out.created || Math.floor(Date.now() / 1000),
    model,
    choices: choices.map((c: Obj, i: number) => {
      const given = Object.entries(c.message || {}).filter(([k, v]) => v !== null && v !== undefined && !(k === "tool_calls" && !(v as unknown[]).length));
      return { index: c.index ?? i, message: { role: "assistant", content: null, ...Object.fromEntries(given) }, finish_reason: c.finish_reason ?? "stop", logprobs: c.logprobs ?? null };
    })
  };
}

// ---------- env.AI.run ----------

/** A text model's call from env.AI.run through here (a gateway model's,
 *  or a stream): a stream of server-sent events in Workers AI's shape, or
 *  { response, tool_calls, choices, usage, model }. */
export async function runWireInputs(deps: AiDeps, caller: { companyId: string; tier: AppAIProps["tier"]; app?: string }, m: AiModelInfo, inputs: Obj): Promise<unknown> {
  let call: WireCall | { error: string };
  const gateway = m.via === "gateway";
  if (gateway) {
    const { prompt, ...rest } = inputs;
    if ((prompt === undefined) === (rest.messages === undefined)) throw new AiError("Give messages (a list of { role, content }) or prompt (a string), one of them.");
    call = checkChat(prompt === undefined ? rest : { ...rest, messages: [{ role: "user", content: prompt }] }, limitsOf(m, 1024));
  } else call = { body: { ...inputs, stream: true }, stream: true, wantsUsage: true, inTokens: estimateTokens(JSON.stringify(inputs)), maxOut: AI_MAX_TOKENS };
  if ("error" in call) throw new AiError(call.error);
  const a = await runWire(deps, caller, m, { ...call, wantsUsage: true }, gateway ? "chat" : "raw");
  if ("stream" in a) return a.stream;
  const msg = a.json.choices[0].message;
  const calls = (msg.tool_calls || []).map((c: Obj) => ({ id: c.id, name: c.function?.name, arguments: parsed(c.function?.arguments) }));
  return { response: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}), ...a.json };
}

function parsed(args: unknown): unknown {
  try {
    return JSON.parse(String(args || "{}"));
  } catch {
    return args;
  }
}

// ---------- the HTTP API ----------

/** 4 images of 4 MB as base64, and the text */
const MAX_BODY_BYTES = 24 * 1024 * 1024;

function errorResponse(claude: boolean, e: AiError): Response {
  const type = e.status === 429 ? "rate_limit_error" : e.status === 402 ? "billing_error" : e.status === 404 ? "not_found_error" : e.status >= 500 ? "api_error" : "invalid_request_error";
  const body = claude ? { type: "error", error: { type, message: e.message } } : { error: { message: e.message, type, param: null, code: e.code } };
  // The libraries try a 429 or 5xx again by themselves: useless for a limit
  const again = e.code === "rate_limited" || e.code === "model_failed";
  return Response.json(body, { status: e.status, headers: { "x-should-retry": String(again) } });
}

export async function handleAppAiApi(request: Request, env: Env, p: AppAIProps, waitUntil: (p: Promise<unknown>) => void, deps: AiDeps = aiDeps(env, p, waitUntil)): Promise<Response> {
  const url = new URL(request.url);
  const claude = url.hostname === "api.anthropic.com";
  const path = url.pathname.replace(/\/+$/, "");
  try {
    const models = (await textModels(deps)).filter((m) => !claude || m.startsWith("anthropic/"));
    if (request.method === "GET" && path === "/v1/models") {
      return Response.json(
        claude
          ? { data: models.map((id) => ({ type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" })), has_more: false, first_id: models[0] ?? null, last_id: models[models.length - 1] ?? null }
          : { object: "list", data: models.map((id) => ({ id, object: "model", created: 0, owned_by: id.split("/")[id.startsWith("@") ? 1 : 0] })) }
      );
    }
    const format: WireFormat | "responses" | null = request.method !== "POST" ? null : path === "/v1/messages" ? "messages" : claude ? null : path === "/v1/chat/completions" ? "chat" : path === "/v1/responses" ? "responses" : null;
    if (!format) {
      const here = claude ? "POST /v1/messages and GET /v1/models" : "POST /v1/chat/completions, POST /v1/responses and GET /v1/models";
      throw new AiError(`${request.method} ${path} isn't available with Firmkit's AI key: ${here} are. Embeddings and speech: env.AI.run. For the rest, add your own key as a secret.`, 404, "not_found");
    }
    const bytes = request.body ? await readAll(request.body, MAX_BODY_BYTES) : new Uint8Array();
    if (!bytes) throw new AiError(`The request is over ${MAX_BODY_BYTES / 1024 / 1024} MB.`, 413);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new AiError("The body isn't JSON.");
    }
    const asked = isObj(raw) ? raw.model : undefined;
    const model = resolveModel(asked, models);
    if (!model) throw new AiError(`The model "${String(asked).slice(0, 80)}" isn't one of the text models in Cloudflare's catalog: GET /v1/models lists them.`, 404, "model_not_found");
    const m = await usableModel(deps, p.companyId, model);
    const limits = limitsOf(m);
    let call: WireCall | { error: string };
    if (format === "messages") call = checkMessages(raw, limits);
    else {
      // ai-sdk's openai("...") refers back to answers it thinks OpenAI
      // keeps, for every model but the GPT-5 and later it knows by name:
      // said at once, not at a conversation's second turn
      if (format === "responses" && !/^gpt-/.test(String(asked)) && raw && (raw as Obj).store !== false && /\bai-sdk\//.test(request.headers.get("user-agent") || "")) {
        throw new AiError(`With ai-sdk, use openai.chat("${String(asked)}") for this model: openai("...") is for GPT models by their own name, such as "gpt-5.5".`);
      }
      const body = format === "responses" ? chatOfResponses(raw) : raw;
      call = isObj(body) && typeof body.error === "string" ? { error: body.error } : checkChat(body, limits);
    }
    if ("error" in call) throw new AiError(call.error);
    const work = runWire(deps, p, m, call, format);
    // A visitor who leaves ends the app's fetch: the call is still counted
    waitUntil(work.catch(() => {}));
    const a = await work;
    if ("json" in a) return Response.json(a.json);
    return new Response(a.stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
  } catch (e) {
    if (e instanceof AiError) return errorResponse(claude, e);
    console.error("app ai api failed", String((e as Error)?.name || "Error"));
    return errorResponse(claude, new AiError("AI: something went wrong. Try again.", 500, "model_failed"));
  }
}
