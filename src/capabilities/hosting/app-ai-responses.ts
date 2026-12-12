// OpenAI's Responses API for apps' AI, on top of chat completions
// (app-ai-wire.ts): what ai-sdk's openai("...") and the openai library's
// client.responses send. Translated here, for every text model, so there is
// one way upstream and one way to meter. Nothing is stored: a
// conversation is sent whole with each call (previous_response_id and
// item_reference are refused by name). A model's thinking isn't in the
// answer, so ai-sdk never refers back to it.

type Obj = Record<string, any>;
type Bad = { error: string };
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

const KEYS = ["input", "instructions", "max_output_tokens", "temperature", "top_p", "tools", "tool_choice", "parallel_tool_calls", "text", "reasoning", "stream"];
/** Left out: they identify the caller, ask to keep something, or only say
 *  what the answer should also list */
const DROPPED = new Set(["model", "store", "include", "metadata", "user", "safety_identifier", "prompt_cache_key", "prompt_cache_retention", "truncation", "service_tier", "stream_options", "background"]);

function parts(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((p) => {
    if (!isObj(p)) return p;
    if (p.type === "input_text" || p.type === "output_text") return { type: "text", text: p.text };
    if (p.type === "input_image") return { type: "image_url", image_url: { url: p.image_url, ...(p.detail && p.detail !== "original" ? { detail: p.detail } : {}) } };
    return p;
  });
}

/** A Responses body as a chat completions body (checkChat checks it). */
export function chatOfResponses(raw: unknown): Obj | Bad {
  if (!isObj(raw)) return { error: "The body is a JSON object, e.g. { model, input }." };
  if (raw.previous_response_id || raw.conversation) return { error: "Answers aren't stored here: send the whole conversation in input instead of previous_response_id." };
  if (raw.background) return { error: "background isn't available: use stream: true for long answers." };
  const extra = Object.keys(raw).filter((k) => !KEYS.includes(k) && !DROPPED.has(k) && raw[k] !== undefined && raw[k] !== null);
  if (extra.length) return { error: `Not available: ${extra.slice(0, 3).join(", ")}. This call takes ${KEYS.join(", ")}.` };
  const messages: Obj[] = [];
  if (typeof raw.instructions === "string" && raw.instructions) messages.push({ role: "system", content: raw.instructions });
  const input = typeof raw.input === "string" ? [{ role: "user", content: raw.input }] : raw.input;
  if (!Array.isArray(input) || !input.length) return { error: "input is text or a list of messages." };
  for (const it of input) {
    if (!isObj(it)) return { error: "Each item of input is an object." };
    if (it.type === undefined || it.type === "message") messages.push({ role: it.role, content: parts(it.content) });
    else if (it.type === "function_call") {
      const call = { id: it.call_id, type: "function", function: { name: it.name, arguments: it.arguments } };
      const last = messages[messages.length - 1];
      // The calls of one answer are one message, with its text
      if (last?.role === "assistant") (last.tool_calls ||= []).push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (it.type === "function_call_output") messages.push({ role: "tool", tool_call_id: it.call_id, content: parts(it.output) });
    else if (it.type === "reasoning") continue;
    else if (it.type === "item_reference") return { error: "Answers aren't stored here, so item_reference can't work: send the items themselves (store: false in your library)." };
    else return { error: `Not available: an input item of type ${String(it.type).slice(0, 40)}.` };
  }
  const body: Obj = { messages };
  if (Array.isArray(raw.tools) && raw.tools.length) {
    body.tools = raw.tools.map((t: unknown) => (isObj(t) && t.type === "function" ? { type: "function", function: { name: t.name, description: t.description, parameters: t.parameters, strict: t.strict } } : t));
  }
  const choice = raw.tool_choice;
  if (choice !== undefined && choice !== null) body.tool_choice = isObj(choice) && choice.type === "function" ? { type: "function", function: { name: choice.name } } : choice;
  for (const k of ["parallel_tool_calls", "temperature", "top_p", "stream"]) if (raw[k] !== undefined && raw[k] !== null) body[k] = raw[k];
  if (raw.max_output_tokens) body.max_tokens = raw.max_output_tokens;
  if (isObj(raw.reasoning) && raw.reasoning.effort) body.reasoning_effort = raw.reasoning.effort;
  if (isObj(raw.text)) {
    if (raw.text.verbosity) body.verbosity = raw.text.verbosity;
    const f = raw.text.format;
    if (isObj(f) && f.type === "json_schema") body.response_format = { type: "json_schema", json_schema: { name: f.name, schema: f.schema, ...(f.strict !== undefined && f.strict !== null ? { strict: f.strict } : {}) } };
    else if (isObj(f) && f.type !== "text") body.response_format = f;
  }
  return body;
}

const newId = (kind: string) => `${kind}_${crypto.randomUUID().replace(/-/g, "")}`;
const messageItem = (id: string, text: string, status: string): Obj => ({ id, type: "message", role: "assistant", status, content: status === "in_progress" ? [] : [{ type: "output_text", text, annotations: [], logprobs: [] }] });
const callItem = (id: string, c: { id: string; name: string; args: string }, status: string): Obj => ({ id, type: "function_call", status, call_id: c.id, name: c.name, arguments: c.args });

function usageOf(u: Obj | undefined): Obj | null {
  if (!u) return null;
  return {
    input_tokens: u.prompt_tokens,
    input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: u.completion_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: u.total_tokens
  };
}

function responseOf(base: { id: string; created: number; model: string }, output: Obj[], finish: string | null, usage?: Obj): Obj {
  const cut = finish === "length" ? "max_output_tokens" : finish === "content_filter" ? "content_filter" : null;
  return {
    id: base.id,
    object: "response",
    created_at: base.created,
    model: base.model,
    status: finish === null ? "in_progress" : cut ? "incomplete" : "completed",
    incomplete_details: cut ? { reason: cut } : null,
    error: null,
    instructions: null,
    metadata: {},
    output,
    parallel_tool_calls: true,
    previous_response_id: null,
    store: false,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    usage: usageOf(usage)
  };
}

/** A whole chat completion as a response. */
export function responseOfChat(chat: Obj): Obj {
  const c = chat.choices?.[0] || {};
  const m = c.message || {};
  const output: Obj[] = [];
  if (typeof m.content === "string" && m.content) output.push(messageItem(newId("msg"), m.content, "completed"));
  for (const t of m.tool_calls || []) output.push(callItem(newId("fc"), { id: t.id, name: t.function?.name, args: t.function?.arguments || "{}" }, "completed"));
  return responseOf({ id: newId("resp"), created: chat.created, model: chat.model }, output, c.finish_reason || "stop", chat.usage);
}

/** Chat completion chunks as the Responses API's events. */
export class ResponseEvents {
  private seq = 0;
  private base: { id: string; created: number; model: string };
  private started = false;
  private output: Obj[] = [];
  private text: { id: string; at: number; text: string } | null = null;
  private calls = new Map<number, { itemId: string; at: number; id: string; name: string; args: string }>();
  private finish = "stop";
  constructor(model: string) {
    this.base = { id: newId("resp"), created: Math.floor(Date.now() / 1000), model };
  }

  private ev(type: string, o: Obj): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.seq++, ...o })}\n\n`;
  }

  private start(): string {
    if (this.started) return "";
    this.started = true;
    const response = responseOf(this.base, [], null);
    return this.ev("response.created", { response }) + this.ev("response.in_progress", { response });
  }

  private closeText(): string {
    const t = this.text;
    if (!t) return "";
    this.text = null;
    const item = messageItem(t.id, t.text, "completed");
    this.output[t.at] = item;
    const at = { item_id: t.id, output_index: t.at, content_index: 0 };
    return this.ev("response.output_text.done", { ...at, text: t.text, logprobs: [] }) + this.ev("response.content_part.done", { ...at, part: item.content[0] }) + this.ev("response.output_item.done", { output_index: t.at, item });
  }

  private closeCalls(): string {
    let out = "";
    for (const c of this.calls.values()) {
      const item = callItem(c.itemId, { ...c, args: c.args || "{}" }, "completed");
      this.output[c.at] = item;
      out += this.ev("response.function_call_arguments.done", { item_id: c.itemId, output_index: c.at, name: c.name, arguments: item.arguments }) + this.ev("response.output_item.done", { output_index: c.at, item });
    }
    this.calls.clear();
    return out;
  }

  chunk(c: Obj): string {
    let out = this.start();
    const ch = c.choices?.[0];
    if (!ch) return out;
    const d = ch.delta || {};
    if (typeof d.content === "string" && d.content) {
      if (!this.text) {
        const id = newId("msg");
        const at = this.output.length;
        this.output.push(messageItem(id, "", "in_progress"));
        this.text = { id, at, text: "" };
        out += this.ev("response.output_item.added", { output_index: at, item: this.output[at] }) + this.ev("response.content_part.added", { item_id: id, output_index: at, content_index: 0, part: { type: "output_text", text: "", annotations: [], logprobs: [] } });
      }
      this.text.text += d.content;
      out += this.ev("response.output_text.delta", { item_id: this.text.id, output_index: this.text.at, content_index: 0, delta: d.content, logprobs: [] });
    }
    for (const t of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const n = Number(t.index) || 0;
      let call = this.calls.get(n);
      if (!call) {
        out += this.closeText();
        call = { itemId: newId("fc"), at: this.output.length, id: String(t.id || newId("call")), name: String(t.function?.name || ""), args: "" };
        this.calls.set(n, call);
        const item = callItem(call.itemId, call, "in_progress");
        this.output.push(item);
        out += this.ev("response.output_item.added", { output_index: call.at, item });
      }
      const args = t.function?.arguments;
      if (typeof args === "string" && args) {
        call.args += args;
        out += this.ev("response.function_call_arguments.delta", { item_id: call.itemId, output_index: call.at, delta: args });
      }
    }
    if (ch.finish_reason) this.finish = ch.finish_reason;
    return out;
  }

  end(usage: Obj): string {
    const out = this.start() + this.closeText() + this.closeCalls();
    const response = responseOf(this.base, this.output, this.finish, usage);
    return out + this.ev(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response });
  }

  broken(message: string): string {
    const response = { ...responseOf(this.base, this.output, null), status: "failed", error: { code: "server_error", message } };
    return this.start() + this.ev("error", { code: "server_error", message, param: null }) + this.ev("response.failed", { response });
  }
}
