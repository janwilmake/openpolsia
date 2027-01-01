// A worker app that checks apps' AI on the real models: deploy this folder
// to a test company (test-ovn-apps), open /?model=<id> per model (or / for
// the list), and compare appUsage with the answers' usage. Each call costs
// well under a cent, GPT-5.5 a few. /long?model=<id>&by=binding (or library)
// streams for over a minute: read it whole, and leave it halfway.
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

const MODELS = ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "openai/gpt-6-luna", "openai/gpt-5.5", "openai/gpt-6.2-sol", "google/gemini-3.5-flash-lite", "google/gemini-3.1-pro", "@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/openai/gpt-oss-120b"];
const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
const tools = [{ type: "function", function: { name: "get_weather", description: "The weather in a city now", parameters: schema } }];
const question = "Use the tool: what is the weather in Breda? One sentence.";
// A red square of 8 x 8
const RED = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

const tried = async (f) => {
  const t = Date.now();
  try {
    return { ok: true, ...(await f()), ms: Date.now() - t };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 300), ms: Date.now() - t };
  }
};

export default {
  async fetch(request, env) {
    const model = new URL(request.url).searchParams.get("model");
    if (!MODELS.includes(model)) return Response.json({ use: "/?model=", MODELS });
    const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY, maxRetries: 0 });
    const url = new URL(request.url);
    if (url.pathname === "/long") {
      const ask = { messages: [{ role: "user", content: "Write a story of 6,000 words about a bicycle repair shop. Don't stop early." }], max_tokens: 12000, stream: true };
      if (model.startsWith("@")) ask.max_tokens = 4096;
      const stream = url.searchParams.get("by") === "library" ? (await openai.chat.completions.create({ model, ...ask })).toReadableStream() : await env.AI.run(model, ask);
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    const out = { model };
    out.loop = await tried(async () => {
      const messages = [{ role: "user", content: question }];
      let chunks = 0;
      const usage = [];
      for (let i = 0; i < 4; i++) {
        const s = openai.chat.completions.stream({ model, messages, tools, stream_options: { include_usage: true } }).on("chunk", () => chunks++);
        const a = await s.finalChatCompletion();
        if (!a.usage) throw new Error("no usage in the stream");
        usage.push(a.usage);
        const m = a.choices[0].message;
        messages.push(m);
        if (!m.tool_calls?.length) return { steps: i + 1, chunks, text: m.content, usage };
        for (const c of m.tool_calls) messages.push({ role: "tool", tool_call_id: c.id, content: "7 degrees, rain" });
      }
      throw new Error("no answer after 4 steps");
    });
    out.responses = await tried(async () => ({ text: (await openai.responses.create({ model, input: "Say hi." })).output_text }));
    out.envAi = await tried(async () => ({ bytes: (await new Response(await env.AI.run(model, { prompt: "Say hi.", stream: true })).text()).length }));
    if (model !== "@cf/openai/gpt-oss-120b") {
      out.image = await tried(async () => {
        const r = await env.AI.run(model, { messages: [{ role: "user", content: [{ type: "text", text: "Which colour is this? One word." }, { type: "image_url", image_url: { url: "data:image/png;base64," + RED } }] }] });
        return { text: r.response, usage: r.usage };
      });
    }
    if (model.startsWith("anthropic/")) {
      out.anthropic = await tried(async () => {
        const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0 });
        const m = await client.messages.stream({ model, max_tokens: 2000, messages: [{ role: "user", content: question }], tools: [{ name: "get_weather", description: "The weather in a city now", input_schema: schema }] }).finalMessage();
        return { stop: m.stop_reason, usage: m.usage };
      });
    }
    return Response.json(out);
  }
};
