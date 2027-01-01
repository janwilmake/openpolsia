// Streaming and tool calls for apps' AI: the two formats every AI library
// speaks, checked, translated and metered.
//
// - "chat": OpenAI's chat completions, for every text model;
// - "messages": Anthropic's Messages, for Claude.
//
// What goes upstream: chat completions for GPT, Gemini and the Workers AI
// models; Messages for Claude (the only format Cloudflare documents for it),
// so a chat call to Claude is translated here both ways (toMessages,
// fromMessages, ClaudeChunks). Tools on a GPT that takes them only on
// OpenAI's Responses API go there, translated the same way (toResponses,
// fromResponses, ResponsesChunks).
//
// Only what we can meter passes: function tools only (they run in the app;
// a provider's own tools, such as web search, cost extra per use and run
// elsewhere), one answer per call, images as data URLs, no priority tiers.
// A field we don't know is refused by name. Fields that only identify the
// caller or ask the provider to keep something (user, metadata, store) are
// left out.
//
// Metering (UsageMeter): the provider's own token counts, read from the
// stream as it passes. OpenAI and Gemini send them at the end, Claude at
// the start and the end, Workers AI with every chunk. pumpStream reads the
// provider's stream to its end whether the app reads along or not (a closed
// page, an app that never reads), so the count is there.

import { AI_IMAGE_TOKENS, AI_TOOL_PROMPT_TOKENS, AI_MAX_IMAGE_BYTES, AI_MAX_IMAGES, estimateTokens } from "./app-ai";
import { ResponseEvents } from "./app-ai-responses";

export type WireFormat = "chat" | "messages";
/** Who answers, for what differs between them ("gateway": any other maker
 *  through AI Gateway, as plain chat completions) */
export type WireProvider = "workers-ai" | "openai" | "google" | "anthropic" | "gateway";

export interface WireCall {
  /** The body as it goes upstream, without the model */
  body: Record<string, unknown>;
  stream: boolean;
  /** The caller asked for a last chunk with the usage (stream_options) */
  wantsUsage: boolean;
  /** The most it can use: the prompt (estimated) and the answer */
  inTokens: number;
  maxOut: number;
  /** It names a cache_control: Claude may write the prompt to its cache */
  caches?: boolean;
  /** The body is for OpenAI's Responses API, and so is the answer */
  viaResponses?: boolean;
}

/** How a GPT model takes function tools:
 *  - "none": in chat completions, only with reasoning_effort "none";
 *  - "plain": in chat completions, and it refuses "none" (or the setting);
 *  - "responses": on the Responses API only. Its chat completions refuse
 *    tools next to reasoning, and the model refuses "none". */
export type GptTools = "none" | "plain" | "responses";

export interface WireLimits {
  provider: WireProvider;
  /** OpenAI's models: how this one takes tools (without: "none") */
  gptTools?: GptTools;
  /** Reads images */
  images: boolean;
  maxChars: number;
  /** The answer's tokens: without a number, at least, at most. Over the
   *  most: lowered to it (libraries send a model's own maximum) */
  defaultTokens: number;
  minTokens: number;
  maxTokens: number;
}

type Obj = Record<string, any>;
type Bad = { error: string };
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Tokens one image is taken at where the answer has no count (the most
 *  the provider makes of one): Claude 4,784, GPT-5.5 12,000 (detail auto),
 *  Gemini 2,240; Workers AI and the rest AI_IMAGE_TOKENS. */
const imageTokens = (p: WireProvider) => ({ anthropic: 4800, openai: 12_000, google: 2300, "workers-ai": AI_IMAGE_TOKENS, gateway: AI_IMAGE_TOKENS })[p];
const MAX_TOOLS = 128;

const DATA_IMAGE = /^data:image\/(jpeg|jpg|png|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/i;
const IMAGE_MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const CHAT_KEYS = new Set(["messages", "max_tokens", "max_completion_tokens", "temperature", "top_p", "stop", "seed", "frequency_penalty", "presence_penalty", "response_format", "reasoning_effort", "verbosity", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options", "n", "cache_control"]);
/** Fields never sent on: what asks a maker to keep something, says who the
 *  user is, or changes the price (app-ai.ts drops them for images too) */
export const CHAT_DROPPED = new Set(["model", "user", "metadata", "store", "service_tier", "safety_identifier", "prompt_cache_key", "prompt_cache_retention"]);
/** Chat fields sent on as they are */
const CHAT_PASSED = ["temperature", "top_p", "stop", "seed", "frequency_penalty", "presence_penalty", "response_format", "reasoning_effort", "verbosity", "tool_choice", "parallel_tool_calls"];

const MESSAGES_KEYS = new Set(["messages", "system", "max_tokens", "stop_sequences", "stream", "temperature", "top_p", "top_k", "tools", "tool_choice", "thinking", "output_config", "cache_control"]);
const MESSAGES_DROPPED = new Set(["model", "metadata", "service_tier"]);

function refusedKey(raw: Obj, known: Set<string>, dropped: Set<string>): string | null {
  const extra = Object.keys(raw).filter((k) => !known.has(k) && !dropped.has(k) && raw[k] !== undefined && raw[k] !== null);
  return extra.length ? `Not available: ${extra.slice(0, 3).join(", ")}. This call takes ${[...known].join(", ")}.` : null;
}

function outTokens(n: unknown, name: string, l: WireLimits): number | Bad {
  if (n === undefined || n === null) return l.defaultTokens;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return { error: `${name} must be a whole number above 0.` };
  return Math.min(Math.max(n, l.minTokens), l.maxTokens);
}

/** Counts images and refuses what isn't a small enough data URL. */
class Images {
  n = 0;
  /** The objects that hold an image's data (image_url, source): only these
   *  are left out of the prompt's size (measure), by identity, so a tool's
   *  field that is also called "data" or "url" is counted as the text it is */
  readonly holders = new Set<unknown>();
  constructor(private l: WireLimits) {}
  add(b64: string, holder: object): string | null {
    if (!this.l.images) return "This model reads text only: env.AI.models() says which read images.";
    if (Math.floor((b64.length * 3) / 4) > AI_MAX_IMAGE_BYTES) return `An image is at most ${AI_MAX_IMAGE_BYTES / 1024 / 1024} MB: make it smaller first.`;
    this.holders.add(holder);
    return ++this.n > AI_MAX_IMAGES ? `At most ${AI_MAX_IMAGES} images per call.` : null;
  }
}

/** The size check and the estimate of the prompt, images apart. */
function measure(body: Obj, images: Images, l: WireLimits): { inTokens: number; caches: boolean } | Bad {
  let text: string;
  try {
    text = JSON.stringify(body, function (this: unknown, k, v) {
      return (k === "url" || k === "data") && images.holders.has(this) ? "" : v;
    });
  } catch {
    return { error: "The inputs must be plain JSON." };
  }
  if (text.length > l.maxChars) return { error: `The inputs are ${text.length.toLocaleString("en-US")} characters; at most ${l.maxChars.toLocaleString("en-US")} per call. Send less, such as only the latest messages.` };
  return { inTokens: estimateTokens(text) + images.n * imageTokens(l.provider) + (body.tools ? AI_TOOL_PROMPT_TOKENS : 0), caches: text.includes('"cache_control"') };
}

// ---------- chat completions ----------

/** Only function tools: they run in the app. Workers AI's older shape
 *  ({ name, description, parameters }) becomes the same. */
function chatTools(v: unknown): Obj[] | undefined | Bad {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return { error: "tools is a list of { type: \"function\", function: { name, description, parameters } }." };
  if (v.length > MAX_TOOLS) return { error: `At most ${MAX_TOOLS} tools per call.` };
  const out: Obj[] = [];
  for (const t of v) {
    const f = isObj(t) ? (t.type === "function" ? t.function : t.type === undefined ? t : null) : null;
    if (!isObj(f) || typeof f.name !== "string" || !f.name) return { error: "Only function tools work here ({ type: \"function\", function: { name, description, parameters } }): your app runs them and sends the result back. A provider's own tools, such as web search, aren't available." };
    out.push({ type: "function", function: { name: f.name, ...(f.description ? { description: String(f.description) } : {}), parameters: isObj(f.parameters) ? f.parameters : { type: "object", properties: {} }, ...(typeof f.strict === "boolean" ? { strict: f.strict } : {}) } });
  }
  return out.length ? out : undefined;
}

/** One message with only the fields the format has (libraries send whole
 *  answers back: refusal, annotations, reasoning). */
function chatMessage(m: unknown, l: WireLimits, images: Images): Obj | Bad {
  if (!isObj(m)) return { error: "messages must be a list of { role, content }." };
  const role = m.role === "developer" && l.provider !== "openai" ? "system" : m.role;
  if (!["system", "developer", "user", "assistant", "tool"].includes(role)) return { error: 'Each message needs a role: "system", "user", "assistant" or "tool".' };
  let content: string | Obj[] | null;
  if (typeof m.content === "string") content = m.content;
  else if (m.content === null || m.content === undefined) {
    if (role !== "assistant") return { error: `A ${role} message needs content.` };
    content = null;
  } else if (Array.isArray(m.content)) {
    const parts: Obj[] = [];
    for (const p of m.content) {
      if (isObj(p) && p.type === "text" && typeof p.text === "string") parts.push({ type: "text", text: p.text });
      else if (isObj(p) && p.type === "refusal" && typeof p.refusal === "string") parts.push({ type: "text", text: p.refusal });
      else if (isObj(p) && p.type === "image_url" && role === "user") {
        const url = isObj(p.image_url) ? p.image_url.url : undefined;
        const d = typeof url === "string" ? DATA_IMAGE.exec(url) : null;
        if (!d) return { error: "An image is a data URL: data:image/jpeg;base64,... (JPEG, PNG, WebP or GIF). Links to images aren't accepted: read the image and send its bytes as base64." };
        const detail = p.image_url.detail;
        if (detail !== undefined && !["auto", "low", "high"].includes(detail)) return { error: 'detail is "auto", "low" or "high".' };
        const image = { url, ...(detail ? { detail } : {}) };
        const bad = images.add(d[2], image);
        if (bad) return { error: bad };
        parts.push({ type: "image_url", image_url: image });
      } else return { error: `A part of a ${role} message is { type: "text", text }${role === "user" ? ' or { type: "image_url", image_url: { url } }' : ""}.` };
    }
    // Text alone as one string: every model takes that
    content = parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("") : parts;
  } else return { error: "Each message's content is text or a list of parts." };
  const out: Obj = { role, content };
  if (typeof m.name === "string" && role !== "tool") out.name = m.name;
  if (role === "tool") {
    if (typeof m.tool_call_id !== "string" || !m.tool_call_id) return { error: "A tool message needs tool_call_id: the id of the call it answers." };
    out.tool_call_id = m.tool_call_id;
  }
  if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    out.tool_calls = [];
    for (const c of m.tool_calls) {
      if (!isObj(c) || typeof c.id !== "string" || !isObj(c.function) || typeof c.function.name !== "string") return { error: "Each of tool_calls is { id, type: \"function\", function: { name, arguments } }: send the assistant's message back as it came." };
      const args = c.function.arguments;
      out.tool_calls.push({
        id: c.id,
        type: "function",
        function: { name: c.function.name, arguments: typeof args === "string" ? args || "{}" : JSON.stringify(args ?? {}) },
        // Gemini's thought signature, which it wants back with the call
        // (the others refuse the field)
        ...(l.provider === "google" && c.extra_content ? { extra_content: c.extra_content } : {})
      });
    }
    // ai-sdk and the Responses API don't keep it, and Gemini refuses a
    // step's first call without one: Google's own value for that
    // (https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures)
    const first = out.tool_calls[0];
    if (l.provider === "google" && !first.extra_content?.google?.thought_signature) first.extra_content = { google: { thought_signature: "skip_thought_signature_validator" } };
  }
  // Workers AI refuses null
  if (out.content === null && (l.provider === "workers-ai" || !out.tool_calls)) out.content = "";
  return out;
}

/** A chat completions body, checked, as the provider gets it (Claude: as
 *  Messages), or why not. */
export function checkChat(raw: unknown, l: WireLimits): WireCall | Bad {
  if (!isObj(raw)) return { error: "The body is a JSON object, e.g. { model, messages }." };
  const bad = refusedKey(raw, CHAT_KEYS, CHAT_DROPPED);
  if (bad) return { error: bad };
  if (raw.n !== undefined && raw.n !== null && raw.n !== 1) return { error: "n is 1: one answer per call." };
  if (!Array.isArray(raw.messages) || !raw.messages.length) return { error: "messages must be a list of { role, content }." };
  const images = new Images(l);
  const messages: Obj[] = [];
  for (const m of raw.messages) {
    const c = chatMessage(m, l, images);
    if ("error" in c) return c as Bad;
    messages.push(c);
  }
  const tools = chatTools(raw.tools);
  if (tools && "error" in tools) return tools as Bad;
  const maxOut = outTokens(raw.max_completion_tokens ?? raw.max_tokens, "max_tokens", l);
  if (typeof maxOut !== "number") return maxOut;
  for (const k of ["temperature", "top_p"]) {
    // Their current models refuse any value but the default
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== 1 && (l.provider === "anthropic" || l.provider === "openai")) return { error: `${k} isn't available for ${l.provider === "openai" ? "OpenAI" : "Claude"}'s models: leave it out.` };
  }
  const body: Obj = { messages, ...(tools ? { tools } : {}) };
  for (const k of CHAT_PASSED) {
    if (raw[k] === undefined || raw[k] === null) continue;
    if ((k === "tool_choice" || k === "parallel_tool_calls") && !tools) continue;
    if ((k === "temperature" || k === "top_p") && (l.provider === "anthropic" || l.provider === "openai")) continue;
    body[k] = raw[k];
  }
  // Most GPTs' chat completions call functions only without reasoning, and
  // these models reason unless told not to
  // (https://developers.openai.com/api/docs/models/gpt-6-luna)
  const gptTools = l.provider === "openai" && tools ? l.gptTools ?? "none" : null;
  if (gptTools === "none") {
    if (body.reasoning_effort !== undefined && body.reasoning_effort !== "none") return { error: "GPT takes tools only without reasoning here: leave out the reasoning effort, or use Claude or Gemini to think and call tools." };
    body.reasoning_effort = "none";
  }
  const stream = raw.stream === true;
  const wantsUsage = isObj(raw.stream_options) && raw.stream_options.include_usage === true;
  const size = measure(body, images, l);
  if ("error" in size) return size;
  const done = (b: Obj): WireCall => ({ body: b, stream, wantsUsage, inTokens: size.inTokens, maxOut, caches: size.caches || "cache_control" in b });
  if (l.provider === "anthropic") {
    const m = toMessages(body, maxOut);
    if ("error" in m) return m as Bad;
    // Claude's own setting on a chat call (as OpenRouter takes it): a long
    // conversation is read back from its cache at a tenth of the price.
    // The others do this by themselves, so there it is left out
    return done({ ...m, ...(isObj(raw.cache_control) ? { cache_control: raw.cache_control } : {}), ...(stream ? { stream } : {}) });
  }
  if (gptTools === "responses") {
    const r = toResponses(body, maxOut);
    return "error" in r ? (r as Bad) : { ...done({ ...r, ...(stream ? { stream } : {}) }), viaResponses: true };
  }
  body[l.provider === "openai" ? "max_completion_tokens" : "max_tokens"] = maxOut;
  if (stream) {
    body.stream = true;
    // Always: the count is what we meter by (Workers AI sends it anyway)
    if (l.provider !== "workers-ai") body.stream_options = { include_usage: true };
  }
  return done(body);
}

// ---------- Claude: chat completions to Messages and back ----------

/** Claude takes letters, digits, _ and - in a tool call's id. */
const claudeId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_");

function toMessages(chat: Obj, maxOut: number): Obj | Bad {
  for (const k of ["seed", "frequency_penalty", "presence_penalty"]) if (chat[k] !== undefined) return { error: `${k} isn't available for Claude's models: leave it out.` };
  const system = chat.messages.filter((m: Obj) => m.role === "system").map((m: Obj) => m.content).join("\n\n");
  const messages: Obj[] = [];
  // Messages of one role in a row are one message (the answers to several
  // tool calls must be in one)
  const push = (role: "user" | "assistant", blocks: Obj[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  const textBlocks = (c: unknown): Obj[] => (typeof c === "string" && c.trim() ? [{ type: "text", text: c }] : []);
  for (const m of chat.messages as Obj[]) {
    if (m.role === "system") continue;
    if (m.role === "tool") push("user", [{ type: "tool_result", tool_use_id: claudeId(m.tool_call_id), content: m.content }]);
    else if (m.role === "assistant") {
      const calls: Obj[] = [];
      for (const c of m.tool_calls || []) {
        let input: unknown;
        try {
          input = JSON.parse(c.function.arguments);
        } catch {}
        if (!isObj(input)) return { error: `The arguments of the tool call ${c.id} aren't a JSON object: send the assistant's message back as it came.` };
        calls.push({ type: "tool_use", id: claudeId(c.id), name: c.function.name, input });
      }
      push("assistant", [...textBlocks(m.content), ...calls]);
    } else if (Array.isArray(m.content)) {
      push(
        "user",
        m.content.flatMap((p: Obj) => {
          if (p.type === "text") return textBlocks(p.text);
          const d = DATA_IMAGE.exec(p.image_url.url)!;
          return [{ type: "image", source: { type: "base64", media_type: `image/${d[1].toLowerCase().replace("jpg", "jpeg")}`, data: d[2] } }];
        })
      );
    } else push("user", textBlocks(m.content));
  }
  if (!messages.length) return { error: "messages needs a user message with text." };
  const out: Obj = { max_tokens: maxOut, messages, ...(system ? { system } : {}) };
  if (chat.tools) {
    out.tools = chat.tools.map((t: Obj) => ({ name: t.function.name, ...(t.function.description ? { description: t.function.description } : {}), input_schema: { type: "object", ...t.function.parameters }, ...(t.function.strict ? { strict: true } : {}) }));
    const c = chat.tool_choice;
    const choice: Obj = c === "none" ? { type: "none" } : c === "required" ? { type: "any" } : isObj(c) && isObj(c.function) ? { type: "tool", name: c.function.name } : { type: "auto" };
    if (chat.parallel_tool_calls === false && choice.type !== "none") choice.disable_parallel_tool_use = true;
    if (c !== undefined || choice.disable_parallel_tool_use) out.tool_choice = choice;
  }
  if (chat.stop !== undefined) out.stop_sequences = Array.isArray(chat.stop) ? chat.stop : [chat.stop];
  const config: Obj = {};
  if (chat.reasoning_effort !== undefined) config.effort = ["none", "minimal"].includes(chat.reasoning_effort) ? "low" : chat.reasoning_effort;
  const rf = chat.response_format;
  if (isObj(rf) && rf.type === "json_schema" && isObj(rf.json_schema?.schema)) config.format = { type: "json_schema", schema: rf.json_schema.schema };
  else if (isObj(rf) && rf.type !== "text") return { error: 'Claude takes response_format { type: "json_schema", json_schema: { name, schema } }, or ask for JSON in the system message.' };
  if (Object.keys(config).length) out.output_config = config;
  return out;
}

const FINISH: Record<string, string> = { end_turn: "stop", stop_sequence: "stop", pause_turn: "stop", tool_use: "tool_calls", max_tokens: "length", model_context_window_exceeded: "length", refusal: "content_filter" };

const now = () => Math.floor(Date.now() / 1000);

/** Claude's whole answer as a chat completion. */
export function fromMessages(model: string, out: Obj): Obj {
  const blocks: Obj[] = Array.isArray(out.content) ? out.content : [];
  const text = blocks.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("");
  const calls = blocks.filter((b) => b?.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  return {
    id: String(out.id || ""),
    object: "chat.completion",
    created: now(),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: FINISH[out.stop_reason] || "stop", logprobs: null }]
  };
}

/** Claude's events as chat completion chunks. */
class ClaudeChunks {
  private id = "";
  private created = now();
  private call = -1;
  private args = false;
  constructor(private model: string) {}
  chunk(delta: Obj, finish: string | null = null): Obj {
    return { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] };
  }
  event(e: Obj): Obj[] {
    switch (e.type) {
      case "message_start":
        this.id = String(e.message?.id || "");
        return [this.chunk({ role: "assistant", content: "" })];
      case "content_block_start":
        if (e.content_block?.type !== "tool_use") return [];
        this.call++;
        this.args = false;
        return [this.chunk({ tool_calls: [{ index: this.call, id: e.content_block.id, type: "function", function: { name: e.content_block.name, arguments: "" } }] })];
      case "content_block_delta":
        if (e.delta?.type === "text_delta") return [this.chunk({ content: String(e.delta.text ?? "") })];
        if (e.delta?.type !== "input_json_delta" || !e.delta.partial_json) return [];
        this.args = true;
        return [this.chunk({ tool_calls: [{ index: this.call, function: { arguments: e.delta.partial_json } }] })];
      case "content_block_stop":
        // A tool without arguments: "{}" as OpenAI sends it, not nothing
        if (this.call < 0 || this.args) return [];
        this.args = true;
        return [this.chunk({ tool_calls: [{ index: this.call, function: { arguments: "{}" } }] })];
      case "message_delta":
        return e.delta?.stop_reason ? [this.chunk({}, FINISH[e.delta.stop_reason] || "stop")] : [];
      default:
        return [];
    }
  }
}

// ---------- GPT's tools on the Responses API: chat completions there and back ----------

function toResponses(chat: Obj, maxOut: number): Obj | Bad {
  for (const k of ["stop", "seed", "frequency_penalty", "presence_penalty"]) if (chat[k] !== undefined) return { error: `${k} isn't available for this model with tools: leave it out.` };
  const input: Obj[] = [];
  for (const m of chat.messages as Obj[]) {
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m.content });
      continue;
    }
    const content = Array.isArray(m.content) ? m.content.map((p: Obj) => (p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: p.image_url.url, detail: p.image_url.detail ?? "auto" })) : m.content;
    if (m.role !== "assistant" || content) input.push({ role: m.role, content });
    // (without ids of their own: nothing is kept there to refer to)
    for (const c of m.tool_calls || []) input.push({ type: "function_call", call_id: c.id, name: c.function.name, arguments: c.function.arguments });
  }
  const text: Obj = {};
  const rf = chat.response_format;
  if (isObj(rf)) text.format = rf.type === "json_schema" && isObj(rf.json_schema) ? { type: "json_schema", ...rf.json_schema } : rf;
  if (chat.verbosity !== undefined) text.verbosity = chat.verbosity;
  const choice = chat.tool_choice;
  // These always reason: "none" is the least they do, as for Claude (toMessages)
  const effort = ["none", "minimal"].includes(chat.reasoning_effort) ? "low" : chat.reasoning_effort;
  return {
    input,
    // (strict is the default there, not in chat completions)
    tools: chat.tools.map((t: Obj) => ({ type: "function", strict: false, ...t.function })),
    ...(choice !== undefined ? { tool_choice: isObj(choice) && isObj(choice.function) ? { type: "function", name: choice.function.name } : choice } : {}),
    ...(chat.parallel_tool_calls !== undefined ? { parallel_tool_calls: chat.parallel_tool_calls } : {}),
    ...(effort !== undefined ? { reasoning: { effort } } : {}),
    ...(Object.keys(text).length ? { text } : {}),
    max_output_tokens: maxOut,
    // OpenAI keeps answers there for 30 days unless told not to
    store: false
  };
}

/** Why an answer of the Responses API ended, as chat completions say it. */
const responsesFinish = (r: Obj, calls: boolean): string => (r.status === "incomplete" ? (r.incomplete_details?.reason === "content_filter" ? "content_filter" : "length") : calls ? "tool_calls" : "stop");

/** A whole answer of the Responses API as a chat completion. */
export function fromResponses(model: string, out: Obj): Obj {
  const items: Obj[] = Array.isArray(out.output) ? out.output : [];
  const parts: Obj[] = items.filter((i) => i?.type === "message").flatMap((i) => (Array.isArray(i.content) ? i.content : []));
  const text = parts.filter((p) => p?.type === "output_text").map((p) => String(p.text ?? "")).join("");
  const refusal = parts.filter((p) => p?.type === "refusal").map((p) => String(p.refusal ?? "")).join("");
  const calls = items.filter((i) => i?.type === "function_call").map((i) => ({ id: i.call_id, type: "function", function: { name: i.name, arguments: i.arguments || "{}" } }));
  return {
    id: String(out.id || ""),
    object: "chat.completion",
    created: out.created_at || now(),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text || (calls.length || refusal ? null : ""), ...(refusal ? { refusal } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: responsesFinish(out, calls.length > 0), logprobs: null }]
  };
}

/** The Responses API's events as OpenAI's chat completion chunks, the usage
 *  in the last one. */
class ResponsesChunks {
  private id = "";
  private created = now();
  /** The calls by their place in the output: their number, arguments seen */
  private calls = new Map<number, { index: number; args: boolean }>();
  private chunk(delta: Obj, finish: string | null = null): Obj {
    return { id: this.id, created: this.created, choices: [{ index: 0, delta, finish_reason: finish }] };
  }
  event(e: Obj): Obj[] {
    const call = this.calls.get(e.output_index);
    switch (e.type) {
      case "response.created":
        this.id = String(e.response?.id || "");
        this.created = e.response?.created_at || this.created;
        return [this.chunk({ role: "assistant", content: "" })];
      case "response.output_text.delta":
        return [this.chunk({ content: String(e.delta ?? "") })];
      case "response.refusal.delta":
        return [this.chunk({ refusal: String(e.delta ?? "") })];
      case "response.output_item.added": {
        if (e.item?.type !== "function_call") return [];
        const index = this.calls.size;
        this.calls.set(e.output_index, { index, args: false });
        return [this.chunk({ tool_calls: [{ index, id: e.item.call_id, type: "function", function: { name: e.item.name, arguments: "" } }] })];
      }
      case "response.function_call_arguments.delta":
        if (!call || !e.delta) return [];
        call.args = true;
        return [this.chunk({ tool_calls: [{ index: call.index, function: { arguments: e.delta } }] })];
      case "response.output_item.done":
        // Arguments that didn't come in pieces
        if (!call || call.args) return [];
        call.args = true;
        return [this.chunk({ tool_calls: [{ index: call.index, function: { arguments: e.item?.arguments || "{}" } }] })];
      case "response.completed":
      case "response.incomplete":
        return [{ ...this.chunk({}, responsesFinish(e.response ?? {}, this.calls.size > 0)), ...(isObj(e.response?.usage) ? { usage: e.response.usage } : {}) }];
      case "response.failed":
      case "error":
        return [{ error: e.response?.error ?? e, ...(isObj(e.response?.usage) ? { usage: e.response.usage } : {}) }];
      default:
        return [];
    }
  }
}

// ---------- Messages (Claude) ----------

function claudeBlock(b: unknown, images: Images): string | null {
  if (!isObj(b)) return "Each part of a message's content is an object with a type.";
  switch (b.type) {
    case "text":
    case "tool_use":
    case "thinking":
    case "redacted_thinking":
      return null;
    case "image":
      if (!isObj(b.source) || b.source.type !== "base64" || typeof b.source.data !== "string" || !IMAGE_MEDIA.has(b.source.media_type)) return "An image's source is { type: \"base64\", media_type, data } (JPEG, PNG, WebP or GIF): links and file ids aren't accepted.";
      return images.add(b.source.data, b.source);
    case "tool_result":
      for (const x of Array.isArray(b.content) ? b.content : []) {
        const bad = isObj(x) && (x.type === "text" || x.type === "image") ? claudeBlock(x, images) : "A tool result's content is text and images.";
        if (bad) return bad;
      }
      return null;
    default:
      return `Not available: content of type ${String(b.type).slice(0, 40)}. Text, images, tool calls and their results work.`;
  }
}

/** A Messages body for Claude, checked, or why not. */
export function checkMessages(raw: unknown, l: WireLimits): WireCall | Bad {
  if (!isObj(raw)) return { error: "The body is a JSON object, e.g. { model, max_tokens, messages }." };
  const bad = refusedKey(raw, MESSAGES_KEYS, MESSAGES_DROPPED);
  if (bad) return { error: bad };
  if (!Array.isArray(raw.messages) || !raw.messages.length) return { error: "messages must be a list of { role, content }." };
  const images = new Images(l);
  for (const m of raw.messages) {
    if (!isObj(m) || !["user", "assistant", "system"].includes(m.role)) return { error: 'Each message needs a role: "user" or "assistant".' };
    if (typeof m.content === "string") continue;
    if (!Array.isArray(m.content)) return { error: "Each message's content is text or a list of parts." };
    for (const b of m.content) {
      const no = claudeBlock(b, images);
      if (no) return { error: no };
    }
  }
  if (raw.tools !== undefined && raw.tools !== null) {
    if (!Array.isArray(raw.tools)) return { error: "tools is a list of { name, description, input_schema }." };
    if (raw.tools.length > MAX_TOOLS) return { error: `At most ${MAX_TOOLS} tools per call.` };
    if (raw.tools.some((t: unknown) => !isObj(t) || (t.type !== undefined && t.type !== null && t.type !== "custom") || typeof t.name !== "string")) return { error: "Only your own tools work here ({ name, description, input_schema }): your app runs them and sends the result back. Claude's server tools, such as web search, aren't available." };
  }
  const maxOut = outTokens(raw.max_tokens, "max_tokens", l);
  if (typeof maxOut !== "number") return maxOut;
  const body: Obj = {};
  for (const k of MESSAGES_KEYS) if (raw[k] !== undefined && raw[k] !== null) body[k] = raw[k];
  body.max_tokens = maxOut;
  // Thinking is part of max_tokens: a lowered one lowers its budget too
  if (isObj(body.thinking) && typeof body.thinking.budget_tokens === "number" && body.thinking.budget_tokens >= maxOut) {
    if (maxOut <= 1024) return { error: "max_tokens must be above thinking.budget_tokens (at least 1,024)." };
    body.thinking = { ...body.thinking, budget_tokens: Math.max(1024, Math.floor(maxOut / 2)) };
  }
  const size = measure(body, images, l);
  if ("error" in size) return size;
  return { body, stream: raw.stream === true, wantsUsage: true, inTokens: size.inTokens, maxOut, caches: size.caches };
}

// ---------- The tokens used ----------

/** Tokens by what they cost: `input` without the cached ones. */
export interface TokenUse {
  input: number;
  output: number;
  /** Read from the provider's prompt cache, written to it (5 minutes or
   *  OpenAI's 30; an hour or longer) */
  cacheRead: number;
  cacheWrite: number;
  cacheWriteLong: number;
}

const count = (...xs: unknown[]): number | undefined => xs.find((x): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0);

/** The provider's own token counts, from a whole answer or a stream's events. */
export class UsageMeter {
  private prompt?: number;
  private output?: number;
  private read = 0;
  private write = 0;
  private writeLong = 0;
  private ended = false;
  private text = 0;
  /** Workers AI's neurons for the whole call (its last count) */
  neurons?: number;
  constructor(private provider: WireProvider) {}

  /** One event (or the whole answer) in the provider's own format. */
  add(o: unknown) {
    if (!isObj(o)) return;
    if (this.provider === "anthropic") {
      const u = isObj(o.message?.usage) ? o.message.usage : isObj(o.usage) ? o.usage : null;
      if (u) {
        this.prompt = count(u.input_tokens) ?? this.prompt;
        this.output = Math.max(this.output ?? 0, count(u.output_tokens) ?? 0);
        this.read = count(u.cache_read_input_tokens) ?? this.read;
        const all = count(u.cache_creation_input_tokens);
        const long = count(u.cache_creation?.ephemeral_1h_input_tokens);
        if (long !== undefined) this.writeLong = long;
        if (all !== undefined) this.write = Math.max(0, all - this.writeLong);
        // The stream's last count, or a whole answer's
        if (o.type === "message_delta" || o.type === "message") this.ended = true;
      }
      const d = o.delta;
      if (isObj(d)) this.heard(d.text, d.partial_json, d.thinking);
      return;
    }
    const u = isObj(o.usage) ? o.usage : null;
    if (u) {
      const prompt = count(u.prompt_tokens, u.input_tokens) ?? 0;
      let output = count(u.completion_tokens, u.output_tokens) ?? 0;
      if (this.provider === "google") {
        // Its thinking is billed as output, and may be missing from
        // completion_tokens (app-ai-frontier.ts parseFrontierOutput)
        const total = count(u.total_tokens);
        if (total !== undefined) output = Math.max(output, total - prompt);
        else output += count(u.completion_tokens_details?.reasoning_tokens) ?? 0;
      }
      if (prompt > 0) {
        // The totals so far (Workers AI's first chunk: the prompt alone)
        this.prompt = prompt;
        this.neurons = count(u.neurons) ?? this.neurons;
        this.output = Math.max(this.output ?? 0, output);
        this.read = count(u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens) ?? 0;
        this.write = count(u.prompt_tokens_details?.cache_write_tokens, u.input_tokens_details?.cache_write_tokens) ?? 0;
        if (this.provider !== "workers-ai") this.ended = true;
      } else if (this.provider === "workers-ai") {
        // Workers AI: what this chunk added
        this.output = (this.output ?? 0) + output;
      }
    }
    // Workers AI counts as it goes: exact at any moment
    if (this.provider === "workers-ai" && this.prompt !== undefined) this.ended = true;
    for (const c of Array.isArray(o.choices) ? o.choices : []) {
      const d = c?.delta;
      if (isObj(d)) this.heard(d.content, d.reasoning_content, d.tool_calls ? JSON.stringify(d.tool_calls) : undefined);
    }
  }

  private heard(...xs: unknown[]) {
    for (const x of xs) if (typeof x === "string") this.text += x.length;
  }

  /** Nothing came: no counts, no text. */
  get silent(): boolean {
    return this.prompt === undefined && this.text === 0;
  }

  /** The provider gave its final count. */
  get exact(): boolean {
    return this.ended;
  }

  /** What was used; what the provider didn't say is estimated. */
  use(promptEstimate: number): TokenUse {
    // Claude's input_tokens leave the cached ones out, the others count them in
    const cached = this.provider === "anthropic" ? 0 : this.read + this.write;
    const input = this.prompt === undefined ? promptEstimate : Math.max(0, this.prompt - cached);
    const heard = Math.ceil(this.text / 3);
    return { input, output: this.ended ? this.output ?? 0 : Math.max(this.output ?? 0, heard), cacheRead: this.read, cacheWrite: this.write, cacheWriteLong: this.writeLong };
  }
}

/** The usage as chat completions state it. */
export function chatUsage(u: TokenUse): Obj {
  const prompt = u.input + u.cacheRead + u.cacheWrite + u.cacheWriteLong;
  return { prompt_tokens: prompt, completion_tokens: u.output, total_tokens: prompt + u.output, prompt_tokens_details: { cached_tokens: u.cacheRead } };
}

// ---------- The stream ----------

/** One server-sent event. */
interface SseEvent {
  /** Its lines as they came */
  raw: string;
  data: string;
}

/** Splits a byte stream into server-sent events. */
class SseParser {
  private rest = "";
  private decoder = new TextDecoder();
  push(bytes: Uint8Array | null): SseEvent[] {
    this.rest += bytes ? this.decoder.decode(bytes, { stream: true }) : this.decoder.decode() + "\n\n";
    // (a \r at the end waits for its \n)
    this.rest = this.rest.replace(/\r\n/g, "\n");
    const parts = this.rest.split("\n\n");
    this.rest = parts.pop()!;
    return parts
      .filter((p) => p.trim())
      .map((raw) => ({
        raw,
        data: raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n")
      }));
  }
}

/** What the app gets: "raw" and "messages" the provider's events as they
 *  are (Workers AI's, Claude's), "responses" OpenAI's Responses API. */
export type WireShape = "raw" | "chat" | "messages" | "responses";

const frame = (o: unknown) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`;
const BROKEN = "The answer broke off: the model's stream ended early. Try again.";

/** Turns the provider's events into the app's. */
class Mapper {
  private claude: ClaudeChunks | null;
  private responses: ResponseEvents | null;
  private last: Obj = {};
  constructor(
    private shape: WireShape,
    provider: WireProvider,
    private model: string,
    private wantsUsage: boolean
  ) {
    this.claude = provider === "anthropic" && shape !== "messages" ? new ClaudeChunks(model) : null;
    this.responses = shape === "responses" ? new ResponseEvents(model) : null;
  }
  private get passes() {
    return this.shape === "raw" || this.shape === "messages";
  }
  /** The event as chat completion chunks, the same from every provider. */
  private chunks(o: Obj): Obj[] {
    if (this.claude) {
      const chunks = this.claude.event(o);
      if (chunks.length) this.last = { id: chunks[0].id, created: chunks[0].created };
      return chunks;
    }
    this.last = { id: o.id ?? this.last.id, created: o.created ?? this.last.created };
    // The usage goes in a chunk of its own at the end, when asked for
    const choices = (Array.isArray(o.choices) ? o.choices : []).map((c: Obj) => ({ index: c.index ?? 0, delta: c.delta ?? {}, finish_reason: c.finish_reason ?? null, logprobs: c.logprobs ?? null }));
    return choices.length ? [{ id: o.id, object: "chat.completion.chunk", created: o.created, model: this.model, choices }] : [];
  }
  event(e: SseEvent, o: Obj | null): string {
    if (this.passes) return e.raw + "\n\n";
    if (!o) return "";
    const chunks = this.chunks(o);
    return (this.responses ? chunks.map((c) => this.responses!.chunk(c)) : chunks.map(frame)).join("");
  }
  end(use: TokenUse): string {
    if (this.passes) return "";
    if (this.responses) return this.responses.end(chatUsage(use));
    const usage = this.wantsUsage ? frame({ id: this.last.id ?? "", object: "chat.completion.chunk", created: this.last.created ?? now(), model: this.model, choices: [], usage: chatUsage(use) }) : "";
    return usage + frame("[DONE]");
  }
  broken(): string {
    if (this.shape === "messages") return `event: error\n${frame({ type: "error", error: { type: "api_error", message: BROKEN } })}`;
    if (this.responses) return this.responses.broken(BROKEN);
    return frame({ error: { message: BROKEN, type: "server_error", param: null, code: "stream_broken" } });
  }
}

/** After the app stopped reading, how long the rest of the answer may still
 *  take (Cloudflare ends a request's work 30 seconds after its visitor
 *  left); a stream that says nothing for IDLE, or takes longer than TOTAL,
 *  is ended. */
export const STREAM_LIMITS = { drainMs: 20_000, idleMs: 5 * 60_000, totalMs: 15 * 60_000, bufferBytes: 8 * 1024 * 1024 };

export interface PumpJob {
  upstream: ReadableStream<Uint8Array>;
  provider: WireProvider;
  model: string;
  shape: WireShape;
  wantsUsage: boolean;
  promptEstimate: number;
  /** The provider's stream is the Responses API's (WireCall.viaResponses) */
  viaResponses?: boolean;
  /** Ends the call upstream */
  abort(): void;
  /** Once, when the stream is over: what it used, whether that is the
   *  provider's own count, whether we cut it off, and Workers AI's neurons
   *  for the whole call (a stream that ended as it should) */
  settle(r: { use: TokenUse; exact: boolean; cut: boolean; neurons?: number }): Promise<void>;
  limits?: Partial<typeof STREAM_LIMITS>;
}

/** The app's stream, and the work that reads the provider's to its end
 *  (give it to waitUntil). The two are apart on purpose: an app that stops
 *  reading, or never starts, doesn't stop the count. */
export function pumpStream(job: PumpJob): { stream: ReadableStream<Uint8Array>; done: Promise<void> } {
  const lim = { ...STREAM_LIMITS, ...job.limits };
  const meter = new UsageMeter(job.provider);
  const mapper = new Mapper(job.shape, job.provider, job.model, job.wantsUsage);
  const responses = job.viaResponses ? new ResponsesChunks() : null;
  const encoder = new TextEncoder();
  let queue: Uint8Array[] = [];
  let queued = 0;
  let closed = false;
  let gone = false;
  let wake: (() => void) | null = null;
  let cutOff: () => void = () => {};
  const cutting = new Promise<"cut">((r) => (cutOff = () => r("cut")));
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, f: () => void) => {
    const t = setTimeout(() => (timers.delete(t), f()), ms);
    timers.add(t);
    return t;
  };
  const leave = () => {
    if (gone) return;
    gone = true;
    queue = [];
    if (!closed) later(lim.drainMs, cutOff);
  };
  const send = (text: string) => {
    if (gone || !text) return;
    const bytes = encoder.encode(text);
    queued += bytes.length;
    queue.push(bytes);
    wake?.();
  };
  const stream = new ReadableStream<Uint8Array>({
    // Workers RPC carries byte streams only
    type: "bytes",
    async pull(c: ReadableStreamDefaultController<Uint8Array>) {
      while (!queue.length && !closed && !gone) await new Promise<void>((r) => (wake = r));
      wake = null;
      if (queue.length) {
        const bytes = queue.shift()!;
        queued -= bytes.length;
        c.enqueue(bytes);
      } else {
        c.close();
        // A reader that brought its own buffer waits for this
        (c as unknown as { byobRequest?: { respond(n: number): void } | null }).byobRequest?.respond(0);
      }
    },
    cancel: leave
  } as unknown as UnderlyingDefaultSource<Uint8Array>);

  const run = async () => {
    const reader = job.upstream.getReader();
    const sse = new SseParser();
    let cut = false;
    let broken = false;
    let finished = false;
    later(lim.totalMs, cutOff);
    const take = (events: SseEvent[]) => {
      for (const e of events) {
        if (e.data === "[DONE]") {
          finished = true;
          if (job.shape === "raw") send(frame("[DONE]"));
          continue;
        }
        let o: Obj | null = null;
        try {
          o = JSON.parse(e.data);
        } catch {}
        if (o?.type === "message_stop") finished = true;
        for (const x of responses ? (o ? responses.event(o) : []) : [o]) {
          meter.add(x);
          if (x?.error) {
            broken = true;
            return;
          }
          send(mapper.event(e, x));
        }
      }
    };
    try {
      for (;;) {
        const idle = later(lim.idleMs, cutOff);
        const r = await Promise.race([reader.read(), cutting]);
        clearTimeout(idle);
        timers.delete(idle);
        if (r === "cut") {
          cut = true;
          break;
        }
        take(r.done ? sse.push(null) : sse.push(r.value));
        if (r.done || broken) break;
        // An app far behind: it gets no more, the count goes on
        if (queued > lim.bufferBytes) {
          queue = [encoder.encode(mapper.broken())];
          closed = true;
          gone = true;
        }
      }
    } catch {
      broken = true;
    }
    if (cut || broken) {
      job.abort();
      reader.cancel().catch(() => {});
    }
    for (const t of timers) clearTimeout(t);
    // Refused before it began: nothing used
    const use = broken && meter.silent ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 } : meter.use(job.promptEstimate);
    // Ended without its last event (some providers just close): whole when
    // the count came
    if (cut || broken || (!finished && !meter.exact)) send(mapper.broken());
    else send(mapper.end(use));
    closed = true;
    (wake as (() => void) | null)?.();
    await job.settle({ use, exact: meter.exact, cut, ...(finished && !cut && !broken && meter.neurons !== undefined ? { neurons: meter.neurons } : {}) });
  };
  return { stream, done: run() };
}
