// AI for apps in the formats every AI library speaks. An app with
// "ai": true has env.OPENAI_API_KEY and env.ANTHROPIC_API_KEY, so openai,
// @anthropic-ai/sdk and ai-sdk work as their own docs say, with any of our
// text models:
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
// /v1/messages (Claude), /v1/models. env.AI.run with stream, and a frontier
// model's tools and images there, run through here too (runWireInputs).
//
// Each call reserves the most it can cost in the company's day and budget
// (reserveAi), runs, and settles on the provider's own token counts; a
// stream is read to its end here even when nobody reads it (pumpStream).
// Nothing of a prompt or an answer is logged.

import type { Env } from "../../platform/types";
import { AI_MAX_INPUT_CHARS, AI_MAX_TOKENS, AI_MODELS, AiError, REPLACED_MODELS, aiDeps, aiDpaCheck, checkAiInputs, estimateTokens, failureText, isTextModel, logAiFailure, neuronsFor, readAll, reserveAi, type AiDeps, type AppAIProps } from "./app-ai";
import {
  FRONTIER_DEFAULT_MAX_TOKENS,
  FRONTIER_MAX_INPUT_CHARS,
  FRONTIER_MAX_TOKENS,
  FRONTIER_MIN_MAX_TOKENS,
  FRONTIER_MODELS,
  UNIFIED_BILLING_FEE,
  frontierModel,
  frontierUseNeurons,
  gatewayCost,
  openFrontier,
  reconcileFrontier
} from "./app-ai-frontier";
import { NEURON_USD } from "./app-ai";
import { UsageMeter, chatUsage, checkChat, checkMessages, fromMessages, pumpStream, type TokenUse, type WireCall, type WireFormat, type WireLimits, type WireProvider, type WireShape } from "./app-ai-wire";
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

const textModels = (deps: AiDeps): string[] => [...Object.keys(AI_MODELS).filter((id) => deps.ai && isTextModel(id)), ...(deps.frontier?.accountId ? Object.keys(FRONTIER_MODELS) : [])];

/** The model a library names: our id, or the provider's own name for it
 *  ("claude-sonnet-5-5", "gpt-5.5"). Never another model than asked. */
export function resolveModel(name: unknown, available: string[]): string | null {
  if (typeof name !== "string") return null;
  const id = Object.prototype.hasOwnProperty.call(REPLACED_MODELS, name) ? REPLACED_MODELS[name] : name;
  if (available.includes(id)) return id;
  const plain = (s: string) => s.slice(s.lastIndexOf("/") + 1).toLowerCase().replace(/\./g, "-");
  const asked = plain(id).replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
  return available.find((m) => !m.startsWith("@") && plain(m) === asked) ?? null;
}

function providerOf(model: string): WireProvider {
  return frontierModel(model)?.provider ?? "workers-ai";
}

function limitsOf(model: string, defaultTokens?: number): WireLimits {
  if (frontierModel(model)) return { provider: providerOf(model), images: true, maxChars: FRONTIER_MAX_INPUT_CHARS, defaultTokens: defaultTokens ?? 4096, minTokens: FRONTIER_MIN_MAX_TOKENS, maxTokens: FRONTIER_MAX_TOKENS };
  return { provider: "workers-ai", images: AI_MODELS[model]?.kind === "vision", maxChars: AI_MAX_INPUT_CHARS, defaultTokens: AI_MAX_TOKENS, minTokens: 1, maxTokens: AI_MAX_TOKENS };
}

function neuronsOf(model: string, u: TokenUse): number {
  if (frontierModel(model)) return frontierUseNeurons(model, u);
  return neuronsFor(model, { inTokens: u.input + u.cacheRead + u.cacheWrite + u.cacheWriteLong, outTokens: u.output });
}

// ---------- running ----------

/** The provider refused or failed: what the app is told. Its own words only
 *  about the request itself (they name the field); about our account, ours. */
function upstreamError(model: string, status: number, message: string): AiError {
  if (status === 400 || status === 413 || status === 422) return new AiError(`${model}: ${message.replace(/\s+/g, " ").slice(0, 500) || "the request was refused"}`, status);
  if (status === 429) return new AiError("The model is busy: try again in a moment, or try another model.", 429, "rate_limited");
  if (status === 401 || status === 402 || status === 403) return new AiError("AI isn't available right now. Try again later.", 503, "unavailable");
  return new AiError(failureText(String(status || "")), 502, "model_failed");
}

/** A provider's error body: OpenAI's, Anthropic's or Cloudflare's. */
function errorMessage(text: string): string {
  try {
    const o = JSON.parse(text);
    const e = o?.error ?? o?.errors?.[0];
    return String((isObj(e) ? e.message : e) ?? "");
  } catch {
    return "";
  }
}

/** Workers AI's own error codes as HTTP statuses: 5004 to 5006 and 8007
 *  are about the input, 3040 is no capacity. */
function workersAiError(model: string, e: unknown): AiError {
  const msg = String((e as Error)?.message || e);
  const code = Number(/^\s*(\d{3,5})\b/.exec(msg)?.[1] || 0);
  if ([5004, 5005, 5006, 8007].includes(code)) return upstreamError(model, 400, msg.replace(/^\s*\d+:\s*/, ""));
  if (code === 3040 || code === 3036) return upstreamError(model, 429, "");
  return new AiError(failureText(msg), 502, "model_failed");
}

/** What a frontier model writes a second, on the low side (a stream cut off
 *  before its count). */
const LEAST_TOKENS_PER_SECOND = 50;

export type WireAnswer = { stream: ReadableStream<Uint8Array> } | { json: Obj };

/** One checked call: reserved, run and metered. */
export async function runWire(deps: AiDeps, caller: { companyId: string; tier: AppAIProps["tier"]; app?: string }, model: string, call: WireCall, shape: WireShape): Promise<WireAnswer> {
  const provider = providerOf(model);
  // A company that holds customer data: the model's maker only with a DPA (subprocessors.ts)
  if (provider !== "workers-ai") await aiDpaCheck(deps, caller.companyId, model);
  const cfg = deps.frontier;
  const doFetch: typeof fetch = deps.fetch || ((...a) => fetch(...a));
  const meta = { companyId: caller.companyId, app: caller.app || "" };
  // Writing a prompt to Claude's cache costs up to twice its input price
  const cached = provider === "anthropic" && !!call.caches;
  const none = { cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 };
  const most = neuronsOf(model, cached ? { ...none, input: 0, cacheWriteLong: call.inTokens, output: call.maxOut } : { ...none, input: call.inTokens, output: call.maxOut });
  const held = await reserveAi(deps, caller, most, true);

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
      const res = await openFrontier(cfg!, doFetch, provider === "anthropic" ? "messages" : "chat/completions", { model, ...call.body }, meta, abort.signal).catch((e) => {
        logAiFailure(caller, model, "");
        throw upstreamError(model, 0, "");
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 10_000);
        // 402: the gateway's credits are used up (code 2021), so every app's
        // frontier calls fail until they are topped up
        logAiFailure(caller, model, String(res.status));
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

  /** What it cost: by the provider's counts, or (none: cut off) by the
   *  gateway's own cost, or by what was heard. `atMost`: `use` is the most
   *  it can have been, else the least */
  const settle = async (use: TokenUse, exact: boolean, atMost = false) => {
    let neurons = neuronsOf(model, use);
    if (!exact && logId && cfg) {
      const wait = deps.wait || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      await wait(3000);
      const usd = await gatewayCost(cfg, deps.ai, doFetch, logId).catch(() => null);
      // (a call cut off may be logged with its prompt's cost alone)
      if (typeof usd === "number" && usd > 0) neurons = Math.max(atMost ? 0 : neurons, (usd * (1 + UNIFIED_BILLING_FEE)) / NEURON_USD);
    }
    await held.settle(neurons);
    if (!exact) console.warn(JSON.stringify({ app_ai_estimated: Math.round(neurons), model, company: caller.companyId, app: caller.app }));
    else if (logId && cfg) {
      const p = reconcileFrontier(cfg, deps.ai, doFetch, { model, ...meta, logId, inTokens: use.input, outTokens: use.output, oursUsd: (neurons * NEURON_USD) / (1 + UNIFIED_BILLING_FEE) }, deps.wait || ((ms) => new Promise((r) => setTimeout(r, ms))));
      deps.waitUntil?.(p.catch(() => {}));
    }
  };

  if (call.stream) {
    const upstream = answer instanceof ReadableStream ? answer : answer instanceof Response ? answer.body : null;
    if (!upstream) {
      await held.settle(most);
      throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
    }
    const began = Date.now();
    // (not `call` in the stream's work: it holds the request, images and all)
    const { maxOut } = call;
    const { stream, done } = pumpStream({
      upstream,
      provider,
      model,
      shape,
      wantsUsage: call.wantsUsage,
      promptEstimate: call.inTokens,
      abort: () => abort.abort(),
      settle: (r) => {
        // We stopped it while it wrote. These models think first and don't
        // send it, but bill it: at least what they write in that time
        const quiet = r.cut && !r.exact && provider !== "workers-ai" ? Math.min(maxOut, Math.floor(((Date.now() - began) / 1000) * LEAST_TOKENS_PER_SECOND)) : 0;
        return settle({ ...r.use, output: Math.max(r.use.output, quiet) }, r.exact);
      }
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
    await settle({ ...none, input: call.inTokens, output: call.maxOut }, false, true);
    throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
  }
  const meter = new UsageMeter(provider);
  meter.add(out);
  const use = meter.use(call.inTokens);
  if (!meter.exact) use.output = Math.max(use.output, estimateTokens(JSON.stringify(out)));
  await settle(use, meter.exact);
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

const PLAIN_KEYS = new Set(["messages", "prompt", "max_tokens", "temperature", "top_p"]);

/** Whether an env.AI.run goes through here: a text model's stream, and a
 *  frontier model's call with more than text (tools, images, ...). */
export function isWireCall(deps: AiDeps, model: string, inputs: unknown): boolean {
  if (!isObj(inputs) || !isTextModel(model)) return false;
  if (!frontierModel(model)) return !!inputs.stream;
  if (!deps.frontier?.accountId) return false;
  if (Object.keys(inputs).some((k) => !PLAIN_KEYS.has(k) && inputs[k] !== undefined)) return true;
  return Array.isArray(inputs.messages) && inputs.messages.some((m: unknown) => isObj(m) && (typeof m.content !== "string" || m.role === "tool" || m.tool_calls));
}

/** Such a call: a stream of server-sent events in Workers AI's shape (chat
 *  completion chunks), or { response, tool_calls, choices, usage, model }. */
export async function runWireInputs(deps: AiDeps, caller: { companyId: string; tier: AppAIProps["tier"]; app?: string }, model: string, inputs: Obj): Promise<unknown> {
  let call: WireCall | { error: string };
  const frontier = !!frontierModel(model);
  if (frontier) {
    const { prompt, ...rest } = inputs;
    if ((prompt === undefined) === (rest.messages === undefined)) throw new AiError("Give messages (a list of { role, content }) or prompt (a string), one of them.");
    call = checkChat(prompt === undefined ? rest : { ...rest, messages: [{ role: "user", content: prompt }] }, limitsOf(model, FRONTIER_DEFAULT_MAX_TOKENS));
  } else {
    const c = checkAiInputs(model, inputs);
    call = "error" in c ? c : { body: c.inputs, stream: true, wantsUsage: true, inTokens: c.most.inTokens!, maxOut: c.most.outTokens! };
  }
  if ("error" in call) throw new AiError(call.error);
  const a = await runWire(deps, caller, model, { ...call, wantsUsage: true }, frontier ? "chat" : "raw");
  if ("stream" in a) return a.stream;
  const m = a.json.choices[0].message;
  const calls = (m.tool_calls || []).map((c: Obj) => ({ id: c.id, name: c.function?.name, arguments: parsed(c.function?.arguments) }));
  return { response: m.content ?? "", ...(calls.length ? { tool_calls: calls } : {}), ...a.json };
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
    const models = textModels(deps).filter((m) => !claude || m.startsWith("anthropic/"));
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
    if (!model) throw new AiError(`The model "${String(asked).slice(0, 80)}" isn't available. Models: ${models.join(", ")}.`, 404, "model_not_found");
    const limits = limitsOf(model);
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
    const work = runWire(deps, p, model, call, format);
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
