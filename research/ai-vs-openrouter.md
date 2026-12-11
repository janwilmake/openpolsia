# Firmkit AI next to OpenRouter

11 Dec 2026. Read from both sides' docs, and tried where our accounts allowed it. Catalog counts are approximate and change weekly.

**In short.** For an app that needs a good model, with streaming and tools and no key to manage, we are there once the streaming PR is live. OpenRouter wins on choice (700+ models against our 11 text models), free models, price routing and EU processing. Cloudflare can close most of the model gap. It can't close the EU one.

## What each has

| | Firmkit AI | Cloudflare offers, we don't pass on | OpenRouter |
|---|---|---|---|
| Models | 11 text (6 Claude, GPT, Gemini), 4 embeddings, 2 speech to text | [about 330](https://developers.cloudflare.com/ai/models/): some 76 text, 50 image, 40 video, 24 speech, plus 77 on Workers AI | [700+](https://openrouter.ai/pricing) from 100+ providers |
| Key and bill | none; the app's budget | - | an account, a key and credits per founder |
| Our cost on top | 5% on Claude, GPT, Gemini; 0 on Workers AI. Then cost + 10% above the free allowance | the same 5% | 5.5% on credits |
| Streaming, tools, images in | yes (the streaming PR) | - | yes |
| openai, Anthropic and ai-sdk libraries | yes, without a base URL | - | yes, with a base URL |
| Structured output | passed on, not promised per model | per model | yes, and it can pick only providers that support it |
| Reasoning settings | effort passed on | per provider | one setting for all |
| Prompt caching | Claude's passed on; cached tokens at their price on streams, tools and the libraries | - | yes |
| Fallback to another model | no | [dynamic routes](https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/) and model aliases | yes |
| Cheapest or fastest provider | no | cheapest only, where a model has several providers | [price, speed or latency](https://openrouter.ai/docs/guides/routing/provider-selection) |
| A model chosen for you | no | no | yes (Auto Router) |
| Web search | no | yes | yes, as a tool on any model |
| Image and video | no | yes | yes |
| Free models | no; the $2 a month allowance | no | 25+, 50 calls a day (1,000 after $10 of credits) |
| Limits | per company: a day's limit and the wallet cap, held before each call | budgets per label on the gateway | per key, reset daily, weekly or monthly |
| Own provider key | yes, as a secret, outside our limits | through the gateway | through OpenRouter |

## Where prompts go

Dutch founders ask this first.

| | Where it runs | Kept? | Used for training? |
|---|---|---|---|
| Workers AI models | **not stated**; no way to pin to the EU | [no, for normal calls](https://developers.cloudflare.com/workers-ai/platform/data-usage/) | no |
| Claude, GPT, Gemini through Cloudflare | the maker's servers; treat as the US | see below | not checked per maker |
| OpenRouter, normal | any provider it picks | by provider, unless [zero retention](https://openrouter.ai/docs/guides/features/zdr) is on | allowed unless you [refuse it](https://openrouter.ai/docs/guides/privacy/data-collection) |
| OpenRouter EU | in the EU, 66 models from 5 providers, no web search or image making | as above | as above |

- **No EU processing on Cloudflare.** [Regional Services](https://developers.cloudflare.com/data-localization/compatibility/) covers neither Workers AI nor AI Gateway.
- **Zero retention**: Cloudflare marks all six of our Claude, GPT and Gemini models as able to do it under Unified Billing. A gateway has a `zdr` setting; it was **off** on the two gateways we could read. We couldn't read the one apps use, and the docs don't say how to turn it on. Ask Cloudflare.
- We tell the gateway not to keep prompts or answers, and our own logs have neither.
- OpenRouter's EU address is for its Business and Enterprise accounts only, so a small founder doesn't get it there either.

What we may say now: "Your prompts aren't used to train Workers AI models, and we don't store them." Not: "processed in the EU".

## What Cloudflare alone can't close

1. **EU processing.** Needs a direct contract with an EU provider (Mistral, or Claude or Gemini in an EU region of AWS or Google).
2. **The long tail of models**, and several providers per open model with the cheapest or fastest picked.
3. **Free models.** Only our allowance.
4. **A model picked automatically.** We could build it; a clear default does more.
5. **Prices and uptime per provider**, live.

None of these needs OpenRouter inside Firmkit: a founder who wants it adds their key as a secret and it works today.

## Next steps, best value for founders first

S is a day or less, M a few days, L a week or more.

| # | Step | Why | Size |
|---|---|---|---|
| 1 | Zero retention on the apps' gateway, confirmed in writing; then say so on /privacy | the first question of Dutch clients | S |
| 2 | More models: the newest strong one per maker, plus Grok, DeepSeek, Qwen and Kimi where Cloudflare has them. A price table test against the catalog, and a weekly check that each listed model still answers | our default model was switched off on 20 November and we only saw it on 10 December | M |
| 3 | Images: one or two models through `env.AI.run`, kept in `env.FILES`, marked as AI-made | products, posts, ads; most asked after text | M |
| 4 | Fallback: the app names a second model, used when the first is down or busy | fewer broken chats; we do it ourselves, so metering stays right | S |
| 5 | Structured output that is promised: tested per model, listed in `env.AI.models()` | forms, extraction, agents | S |
| 6 | Web search as a tool, priced per search | answers about today | M |
| 7 | Embeddings at `/v1/embeddings` | libraries for document search work unchanged | S |
| 8 | The cost in dollars in each answer's usage | apps that bill their own users | S |
| 9 | One reasoning setting for all models | effort is passed on already; names differ per maker | S |
| 10 | An EU model by direct contract, as part of [EU companies](eu-storage.md) | the only real answer to "in the EU?" | L |
| 11 | Video | costly per call, few need it | M |

Not now: an automatic model choice, limits per key inside an app (the app can count its own users), price routing between providers.
