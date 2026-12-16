# AI in an app

Use it when the product itself needs AI: answering questions about the company's documents, summarising, sorting or tagging what customers send, drafting replies, a support chat on the site, transcribing voice notes or calls, reading photos, screenshots and receipts. Not for things you can write yourself once (page texts, product descriptions): write those directly.

No API key and no account: put "ai": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.AI, the same call as Cloudflare's Workers AI. The preview has it too, so test there first.

## Models

- Text: @cf/mistralai/mistral-small-3.1-24b-instruct (the default; also reads images), @cf/meta/llama-3.2-3b-instruct (small and fast), @cf/openai/gpt-oss-120b (the strongest: reasoning, long instructions), @cf/meta/llama-3.3-70b-instruct-fp8-fast (large, output costs most).
- Text and images: @cf/google/gemma-4-26b-a4b-it (many languages, cheap), @cf/mistralai/mistral-small-3.1-24b-instruct (long documents).
- Search (embeddings): @cf/baai/bge-base-en-v1.5 (English, 768 numbers), @cf/baai/bge-m3 (many languages, 1024).
- Speech to text: @cf/openai/whisper-large-v3-turbo (many languages, cheapest), @cf/deepgram/nova-3 (tells speakers apart: diarize: true).
- Claude, GPT and Gemini (text and images), the same call: cheap and fast: anthropic/claude-haiku-5.5, openai/gpt-6-luna, google/gemini-3.5-flash-lite (classify, extract, short answers); strongest: anthropic/claude-sonnet-5.5 (writing, careful answers), openai/gpt-5.5, google/gemini-3.1-pro (long documents). Use them when the models above aren't good enough (below).

env.AI.models() lists them all with prices. Text models stream and call tools (below). gpt-oss and gemma-4 think before they answer (max_tokens 2048 by default; give them room). Every text model answers out.response.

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

Send messages (or prompt), max_tokens and, for Gemini only, temperature and top_p (Claude and GPT refuse them: leave them out). The answer is out.response and out.usage, as above. They think before they answer: a max_tokens under 1024 is raised to 1024 (you pay only for what is used); at most 16,384. Images as below, as data URLs.

| Model | $ per million tokens, in / out |
| --- | --- |
| anthropic/claude-haiku-5.5 | 0.105 / 0.525 |
| openai/gpt-6-luna | 0.105 / 0.525 |
| google/gemini-3.5-flash-lite | 0.315 / 2.625 |
| anthropic/claude-sonnet-5.5 | 2.10 / 10.50 |
| google/gemini-3.1-pro | 2.10 / 12.60 |
| openai/gpt-5.5 | 5.25 / 31.50 |

The provider's own price plus 5%. A short question costs a fraction of a cent; a page of text summarised by Sonnet under a cent. An answer takes 1 to 3 seconds from the cheap models, up to about 10 from the strong ones (Gemini Pro is slowest): show a "thinking..." state, and don't put them in a page's first load. They share the company's daily AI limit.

```js
const out = await env.AI.run("anthropic/claude-haiku-5.5", {
  messages: [
    { role: "system", content: "Sort this customer email into one of: order, refund, question, other. Answer with the word only." },
    { role: "user", content: String(email).slice(0, 8000) }
  ]
});
// out.response: "refund"
```

The text goes to Anthropic, OpenAI or Google through Cloudflare (named on the privacy page); don't send what the customer didn't agree to share.

## Voice notes and calls (speech to text)

Send the recording's bytes, at most 5 MB a call (about 5 minutes of MP3, much more of a voice note; split longer ones): an upload's body, an ArrayBuffer, or an env.FILES object. Two recordings at a time per company.

```js
// POST the audio file as the body
const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: request.body, language: "nl" });
// out.text, out.vtt (subtitles), out.transcription_info.duration (seconds)
const obj = await env.FILES.get("calls/monday.mp3");
const call = await env.AI.run("@cf/deepgram/nova-3", { audio: { body: obj.body, contentType: "audio/mpeg" }, diarize: true, smart_format: true });
// call.results.channels[0].alternatives[0].transcript, .words[i].speaker
```

Whisper: task "translate" gives English. Costs: about $0.0005 a minute (Whisper), $0.005 (Nova-3).

## Photos, screenshots and receipts

A photo, screenshot, receipt or document scan goes in a user message as a data URL (no links), at most 4 images of 4 MB a call:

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
- Costs come from the company's monthly budget at Cloudflare's price: about $0.35 per million input tokens and $0.56 per million output tokens for the default model. Each company has a daily AI limit (200,000 neurons, about $2.20; 10,000 without a saved card); past it, or when the monthly budget can't cover a call, it throws (the libraries get an error 429 or 402). Catch the error and show a friendly line.
- Check it: `deployApp`, then `testAppWrite` with a real question (or a short recording or image), `appLogs` when it fails, `appUsage` for what it cost.
