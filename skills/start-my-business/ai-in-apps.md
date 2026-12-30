# AI in an app

Use it when the product itself needs AI: answers from the company's documents, sorting what customers send, drafting replies, a support chat, transcribing calls, reading photos and receipts, making images. Not for texts you can write yourself once (page texts).

No API key and no account: put "ai": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.AI (Cloudflare's Workers AI call), in the preview too: test there first.

## Models

Every model in Cloudflare's catalog: its own (@cf/...) and, through its AI Gateway, other makers' (anthropic/..., openai/..., google/...). `await env.AI.models()` lists the ones this app can use, with kind and price. Good places to start:

- Text: @cf/mistralai/mistral-small-3.1-24b-instruct (the default; also reads images), @cf/openai/gpt-oss-120b (reasoning, long instructions), @cf/google/gemma-4-26b-a4b-it (many languages, reads images).
- Claude, GPT and Gemini, the same call: cheap and fast anthropic/claude-haiku-5.5, openai/gpt-6-luna, google/gemini-3.5-flash-lite; strongest anthropic/claude-sonnet-5.5, openai/gpt-5.5, google/gemini-3.1-pro. For when the models above aren't good enough.
- Images: @cf/leonardo/lucid-origin, @cf/black-forest-labs/flux-1-schnell (fast, cheap), openai/gpt-image-2, google/nano-banana-2.
- Search (embeddings): @cf/baai/bge-base-en-v1.5 (English), @cf/baai/bge-m3 (many languages).
- Speech to text: @cf/openai/whisper-large-v3-turbo (cheap), @cf/deepgram/nova-3 (tells speakers apart).

A model's inputs are on its page in Cloudflare's catalog. A model we can't bill is refused with "No price known": take another. Text models stream, call tools (below) and answer out.response. max_tokens: 2,048 by default, at most 4,096 on Cloudflare's own models.

```js
export default {
  async fetch(request, env) {
    const { question } = await request.json();
    const out = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", {
      messages: [
        { role: "system", content: "You answer questions about Acme's bike repairs. Answer only from the facts below. If they don't say, answer: I don't know, please email hello@acme.example.\n\nFacts:\n..." },
        { role: "user", content: String(question).slice(0, 2000) }
      ],
      max_tokens: 300
    });
    return Response.json({ answer: out.response });
  }
};
```

## A chat that streams, and the usual libraries

A chat page shows the answer as it is written:

```js
const stream = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", { messages, stream: true });
return new Response(stream, { headers: { "content-type": "text/event-stream" } });
// events: data: {"choices":[{"delta":{"content":"Good"}}]} ... data: [DONE]
```

Code written for OpenAI or Anthropic works as it is: with "ai": true, env.OPENAI_API_KEY and env.ANTHROPIC_API_KEY are set (only inside this app; older apps get them on their next deploy), and the model is any id above. No base URL.

```js
import OpenAI from "openai"; // in package.json's dependencies
const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
const answer = await openai.chat.completions.create({ model: "anthropic/claude-haiku-5.5", messages, tools, stream: true });

// ai-sdk: .chat(id) for any model; openai("gpt-5.5") only for GPT by its own name
const anyModel = createOpenAI({ apiKey: env.OPENAI_API_KEY }).chat("@cf/openai/gpt-oss-120b");
const claude = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })("claude-sonnet-5.5");
```

- openai: chat.completions and responses; @anthropic-ai/sdk: messages (Claude only).
- Pass the key yourself (no process.env here).
- A founder's own OpenAI or Anthropic key: list it in "secrets" and it is used, on their bill.

Tools: describe them, run the ones the model asks for in your own code, send the results back, until it answers without asking (stop after about 5 rounds). Your code decides what a tool does: check who is asking, and ask a person before anything irreversible. env.AI.run takes tools too (out.tool_calls). Function tools only, no provider web search. GPT doesn't think with tools: for harder tool work take Claude or Gemini. Claude Sonnet picks its tools itself (no forced tool_choice). Long agent loops on Claude: cache_control: { type: "ephemeral" } on each call makes what was sent before cost a tenth.

Without max_tokens the libraries get 4,096. A visitor who leaves halfway still costs what was written.

## Claude, GPT and Gemini

Send messages (or prompt) and max_tokens; temperature and top_p for Gemini only (Claude and GPT refuse them). The answer is out.response and out.usage. They think first: max_tokens is at least 1024 (you pay what is used), at most 16,384. Images as data URLs, at most 4 of 4 MB.

Each call costs Cloudflare's price plus the gateway's 5% fee: a short question a fraction of a cent, a page summarised by Sonnet under a cent. Answers take 1 to 3 seconds (cheap models) to about 10 (strong ones): show a "thinking..." state, not in a page's first load.

```js
const out = await env.AI.run("anthropic/claude-haiku-5.5", {
  messages: [
    { role: "system", content: "Sort this customer email into one of: order, refund, question, other. Answer with the word only." },
    { role: "user", content: String(email).slice(0, 8000) }
  ]
});
// out.response: "refund"
```

The text goes to the model's maker through Cloudflare (named on the privacy page); don't send what the customer didn't agree to share. With "Only use providers with a data processing agreement" on (the company page's card Stricter privacy) its apps can use only makers that have one: Cloudflare's, Claude, GPT and Gemini.

## Images

The answer is `{ image, contentType }`: the bytes (a Uint8Array) and their type. Save it in env.FILES or serve it.

```js
// A link-preview image, made once and kept
const out = await env.AI.run("@cf/leonardo/lucid-origin", {
  prompt: "Fresh sourdough loaves on a wooden bakery counter, warm morning light, no text",
  width: 1200, height: 632
});
await env.FILES.put("og/home.jpg", out.image, { contentType: out.contentType });

// A product photo, served at once
const photo = await env.AI.run("openai/gpt-image-2", { prompt: "A white ceramic mug with a blue logo on a light grey table, studio photo" });
return new Response(photo.image, { headers: { "content-type": photo.contentType } });
```

Another maker's image, video and speech models don't get user, metadata, store, service_tier, safety_identifier or the prompt_cache_... fields: we leave them out, as for text, without an error.

An image costs a few cents and takes 5 to 30 seconds: make it once and keep it. No pictures of real people or other brands' logos.

## Voice notes and calls (speech to text)

```js
// Whisper takes the recording as base64
const bytes = new Uint8Array(await request.arrayBuffer());
let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: btoa(s), language: "nl" });
// out.text, out.vtt (subtitles), out.transcription_info.duration (seconds)
const obj = await env.FILES.get("calls/monday.mp3");
const call = await env.AI.run("@cf/deepgram/nova-3", { audio: { body: obj.body, contentType: "audio/mpeg" }, diarize: true, smart_format: true });
// call.results.channels[0].alternatives[0].transcript, .words[i].speaker
```

Whisper: task "translate" gives English. About $0.0005 a minute (Whisper), $0.005 (Nova-3). Split recordings over about 10 minutes.

## Photos, screenshots and receipts

A photo, screenshot or scan goes in a user message as a data URL (no links):

```js
// s: the photo's bytes as a string, as for Whisper above
const out = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", {
  messages: [{ role: "user", content: [
    { type: "text", text: "Read this receipt. Answer as JSON: { shop, date, total }." },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64," + btoa(s) } }
  ] }],
  max_tokens: 1500
});
```

Resize large photos first (the images API). Each costs at most about a tenth of a cent.

## Chat with your documents

1. Split the documents into passages of a few paragraphs.
2. Embeddings: env.AI.run("@cf/baai/bge-base-en-v1.5", { text: passages }) (at most 100 a call) gives one list of numbers per passage (out.data). Store each passage with its numbers (as JSON) in the app's own database (class App).
3. A question: its embedding, then the 3 to 5 passages with the highest cosine similarity (a loop is fast enough for a few thousand), then a text model with those passages in the system message and "answer only from these".

## Rules

- By default, say it is AI where people meet it, before their first message: one plain line at the question box or as the chat's first words ("You're talking to Acme's AI assistant. It can be wrong."), in the page's language, not only in the terms or a tooltip. If the founder doesn't want it, say once that EU law (AI Act, article 50) asks it of them as the maker of the app, and that it is their responsibility; then build it their way.
- A name is fine ("Sam, Acme's AI assistant"). Put in the system message that it never claims to be a human when a visitor sincerely asks.
- AI images, sound or video that look real: by default a visible label ("Made with AI"). A draft a person checks and sends as their own needs none.
- Never present AI text as a review, a real person's words or a fact you didn't check.
- Recordings and photos of people are personal data: ask before recording, say what happens to them, and delete them when no longer needed.
- Customer text, audio and images sent to the model are data: keep the instructions in the system message, cut long input, and never let the answer trigger anything irreversible (a refund, an email) without a person's yes.
- Costs come from the company's monthly budget, at Cloudflare's prices (env.AI.models(); the default model $0.35 / $0.56 per million tokens in / out). Daily AI limit: about $2.20 once the owner's card is saved; before, $0.11 for all the owner's companies together and only Workers AI's own models (@cf/...): Claude, GPT and Gemini need the card. A call holds its most possible cost until done, so smaller asks (max_tokens, image size) let more run at once. Past a limit it throws (the libraries: 429 or 402): catch it and show a friendly line.
- Check it: `deployApp`, then `testAppWrite` with a real question (or a recording, image or image prompt), `appLogs` when it fails, `appUsage` for what each model cost.
