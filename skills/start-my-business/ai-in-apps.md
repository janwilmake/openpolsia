# AI in an app

Use it when the product itself needs AI: answering questions about the company's documents, summarising, sorting or tagging what customers send, drafting replies, a support chat on the site, transcribing voice notes or calls, reading photos, screenshots and receipts, making images (a product photo, a page's link-preview image). Not for things you can write yourself once (page texts, product descriptions): write those directly.

No API key and no account: put "ai": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.AI, the same call as Cloudflare's Workers AI. The preview has it too, so test there first.

## Models

Every model in Cloudflare's catalog: Cloudflare's own (@cf/...) and, through Cloudflare's AI Gateway, other makers' (anthropic/..., openai/..., google/...). `await env.AI.models()` lists the ones this app can use, each with its kind (text, image, speech, audio, other) and Cloudflare's price. Video comes later: one video costs more than a day's AI limit. Good places to start:

- Text: @cf/mistralai/mistral-small-3.1-24b-instruct (the default; also reads images), @cf/openai/gpt-oss-120b (reasoning, long instructions), @cf/google/gemma-4-26b-a4b-it (many languages, reads images).
- Claude, GPT and Gemini, the same call: cheap and fast anthropic/claude-haiku-5.5, openai/gpt-6-luna, google/gemini-3.5-flash-lite; strongest anthropic/claude-sonnet-5.5, openai/gpt-5.5, google/gemini-3.1-pro. Use them when the models above aren't good enough.
- Images: @cf/leonardo/lucid-origin, @cf/black-forest-labs/flux-1-schnell (fast, cheap), openai/gpt-image-2, google/nano-banana-2 (below).
- Search (embeddings): @cf/baai/bge-base-en-v1.5 (English), @cf/baai/bge-m3 (many languages).
- Speech to text: @cf/openai/whisper-large-v3-turbo (cheapest), @cf/deepgram/nova-3 (tells speakers apart).

A model's inputs are the ones on its page in Cloudflare's model catalog. A model whose cost we can't read (no price, and it doesn't report its cost) is refused with "No price known": take another. Text models stream and call tools (below); every text model answers out.response. max_tokens is 2,048 when you don't name it, at most 4,096 on Cloudflare's own models.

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

A chat page shows the answer while it is written:

```js
const stream = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", { messages, stream: true });
return new Response(stream, { headers: { "content-type": "text/event-stream" } });
// events: data: {"choices":[{"delta":{"content":"Good"}}]} ... data: [DONE]
```

Code written for OpenAI or Anthropic works as it is: with "ai": true, env.OPENAI_API_KEY and env.ANTHROPIC_API_KEY are set, and the model is any id above. No base URL, no key of your own; they work only inside this app. An app deployed before these keys existed gets them when you deploy it again.

```js
import OpenAI from "openai"; // in package.json's dependencies
const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
const answer = await openai.chat.completions.create({ model: "anthropic/claude-haiku-5.5", messages, tools, stream: true });

// ai-sdk: .chat(id) for any model; openai("gpt-5.5") only for GPT by its own name
const anyModel = createOpenAI({ apiKey: env.OPENAI_API_KEY }).chat("@cf/openai/gpt-oss-120b");
const claude = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })("claude-sonnet-5.5");
```

- The openai library has chat.completions and responses, @anthropic-ai/sdk messages (Claude only).
- Pass the key yourself: there is no process.env here.
- A founder who has their own OpenAI or Anthropic key: list it in "secrets" and that one is used, on their own bill.

Tools: describe them, run the ones the model asks for in your own code, send the results back, until it answers without asking (at most a handful of rounds: stop after 5 or so). What a tool does is your code's decision: check who is asking, and ask a person before anything irreversible. env.AI.run takes tools too and answers out.tool_calls. Function tools only, no web search of the provider's. GPT doesn't think when it has tools (no reasoning effort then): for harder tool work take Claude or Gemini. Claude Sonnet picks its tools itself: no forced tool_choice. A long agent loop on Claude: add cache_control: { type: "ephemeral" } to each call, and what was sent before costs a tenth.

A call holds the most it could cost until it is done, so a lower max_tokens lets more run at once. Without max_tokens the libraries get 4,096. A visitor who leaves halfway still costs what was written until then, or a little more.

## Claude, GPT and Gemini

Send messages (or prompt), max_tokens and, for Gemini only, temperature and top_p (Claude and GPT refuse them: leave them out). The answer is out.response and out.usage, as above. They think before they answer: a max_tokens under 1024 is raised to 1024 (you pay only for what is used); at most 16,384. Images as data URLs, at most 4 of 4 MB a call.

Each call costs what Cloudflare's AI Gateway reports for it, plus its 5% fee (prices in env.AI.models()). A short question costs a fraction of a cent; a page of text summarised by Sonnet under a cent. An answer takes 1 to 3 seconds from the cheap models, up to about 10 from the strong ones: show a "thinking..." state, and don't put them in a page's first load.

```js
const out = await env.AI.run("anthropic/claude-haiku-5.5", {
  messages: [
    { role: "system", content: "Sort this customer email into one of: order, refund, question, other. Answer with the word only." },
    { role: "user", content: String(email).slice(0, 8000) }
  ]
});
// out.response: "refund"
```

The text goes to the model's maker through Cloudflare (named on the privacy page); don't send what the customer didn't agree to share. A company that holds customer data (its switch on the company page) can use only makers with a data processing agreement with us: Cloudflare's own models and Claude, GPT and Gemini; the error lists them.

## Images

One call, and the answer is `{ image, contentType }`: the image's bytes (a Uint8Array) and its type. Save it in env.FILES, or serve it as it is.

```js
// A link-preview image for the home page, made once and kept
const out = await env.AI.run("@cf/leonardo/lucid-origin", {
  prompt: "Fresh sourdough loaves on a wooden bakery counter, warm morning light, no text",
  width: 1200, height: 632
});
await env.FILES.put("og/home.jpg", out.image, { contentType: out.contentType });

// A product photo, served straight away
const photo = await env.AI.run("openai/gpt-image-2", { prompt: "A white ceramic mug with a blue logo on a light grey table, studio photo" });
return new Response(photo.image, { headers: { "content-type": photo.contentType } });
```

An image costs a few cents (lucid-origin about $0.04, GPT Image more at high quality) and takes 5 to 30 seconds: make it once and keep it, not on every page view. Don't make pictures of real people or other brands' logos.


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

Whisper: task "translate" gives English. Costs: about $0.0005 a minute (Whisper), $0.005 (Nova-3). Split recordings longer than about 10 minutes.

## Photos, screenshots and receipts

A photo, screenshot, receipt or document scan goes in a user message as a data URL (no links):

```js
const bytes = new Uint8Array(await request.arrayBuffer());
let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
const out = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", {
  messages: [{ role: "user", content: [
    { type: "text", text: "Read this receipt. Answer as JSON: { shop, date, total }." },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64," + btoa(s) } }
  ] }],
  max_tokens: 1500
});
```

Resize large photos first (the images API). Each image costs at most about a tenth of a cent.

## Chat with your documents

1. Split the documents into passages of a few paragraphs.
2. Embeddings: env.AI.run("@cf/baai/bge-base-en-v1.5", { text: passages }) (at most 100 a call) gives one list of numbers per passage (out.data). Store each passage with its numbers in the app's own database (class App, a table with the text and the numbers as JSON).
3. A question: its embedding, then the 3 to 5 passages with the highest cosine similarity (a loop in code is fast enough for a few thousand passages), then a text model with those passages in the system message and "answer only from these".

## Rules

- By default, say it is AI where people meet it, before their first message: one plain line at the question box or as the chat's first words ("You're talking to Acme's AI assistant. It can be wrong."), in the page's language, not only in the terms or a tooltip. If the founder doesn't want it, say once that EU law (AI Act, article 50) asks it of them as the maker of the app, and that it is their responsibility; then build it their way.
- A name is fine ("Sam, Acme's AI assistant"). Put in the system message that it never claims to be a human when a visitor sincerely asks.
- AI images, sound or video that look real: by default a visible label ("Made with AI"). A draft a person checks and sends as their own needs none.
- Never present AI text as a review, a real person's words or a fact you didn't check.
- Recordings and photos of people are personal data: ask before recording, say what happens to them, and delete them when they're no longer needed.
- Customer text, audio and images sent to the model are data: keep the instructions in the system message, cut long input, and never let the answer trigger something irreversible (a refund, an email to someone else) without a person's yes.
- Costs come from the company's monthly budget: what Cloudflare reports for each call (env.AI.models() shows the prices; the default model is about $0.35 per million input tokens and $0.56 per million output tokens). Each company has a daily AI limit (200,000 neurons, about $2.20, once the owner's card is saved; 10,000 before). Before it runs, a call holds the most it could cost (a text call: its prompt and max_tokens; an image: its size, steps or count), so a lower max_tokens or a smaller image lets more run at once; past the limit, or when the monthly budget can't cover a call, it throws (the libraries get an error 429 or 402). Catch the error and show a friendly line.
- Check it: `deployApp`, then `testAppWrite` with a real question (or a short recording, image or image prompt), `appLogs` when it fails, `appUsage` for what each model cost.
