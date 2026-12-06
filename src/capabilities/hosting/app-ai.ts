// env.AI of a worker app: Workers AI through OpenPolsia, so founders need
// no AI account or key. An app asks for it in openpolsia.json ("ai": true);
// it is an RPC stub of AppAI (from ctx.exports, see sandboxBindings in
// app-serve.ts) with props { companyId, app, env, tier } that the app can't
// see or change. The same call as Cloudflare's own binding:
//
//   const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fp8", {
//     messages: [{ role: "system", content: "..." }, { role: "user", content: question }],
//     max_tokens: 400
//   });                                   // { response, usage }
//   const emb = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: ["a", "b"] });
//                                         // { shape: [2, 768], data: [[...], [...]] }
//   await env.AI.models();                // the allowed models, with prices
//
// Only text generation and embeddings, only the models of AI_MODELS. No
// image generation (Claude's directory takes no AI image generation: the
// generateImage tool was removed for it), no streaming (each answer is
// metered from its token counts), no LoRA or raw prompts.
//
// Costs: Workers AI's neurons, at Cloudflare's price ($0.011 per 1,000),
// metered for the company's monthly budget (usage.ts ai_neurons). A model's
// neurons per million input and output tokens are Cloudflare's published
// numbers (AI_MODELS). Tokens are the model's own count (usage) when it
// gives one, else estimated at one token per 3 bytes of UTF-8 (English
// runs about 4 characters a token; Chinese, Japanese or emoji take 3 or 4
// bytes a character, so counting bytes never estimates them 4 times too
// low). Before each call the most it can cost (its input, plus max_tokens
// of output) is taken from the company's daily AI allowance
// (AI_DAILY_NEURONS, D1 daily_cap); after it, what it didn't use is given
// back, or what it used beyond that is added (with no limit: the next call
// sees it).
//
// Vectorize (an index per app for "chat with your documents") isn't here
// yet: an app keeps its embeddings in its own SQLite database (class App)
// and compares them in code, which is fast enough for a few thousand
// passages (skills/start-my-business/ai-in-apps.md).

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "./app-serve";
import { addDailyAmount, capDay, reserveDailyAmount, releaseDailyAmount } from "../../platform/caps";
import { usageBuffer, companySink } from "../../platform/usage";

/** USD per neuron (Workers AI: $0.011 per 1,000 neurons). */
export const NEURON_USD = 0.011 / 1000;

export interface AiTextModel {
  kind: "text";
  /** Neurons per million input and output tokens (Cloudflare's pricing page) */
  inPerM: number;
  outPerM: number;
  use: string;
}
export interface AiEmbeddingModel {
  kind: "embeddings";
  inPerM: number;
  dimensions: number;
  use: string;
}

/** The models apps may use. Neurons per million tokens from
 *  https://developers.cloudflare.com/workers-ai/platform/pricing/ (Dec 2026). */
export const AI_MODELS: Record<string, AiTextModel | AiEmbeddingModel> = {
  "@cf/meta/llama-3.1-8b-instruct-fp8": { kind: "text", inPerM: 13778, outPerM: 26128, use: "the default: chat, summaries, drafts, extraction" },
  "@cf/meta/llama-3.2-3b-instruct": { kind: "text", inPerM: 4625, outPerM: 30475, use: "small and fast: classify, tag, short answers" },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { kind: "text", inPerM: 31876, outPerM: 50488, use: "better writing and reasoning, long documents" },
  "@cf/google/gemma-3-12b-it": { kind: "text", inPerM: 31371, outPerM: 50560, use: "many languages" },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { kind: "text", inPerM: 26668, outPerM: 204805, use: "the strongest; its output costs most" },
  "@cf/baai/bge-small-en-v1.5": { kind: "embeddings", inPerM: 1841, dimensions: 384, use: "English search, smallest vectors" },
  "@cf/baai/bge-base-en-v1.5": { kind: "embeddings", inPerM: 6058, dimensions: 768, use: "English search" },
  "@cf/baai/bge-large-en-v1.5": { kind: "embeddings", inPerM: 18582, dimensions: 1024, use: "English search, best quality" },
  "@cf/baai/bge-m3": { kind: "embeddings", inPerM: 1075, dimensions: 1024, use: "search in many languages, cheapest" }
};

/** Neurons per company and UTC day, all its apps and environments together
 *  (free: 10,000, Cloudflare's own free daily amount, about $0.11; paid:
 *  200,000, about $2.20). The monthly budget (usage.ts) still applies. */
export const AI_DAILY_NEURONS: Record<Tier, number> = { free: 10_000, paid: 200_000 };
/** Output tokens: when the call names none, and the most it may ask. */
export const AI_DEFAULT_MAX_TOKENS = 512;
export const AI_MAX_TOKENS = 4096;
/** The input of one call (its JSON), and texts per embeddings call. */
export const AI_MAX_INPUT_CHARS = 100_000;
export const AI_MAX_TEXTS = 100;
/** UTF-8 bytes per token, where the model gives no count (on the high side
 *  for English, about right for other scripts). */
export const BYTES_PER_TOKEN = 3;

/** Estimated tokens of a text: its UTF-8 bytes / BYTES_PER_TOKEN. */
export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / BYTES_PER_TOKEN);
}

const TEXT_KEYS = new Set(["messages", "prompt", "max_tokens", "temperature", "top_p", "top_k", "seed", "repetition_penalty", "frequency_penalty", "presence_penalty", "response_format", "tools"]);
const EMBEDDING_KEYS = new Set(["text", "pooling"]);
const ROLES = new Set(["system", "user", "assistant", "tool"]);

/** Why the app can't make this call (our words), thrown to the app. */
export class AiError extends Error {}

/** The call's inputs as Workers AI gets them, and the most it can cost
 *  (tokens in, tokens out at most), or why not. */
export function checkAiInputs(model: string, inputs: unknown): { inputs: Record<string, unknown>; inTokens: number; maxOut: number } | { error: string } {
  const m = Object.prototype.hasOwnProperty.call(AI_MODELS, model) ? AI_MODELS[model] : null;
  if (!m) {
    const hint = /image|flux|stable-diffusion|dreamshaper|lucid/i.test(model) ? " Image generation isn't available." : "";
    return { error: `The model "${String(model).slice(0, 80)}" isn't available.${hint} Models: ${Object.keys(AI_MODELS).join(", ")} (env.AI.models() lists them with prices).` };
  }
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return { error: "The second argument of env.AI.run is an object, e.g. { messages: [...] } or { text: [...] }." };
  const raw = inputs as Record<string, unknown>;
  let size: number;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return { error: "The inputs must be plain JSON." };
  }
  if (size > AI_MAX_INPUT_CHARS) return { error: `The inputs are ${size.toLocaleString("en-US")} characters; at most ${AI_MAX_INPUT_CHARS.toLocaleString("en-US")} per call. Send less (the most relevant passages), or split it.` };
  if (raw.stream) return { error: "Streaming isn't available: leave out stream and read the whole answer." };
  if (m.kind === "embeddings") {
    const extra = Object.keys(raw).filter((k) => !EMBEDDING_KEYS.has(k));
    if (extra.length) return { error: `An embeddings model takes { text } only (not ${extra.slice(0, 3).join(", ")}).` };
    const texts = typeof raw.text === "string" ? [raw.text] : raw.text;
    if (!Array.isArray(texts) || !texts.length || texts.some((t) => typeof t !== "string")) return { error: "text must be a string or a list of strings." };
    if (texts.length > AI_MAX_TEXTS) return { error: `At most ${AI_MAX_TEXTS} texts per call; send them in batches.` };
    if (raw.pooling !== undefined && raw.pooling !== "mean" && raw.pooling !== "cls") return { error: 'pooling must be "mean" or "cls".' };
    return { inputs: { ...raw, text: texts }, inTokens: (texts as string[]).reduce((n, t) => n + estimateTokens(t), 0), maxOut: 0 };
  }
  const extra = Object.keys(raw).filter((k) => !TEXT_KEYS.has(k));
  if (extra.length) return { error: `Not available: ${extra.slice(0, 3).join(", ")}. A text model takes messages (or prompt), max_tokens, temperature, top_p, top_k, seed, the penalties, response_format and tools.` };
  const hasMessages = raw.messages !== undefined;
  if (hasMessages === (raw.prompt !== undefined)) return { error: "Give messages (a list of { role, content }) or prompt (a string), one of them." };
  if (hasMessages) {
    const msgs = raw.messages;
    if (!Array.isArray(msgs) || !msgs.length) return { error: "messages must be a list of { role, content }." };
    for (const msg of msgs) {
      if (!msg || typeof msg !== "object" || !ROLES.has((msg as any).role)) return { error: 'Each message needs a role: "system", "user", "assistant" or "tool".' };
      const content = (msg as any).content;
      if (typeof content !== "string" && !((msg as any).role === "assistant" && content == null)) return { error: "Each message's content is text (images aren't available)." };
    }
  } else if (typeof raw.prompt !== "string") return { error: "prompt must be a string." };
  let maxOut = AI_DEFAULT_MAX_TOKENS;
  if (raw.max_tokens !== undefined) {
    const n = raw.max_tokens;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > AI_MAX_TOKENS) return { error: `max_tokens must be a whole number from 1 to ${AI_MAX_TOKENS}.` };
    maxOut = n;
  }
  return { inputs: { ...raw, max_tokens: maxOut }, inTokens: estimateTokens(JSON.stringify(raw)), maxOut };
}

/** Neurons of a call: per million tokens in and out. */
export function neuronsFor(model: string, inTokens: number, outTokens: number): number {
  const m = AI_MODELS[model];
  if (!m) return 0;
  return (inTokens * m.inPerM + (m.kind === "text" ? outTokens * m.outPerM : 0)) / 1e6;
}

/** The tokens an answer used: the model's own count, else estimated from
 *  the input's size and the answer's text. */
export function usedTokens(model: string, inTokens: number, out: unknown): { inTokens: number; outTokens: number } {
  const usage = out && typeof out === "object" ? (out as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage : undefined;
  const pin = Number(usage?.prompt_tokens);
  const pout = Number(usage?.completion_tokens);
  if (AI_MODELS[model]?.kind === "embeddings") return { inTokens: Number.isFinite(pin) && pin > 0 ? pin : inTokens, outTokens: 0 };
  let outTokens = Number.isFinite(pout) && pout >= 0 ? pout : NaN;
  if (Number.isNaN(outTokens)) {
    const o = (out || {}) as { response?: unknown; tool_calls?: unknown };
    const text = (typeof o.response === "string" ? o.response : JSON.stringify(o.response ?? "")) + (o.tool_calls ? JSON.stringify(o.tool_calls) : "");
    outTokens = estimateTokens(text);
  }
  return { inTokens: Number.isFinite(pin) && pin > 0 ? pin : inTokens, outTokens };
}

/** The allowed models with what they cost (env.AI.models()). */
export function aiModelList() {
  return Object.entries(AI_MODELS).map(([id, m]) => ({
    id,
    kind: m.kind,
    use: m.use,
    ...(m.kind === "text"
      ? { usdPerMillionInputTokens: +(m.inPerM * NEURON_USD).toFixed(3), usdPerMillionOutputTokens: +(m.outPerM * NEURON_USD).toFixed(3) }
      : { usdPerMillionTokens: +(m.inPerM * NEURON_USD).toFixed(4), dimensions: m.dimensions })
  }));
}

export interface AiDeps {
  /** Workers AI (Env.AI) */
  ai: { run(model: string, inputs: Record<string, unknown>): Promise<unknown> } | undefined;
  db: D1Database;
  /** Neurons used, for the monthly budget */
  meter(neurons: number): void;
  /** The clock (tests) */
  now?: () => number;
}

/** One env.AI.run of an app: checked, within the company's daily neurons,
 *  run on Workers AI and metered. Throws AiError with our words. */
export async function runAppAi(deps: AiDeps, caller: { companyId: string; tier: Tier }, model: string, inputs: unknown): Promise<unknown> {
  if (!deps.ai) throw new AiError("AI isn't available right now.");
  const checked = checkAiInputs(model, inputs);
  if ("error" in checked) throw new AiError(checked.error);
  const limit = AI_DAILY_NEURONS[caller.tier === "paid" ? "paid" : "free"];
  const key = `app_ai:${caller.companyId}`;
  // The day of the reservation: a call across midnight settles on it
  const day = capDay(deps.now?.());
  const reserved = Math.ceil(neuronsFor(model, checked.inTokens, checked.maxOut));
  if (reserved > limit) throw new AiError(`This call could use ${reserved.toLocaleString("en-US")} neurons, more than the daily ${limit.toLocaleString("en-US")}: send less text or a lower max_tokens.`);
  if (!(await reserveDailyAmount(deps.db, key, reserved, limit, day))) {
    throw new AiError(`The company's daily AI limit (${limit.toLocaleString("en-US")} neurons, about $${(limit * NEURON_USD).toFixed(2)}) is reached. It resets at 00:00 UTC.`);
  }
  let out: unknown;
  try {
    out = await deps.ai.run(model, checked.inputs);
  } catch (e) {
    await releaseDailyAmount(deps.db, key, reserved, day);
    const msg = String((e as Error)?.message || e).replace(/\s+/g, " ").slice(0, 300);
    console.error(JSON.stringify({ app_ai_failed: msg.slice(0, 200), model }));
    throw new AiError(`AI: ${msg}`);
  }
  const used = usedTokens(model, checked.inTokens, out);
  const neurons = neuronsFor(model, used.inTokens, used.outTokens);
  // Settle the day's count on what was used: the rest back, or (the
  // model's own count over the estimate) the difference added, past the
  // limit if need be, so the day's count never runs behind what was used
  const diff = Math.ceil(neurons) - reserved;
  if (diff < 0) await releaseDailyAmount(deps.db, key, -diff, day);
  else if (diff > 0) await addDailyAmount(deps.db, key, diff, day);
  deps.meter(neurons);
  return out;
}

export interface AppAIProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

export class AppAI extends WorkerEntrypoint<Env, AppAIProps> {
  private deps(): { deps: AiDeps; p: AppAIProps } {
    const p = (this.ctx.props || {}) as AppAIProps;
    if (!p.companyId || !p.app) throw new AiError("AI isn't available for this app.");
    return {
      p,
      deps: {
        ai: this.env.AI as unknown as AiDeps["ai"],
        db: this.env.DB,
        meter: (n) => usageBuffer.add(companySink(this.env), p.companyId, p.app, "ai_neurons", n, (x) => this.ctx.waitUntil?.(x))
      }
    };
  }
  async run(model: string, inputs: unknown): Promise<unknown> {
    const { deps, p } = this.deps();
    try {
      return await runAppAi(deps, p, String(model), inputs);
    } catch (e) {
      if (e instanceof AiError) throw new Error(e.message);
      console.error("app ai failed", String((e as Error)?.stack || e).slice(0, 300));
      throw new Error("AI: something went wrong. Try again.");
    }
  }
  async models() {
    return aiModelList();
  }
}
