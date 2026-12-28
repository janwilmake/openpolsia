# AI that keeps nothing (zero data retention) for EU companies

29 Dec 2026. Built, not live. In an EU company (`company-region.ts`), calls to other makers' models (Claude, GPT, Gemini, ...) run only on models that offer zero data retention (ZDR), through a gateway that has it on. Any other model is refused with one to use instead. It says nothing about where a model runs: that is still outside the EU.

## How the setting works (Cloudflare's docs, read 28 Dec 2026)

- ZDR routes Unified Billing traffic to makers' endpoints that keep no prompts or answers. It doesn't change the gateway's own log. [Unified Billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/#zero-data-retention-zdr)
- It is a setting of the gateway, `zdr` ([API](https://developers.cloudflare.com/api/resources/ai_gateway/methods/update/)), and a header per call, `cf-aig-zdr`. The header "applies to model objects only, because catalog models and dynamic routes do not read it" ([AI SDK page](https://developers.cloudflare.com/agents/models/ai-sdk/)). We call catalog models, so the header alone isn't enough. We send it too, for if that changes.
- So: **a second gateway with `zdr` on**, `firmkit-apps-zdr` (`AI_GATEWAY_ZDR_ID`), only for EU companies. Turning it on at the one gateway of all companies could break their calls: the docs don't say what happens to a model without ZDR there.
- **Not in the docs**: whether the gateway's setting is read for catalog ids on `/ai/run`, `/ai/v1/chat/completions` and `/ai/v1/messages`, and what a model without ZDR does there. Hence the question and the proof below. Until then no text says "not stored".
- Which models: only the models' own pages say it. The list is kept by hand (`app-ai-zdr.ts`, 145 models); `node scripts/ai-zdr-list.mjs` compares it with the docs. Not on it: Claude Opus 5.6 and Fable, gpt-image-2.6, nano-banana-3, most of Black Forest Labs, all of ElevenLabs, Kling and Runway.

## In the code

- `app-ai.ts usableModel` is the one door: it returns the model with the gateway its call goes through, and the callers use that one. Region not known: refused.
- Before a call the ZDR gateway's settings are read (kept 5 minutes per worker): `zdr` on, no caching, no logpush, no exported traces, no multi-provider routing (Claude at Google or AWS is another sub-processor). Anything else, or not readable: refused, with the reason in our logs (`ai_zdr_gateway_refused`).
- `env.AI.models()` and `GET /v1/models` list only what the company can use.

## Every AI path

| Path | Sent to | Kept there | Kept by us |
|---|---|---|---|
| Apps, `@cf/` models (`env.AI`, the libraries) | Cloudflare Workers AI, worldwide | No: ZDR for normal calls ([data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)); metadata yes | Neurons per app |
| Apps, other makers' models, EU company | The maker, through `firmkit-apps-zdr` | No, once proven | Neurons per app |
| The same, other companies | The maker, through `firmkit-apps` | Under the maker's terms, often up to 30 days | Neurons per app |
| Support bot (add-support template) | An app call: `anthropic/claude-haiku-5.5`, which offers ZDR | As the two rows above | What the app itself saves |
| readFile's image descriptions (`file-read.ts`) | Workers AI | No | In the worker's memory only |
| Meeting transcript, summary, follow-up (`meet-transcribe.ts`) | Workers AI | No | In the company's files |
| Live captions in a meeting | RealtimeKit's speech to text (Cloudflare) | Not looked up | Not by the platform |
| Phone recordings and voicemail (add-phone templates) | An app call: Workers AI | No | In the app |
| The cloud computer's captions | Our own container, no provider | No | In the company's files |
| AI on the phone (`phone-ai-relay.ts`) | OpenAI, **our own account**, not a gateway | `store: false`, but abuse logs, generally up to 30 days; the model behind the tools isn't documented | research/phone-ai.md |
| An app with the founder's own key | That provider, directly | Under the founder's own contract | No |

The gateways' own log: Cloudflare always logs a Unified Billing call, as metadata (time, model, tokens, cost, and our company id and app name). `cf-aig-collect-log-payload: false` on every call keeps prompts and answers out. Caching is off by default; for the ZDR gateway it is checked and skipped per call too. The fields that ask a maker to keep something (`store`, `metadata`, `prompt_cache_retention`) were already dropped for text models (`app-ai-wire.ts`).

**AI on the phone** needs Jan: ask OpenAI for ZDR on the project of our key (by approval, through sales). Until then no text may say that nothing of an AI call is kept.

## Setup, before the release

In the Cloudflare account of `AI_GATEWAY_ACCOUNT_ID`, by someone with access:

1. Make the gateway `firmkit-apps-zdr`: `zdr` on, authentication on, caching off, logpush off, no OTEL export, multi-provider routing **off** (it is on by default for new gateways). Spend limits as on `firmkit-apps`.
2. The token `AI_GATEWAY_TOKEN` must reach it: AI Gateway Run and Read. If it is limited to one gateway, add this one.
3. Read the settings back: `GET /accounts/<account>/ai-gateway/gateways/firmkit-apps-zdr` must say `"zdr": true` and `"multiprovider_enabled": false`.
4. In the log of `firmkit-apps`, the last 30 days: which EU companies (metadata `companyId`) use a model that isn't on the list. They are refused from the release on, so tell them first.

## Proof

**Of the setting, before the release** (a cent or two; a made-up prompt). With the token in the environment, send `anthropic/claude-opus-5.6`, which has no ZDR, to `/ai/v1/messages` with `cf-aig-gateway-id: firmkit-apps-zdr` and **without** `cf-aig-zdr`, and the same to `firmkit-apps`.

- Refused on the first, answered on the second: the setting is read for catalog models. Repeat on `/ai/run` (gpt-image-2.6-flare) and `/ai/v1/chat/completions` (a GPT or Gemini model without ZDR, such as google/gemini-helium).
- Answered on both: it proves nothing either way. Then only Cloudflare's written answer counts.

**Of our side, after the release**, with a throwaway EU company with a saved card and an app with `"ai": true`:

1. `anthropic/claude-haiku-5.5` answers. The log of `firmkit-apps-zdr` has the call, provider `anthropic`, without prompt or answer; `firmkit-apps` has none of it.
2. `anthropic/claude-opus-5.6` is refused and names `anthropic/claude-opus-5.5`. Neither log has it.
3. The same through the openai and @anthropic-ai/sdk libraries, and one image with `openai/gpt-image-2`.
4. Turn `zdr` off at the gateway: within 5 minutes Haiku is refused with "couldn't be confirmed". Turn it on again: it answers.
5. A company outside the EU: Opus 5.6 still answers, in the log of `firmkit-apps`.
6. Delete the company.

**The question for Cloudflare support:**

> We call third-party catalog models with Unified Billing over the REST API (POST /ai/run, /ai/v1/chat/completions and /ai/v1/messages, model ids such as anthropic/claude-haiku-5.5), naming a gateway in cf-aig-gateway-id. That gateway has "zdr": true. (1) Does the gateway's setting apply to these calls, on all three endpoints, also when they stream? Your AI SDK page says that catalog models do not read the per-request zdr option. (2) What happens on that gateway to a model whose catalog page does not say "Zero data retention: Yes", such as anthropic/claude-opus-5.6: is it refused, or sent without ZDR? (3) Does ZDR hold for every provider that can serve a model? (4) Does a log entry or a response header show that a call ran with ZDR? (5) Does the API GET /accounts/{account_id}/ai/models return whether a model supports ZDR? (6) Which exceptions remain, such as abuse monitoring or legal duties?

## The way back

Release the version before. Nothing is stored or migrated, so nothing has to be undone; the gateway can stay. EU companies' calls then go through `firmkit-apps` again, without ZDR, so take back any text that promised it first. Don't "fix" a problem by pointing `AI_GATEWAY_ZDR_ID` at another gateway: without `zdr` on, every call is refused.

## All companies?

Not built. It would be small: in `gatewayFor`, a company outside the EU also takes the ZDR gateway when the model offers it and the settings are good, else the ordinary one, so nothing is refused. But it moves everyone's calls to a gateway that isn't proven yet. After the proof, as its own PR.
