// env.AI of a worker app: Workers AI through OpenPolsia, so founders need
// no AI account or key. An app asks for it in openpolsia.json ("ai": true);
// it is an RPC stub of AppAI (from ctx.exports, see sandboxBindings in
// app-serve.ts) with props { companyId, app, env, tier } that the app can't
// see or change. The same call as Cloudflare's own binding:
//
//   const out = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", {
//     messages: [{ role: "system", content: "..." }, { role: "user", content: question }],
//     max_tokens: 400
//   });                                   // { response, usage }
//   const emb = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: ["a", "b"] });
//                                         // { shape: [2, 768], data: [[...], [...]] }
//   const t = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: bytes });
//                                         // { text, transcription_info: { duration }, segments, vtt }
//   const mp3 = await env.AI.run("@cf/deepgram/aura-2-en", { text: "Hello" });
//                                         // Uint8Array (MP3), with AI_TTS only
//   const v = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", { messages: [{ role: "user", content: [
//     { type: "text", text: "What is on this receipt?" },
//     { type: "image_url", image_url: { url: "data:image/jpeg;base64,..." } }] }] });
//   await env.AI.models();                // the allowed models, with prices
//
// Five kinds of model (AI_MODELS): text, vision (text that also reads
// images), embeddings, stt (speech to text) and tts (text read aloud; off
// until AI_TTS is "1": the EU AI Act may require marking synthetic audio).
// Audio calls: at most AI_AUDIO_CONCURRENCY at once per company.
// Only the models of AI_MODELS, only the inputs each kind lists; no LoRA
// or raw prompts. Text models stream (stream: true: server-sent events, as
// Workers AI sends them) and take tools; the same models also answer the
// openai, @anthropic-ai/sdk and ai-sdk libraries: app-ai-api.ts.
// Frontier models (Claude, GPT, Gemini through AI Gateway) are in
// app-ai-frontier.ts, off until AI_GATEWAY_ID is set.
//
// Audio: the app passes the bytes (Uint8Array, ArrayBuffer, a ReadableStream
// such as request.body or an env.FILES object's body, a Blob, or base64),
// at most AI_MAX_AUDIO_BYTES; we hand each model the form it wants (base64
// for Whisper, { body, contentType } for Deepgram Nova). Images: data URLs
// (data:image/jpeg;base64,...) in the message content, as Cloudflare's
// vision models take them (no http URLs), at most AI_MAX_IMAGES per call
// of AI_MAX_IMAGE_BYTES each.
//
// Costs: Workers AI's neurons, at Cloudflare's price ($0.011 per 1,000),
// metered for the company's monthly budget (usage.ts ai_neurons), from
// Cloudflare's published neurons per unit (AI_MODELS): per million input
// and output tokens (text, vision, embeddings), per audio minute (stt), per
// 1,000 characters (tts). Tokens are the model's own count (usage) when it
// gives one, else estimated at one token per 3 bytes of UTF-8 (English
// runs about 4 characters a token; Chinese, Japanese or emoji take 3 or 4
// bytes a character, so counting bytes never estimates them 4 times too
// low), and AI_IMAGE_TOKENS per image. Audio minutes are the model's own
// duration (none readable: the larger of the estimate and the last word's
// end); before the call they are estimated from the size (a consistent
// WAV header gives its length; other audio is taken at 5 kbit/s, below
// speech codecs, so the estimate is on the high side). Before each call
// the most it can cost is taken from the company's daily AI allowance
// (AI_DAILY_NEURONS, D1 daily_cap); after it, what it didn't use is given
// back, or what it used beyond that is added (with no limit: the next call
// sees it). A text model's call is also held at its most in the company's
// monthly budget (CompanyApps.aiHold), so many calls at once, or one long
// stream, can't run past it.
//
// Vectorize (an index per app for "chat with your documents") isn't here
// yet: an app keeps its embeddings in its own SQLite database (class App)
// and compares them in code, which is fast enough for a few thousand
// passages (skills/start-my-business/ai-in-apps.md).

import { requireDpa, type SubprocessorId } from "../../platform/subprocessors";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "./app-serve";
import { addDailyAmount, capDay, reserveDailyAmount, releaseDailyAmount } from "../../platform/caps";
import { usageBuffer, companySink } from "../../platform/usage";
import {
  FRONTIER_MAX_INPUT_CHARS,
  FRONTIER_MIN_MAX_TOKENS,
  FRONTIER_MODELS,
  UNIFIED_BILLING_FEE,
  checkFrontierInputs,
  frontierConfig,
  frontierModel,
  frontierNeurons,
  parseFrontierOutput,
  reconcileFrontier,
  runFrontier,
  type FrontierConfig,
  type GatewayBinding
} from "./app-ai-frontier";
import { isWireCall, runWireInputs } from "./app-ai-api";

/** USD per neuron (Workers AI: $0.011 per 1,000 neurons). */
export const NEURON_USD = 0.011 / 1000;

export interface AiTextModel {
  /** vision: a text model that also reads images in the messages */
  kind: "text" | "vision";
  /** Neurons per million input and output tokens (Cloudflare's pricing page) */
  inPerM: number;
  outPerM: number;
  /** It thinks before it answers (the thinking counts as output): a higher
   *  default max_tokens, so the answer isn't cut off */
  reasoning?: boolean;
  use: string;
}
export interface AiEmbeddingModel {
  kind: "embeddings";
  inPerM: number;
  dimensions: number;
  use: string;
}
export interface AiSttModel {
  kind: "stt";
  /** Neurons per audio minute */
  perMinute: number;
  /** How the model takes the audio: base64 (Whisper) or { body, contentType } (Deepgram) */
  audio: "base64" | "body";
  use: string;
}
export interface AiTtsModel {
  kind: "tts";
  /** Neurons per 1,000 characters of input */
  perKChars: number;
  speakers: string[];
  use: string;
}
export type AiModel = AiTextModel | AiEmbeddingModel | AiSttModel | AiTtsModel;
export type AiKind = AiModel["kind"];

const AURA_EN = ["amalthea", "andromeda", "apollo", "arcas", "aries", "asteria", "athena", "atlas", "aurora", "callista", "cora", "cordelia", "delia", "draco", "electra", "harmonia", "helena", "hera", "hermes", "hyperion", "iris", "janus", "juno", "jupiter", "luna", "mars", "minerva", "neptune", "odysseus", "ophelia", "orion", "orpheus", "pandora", "phoebe", "pluto", "saturn", "thalia", "theia", "vesta", "zeus"];
const AURA_ES = ["sirio", "nestor", "carina", "celeste", "alvaro", "diana", "aquila", "selena", "estrella", "javier"];

/** The models apps may use, with Cloudflare's neurons, read 6 Dec 2026 from
 *  https://developers.cloudflare.com/workers-ai/platform/pricing/ (the
 *  "Price in Neurons" column) and each model's page under
 *  https://developers.cloudflare.com/workers-ai/models/ (ids, inputs).
 *  Left out on purpose:
 *  - @cf/google/gemma-3-12b-it: deprecated by Cloudflare on 30 May 2026
 *    (gemma-4-26b-a4b-it replaces it).
 *  - @cf/myshell-ai/melotts: deprecated on 20 Nov 2026.
 *  - @cf/meta/llama-3.1-8b-instruct-fp8 (the default until then): switched
 *    off on 20 Nov 2026 (error 5028); calls to it run on REPLACED_MODELS.
 *  - @cf/meta/llama-3.2-11b-vision-instruct and the image input of
 *    llama-4-scout: Meta's licences don't grant the multimodal Llama models
 *    to companies with their principal place of business in the EU.
 *  - Image, video and music generation (TODO.md: a later step). */
export const AI_MODELS: Record<string, AiModel> = {
  "@cf/meta/llama-3.2-3b-instruct": { kind: "text", inPerM: 4625, outPerM: 30475, use: "small and fast: classify, tag, short answers" },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { kind: "text", inPerM: 26668, outPerM: 204805, use: "large; its output costs most" },
  "@cf/openai/gpt-oss-120b": { kind: "text", inPerM: 31818, outPerM: 68182, reasoning: true, use: "the strongest: reasoning, long instructions, careful answers (thinks first)" },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { kind: "vision", inPerM: 31876, outPerM: 50488, use: "the default: chat, summaries, drafts, extraction, long documents; reads images" },
  "@cf/google/gemma-4-26b-a4b-it": { kind: "vision", inPerM: 9091, outPerM: 27273, reasoning: true, use: "many languages; reads images (photos, screenshots, receipts); cheap (thinks first)" },
  "@cf/baai/bge-small-en-v1.5": { kind: "embeddings", inPerM: 1841, dimensions: 384, use: "English search, smallest vectors" },
  "@cf/baai/bge-base-en-v1.5": { kind: "embeddings", inPerM: 6058, dimensions: 768, use: "English search" },
  "@cf/baai/bge-large-en-v1.5": { kind: "embeddings", inPerM: 18582, dimensions: 1024, use: "English search, best quality" },
  "@cf/baai/bge-m3": { kind: "embeddings", inPerM: 1075, dimensions: 1024, use: "search in many languages, cheapest" },
  "@cf/openai/whisper-large-v3-turbo": { kind: "stt", perMinute: 46.63, audio: "base64", use: "speech to text in many languages (voice notes, calls); cheapest" },
  "@cf/deepgram/nova-3": { kind: "stt", perMinute: 472.73, audio: "body", use: "speech to text with speakers told apart (diarize), smart formatting" },
  "@cf/deepgram/aura-2-en": { kind: "tts", perKChars: 2727.27, speakers: AURA_EN, use: "reads English text aloud (MP3)" },
  "@cf/deepgram/aura-2-es": { kind: "tts", perKChars: 2727.27, speakers: AURA_ES, use: "reads Spanish text aloud (MP3)" }
};

/** Models Cloudflare switched off, and what runs in their place (at its
 *  own price), so apps written for them keep working. */
export const REPLACED_MODELS: Record<string, string> = { "@cf/meta/llama-3.1-8b-instruct-fp8": "@cf/mistralai/mistral-small-3.1-24b-instruct" };

/** Neurons per company and UTC day, all its apps and environments together
 *  (free: 10,000, Cloudflare's own free daily amount, about $0.11; paid:
 *  200,000, about $2.20). The monthly budget (usage.ts) still applies. */
export const AI_DAILY_NEURONS: Record<Tier, number> = { free: 10_000, paid: 200_000 };
/** Output tokens: when the call names none (a model that thinks first gets
 *  more), and the most it may ask. */
export const AI_DEFAULT_MAX_TOKENS = 512;
export const AI_REASONING_MAX_TOKENS = 2048;
export const AI_MAX_TOKENS = 4096;
/** The input of one call (its JSON, images and audio not counted), and
 *  texts per embeddings call. */
export const AI_MAX_INPUT_CHARS = 100_000;
export const AI_MAX_TEXTS = 100;
/** Images per vision call, the size of each (decoded), and the tokens one
 *  image is taken at before the call (the largest an image becomes on these
 *  models: Mistral Small 3.1 makes a 1540x1540 image about 3,100 tokens;
 *  the model's own count settles it). */
export const AI_MAX_IMAGES = 4;
export const AI_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const AI_IMAGE_TOKENS = 3200;
/** Tokens a model's own instructions add to a prompt with tools, at most */
export const AI_TOOL_PROMPT_TOKENS = 500;
/** Audio per call: 5 MB (about 5 minutes of MP3 at 128 kbit/s, much more of
 *  a voice note); longer recordings go in parts. Whisper takes base64, so a
 *  call holds the bytes, their base64 and the request's JSON at once:
 *  about 4 times this in memory. */
export const AI_MAX_AUDIO_BYTES = 5 * 1024 * 1024;
/** Bytes of audio per minute before the call: 5 kbit/s, below what speech
 *  codecs use in practice (Opus voice notes 16 to 32), so the estimate is
 *  not under the real length. */
export const AUDIO_BYTES_PER_MINUTE = 37_500;
/** Audio calls running at once per company (in this isolate): bounds the
 *  memory above and how far a call can run past its reservation. */
export const AI_AUDIO_CONCURRENCY = 2;
/** Read aloud (Aura) is off until AI_TTS is "1": the EU AI Act's marking of
 *  synthetic audio (Art. 50(2)) first (TODO.md). */
export function ttsEnabled(env: { AI_TTS?: string }): boolean {
  return env.AI_TTS === "1" || env.AI_TTS === "true";
}
/** Characters per text-to-speech call (Deepgram Aura's own limit). */
export const AI_MAX_TTS_CHARS = 2000;
/** The audio a text-to-speech call may answer (bytes). */
export const AI_MAX_TTS_OUTPUT_BYTES = 32 * 1024 * 1024;
/** UTF-8 bytes per token, where the model gives no count (on the high side
 *  for English, about right for other scripts). */
export const BYTES_PER_TOKEN = 3;

/** Estimated tokens of a text: its UTF-8 bytes / BYTES_PER_TOKEN. */
export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / BYTES_PER_TOKEN);
}

const TEXT_KEYS = new Set(["messages", "prompt", "max_tokens", "temperature", "top_p", "top_k", "seed", "repetition_penalty", "frequency_penalty", "presence_penalty", "response_format", "tools", "tool_choice", "parallel_tool_calls", "stop", "stream"]);
const EMBEDDING_KEYS = new Set(["text", "pooling"]);
const WHISPER_KEYS: Record<string, "string" | "boolean" | "number"> = {
  task: "string",
  language: "string",
  vad_filter: "boolean",
  initial_prompt: "string",
  prefix: "string",
  beam_size: "number",
  condition_on_previous_text: "boolean",
  no_speech_threshold: "number",
  compression_ratio_threshold: "number",
  log_prob_threshold: "number",
  hallucination_silence_threshold: "number"
};
// Nova-3's options priced in its one per-minute price; not its add-ons
// (topics, intents, sentiment, summaries) or the WebSocket ones; no
// encoding or channels (raw headerless audio, whose length its size
// doesn't bound)
const NOVA_KEYS: Record<string, "string" | "boolean" | "number"> = {
  language: "string",
  detect_language: "boolean",
  diarize: "boolean",
  punctuate: "boolean",
  smart_format: "boolean",
  paragraphs: "boolean",
  utterances: "boolean",
  utt_split: "number",
  numerals: "boolean",
  filler_words: "boolean",
  measurements: "boolean",
  dictation: "boolean",
  profanity_filter: "boolean",
  keyterm: "string",
  keywords: "string"
};
const TTS_ENCODINGS = new Set(["linear16", "flac", "mulaw", "alaw", "mp3", "opus", "aac"]);
// Deepgram Aura's documented sample rates, and its bit rates (bits a second)
const TTS_SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000]);
const TTS_MIN_BIT_RATE = 4000;
const TTS_MAX_BIT_RATE = 192_000;
const TTS_CONTAINERS = new Set(["none", "wav", "ogg"]);
const ROLES = new Set(["system", "user", "assistant", "tool"]);
const IMAGE_DATA_URL = /^data:image\/(jpeg|jpg|png|webp|gif);base64,/i;

/** Why the app can't make this call (our words), thrown to the app; the
 *  status and code are for the HTTP formats (app-ai-api.ts). */
export class AiError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "invalid_request"
  ) {
    super(message);
  }
}

/** What a call uses: tokens (text, vision, embeddings), audio minutes
 *  (stt) or characters (tts). */
export interface AiUse {
  inTokens?: number;
  outTokens?: number;
  audioMinutes?: number;
  chars?: number;
}

function aiModel(model: string): AiModel | undefined {
  return Object.prototype.hasOwnProperty.call(AI_MODELS, model) ? AI_MODELS[model] : undefined;
}

/** What is switched on beyond the default models. */
export interface AiOptions {
  /** Read aloud (tts models), AI_TTS */
  tts?: boolean;
}

/** The models apps can use now: text-to-speech only with AI_TTS. */
export function availableModels(opts: AiOptions = {}): string[] {
  return Object.keys(AI_MODELS).filter((k) => AI_MODELS[k].kind !== "tts" || opts.tts);
}

function modelsOf(kind: AiKind): string {
  return Object.keys(AI_MODELS)
    .filter((k) => AI_MODELS[k].kind === kind)
    .join(", ");
}

// ---------- bytes ----------

/** Bytes of base64 (no padding check beyond the alphabet). */
function base64Size(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Read a stream, a Blob or a Response into bytes, at most `cap` (null: too
 *  big). stop: what was read is let go, the rest isn't read. */
export async function readAll(v: unknown, cap: number, stop?: AbortSignal): Promise<Uint8Array | null> {
  if (v && typeof (v as Blob).arrayBuffer === "function" && typeof (v as ReadableStream).getReader !== "function") {
    const size = Number((v as Blob).size);
    if (Number.isFinite(size) && size > cap) return null;
    const b = new Uint8Array(await (v as Blob).arrayBuffer());
    return b.length > cap ? null : b;
  }
  const reader = (v as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  stop?.addEventListener("abort", () => {
    parts.length = 0;
    reader.cancel().catch(() => {});
  });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    n += chunk.length;
    if (n > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(chunk);
  }
  if (stop?.aborted) throw new AiError("The audio wasn't read.");
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function isStreamLike(v: unknown): boolean {
  return !!v && typeof v === "object" && (typeof (v as ReadableStream).getReader === "function" || (typeof (v as Blob).arrayBuffer === "function" && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v)));
}

/** Audio given as a stream or a Blob, read into bytes (at most
 *  AI_MAX_AUDIO_BYTES) so checkAiInputs can see its size. Other inputs
 *  pass as they are. */
export async function readAudioInputs(model: string, inputs: unknown, stop?: AbortSignal): Promise<unknown> {
  if (aiModel(model)?.kind !== "stt" || !inputs || typeof inputs !== "object") return inputs;
  const raw = { ...(inputs as Record<string, unknown>) };
  const tooBig = () => {
    throw new AiError(`The audio is over ${AI_MAX_AUDIO_BYTES / 1024 / 1024} MB: send it in parts.`);
  };
  if (isStreamLike(raw.audio)) raw.audio = (await readAll(raw.audio, AI_MAX_AUDIO_BYTES, stop)) ?? tooBig();
  else if (raw.audio && typeof raw.audio === "object" && isStreamLike((raw.audio as any).body)) {
    raw.audio = { ...(raw.audio as object), body: (await readAll((raw.audio as any).body, AI_MAX_AUDIO_BYTES, stop)) ?? tooBig() };
  }
  return raw;
}

/** The audio's type from its first bytes (WAV, MP3, Ogg, FLAC, MP4/M4A, WebM). */
export function sniffAudio(b: Uint8Array): string | null {
  const s = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return "audio/wav";
  if (s(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (s(0, 4) === "OggS") return "audio/ogg";
  if (s(0, 4) === "fLaC") return "audio/flac";
  if (s(4, 4) === "ftyp") return "audio/mp4";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
  return null;
}

/** Minutes of audio, at most: a plain WAV's own length, else the size at
 *  5 kbit/s. `head` is the first bytes (for the WAV header). The header is
 *  believed only when it adds up (byteRate = sampleRate x blockAlign, PCM
 *  between 8,000 and 384,000 bytes a second), so a forged one can't make
 *  the reservation small: its length is the data at that rate, which a
 *  decoder plays at the same rate. */
export function audioMinutesAtMost(size: number, head: Uint8Array): number {
  if (head.length >= 44 && sniffAudio(head) === "audio/wav" && String.fromCharCode(head[12], head[13], head[14], head[15]) === "fmt ") {
    const u32 = (i: number) => (head[i] | (head[i + 1] << 8) | (head[i + 2] << 16) | (head[i + 3] << 24)) >>> 0;
    const u16 = (i: number) => head[i] | (head[i + 1] << 8);
    const format = u16(20);
    const sampleRate = u32(24);
    const byteRate = u32(28);
    const blockAlign = u16(32);
    if ((format === 1 || format === 3 || format === 0xfffe) && byteRate === sampleRate * blockAlign && byteRate >= 8_000 && byteRate <= 384_000) {
      return Math.max(0, size - 44) / byteRate / 60;
    }
  }
  return size / AUDIO_BYTES_PER_MINUTE;
}

/** Audio as bytes, from Uint8Array, ArrayBuffer, another typed array or
 *  base64 (a data: URL too), or why not. */
function audioBytes(v: unknown): { bytes?: Uint8Array; b64?: string } | { error: string } {
  if (v instanceof Uint8Array) return { bytes: v };
  if (v instanceof ArrayBuffer) return { bytes: new Uint8Array(v) };
  if (ArrayBuffer.isView(v)) return { bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) };
  if (typeof v === "string") {
    const b64 = v.replace(/^data:[^;,]*;base64,/, "");
    if (!b64 || !BASE64.test(b64) || b64.length % 4 === 1) return { error: "audio as a string must be base64." };
    return { b64 };
  }
  return { error: "audio is the recording's bytes: a Uint8Array, an ArrayBuffer, a ReadableStream (request.body, an env.FILES object's body) or base64." };
}

function checkOptions(raw: Record<string, unknown>, allowed: Record<string, "string" | "boolean" | "number">, what: string): string | null {
  for (const [k, v] of Object.entries(raw)) {
    if (k === "audio") continue;
    const type = allowed[k];
    if (!type) return `Not available: ${k}. ${what} takes audio and ${Object.keys(allowed).join(", ")}.`;
    if (typeof v !== type || (type === "number" && !Number.isFinite(v as number))) return `${k} must be a ${type}.`;
    if (type === "string" && (v as string).length > 2000) return `${k} is at most 2,000 characters.`;
  }
  return null;
}

// ---------- checking a call ----------

export interface CheckedCall {
  /** The inputs as Workers AI gets them */
  inputs: Record<string, unknown>;
  /** The most it can use (the reservation) */
  most: AiUse;
}

/** The call's inputs as Workers AI gets them and the most it can use, or
 *  why not. Audio given as a stream must be read first (readAudioInputs). */
export function checkAiInputs(model: string, inputs: unknown, opts: AiOptions = {}): CheckedCall | { error: string } {
  const m = aiModel(model);
  if (!m || (m.kind === "tts" && !opts.tts)) {
    const hint = /image|flux|stable-diffusion|dreamshaper|lucid|phoenix|nano-banana|veo|lyria/i.test(model) ? " Image generation isn't available." : "";
    return { error: `The model "${String(model).slice(0, 80)}" isn't available.${hint} Models: ${availableModels(opts).join(", ")} (env.AI.models() lists them with prices).` };
  }
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return { error: "The second argument of env.AI.run is an object, e.g. { messages: [...] }, { text: [...] } or { audio }." };
  const raw = inputs as Record<string, unknown>;
  if (raw.stream && m.kind !== "text" && m.kind !== "vision") return { error: "Only text models stream: leave out stream." };
  if (m.kind === "stt") return checkStt(m, raw);
  let size: number;
  try {
    size = JSON.stringify(m.kind === "vision" ? withoutImages(raw) : raw).length;
  } catch {
    return { error: "The inputs must be plain JSON." };
  }
  if (size > AI_MAX_INPUT_CHARS) return { error: `The inputs are ${size.toLocaleString("en-US")} characters; at most ${AI_MAX_INPUT_CHARS.toLocaleString("en-US")} per call. Send less (the most relevant passages), or split it.` };
  if (m.kind === "embeddings") {
    const extra = Object.keys(raw).filter((k) => !EMBEDDING_KEYS.has(k));
    if (extra.length) return { error: `An embeddings model takes { text } only (not ${extra.slice(0, 3).join(", ")}).` };
    const texts = typeof raw.text === "string" ? [raw.text] : raw.text;
    if (!Array.isArray(texts) || !texts.length || texts.some((t) => typeof t !== "string")) return { error: "text must be a string or a list of strings." };
    if (texts.length > AI_MAX_TEXTS) return { error: `At most ${AI_MAX_TEXTS} texts per call; send them in batches.` };
    if (raw.pooling !== undefined && raw.pooling !== "mean" && raw.pooling !== "cls") return { error: 'pooling must be "mean" or "cls".' };
    return { inputs: { ...raw, text: texts }, most: { inTokens: (texts as string[]).reduce((n, t) => n + estimateTokens(t), 0) } };
  }
  if (m.kind === "tts") return checkTts(m, raw);
  return checkText(m, raw);
}

/** A copy of the inputs with each image's data replaced (for the size and
 *  the token estimate). */
function withoutImages(raw: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(raw.messages)) return raw;
  return {
    ...raw,
    messages: raw.messages.map((msg: any) =>
      msg && Array.isArray(msg.content) ? { ...msg, content: msg.content.map((p: any) => (p && p.type === "image_url" ? { type: "image_url" } : p)) } : msg
    )
  };
}

function checkText(m: AiTextModel, raw: Record<string, unknown>): CheckedCall | { error: string } {
  const extra = Object.keys(raw).filter((k) => !TEXT_KEYS.has(k));
  if (extra.length) return { error: `Not available: ${extra.slice(0, 3).join(", ")}. A text model takes messages (or prompt), max_tokens, temperature, top_p, top_k, seed, the penalties, stop, response_format, tools, tool_choice, parallel_tool_calls and stream.` };
  const hasMessages = raw.messages !== undefined;
  if (hasMessages === (raw.prompt !== undefined)) return { error: "Give messages (a list of { role, content }) or prompt (a string), one of them." };
  let images = 0;
  if (hasMessages) {
    const msgs = raw.messages;
    if (!Array.isArray(msgs) || !msgs.length) return { error: "messages must be a list of { role, content }." };
    for (const msg of msgs) {
      if (!msg || typeof msg !== "object" || !ROLES.has((msg as any).role)) return { error: 'Each message needs a role: "system", "user", "assistant" or "tool".' };
      const role = (msg as any).role;
      const content = (msg as any).content;
      if (typeof content === "string" || (role === "assistant" && content == null)) continue;
      if (!Array.isArray(content)) return { error: "Each message's content is text, or (for a model that reads images) a list of { type: \"text\", text } and { type: \"image_url\", image_url: { url } } parts." };
      if (m.kind !== "vision") return { error: `This model reads text only. For images use ${modelsOf("vision")}.` };
      if (role !== "user") return { error: "Images go in a user message." };
      for (const part of content) {
        if (part && part.type === "text" && typeof part.text === "string" && Object.keys(part).length === 2) continue;
        if (!part || part.type !== "image_url" || !part.image_url || typeof part.image_url !== "object" || Object.keys(part).some((k) => k !== "type" && k !== "image_url")) return { error: 'Each part of a message is { type: "text", text } or { type: "image_url", image_url: { url } }.' };
        const extraKeys = Object.keys(part.image_url).filter((k) => k !== "url" && k !== "detail");
        if (extraKeys.length || (part.image_url.detail !== undefined && !["auto", "low", "high"].includes(part.image_url.detail))) return { error: 'image_url takes url and detail ("auto", "low" or "high").' };
        const url = part.image_url.url;
        if (typeof url !== "string" || !IMAGE_DATA_URL.test(url)) return { error: "An image is a data URL: data:image/jpeg;base64,... (JPEG, PNG, WebP or GIF). Links to images aren't accepted: read the image (fetch or env.FILES) and send its bytes as base64." };
        const b64 = url.slice(url.indexOf(",") + 1);
        if (!BASE64.test(b64)) return { error: "An image's data URL must be base64." };
        if (base64Size(b64) > AI_MAX_IMAGE_BYTES) return { error: `An image is at most ${AI_MAX_IMAGE_BYTES / 1024 / 1024} MB; make it smaller first (the images API resizes).` };
        if (++images > AI_MAX_IMAGES) return { error: `At most ${AI_MAX_IMAGES} images per call.` };
      }
    }
  } else if (typeof raw.prompt !== "string") return { error: "prompt must be a string." };
  let maxOut = m.reasoning ? AI_REASONING_MAX_TOKENS : AI_DEFAULT_MAX_TOKENS;
  if (raw.max_tokens !== undefined) {
    const n = raw.max_tokens;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > AI_MAX_TOKENS) return { error: `max_tokens must be a whole number from 1 to ${AI_MAX_TOKENS}.` };
    maxOut = n;
  }
  const inTokens = estimateTokens(JSON.stringify(images ? withoutImages(raw) : raw)) + images * AI_IMAGE_TOKENS + (raw.tools ? AI_TOOL_PROMPT_TOKENS : 0);
  // An assistant's message that only calls tools has content null: most
  // models here refuse that, and take ""
  const messages = hasMessages ? { messages: (raw.messages as any[]).map((x) => (x.content == null ? { ...x, content: "" } : x)) } : {};
  const { stream, ...rest } = raw;
  return { inputs: { ...rest, ...messages, ...(stream ? { stream: true } : {}), max_tokens: maxOut }, most: { inTokens, outTokens: maxOut } };
}

function checkStt(m: AiSttModel, raw: Record<string, unknown>): CheckedCall | { error: string } {
  // Deepgram's own shape { audio: { body, contentType } }, or the bytes alone
  let given = raw.audio;
  let contentType: string | undefined;
  if (given && typeof given === "object" && !Array.isArray(given) && !ArrayBuffer.isView(given) && !(given instanceof ArrayBuffer)) {
    const a = given as { body?: unknown; contentType?: unknown };
    if (Object.keys(a).some((k) => k !== "body" && k !== "contentType")) return { error: "audio is the bytes, or { body, contentType }." };
    if (a.contentType !== undefined && (typeof a.contentType !== "string" || !/^audio\/[\w.+-]+$/.test(a.contentType))) return { error: 'contentType is the audio\'s type, e.g. "audio/mpeg".' };
    contentType = a.contentType as string | undefined;
    given = a.body;
  }
  if (given === undefined) return { error: "Give audio: the recording's bytes." };
  const a = audioBytes(given);
  if ("error" in a) return a;
  const size = a.bytes ? a.bytes.length : base64Size(a.b64!);
  if (!size) return { error: "The audio is empty." };
  if (size > AI_MAX_AUDIO_BYTES) return { error: `The audio is over ${AI_MAX_AUDIO_BYTES / 1024 / 1024} MB: send it in parts.` };
  const head = a.bytes ? a.bytes.subarray(0, 64) : fromBase64(a.b64!.slice(0, 64));
  const bad = checkOptions(raw, m.audio === "base64" ? WHISPER_KEYS : NOVA_KEYS, m.audio === "base64" ? "Whisper" : "Nova-3");
  if (bad) return { error: bad };
  const most = { audioMinutes: audioMinutesAtMost(size, head) };
  if (m.audio === "base64") {
    if (raw.task !== undefined && raw.task !== "transcribe" && raw.task !== "translate") return { error: 'task is "transcribe" or "translate" (to English).' };
    if (raw.beam_size !== undefined && (!Number.isInteger(raw.beam_size) || (raw.beam_size as number) < 1 || (raw.beam_size as number) > 10)) return { error: "beam_size is a whole number from 1 to 10." };
    return { inputs: { ...raw, audio: a.b64 ?? toBase64(a.bytes!) }, most };
  }
  const bytes = a.bytes ?? fromBase64(a.b64!);
  const type = contentType || sniffAudio(bytes);
  if (!type) return { error: 'Unknown audio type: give audio as { body, contentType: "audio/..." }.' };
  return { inputs: { ...raw, audio: { body: bytes, contentType: type } }, most };
}

function checkTts(m: AiTtsModel, raw: Record<string, unknown>): CheckedCall | { error: string } {
  const allowed = new Set(["text", "speaker", "encoding", "container", "sample_rate", "bit_rate"]);
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  if (extra.length) return { error: `Not available: ${extra.slice(0, 3).join(", ")}. A text-to-speech model takes text, speaker, encoding, container, sample_rate and bit_rate.` };
  if (typeof raw.text !== "string" || !raw.text.trim()) return { error: "text is the words to read aloud." };
  const chars = [...raw.text].length;
  if (chars > AI_MAX_TTS_CHARS) return { error: `text is at most ${AI_MAX_TTS_CHARS.toLocaleString("en-US")} characters per call; read longer texts in parts (by paragraph).` };
  if (raw.speaker !== undefined && !m.speakers.includes(raw.speaker as string)) return { error: `speaker is one of: ${m.speakers.join(", ")}.` };
  if (raw.encoding !== undefined && !TTS_ENCODINGS.has(raw.encoding as string)) return { error: `encoding is one of: ${[...TTS_ENCODINGS].join(", ")}.` };
  if (raw.container !== undefined && !TTS_CONTAINERS.has(raw.container as string)) return { error: `container is one of: ${[...TTS_CONTAINERS].join(", ")}.` };
  if (raw.sample_rate !== undefined && !TTS_SAMPLE_RATES.has(raw.sample_rate as number)) return { error: `sample_rate is one of: ${[...TTS_SAMPLE_RATES].join(", ")}.` };
  if (raw.bit_rate !== undefined && (typeof raw.bit_rate !== "number" || !Number.isInteger(raw.bit_rate) || raw.bit_rate < TTS_MIN_BIT_RATE || raw.bit_rate > TTS_MAX_BIT_RATE)) {
    return { error: `bit_rate is a whole number from ${TTS_MIN_BIT_RATE.toLocaleString("en-US")} to ${TTS_MAX_BIT_RATE.toLocaleString("en-US")}.` };
  }
  return { inputs: { ...raw }, most: { chars } };
}

// ---------- metering ----------

/** Neurons of a call by what it used. */
export function neuronsFor(model: string, use: AiUse): number {
  const m = aiModel(model);
  if (!m) return 0;
  switch (m.kind) {
    case "text":
    case "vision":
      return ((use.inTokens || 0) * m.inPerM + (use.outTokens || 0) * m.outPerM) / 1e6;
    case "embeddings":
      return ((use.inTokens || 0) * m.inPerM) / 1e6;
    case "stt":
      return (use.audioMinutes || 0) * m.perMinute;
    case "tts":
      return ((use.chars || 0) * m.perKChars) / 1000;
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : NaN);

/** What an answer used: the model's own counts (tokens, the audio's
 *  duration), else the estimate (`most`, and the answer's text). */
export function usedAmount(model: string, most: AiUse, out: unknown): AiUse {
  const m = aiModel(model);
  const o = (out && typeof out === "object" ? out : {}) as any;
  if (m?.kind === "tts") return { chars: most.chars };
  if (m?.kind === "stt") {
    // The model's duration (Whisper: transcription_info.duration; Deepgram:
    // metadata.duration). A duration of 0 with text heard is no duration.
    // Without one: the estimate before the call, or the last word's end
    // when that is later (a length we can't read is never billed lower)
    const heard = (typeof o.text === "string" && o.text.trim() !== "") || (o.results?.channels || []).some((ch: any) => String(ch?.alternatives?.[0]?.transcript || "").trim() !== "");
    let secs = num(o.transcription_info?.duration);
    if (Number.isNaN(secs)) secs = num(o.metadata?.duration);
    if (secs === 0 && heard) secs = NaN;
    if (!Number.isNaN(secs)) return { audioMinutes: secs / 60 };
    let lastEnd = 0;
    for (const ch of Array.isArray(o.results?.channels) ? o.results.channels : []) {
      const words = ch?.alternatives?.[0]?.words;
      if (Array.isArray(words)) for (const w of words) if (Number.isFinite(w?.end) && w.end > lastEnd) lastEnd = w.end;
    }
    if (Array.isArray(o.segments)) for (const s of o.segments) if (Number.isFinite(s?.end) && s.end > lastEnd) lastEnd = s.end;
    return { audioMinutes: Math.max(most.audioMinutes || 0, lastEnd / 60) };
  }
  const usage = o.usage || {};
  const pin = num(usage.prompt_tokens ?? usage.input_tokens);
  const inTokens = pin > 0 ? pin : most.inTokens || 0;
  if (m?.kind === "embeddings") return { inTokens, outTokens: 0 };
  let outTokens = num(usage.completion_tokens ?? usage.output_tokens);
  if (Number.isNaN(outTokens)) {
    const msg = Array.isArray(o.choices) ? o.choices[0]?.message || {} : {};
    const text =
      (typeof o.response === "string" ? o.response : o.response === undefined ? "" : JSON.stringify(o.response)) +
      (typeof msg.content === "string" ? msg.content : "") +
      (Array.isArray(o.output) ? JSON.stringify(o.output) : "") +
      (typeof msg.reasoning_content === "string" ? msg.reasoning_content : "") +
      (o.tool_calls ? JSON.stringify(o.tool_calls) : "") +
      (msg.tool_calls ? JSON.stringify(msg.tool_calls) : "");
    outTokens = estimateTokens(text);
  }
  return { inTokens, outTokens };
}

/** Text models that answer in OpenAI's shape (choices) also get
 *  `response`, so every text model's answer reads the same. Audio from a
 *  text-to-speech model comes back as bytes (Uint8Array). */
async function shapeOutput(model: string, out: unknown): Promise<unknown> {
  const m = aiModel(model);
  if (m?.kind === "tts") {
    if (out instanceof Uint8Array) return out;
    if (out instanceof ArrayBuffer) return new Uint8Array(out);
    if (isStreamLike(out)) {
      const bytes = await readAll(out, AI_MAX_TTS_OUTPUT_BYTES);
      if (!bytes) throw new AiError("The audio answer is too large: read shorter text.");
      return bytes;
    }
    if (out && typeof out === "object" && typeof (out as any).audio === "string") return fromBase64((out as any).audio);
    return out;
  }
  if ((m?.kind === "text" || m?.kind === "vision") && out && typeof out === "object" && (out as any).response === undefined) {
    const content = answerText(out);
    if (content !== null) return { ...(out as object), response: content };
  }
  return out;
}

/** The answer's text in OpenAI's shapes: chat completions (choices) or
 *  Responses (output items of type "message"); null when neither. */
function answerText(out: unknown): string | null {
  const o = out as any;
  if (Array.isArray(o.choices)) return typeof o.choices[0]?.message?.content === "string" ? o.choices[0].message.content : null;
  if (Array.isArray(o.output)) {
    const parts = o.output.filter((x: any) => x?.type === "message").flatMap((x: any) => (Array.isArray(x.content) ? x.content : []));
    const texts = parts.filter((p: any) => p?.type === "output_text" && typeof p.text === "string").map((p: any) => p.text);
    return texts.length ? texts.join("") : null;
  }
  return null;
}

/** The allowed models with what they cost (env.AI.models()). Frontier
 *  models only when the gateway is set up, read aloud only with AI_TTS. */
export function aiModelList(frontier?: FrontierConfig, opts: AiOptions = {}) {
  const r = (n: number, d: number) => +n.toFixed(d);
  const list: Record<string, unknown>[] = availableModels(opts).map((id) => {
    const m = AI_MODELS[id];
    switch (m.kind) {
      case "text":
      case "vision":
        return {
          id,
          kind: m.kind,
          use: m.use,
          usdPerMillionInputTokens: r(m.inPerM * NEURON_USD, 3),
          usdPerMillionOutputTokens: r(m.outPerM * NEURON_USD, 3),
          ...(m.kind === "vision" ? { usdPerImageAtMost: r(AI_IMAGE_TOKENS * m.inPerM * NEURON_USD / 1e6, 5) } : {})
        };
      case "embeddings":
        return { id, kind: m.kind, use: m.use, usdPerMillionTokens: r(m.inPerM * NEURON_USD, 4), dimensions: m.dimensions };
      case "stt":
        return { id, kind: m.kind, use: m.use, usdPerAudioMinute: r(m.perMinute * NEURON_USD, 5) };
      case "tts":
        return { id, kind: m.kind, use: m.use, usdPer1000Characters: r(m.perKChars * NEURON_USD, 4), speakers: m.speakers };
    }
  });
  if (frontier) {
    for (const [id, m] of Object.entries(FRONTIER_MODELS)) {
      const fee = 1 + UNIFIED_BILLING_FEE;
      list.push({
        id,
        kind: "text",
        use: m.use,
        usdPerMillionInputTokens: r(m.inUsdPerM * fee, 4),
        usdPerMillionOutputTokens: r(m.outUsdPerM * fee, 4),
        minMaxTokens: FRONTIER_MIN_MAX_TOKENS,
        ...(m.longFrom !== undefined ? { longPromptFromTokens: m.longFrom, longUsdPerMillionInputTokens: r(m.longInUsdPerM! * fee, 4), longUsdPerMillionOutputTokens: r(m.longOutUsdPerM! * fee, 4) } : {})
      });
    }
  }
  return list;
}

// ---------- running ----------

export interface AiDeps {
  /** Workers AI (Env.AI) */
  ai: (GatewayBinding & { run(model: string, inputs: Record<string, unknown>, options?: object): Promise<unknown> }) | undefined;
  db: D1Database;
  /** Neurons used, for the monthly budget */
  meter(neurons: number): void;
  /** A text model's call in the company's budget before it runs: its most
   *  held there (CompanyApps.aiHold), so calls at once can't pass the
   *  budget together, then settled on what it used. Without it: meter */
  budget?: AiBudget;
  /** The clock (tests) */
  now?: () => number;
  /** Read aloud (AI_TTS) */
  tts?: boolean;
  /** Frontier models through AI Gateway (app-ai-frontier.ts); off when unset */
  frontier?: FrontierConfig;
  /** fetch, for the gateway's REST API (tests) */
  fetch?: typeof fetch;
  /** Work after the answer (the gateway's cost check) */
  waitUntil?: (p: Promise<unknown>) => void;
  /** A pause before reading the gateway's log (tests: none) */
  wait?: (ms: number) => Promise<void>;
}

export interface AiBudget {
  /** null: held; else why not (our words) */
  hold(id: string, neurons: number): Promise<string | null>;
  settle(id: string, neurons: number): Promise<void>;
}

/** What a running call holds of the company's day and budget. */
export interface AiReservation {
  /** It used this */
  settle(neurons: number): Promise<void>;
  /** It didn't run */
  release(): Promise<void>;
}

/** Reserve the most a call can use, or throw why not. */
export async function reserveAi(deps: AiDeps, caller: { companyId: string; tier: Tier; app?: string }, most: number, text: boolean): Promise<AiReservation> {
  const limit = AI_DAILY_NEURONS[caller.tier === "paid" ? "paid" : "free"];
  const key = `app_ai:${caller.companyId}`;
  // The day of the reservation: a call across midnight settles on it
  const day = capDay(deps.now?.());
  const reserved = Math.ceil(most);
  if (reserved > limit) throw new AiError(`This call could use ${reserved.toLocaleString("en-US")} neurons, more than the daily ${limit.toLocaleString("en-US")}: send less (shorter text or audio, fewer images) or a lower max_tokens.`);
  if (!(await reserveDailyAmount(deps.db, key, reserved, limit, day))) {
    throw new AiError(`The company's daily AI limit (${limit.toLocaleString("en-US")} neurons, about $${(limit * NEURON_USD).toFixed(2)}) is reached. It resets at 00:00 UTC.`, 429, "daily_limit");
  }
  const budget = text ? deps.budget : undefined;
  const id = crypto.randomUUID();
  if (budget) {
    let no: string | null;
    try {
      no = await budget.hold(id, reserved);
    } catch (e) {
      console.error(JSON.stringify({ app_ai_hold_failed: String(e).slice(0, 200), company: caller.companyId, app: caller.app }));
      // It may be held after all: settled on nothing
      await budget.settle(id, 0).catch(() => {});
      await releaseDailyAmount(deps.db, key, reserved, day);
      throw new AiError("AI isn't available right now. Try again in a moment.", 503, "unavailable");
    }
    if (no) {
      await releaseDailyAmount(deps.db, key, reserved, day);
      throw new AiError(no, 402, "budget");
    }
  }
  return {
    // The day's count on what was used: the rest back, or (the model's own
    // count over the estimate) the difference added, past the limit if need
    // be, so the day's count never runs behind what was used
    settle: async (neurons) => {
      // The budget first: it is the money
      if (budget) await budget.settle(id, neurons);
      else deps.meter(neurons);
      const diff = Math.ceil(neurons) - reserved;
      if (diff < 0) await releaseDailyAmount(deps.db, key, -diff, day);
      else if (diff > 0) await addDailyAmount(deps.db, key, diff, day);
    },
    release: async () => {
      if (budget) await budget.settle(id, 0);
      await releaseDailyAmount(deps.db, key, reserved, day);
    }
  };
}

/** One call, ready to run: the most it can cost (neurons), how to run it,
 *  and what it then cost. */
interface AiCall {
  most: number;
  run(stop?: AbortSignal): Promise<unknown>;
  settle(out: unknown): Promise<{ out: unknown; neurons: number; after?: () => Promise<void> }>;
}

/** Who gets what an app sends to this model (subprocessors.ts): the
 *  frontier models' makers, Deepgram's models on Workers AI; null: Cloudflare's own. */
export function aiProcessor(model: string): SubprocessorId | null {
  const p = frontierModel(model)?.provider;
  if (p === "anthropic" || p === "openai") return p;
  if (p === "google") return "google-ai";
  return /^@cf\/deepgram\//.test(model) ? "deepgram" : null;
}

/** A company that holds customer data: a model whose maker has no DPA with
 *  us yet is refused (subprocessors.ts requireDpa) */
export async function aiDpaCheck(deps: Pick<AiDeps, "db">, companyId: string, model: string): Promise<void> {
  const who = aiProcessor(model);
  const no = who && deps.db ? await requireDpa(deps.db, companyId, who) : null;
  if (no) throw new AiError(no, 403, "dpa_required");
}

async function prepareCall(deps: AiDeps, caller: { companyId: string; app?: string }, model: string, inputs: unknown, stop?: AbortSignal): Promise<AiCall> {
  const fm = deps.frontier ? frontierModel(model) : undefined;
  if (fm && deps.frontier) {
    const cfg = deps.frontier;
    const checked = checkFrontierInputs(model, inputs, FRONTIER_MAX_INPUT_CHARS);
    if ("error" in checked) throw new AiError(checked.error);
    const doFetch = deps.fetch || fetch;
    let logId: string | null = null;
    return {
      most: frontierNeurons(model, checked.inTokens, checked.maxOut),
      run: async () => {
        const r = await runFrontier(cfg, deps.ai, doFetch, model, checked.inputs, { companyId: caller.companyId, app: caller.app || "" });
        logId = r.logId;
        return r.out;
      },
      settle: async (raw) => {
        const out = parseFrontierOutput(model, raw);
        const inTokens = out.usage.prompt_tokens ?? checked.inTokens;
        const outTokens = out.usage.completion_tokens ?? estimateTokens(out.response);
        out.usage = { prompt_tokens: inTokens, completion_tokens: outTokens };
        return {
          out,
          neurons: frontierNeurons(model, inTokens, outTokens),
          after: () =>
            reconcileFrontier(cfg, deps.ai, doFetch, { model, companyId: caller.companyId, app: caller.app || "", logId, inTokens, outTokens }, deps.wait || ((ms) => new Promise((r) => setTimeout(r, ms))))
        };
      }
    };
  }
  const checked = checkAiInputs(model, await readAudioInputs(model, inputs, stop), { tts: deps.tts });
  if ("error" in checked) throw new AiError(checked.error);
  return {
    most: neuronsFor(model, checked.most),
    run: (stop) => {
      // Deepgram takes the audio as a stream (Cloudflare's own example: a fetch's body)
      const a = checked.inputs.audio as { body?: unknown; contentType?: string } | undefined;
      const body = a && a.body instanceof Uint8Array ? { ...checked.inputs, audio: { body: new Response(a.body as unknown as BodyInit).body, contentType: a.contentType } } : checked.inputs;
      return stop ? deps.ai!.run(model, body, { signal: stop }) : deps.ai!.run(model, body);
    },
    settle: async (raw) => ({ out: await shapeOutput(model, raw), neurons: neuronsFor(model, usedAmount(model, checked.most, raw)) })
  };
}

/** The model gets this long for a recording, and a slow upload this long:
 *  then it is stopped. */
const AI_AUDIO_MS = 3 * 60_000;
const AI_AUDIO_UPLOAD_MS = 15 * 60_000;
/** Recordings a company uploads at once (each in memory, up to 5 MB) */
const AI_AUDIO_UPLOADS = 8;
interface AudioPlace {
  until: number;
}
/** Audio at work now in this isolate, per company: model calls (its id) and
 *  uploads (its id and ":up"). A place ends with its work, and by itself
 *  just after that would have been stopped: one whose visitor left may never
 *  say it ended (no finally either). */
const audioPlaces = new Map<string, AudioPlace[]>();
const audioNow = (key: string) => (audioPlaces.get(key) || []).filter((x) => Date.now() < x.until);

/** `work` in one of `most` places of `key`, or an error when they are taken. */
async function inAudioPlace<T>(key: string, most: number, full: string, work: (place: AudioPlace) => Promise<T>): Promise<T> {
  const now = audioNow(key);
  if (now.length >= most) throw new AiError(full);
  // (audioStep sets its end; what comes before and after the step is short)
  const place: AudioPlace = { until: Date.now() + AI_AUDIO_MS };
  audioPlaces.set(key, [...now, place]);
  try {
    return await work(place);
  } finally {
    const left = (audioPlaces.get(key) || []).filter((x) => x !== place);
    if (left.length) audioPlaces.set(key, left);
    else audioPlaces.delete(key);
  }
}

/** The long part of it, stopped after `ms`; the place lasts as long, from now. */
async function audioStep<T>(place: AudioPlace, ms: number, what: string, step: (stop: AbortSignal) => Promise<T>): Promise<T> {
  place.until = Date.now() + ms + 1_000;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AiError(`${what} took over ${ms / 60_000} minutes and was stopped: send a shorter recording, or send it in parts.`, 504, "timeout"));
      stop.abort();
    }, ms);
  });
  try {
    return await Promise.race([step(stop.signal), late]);
  } finally {
    clearTimeout(timer);
    place.until = Date.now() + AI_AUDIO_MS;
  }
}

/** What the app is told when the model or the gateway fails: the status or
 *  error code only (the details go to our logs). */
export function failureText(message: string): string {
  const code = /^\s*(\d{3,5})\b/.exec(message)?.[1];
  return code ? `AI: the model failed (${code}). Try again, or try another model.` : "AI: the model failed. Try again, or try another model.";
}

/** One env.AI.run of an app: checked, within the company's daily neurons,
 *  run on Workers AI (or a frontier model on AI Gateway) and metered.
 *  Throws AiError with our words. */
export async function runAppAi(deps: AiDeps, caller: { companyId: string; tier: Tier; app?: string }, model: string, inputs: unknown): Promise<unknown> {
  if (Object.prototype.hasOwnProperty.call(REPLACED_MODELS, model)) model = REPLACED_MODELS[model];
  if (!deps.ai && !(deps.frontier?.accountId && frontierModel(model))) throw new AiError("AI isn't available right now.", 503, "unavailable");
  // Streams, and a frontier model's tools and images (app-ai-api.ts)
  if (isWireCall(deps, model, inputs)) return runWireInputs(deps, caller, model, inputs as Record<string, unknown>);
  const audio = AI_MODELS[model]?.kind === "stt" && Object.prototype.hasOwnProperty.call(AI_MODELS, model);
  // A company that holds customer data: the model's maker only with a DPA
  // (subprocessors.ts). Cloudflare's own models: no wait at all, as before
  if (!audio) {
    if (aiProcessor(model)) await aiDpaCheck(deps, caller.companyId, model);
    return runChecked(deps, caller, await prepareCall(deps, caller, model, inputs), model);
  }
  // At most AI_AUDIO_CONCURRENCY model calls at once per company. A slow
  // upload takes none of them, but isn't begun while they are all taken
  const full = `At most ${AI_AUDIO_CONCURRENCY} recordings are transcribed at once per company: wait for one to finish.`;
  if (audioNow(caller.companyId).length >= AI_AUDIO_CONCURRENCY) throw new AiError(full);
  const call = await inAudioPlace(caller.companyId + ":up", AI_AUDIO_UPLOADS, `At most ${AI_AUDIO_UPLOADS} recordings are uploaded at once per company: wait for one to finish.`, (place) =>
    audioStep(place, AI_AUDIO_UPLOAD_MS, "Uploading the audio", (stop) => prepareCall(deps, caller, model, inputs, stop))
  );
  // (Deepgram's maker checked once it has its place: the places go in the order the calls came)
  return inAudioPlace(caller.companyId, AI_AUDIO_CONCURRENCY, full, async (place) => {
    if (aiProcessor(model)) await aiDpaCheck(deps, caller.companyId, model);
    return runChecked(deps, caller, call, model, place);
  });
}

async function runChecked(deps: AiDeps, caller: { companyId: string; tier: Tier; app?: string }, call: AiCall, model: string, place?: AudioPlace): Promise<unknown> {
  const held = await reserveAi(deps, caller, call.most, isTextModel(model));
  let raw: unknown;
  try {
    raw = await (place ? audioStep(place, AI_AUDIO_MS, "The transcription", (stop) => call.run(stop)) : call.run());
  } catch (e) {
    await held.release();
    if (e instanceof AiError && e.code === "timeout") throw e;
    const msg = String((e as Error)?.message || e);
    logAiFailure(caller, model, msg);
    throw new AiError(failureText(msg), 502, "model_failed");
  }
  let settled: Awaited<ReturnType<AiCall["settle"]>>;
  try {
    settled = await call.settle(raw);
  } catch (e) {
    // It ran: what it was reserved at is what it cost
    await held.settle(call.most);
    throw e instanceof AiError ? e : new AiError("AI: the answer couldn't be read.", 502, "model_failed");
  }
  await held.settle(settled.neurons);
  if (settled.after) {
    const p = settled.after().catch((e) => console.error("ai gateway reconcile failed", String(e).slice(0, 200)));
    if (deps.waitUntil) deps.waitUntil(p);
  }
  return settled.out;
}

/** A model that answers with text: it takes a place in the budget before it
 *  runs (AiDeps.budget). */
export function isTextModel(model: string): boolean {
  const kind = aiModel(model)?.kind;
  return kind === "text" || kind === "vision" || !!frontierModel(model);
}

/** A failed call in our logs: its code only. A provider's message can
 *  quote the prompt, so it is never logged. */
export function logAiFailure(caller: { companyId: string; app?: string }, model: string, message: string) {
  console.error(JSON.stringify({ app_ai_failed: /^\s*(\d{3,5})\b/.exec(message)?.[1] || "no code", model, company: caller.companyId, app: caller.app }));
}

export interface AppAIProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

/** The company DO's part of a text model's call (company-do.ts). */
interface AiHolds {
  appAiHold(app: string, env: AppEnv, id: string, neurons: number): Promise<string | null>;
  appAiSettle(id: string, neurons: number): Promise<void>;
}

/** What a call of one app environment needs (env.AI and app-ai-api.ts). */
export function aiDeps(env: Env, p: AppAIProps, waitUntil: (p: Promise<unknown>) => void): AiDeps {
  const company = () => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(p.companyId)) as unknown as AiHolds;
  const meter = (n: number) => usageBuffer.add(companySink(env), p.companyId, p.app, "ai_neurons", n, waitUntil);
  // Calls this company couldn't hold: while a deploy rolls out, its object
  // may still run the version before holds. Metered after, as then
  const unheld = new Set<string>();
  return {
    ai: env.AI as unknown as AiDeps["ai"],
    db: env.DB,
    meter,
    budget: {
      hold: async (id, n) => {
        try {
          return await company().appAiHold(p.app, p.env, id, n);
        } catch (e) {
          if (!/does not implement the method/i.test(String(e))) throw e;
          unheld.add(id);
          return null;
        }
      },
      settle: async (id, n) => {
        if (unheld.delete(id)) return void (n > 0 && meter(n));
        for (let i = 0; ; i++) {
          try {
            return await company().appAiSettle(id, n);
          } catch (e) {
            // Not settled: the company counts it at its most once it is
            // too old (CompanyUsage.expireHolds)
            if (i >= 3) return console.error(JSON.stringify({ app_ai_not_settled: String(e).slice(0, 200), company: p.companyId, app: p.app, neurons: n }));
            await new Promise((r) => setTimeout(r, 250 * 2 ** i));
          }
        }
      }
    },
    tts: ttsEnabled(env),
    frontier: frontierConfig(env),
    waitUntil
  };
}

export class AppAI extends WorkerEntrypoint<Env, AppAIProps> {
  async run(model: string, inputs: unknown): Promise<unknown> {
    const p = (this.ctx.props || {}) as AppAIProps;
    const wait = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    try {
      if (!p.companyId || !p.app) throw new AiError("AI isn't available for this app.");
      const call = runAppAi(aiDeps(this.env, p, wait), p, String(model), inputs);
      // A visitor who leaves ends the app's request: the call is still
      // counted
      wait(call.catch(() => {}));
      return await call;
    } catch (e) {
      if (e instanceof AiError) throw new Error(e.message);
      console.error("app ai failed", String((e as Error)?.name || "Error"));
      throw new Error("AI: something went wrong. Try again.");
    }
  }
  async models() {
    return aiModelList(frontierConfig(this.env), { tts: ttsEnabled(this.env) });
  }
}
