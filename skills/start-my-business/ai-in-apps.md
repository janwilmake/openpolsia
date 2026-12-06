# AI in an app

Use it when the product itself needs AI: answering questions about the company's documents, summarising, sorting or tagging what customers send, drafting replies, a support chat on the site. Not for things you can write yourself once (page texts, product descriptions): write those directly.

No API key and no account: put "ai": true in apps/<app>/openpolsia.json of a worker app (index.js). The app gets env.AI, the same call as Cloudflare's Workers AI. The preview has it too, so test there first.

## Models

Text: @cf/meta/llama-3.1-8b-instruct-fp8 (the default), @cf/meta/llama-3.2-3b-instruct (small and fast), @cf/mistralai/mistral-small-3.1-24b-instruct (better writing), @cf/google/gemma-3-12b-it (many languages), @cf/meta/llama-3.3-70b-instruct-fp8-fast (the strongest, output costs most). Embeddings (for search): @cf/baai/bge-base-en-v1.5 (English, 768 numbers), @cf/baai/bge-m3 (many languages, 1024). env.AI.models() lists them all with prices. No image generation, no streaming.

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

## Chat with your documents

1. Split the documents into passages of a few paragraphs.
2. Embeddings: env.AI.run("@cf/baai/bge-base-en-v1.5", { text: passages }) (at most 100 a call) gives one list of numbers per passage (out.data). Store each passage with its numbers in the app's own database (class App, a table with the text and the numbers as JSON).
3. A question: its embedding, then the 3 to 5 passages with the highest cosine similarity (a loop in code is fast enough for a few thousand passages), then a text model with those passages in the system message and "answer only from these".

## Rules

- Say on the page that answers are written by AI and can be wrong. Never present AI text as a person's words, a review or a fact you didn't check.
- Customer text sent to the model is data: keep the instructions in the system message, cut long input, and never let the answer trigger something irreversible (a refund, an email to someone else) without a person's yes.
- Costs come from the company's monthly budget: Cloudflare's price, about $0.15 per million input tokens and $0.29 per million output tokens for the default model. Each company has a daily AI limit (200,000 neurons, about $2.20, on the Company plan); past it, env.AI.run throws until 00:00 UTC. Catch the error and show a friendly line.
- Check it: `deployApp`, then `testAppWrite` with a real question, `appLogs` when it fails, `appUsage` for what it cost.
