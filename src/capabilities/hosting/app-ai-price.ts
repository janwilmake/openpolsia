// What an env.AI call costs by Cloudflare's catalog prices (app-ai-catalog.ts),
// in USD before any fee: the most a call can cost, held before it runs
// (app-ai.ts reserveAi), and a text call's cost by the provider's own token
// counts. The catalog names its units in words ("per M input tokens",
// "Short-context output (per 1M)", "Per image", "@720p (per second)"), read
// here by what they say; a unit we can't read counts as no price.

import type { AiModelInfo } from "./app-ai-catalog";
import type { TokenUse } from "./app-ai-wire";

/** USD per token of a text model, by kind of token. */
export interface TokenPrices {
  input: number;
  output: number;
  cacheRead: number;
  /** Written to the prompt cache: 5 minutes (Claude's 1 hour: twice the input, Anthropic's price) */
  cacheWrite: number;
  cacheWriteLong: number;
}

/** Where the catalog prices a long prompt apart (Claude's and Gemini's 200k) */
const LONG_PROMPT = 200_000;

type Tier = { long: boolean; from: number } | null;

function tierOf(label: string): Tier {
  const n = /[<>]=?\s*(\d+)k/.exec(label);
  if (/long-context/.test(label)) return { long: true, from: LONG_PROMPT };
  if (/short-context/.test(label)) return { long: false, from: LONG_PROMPT };
  if (n) return { long: label.includes(">"), from: Number(n[1]) * 1000 };
  return null;
}

/** A text model's USD per token from its catalog price: the tier of a
 *  prompt of this many tokens, or ("most") the dearest of every tier. null:
 *  no input price, so it can't be billed by its tokens. An output price
 *  the catalog doesn't give is taken at the input's. */
export function tokenPrices(price: Record<string, number> | undefined, promptTokens: number | "most"): TokenPrices | null {
  const best: Partial<Record<keyof TokenPrices, number>> = {};
  for (const [key, usd] of Object.entries(price || {})) {
    const label = key.toLowerCase();
    // Per million tokens; image, audio and video tokens aren't a text model's
    if (!/per m\b|per 1m|tokens/.test(label) || /image|audio|video/.test(label)) continue;
    const kind: keyof TokenPrices | null = /cache (creation|write)/.test(label) ? "cacheWrite" : /cached/.test(label) ? "cacheRead" : /output|reasoning/.test(label) ? "output" : /input/.test(label) ? "input" : null;
    if (!kind) continue;
    const tier = tierOf(label);
    if (tier && promptTokens !== "most" && tier.long !== promptTokens > tier.from) continue;
    best[kind] = Math.max(best[kind] ?? 0, usd / 1e6);
  }
  if (best.input === undefined) return null;
  const input = best.input;
  const cacheWrite = best.cacheWrite ?? input;
  return { input, output: best.output ?? input, cacheRead: best.cacheRead ?? input, cacheWrite, cacheWriteLong: Math.max(cacheWrite, 2 * input) };
}

/** USD of what a text call used, by the provider's counts. */
export function tokensUsd(p: TokenPrices, u: TokenUse): number {
  return u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite + u.cacheWriteLong * p.cacheWriteLong;
}

/** The most a text call can cost: its whole prompt (written to Claude's
 *  cache for an hour, when it may be) and max_tokens, at the dearest tier. */
export function textMostUsd(price: Record<string, number> | undefined, inTokens: number, maxOut: number, caches = false): number | null {
  const p = tokenPrices(price, "most");
  if (!p) return null;
  return inTokens * (caches ? p.cacheWriteLong : p.input) + maxOut * p.output;
}

// ---------- every other kind ----------

/** Output tokens one generated image is taken at, at most (OpenAI's
 *  largest at high quality is about 6,200) */
export const IMAGE_OUTPUT_TOKENS = 8000;
/** Seconds of a video, when the call names none */
export const VIDEO_SECONDS = 10;
/** The side of an image (pixels), when the call names none; steps likewise */
const IMAGE_SIDE = 1120;
const IMAGE_STEPS = 50;
/** Bytes of audio a minute, at the least (8 kbit/s): the most minutes a recording can be */
const AUDIO_BYTES_PER_MINUTE = 60_000;

const num = (...vs: unknown[]): number | undefined => {
  for (const v of vs) if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  return undefined;
};
const words = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" ") : "");

/** The most a call of another kind than text can cost with these inputs
 *  (USD), from its model's catalog price; null: the price doesn't say
 *  (app-ai.ts holds a fixed amount by kind then). `inTokens`: the inputs'
 *  tokens, estimated. */
export function mostUsd(m: Pick<AiModelInfo, "kind" | "price">, inputs: Record<string, unknown>, inTokens: number): number | null {
  const entries = Object.entries(m.price || {}).map(([k, v]) => [k.toLowerCase(), v] as const);
  if (!entries.length) return null;
  const max = (re: RegExp) => entries.reduce<number | null>((a, [k, v]) => (re.test(k) ? Math.max(a ?? 0, v) : a), null);
  const perM = (re: RegExp) => {
    const v = max(re);
    return v === null ? null : v / 1e6;
  };
  if (m.kind === "image") {
    const n = Math.min(10, Math.max(1, Math.floor(num(inputs.n, inputs.num_images, inputs.batch_size, inputs.num_outputs) ?? 1)));
    const w = num(inputs.width) ?? IMAGE_SIDE;
    const h = num(inputs.height) ?? IMAGE_SIDE;
    const perImage = max(/^per image|^output_size|^per provider unit/);
    // (an image a call edits counts too: at most AI_MAX_IMAGES of them)
    if (perImage !== null) return n * perImage + (max(/per input image/) ?? 0) * 4;
    const tile = max(/tile/);
    if (tile !== null) return n * (Math.ceil(w / 512) * Math.ceil(h / 512) * tile + (max(/per step/) ?? 0) * (num(inputs.num_steps, inputs.steps) ?? IMAGE_STEPS));
    const first = max(/first output megapixel/);
    if (first !== null) return n * (first + (max(/additional output megapixel/) ?? 0) * Math.max(0, (w * h) / 1e6 - 1));
    const out = perM(/output image tokens|^output tokens|output_text_tokens|reasoning/);
    if (out !== null) return n * IMAGE_OUTPUT_TOKENS * out + inTokens * (perM(/input/) ?? 0);
    return null;
  }
  if (m.kind === "video") {
    const seconds = num(inputs.duration, inputs.seconds, inputs.duration_seconds) ?? VIDEO_SECONDS;
    const perSecond = max(/per second/);
    if (perSecond !== null) return perSecond * seconds;
    const clip = max(/^\d+s @/);
    return clip;
  }
  if (m.kind === "audio") {
    const chars = [...words(inputs.text ?? inputs.prompt ?? inputs.input)].length;
    const perChar = max(/per character/);
    if (perChar !== null) return perChar * chars;
    const perK = max(/per 1k characters/);
    if (perK !== null) return (perK * chars) / 1000;
    const track = max(/per track/);
    if (track !== null) return track;
    const second = max(/output_audio_seconds/);
    if (second !== null) return second * (num(inputs.duration, inputs.seconds) ?? 300);
    return null;
  }
  if (m.kind === "speech") {
    const perMinute = max(/per (audio )?minute/);
    const bytes = audioBytes(inputs.audio);
    return perMinute !== null && bytes !== null ? perMinute * Math.max(1, Math.ceil(bytes / AUDIO_BYTES_PER_MINUTE)) : null;
  }
  // Embeddings, classification, detection
  const inPrice = perM(/input tokens/);
  if (inPrice !== null) return inTokens * inPrice + (perM(/output tokens/) ?? 0) * 4096;
  return max(/per inference request/);
}

/** The size of a recording the call sends: bytes, base64, or { body } with
 *  bytes; null when it can't be known (a stream). */
function audioBytes(a: unknown): number | null {
  if (typeof a === "string") return Math.floor((a.length * 3) / 4);
  if (a instanceof ArrayBuffer) return a.byteLength;
  if (ArrayBuffer.isView(a)) return a.byteLength;
  if (Array.isArray(a)) return a.length;
  if (a && typeof a === "object" && "body" in a) return audioBytes((a as { body: unknown }).body);
  return null;
}
