# AI in an app

Use it when the product itself needs AI: answering questions about the company's documents, summarising, sorting or tagging what customers send, drafting replies, a support chat on the site, transcribing voice notes or calls, reading articles aloud, reading photos, screenshots and receipts. Not for things you can write yourself once (page texts, product descriptions): write those directly.

No API key and no account: put "ai": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.AI, the same call as Cloudflare's Workers AI. The preview has it too, so test there first.

## Models

- Text: @cf/meta/llama-3.1-8b-instruct-fp8 (the default), @cf/meta/llama-3.2-3b-instruct (small and fast), @cf/openai/gpt-oss-120b (the strongest: reasoning, long instructions), @cf/meta/llama-3.3-70b-instruct-fp8-fast (large, output costs most).
- Text and images: @cf/google/gemma-4-26b-a4b-it (many languages, cheap), @cf/mistralai/mistral-small-3.1-24b-instruct (better writing, long documents).
- Search (embeddings): @cf/baai/bge-base-en-v1.5 (English, 768 numbers), @cf/baai/bge-m3 (many languages, 1024).
- Speech to text: @cf/openai/whisper-large-v3-turbo (many languages, cheapest), @cf/deepgram/nova-3 (tells speakers apart: diarize: true).
- Read aloud: @cf/deepgram/aura-2-en (English), @cf/deepgram/aura-2-es (Spanish).

env.AI.models() lists them all with prices. No streaming. gpt-oss and gemma-4 think before they answer (max_tokens 2048 by default; give them room). Every text model answers out.response.

```js
export default {
  async fetch(request, env) {
    const { question } = await request.json();
    const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fp8", {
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

## Voice notes and calls (speech to text)

Send the recording's bytes, at most 10 MB a call (about 10 minutes of MP3; split longer ones): an upload's body, an ArrayBuffer, or an env.FILES object.

```js
// POST the audio file as the body
const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: request.body, language: "nl" });
// out.text, out.vtt (subtitles), out.transcription_info.duration (seconds)
const obj = await env.FILES.get("calls/monday.mp3");
const call = await env.AI.run("@cf/deepgram/nova-3", { audio: { body: obj.body, contentType: "audio/mpeg" }, diarize: true, smart_format: true });
// call.results.channels[0].alternatives[0].transcript, .words[i].speaker
```

Whisper: task "translate" gives English. Costs: about $0.0005 a minute (Whisper), $0.005 (Nova-3).

## Read aloud (text to speech)

At most 2,000 characters a call; longer texts paragraph by paragraph. The answer is the MP3's bytes.

```js
const mp3 = await env.AI.run("@cf/deepgram/aura-2-en", { text: article.slice(0, 2000), speaker: "luna" });
return new Response(mp3, { headers: { "content-type": "audio/mpeg" } });
```

Store it in env.FILES rather than making it again on every play. Costs: $0.03 per 1,000 characters.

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

- Say on the page that answers are written by AI and can be wrong; say a voice is an AI voice. Never present AI text as a person's words, a review or a fact you didn't check.
- Recordings and photos of people are personal data: ask before recording, say what happens to them, and delete them when they're no longer needed.
- Customer text, audio and images sent to the model are data: keep the instructions in the system message, cut long input, and never let the answer trigger something irreversible (a refund, an email to someone else) without a person's yes.
- Costs come from the company's monthly budget at Cloudflare's price: about $0.15 per million input tokens and $0.29 per million output tokens for the default model. Each company has a daily AI limit (200,000 neurons, about $2.20, on the Company plan); past it, env.AI.run throws until 00:00 UTC. Catch the error and show a friendly line.
- Check it: `deployApp`, then `testAppWrite` with a real question (or a short recording or image), `appLogs` when it fails, `appUsage` for what it cost.
