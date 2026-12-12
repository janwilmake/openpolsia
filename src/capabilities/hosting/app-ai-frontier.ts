// Frontier models (Claude, GPT, Gemini) for env.AI of apps, through
// Cloudflare AI Gateway with Unified Billing: Cloudflare holds the
// provider keys and takes the cost from prepaid credits; we meter each
// call with our own price table and charge the company at cost.
//
// OFF until AI_GATEWAY_ID is set (then env.AI.models() lists these models
// and env.AI.run takes them). Two ways to reach the gateway:
// - AI_GATEWAY_ID only: the worker's own AI binding,
//     env.AI.run(model, body, { gateway: { id, metadata: { companyId, app } } })
//   (the gateway must be in the worker's own Cloudflare account).
// - AI_GATEWAY_ID, AI_GATEWAY_ACCOUNT_ID and the secret AI_GATEWAY_TOKEN:
//   the REST API of another account (POST /ai/v1/chat/completions with
//   cf-aig-gateway-id and cf-aig-metadata). The planned setup: a separate
//   Cloudflare account, so a suspension over a provider's terms never
//   touches hosting (TODO.md).
// https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/
// https://developers.cloudflare.com/ai-gateway/usage/rest-api/
//
// Apps send the same shape as Workers AI's text models ({ messages or
// prompt, max_tokens, temperature, top_p }). A call with stream, tools or
// images goes through app-ai-api.ts (the REST API only). Claude's
// and OpenAI's current models take only their default temperature and
// top_p (any other value is a 400), so those are refused up front with our
// words; Gemini takes them. Every model here thinks before it answers and
// the thinking counts as output, so a max_tokens under
// FRONTIER_MIN_MAX_TOKENS is raised to it (else a small max_tokens can end
// in an empty answer); only the tokens used are billed. The answer
// is { response, usage: { prompt_tokens, completion_tokens }, model }
// whatever the provider answered.
//
// Costs: the provider's own price per million tokens plus Unified
// Billing's 5% fee on credits, turned into neurons ($0.011 per 1,000) so
// they share the company's daily AI limit and its ai_neurons usage. After
// each call the gateway's own cost for its log entry (getLog) is compared
// with ours and the difference logged ("ai_gateway_cost"); we never bill
// from it. Cached input is billed at the full input price (an upper bound).

import { NEURON_USD, estimateTokens } from "./app-ai";
import type { TokenUse } from "./app-ai-wire";

/** Unified Billing's fee: 5% on every credit purchase
 *  (https://developers.cloudflare.com/ai-gateway/features/unified-billing/). */
export const UNIFIED_BILLING_FEE = 0.05;

export interface FrontierModel {
  provider: "anthropic" | "openai" | "google";
  /** USD per million input and output tokens, the provider's standard price */
  inUsdPerM: number;
  outUsdPerM: number;
  /** A prompt over this many tokens pays the long prices (whole request) */
  longFrom?: number;
  longInUsdPerM?: number;
  longOutUsdPerM?: number;
  /** A prompt's cached tokens, as a part of the input price: read, written
   *  (5 minutes; OpenAI's 30), written for an hour. Without: 1 */
  cache?: { read: number; write?: number; writeLong?: number };
  /** Reads images */
  images: true;
  use: string;
}

/** Model ids from Cloudflare's catalog (https://developers.cloudflare.com/ai/models/);
 *  prices from the providers' own pages, read 6 Dec 2026:
 *  - https://platform.claude.com/docs/en/about-claude/pricing
 *  - https://developers.openai.com/api/docs/pricing ("short" is <= 272K tokens)
 *  - https://aistudio.google.com/docs/pricing (gemini-3.1-pro-preview there) */
export const FRONTIER_MODELS: Record<string, FrontierModel> = {
  "anthropic/claude-sonnet-5.5": { provider: "anthropic", inUsdPerM: 2, outUsdPerM: 10, cache: { read: 0.05, write: 1.25, writeLong: 2 }, images: true, use: "Claude: writing, reasoning, tool use" },
  "anthropic/claude-haiku-5.5": { provider: "anthropic", inUsdPerM: 0.1, outUsdPerM: 0.5, longFrom: 100_000, longInUsdPerM: 0.5, longOutUsdPerM: 2.5, cache: { read: 0.1, write: 1.25, writeLong: 2 }, images: true, use: "Claude, fast and cheap: classify, extract, short answers" },
  "openai/gpt-5.5": { provider: "openai", inUsdPerM: 5, outUsdPerM: 30, longFrom: 272_000, longInUsdPerM: 10, longOutUsdPerM: 45, cache: { read: 0.1 }, images: true, use: "OpenAI's flagship" },
  "openai/gpt-6-luna": { provider: "openai", inUsdPerM: 0.1, outUsdPerM: 0.5, longFrom: 272_000, longInUsdPerM: 0.2, longOutUsdPerM: 0.75, cache: { read: 0.1, write: 1.25 }, images: true, use: "OpenAI, fast and cheap" },
  "google/gemini-3.1-pro": { provider: "google", inUsdPerM: 2, outUsdPerM: 12, longFrom: 200_000, longInUsdPerM: 4, longOutUsdPerM: 18, cache: { read: 0.1 }, images: true, use: "Gemini: long documents, reasoning" },
  "google/gemini-3.5-flash-lite": { provider: "google", inUsdPerM: 0.3, outUsdPerM: 2.5, cache: { read: 0.1 }, images: true, use: "Gemini, fast and cheap" }
};

/** Where the gateway is (from the worker's env), or undefined: off. */
export interface FrontierConfig {
  gatewayId: string;
  /** Both set: the REST API of that account, else the AI binding */
  accountId?: string;
  token?: string;
}

export function frontierConfig(env: { AI_GATEWAY_ID?: string; AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_TOKEN?: string }): FrontierConfig | undefined {
  const gatewayId = String(env.AI_GATEWAY_ID || "").trim();
  if (!gatewayId) return undefined;
  const accountId = String(env.AI_GATEWAY_ACCOUNT_ID || "").trim();
  const token = String(env.AI_GATEWAY_TOKEN || "").trim();
  // An account without its token (or the reverse) is a half-done setup:
  // off, rather than the binding of the wrong account
  if (!accountId !== !token) return undefined;
  return accountId ? { gatewayId, accountId, token } : { gatewayId };
}

export function frontierModel(model: string): FrontierModel | undefined {
  return Object.prototype.hasOwnProperty.call(FRONTIER_MODELS, model) ? FRONTIER_MODELS[model] : undefined;
}

/** What a call costs in USD: the provider's price (long prices when the
 *  prompt is over the model's threshold), with or without the 5% fee. */
export function frontierUsd(model: string, inTokens: number, outTokens: number, withFee = true): number {
  const m = frontierModel(model);
  if (!m) return 0;
  const long = m.longFrom !== undefined && inTokens > m.longFrom;
  const usd = (inTokens * (long ? m.longInUsdPerM! : m.inUsdPerM) + outTokens * (long ? m.longOutUsdPerM! : m.outUsdPerM)) / 1e6;
  return withFee ? usd * (1 + UNIFIED_BILLING_FEE) : usd;
}

/** The same in neurons, the unit of the daily limit and of ai_neurons. */
export function frontierNeurons(model: string, inTokens: number, outTokens: number): number {
  return frontierUsd(model, inTokens, outTokens) / NEURON_USD;
}

/** A call by its token counts, cached ones at their own price, in neurons. */
export function frontierUseNeurons(model: string, u: TokenUse): number {
  const c = frontierModel(model)?.cache;
  const prompt = u.input + u.cacheRead + u.cacheWrite + u.cacheWriteLong;
  const priced = u.input + u.cacheRead * (c?.read ?? 1) + u.cacheWrite * (c?.write ?? 1) + u.cacheWriteLong * (c?.writeLong ?? 1);
  // The long price goes by the whole prompt
  const perToken = prompt > 0 ? (frontierNeurons(model, prompt, 0) / prompt) : 0;
  return priced * perToken + (frontierNeurons(model, prompt, u.output) - frontierNeurons(model, prompt, 0));
}

export const FRONTIER_DEFAULT_MAX_TOKENS = 1024;
/** The least max_tokens sent: room for the thinking before the answer
 *  (a lower max_tokens from the app is raised to this) */
export const FRONTIER_MIN_MAX_TOKENS = 1024;
export const FRONTIER_MAX_TOKENS = 16_384;
/** The input of one call to these models (images not counted): an agent's
 *  conversation, about 130,000 tokens */
export const FRONTIER_MAX_INPUT_CHARS = 400_000;
/** Providers whose current models refuse a non-default temperature or top_p */
const NO_SAMPLING: Partial<Record<FrontierModel["provider"], string>> = { anthropic: "Claude", openai: "OpenAI" };
const FRONTIER_KEYS = new Set(["messages", "prompt", "max_tokens", "temperature", "top_p"]);
const ROLES = new Set(["system", "user", "assistant"]);

export interface FrontierInputs {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  max_tokens: number;
  temperature?: number;
  top_p?: number;
}

/** The call's inputs in our shape and the most it can use, or why not. */
export function checkFrontierInputs(model: string, inputs: unknown, maxChars: number): { inputs: FrontierInputs; inTokens: number; maxOut: number } | { error: string } {
  const m = frontierModel(model);
  if (!m) return { error: `The model "${String(model).slice(0, 80)}" isn't available.` };
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return { error: "The second argument of env.AI.run is an object, e.g. { messages: [...] }." };
  const raw = inputs as Record<string, unknown>;
  const extra = Object.keys(raw).filter((k) => !FRONTIER_KEYS.has(k));
  if (extra.length) return { error: `Not available: ${extra.slice(0, 3).join(", ")}. This model takes messages (or prompt), max_tokens, temperature and top_p.` };
  let size: number;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return { error: "The inputs must be plain JSON." };
  }
  if (size > maxChars) return { error: `The inputs are ${size.toLocaleString("en-US")} characters; at most ${maxChars.toLocaleString("en-US")} per call.` };
  if ((raw.messages !== undefined) === (raw.prompt !== undefined)) return { error: "Give messages (a list of { role, content }) or prompt (a string), one of them." };
  let messages: FrontierInputs["messages"];
  if (raw.messages !== undefined) {
    if (!Array.isArray(raw.messages) || !raw.messages.length) return { error: "messages must be a list of { role, content }." };
    messages = [];
    for (const msg of raw.messages) {
      if (!msg || typeof msg !== "object" || !ROLES.has((msg as any).role)) return { error: 'Each message needs a role: "system", "user" or "assistant".' };
      if (typeof (msg as any).content !== "string") return { error: "Each message's content is text." };
      messages.push({ role: (msg as any).role, content: (msg as any).content });
    }
  } else {
    if (typeof raw.prompt !== "string") return { error: "prompt must be a string." };
    messages = [{ role: "user", content: raw.prompt }];
  }
  let maxOut = FRONTIER_DEFAULT_MAX_TOKENS;
  if (raw.max_tokens !== undefined) {
    const n = raw.max_tokens;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > FRONTIER_MAX_TOKENS) return { error: `max_tokens must be a whole number from 1 to ${FRONTIER_MAX_TOKENS}.` };
    maxOut = Math.max(n, FRONTIER_MIN_MAX_TOKENS);
  }
  const out: FrontierInputs = { messages, max_tokens: maxOut };
  for (const k of ["temperature", "top_p"] as const) {
    if (raw[k] === undefined) continue;
    // Only their default (any other value is the provider's 400)
    const who = NO_SAMPLING[m.provider];
    if (who) return { error: `${k} isn't available for ${who}'s models: leave it out.` };
    if (typeof raw[k] !== "number" || !Number.isFinite(raw[k] as number) || (raw[k] as number) < 0 || (raw[k] as number) > 2) return { error: `${k} must be a number from 0 to 2.` };
    out[k] = raw[k] as number;
  }
  return { inputs: out, inTokens: estimateTokens(JSON.stringify(messages)), maxOut };
}

/** The body for the AI binding, in the format Cloudflare's catalog gives
 *  each provider: Anthropic Messages for Claude (system apart, max_tokens),
 *  chat completions for the others (OpenAI's newer models take
 *  max_completion_tokens, not max_tokens). */
export function bindingBody(model: string, inputs: FrontierInputs): Record<string, unknown> {
  const m = frontierModel(model)!;
  if (m.provider === "anthropic") {
    const system = inputs.messages.filter((x) => x.role === "system").map((x) => x.content).join("\n\n");
    return {
      messages: inputs.messages.filter((x) => x.role !== "system"),
      ...(system ? { system } : {}),
      max_tokens: inputs.max_tokens,
      ...(inputs.temperature !== undefined ? { temperature: inputs.temperature } : {}),
      ...(inputs.top_p !== undefined ? { top_p: inputs.top_p } : {})
    };
  }
  return chatBody(model, inputs, false);
}

/** A chat completions body (the REST endpoint takes it for every provider). */
export function chatBody(model: string, inputs: FrontierInputs, withModel = true): Record<string, unknown> {
  const m = frontierModel(model)!;
  const { max_tokens, ...rest } = inputs;
  return { ...(withModel ? { model } : {}), ...rest, ...(m.provider === "openai" ? { max_completion_tokens: max_tokens } : { max_tokens }) };
}

/** The provider's answer as { response, usage, model }: chat completions,
 *  Anthropic Messages or Gemini's own shape. Tokens the answer doesn't
 *  report are undefined (the caller estimates them). */
export function parseFrontierOutput(model: string, out: unknown): { response: string; usage: { prompt_tokens?: number; completion_tokens?: number }; model: string } {
  const o = (out && typeof out === "object" ? out : {}) as any;
  let response = "";
  if (Array.isArray(o.choices)) response = String(o.choices[0]?.message?.content ?? "");
  else if (Array.isArray(o.content)) response = o.content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("");
  else if (Array.isArray(o.candidates)) response = (o.candidates[0]?.content?.parts || []).map((p: any) => (p?.thought ? "" : String(p?.text ?? ""))).join("");
  else if (typeof o.response === "string") response = o.response;
  else if (typeof out === "string") response = out;
  const num = (...xs: unknown[]) => {
    for (const x of xs) if (typeof x === "number" && Number.isFinite(x) && x >= 0) return x;
    return undefined;
  };
  const u = o.usage || {};
  const g = o.usageMetadata || {};
  const gOut = num(g.candidatesTokenCount);
  const prompt = num(u.prompt_tokens, u.input_tokens, g.promptTokenCount);
  let completion = num(u.completion_tokens, u.output_tokens, gOut === undefined ? undefined : gOut + (num(g.thoughtsTokenCount) ?? 0));
  // Gemini bills its thinking as output, and its chat completions answer
  // may leave the thinking out of completion_tokens: take the larger of
  // completion_tokens and total - prompt; with no total, add
  // reasoning_tokens when given (OpenAI and Claude count it in already)
  if (frontierModel(model)?.provider === "google" && completion !== undefined) {
    const total = num(u.total_tokens, g.totalTokenCount);
    const reasoning = num(u.completion_tokens_details?.reasoning_tokens, u.reasoning_tokens);
    if (total !== undefined && prompt !== undefined) completion = Math.max(completion, total - prompt);
    else if (reasoning !== undefined) completion += reasoning;
  }
  return { response, usage: { prompt_tokens: prompt, completion_tokens: completion }, model };
}

/** What the AI binding offers for this (the worker's Env.AI). */
export interface GatewayBinding {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: { gateway?: { id: string; metadata?: Record<string, string> }; returnRawResponse?: boolean; extraHeaders?: Record<string, string> }
  ): Promise<unknown>;
  gateway?(id: string): { getLog(logId: string): Promise<{ cost?: number }> };
}

/** Run one call on the gateway; returns the raw answer and its log id. */
export async function runFrontier(
  cfg: FrontierConfig,
  ai: GatewayBinding | undefined,
  doFetch: typeof fetch,
  model: string,
  inputs: FrontierInputs,
  metadata: { companyId: string; app: string }
): Promise<{ out: unknown; logId: string | null }> {
  if (cfg.accountId && cfg.token) {
    const res = await doFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.token}`,
        "content-type": "application/json",
        "cf-aig-gateway-id": cfg.gatewayId,
        "cf-aig-metadata": JSON.stringify(metadata),
        ...NO_BODIES
      },
      body: JSON.stringify(chatBody(model, inputs))
    });
    return readGatewayAnswer(res);
  }
  if (!ai) throw new Error("no AI binding");
  // The raw response: its own cf-aig-log-id (env.AI.aiGatewayLogId is
  // shared by every call in this isolate, so not read)
  const res = await ai.run(model, bindingBody(model, inputs), { gateway: { id: cfg.gatewayId, metadata }, returnRawResponse: true, extraHeaders: NO_BODIES });
  if (res instanceof Response) return readGatewayAnswer(res);
  return { out: res, logId: null };
}

/** A gateway call in either format, its answer unread (app-ai-api.ts). */
export function openFrontier(cfg: FrontierConfig, doFetch: typeof fetch, path: "chat/completions" | "messages", body: object, metadata: { companyId: string; app: string }, signal: AbortSignal): Promise<Response> {
  return doFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId!)}/ai/v1/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      ...(path === "messages" ? { "anthropic-version": "2023-06-01" } : {}),
      "cf-aig-gateway-id": cfg.gatewayId,
      "cf-aig-metadata": JSON.stringify(metadata),
      ...NO_BODIES
    },
    body: JSON.stringify(body),
    signal
  });
}

/** Keep AI Gateway's log to metadata, tokens and cost: no prompts or answers
 *  stored (https://developers.cloudflare.com/ai-gateway/observability/logging/). */
const NO_BODIES = { "cf-aig-collect-log-payload": "false" };

async function readGatewayAnswer(res: Response): Promise<{ out: unknown; logId: string | null }> {
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: the gateway refused the call`);
  let out: unknown;
  try {
    out = JSON.parse(text);
  } catch {
    throw new Error("the gateway's answer wasn't JSON");
  }
  // The binding's raw answer may wrap the result ({ result, success })
  if (out && typeof out === "object" && "result" in out && "success" in out) out = (out as { result: unknown }).result;
  return { out, logId: res.headers.get("cf-aig-log-id") };
}

/** The gateway's own cost (USD, without the credit fee) of a log entry;
 *  null when it has none (yet); "no access" when the token may not read
 *  logs (401 or 403: the token needs AI Gateway Read). */
export async function gatewayCost(cfg: FrontierConfig, ai: GatewayBinding | undefined, doFetch: typeof fetch, logId: string): Promise<number | null | "no access"> {
  if (cfg.accountId && cfg.token) {
    const res = await doFetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}/logs/${encodeURIComponent(logId)}`,
      { headers: { authorization: `Bearer ${cfg.token}` } }
    );
    if (res.status === 401 || res.status === 403) return "no access";
    if (!res.ok) return null;
    const cost = ((await res.json()) as { result?: { cost?: unknown } })?.result?.cost;
    return typeof cost === "number" && Number.isFinite(cost) ? cost : null;
  }
  const log = await ai?.gateway?.(cfg.gatewayId).getLog(logId);
  return typeof log?.cost === "number" && Number.isFinite(log.cost) ? log.cost : null;
}

/** Compare our metered cost with the gateway's and log the difference
 *  (never billed from: the founder pays what we metered). */
export async function reconcileFrontier(
  cfg: FrontierConfig,
  ai: GatewayBinding | undefined,
  doFetch: typeof fetch,
  call: { model: string; companyId: string; app: string; logId: string | null; inTokens: number; outTokens: number; oursUsd?: number },
  wait: (ms: number) => Promise<void>
): Promise<void> {
  if (!call.logId) return;
  const ours = call.oursUsd ?? frontierUsd(call.model, call.inTokens, call.outTokens, false);
  let theirs: number | null = null;
  let noAccess = false;
  // The log entry can take a few seconds to have its cost; a token that
  // may not read logs: skip (our own cost is still logged)
  for (const ms of [3000, 10000]) {
    await wait(ms);
    let got: number | null | "no access" = null;
    try {
      got = await gatewayCost(cfg, ai, doFetch, call.logId);
    } catch (e) {
      if (/\b(401|403)\b|forbidden|unauthori[sz]ed/i.test(String((e as Error)?.message || e))) got = "no access";
    }
    if (got === "no access") {
      noAccess = true;
      break;
    }
    theirs = got;
    if (theirs !== null) break;
  }
  console.log(
    JSON.stringify({
      ai_gateway_cost: {
        model: call.model,
        company: call.companyId,
        app: call.app,
        log: call.logId,
        ours_usd: +ours.toFixed(6),
        gateway_usd: theirs === null ? null : +theirs.toFixed(6),
        diff_usd: theirs === null ? null : +(ours - theirs).toFixed(6),
        ...(noAccess ? { skipped: "the token may not read gateway logs (needs AI Gateway Read)" } : {})
      }
    })
  );
}
