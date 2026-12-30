# Asking for zero data retention (ZDR) for EU companies' AI

29 Dec 2026. Built, not live, and off until a secret is set. In an EU company (`company-region.ts`), calls to other makers' models (Claude, GPT, Gemini, ...) that offer zero data retention (ZDR) go through a gateway that asks for it. That a maker then really keeps nothing isn't proven here: only Cloudflare's written answer can say that. Models that don't offer it keep working, through the ordinary gateway. It says nothing about where a model runs: that is still outside the EU.

The strict version is the owner's choice (Jan, 28 Dec 2026): "Block AI and phone services outside the EU" (`outside-eu.ts`) stops every model, with or without ZDR, because none of them runs only in the EU. The company's object asks that one function (`outsideEuRefusalStrict`, "ai", in `CompanyApps.aiHold`) before each call is sent, so nothing here asks it again. That switch is live since 30 Dec 2026 (#1065, #1071).

## How the setting works (Cloudflare's docs, read 28 Dec 2026)

- ZDR routes Unified Billing traffic to makers' endpoints that keep no prompts or answers. It doesn't change the gateway's own log. [Unified Billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/#zero-data-retention-zdr)
- It is a setting of the gateway, `zdr` ([API](https://developers.cloudflare.com/api/resources/ai_gateway/methods/update/)), and a header per call, `cf-aig-zdr`. The header "applies to model objects only, because catalog models and dynamic routes do not read it" ([AI SDK page](https://developers.cloudflare.com/agents/models/ai-sdk/)). We call catalog models, so the header alone isn't enough. We send it too, for if that changes.
- So: **a second gateway with `zdr` on**, `firmkit-apps-zdr` (`AI_GATEWAY_ZDR_ID`), only for EU companies' calls to models that offer it. Turning it on at the one gateway of all companies could break their calls: the docs don't say what happens to a model without ZDR there.
- **Not in the docs**: whether the gateway's setting is read for catalog ids on `/ai/run`, `/ai/v1/chat/completions` and `/ai/v1/messages`, and what a model without ZDR does there. Hence the question and the proof below. Until Cloudflare answers, no text says "not stored".
- Which models: only the models' own pages say it. The list is kept by hand (`app-ai-zdr.ts`, 144 models on 30 Dec 2026); `node scripts/ai-zdr-list.mjs` compares both lists with the docs. Not on it: Claude Opus 5.6 and Fable, gpt-image-2.6, nano-banana-3, most of Black Forest Labs, all of ElevenLabs, Kling and Runway.

## In the code

- `app-ai.ts gatewayFor` chooses the gateway, for the one check every call passes (`usableModel`). The callers use the gateway it gives.
- The list, the reading of the settings and the refusals (`app-ai-zdr.ts`) are in the Worker's second part (`late.ts`; `entry.ts` sets `aiLate`), so an app's door and the start don't carry them. Asked only with the secret set, for an EU company's call to another maker's model. If that part doesn't load on a server, such a call fails, also of a model without ZDR, and nothing is sent. Reading the model catalog from Cloudflare moved there too (`app-ai-catalog-read.ts`), which made the room.
- Before a call the ZDR gateway's settings are read. Each must be there and say the right thing (`keptBy`); one that is missing counts as wrong: `zdr` true, `authentication` true, `cache_ttl` 0 or null, `logpush` false, `log_classification` false (Cloudflare reads logged prompts), `otel` null or empty, `multiprovider_enabled` false (Claude at Google or AWS is another sub-processor).
- Calls that come during a read share it. A refusal counts for 30 seconds, so failing calls don't use up the token that the cost reads need too.
- **A daily email** to the admins (`app-ai-zdr-alert.ts`, only while the secret is set) when the gateway isn't right (read three times first, so a hiccup mails nobody). Once a week when the catalog has a model that is in neither list. Models without ZDR are listed there (128).
- **Which it was** is in the gateway's own log, per call: metadata `zdr: "asked"` or `"no"`, next to the company and the app. "Asked", not "applied": what Cloudflare does with it is the open question.

**A model that offers ZDR never falls back to the ordinary gateway while the secret is set.** A call that quietly went without would make our texts untrue, and nobody would see it.

| The ZDR gateway | An EU company's call to a model that offers ZDR |
|---|---|
| Good | Goes through it. Its settings are kept 5 minutes per worker |
| Set wrong, a setting not said, or not there | Refused (503): "We couldn't confirm that setting just now, so nothing was sent". For 30 seconds, then its settings are read again |
| The secret is blank | Refused, and the daily email says it. Blank isn't "off": somebody meant to set it |
| Its settings can't be read, but were good in this worker less than an hour ago | Goes through it: a hiccup of Cloudflare's API stops nothing, and only we change these settings |
| Its settings can't be read, and weren't read in the last hour | Refused (503), for 30 seconds, then read again |
| The secret isn't set | Not in use: through the ordinary gateway, log `"no"` |

Even then the rest goes on: Cloudflare's own models, models without ZDR, and all companies outside the EU. The reason is in our logs: `ai_zdr_refused`, or `ai_zdr_settings_unread`.

## Every AI path

| Path | Sent to | Kept there | Kept by us |
|---|---|---|---|
| Apps, `@cf/` models (`env.AI`, the libraries) | Cloudflare Workers AI, worldwide | No: ZDR for normal calls ([data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)); metadata yes | Neurons per app |
| Apps, other makers' models that offer ZDR, EU company | The maker, through `firmkit-apps-zdr` | Not proven: we ask for zero data retention | Neurons per app |
| Other makers' models without ZDR, and all of them in other companies | The maker, through `firmkit-apps` | Under the maker's terms, often up to 30 days | Neurons per app |
| Support bot (add-support template) | An app call: `anthropic/claude-haiku-5.5`, which offers ZDR | As the two rows above | What the app itself saves |
| readFile's image descriptions (`file-read.ts`) | Workers AI | No | In the worker's memory only |
| Meeting transcript, summary, follow-up (`meet-transcribe.ts`) | Workers AI | No | In the company's files |
| Live captions in a meeting | RealtimeKit's speech to text (Cloudflare) | Not looked up | Not by the platform |
| Phone recordings and voicemail (add-phone templates) | An app call: Workers AI | No | In the app |
| The cloud computer's captions | Our own container, no provider | No | In the company's files |
| AI on the phone (`phone-ai-relay.ts`) | OpenAI, **our own account**, not a gateway | `store: false`, but abuse logs, generally up to 30 days; the model behind the tools isn't documented | research/phone-ai.md |
| An app with the founder's own key | That provider, directly | Under the founder's own contract | No |

The gateways' own log: Cloudflare always logs a Unified Billing call, as metadata (time, model, tokens, cost, our company id and app name, and `zdr`). `cf-aig-collect-log-payload: false` on every call keeps prompts and answers out. Caching is off by default; for the ZDR gateway it is checked and skipped per call too. The fields that ask a maker to keep something (`store`, `metadata`, `prompt_cache_retention`) are dropped, for text and since this change also for images and the rest (`CHAT_DROPPED`, in every company).

**AI on the phone** needs Jan: ask OpenAI for ZDR on the project of our key (by approval, through sales). Until then no text may say that nothing of an AI call is kept.

## Setup

The release itself turns no zero data retention on: the secret isn't set. Two things do change at release, in every company: image, video and speech calls to other makers no longer pass on `user`, `metadata`, `store`, `service_tier`, `safety_identifier` and `prompt_cache_...` (`CHAT_DROPPED`, as text calls already did), and each call's entry in the gateway's log says `zdr: "no"`. So a gateway that is missing or wrong is found before any company depends on it.

In the Cloudflare account of `AI_GATEWAY_ACCOUNT_ID`, by someone with access:

1. Make the gateway `firmkit-apps-zdr`: `zdr` on, authentication on, caching off, logpush off, log classification off, no OTEL export, multi-provider routing **off** (it is on by default for new gateways). Spend limits: see below, not a copy.
2. The token `AI_GATEWAY_TOKEN` must reach it: AI Gateway Run and Read. If it is limited to one gateway, add this one.
3. On that day: run `node scripts/ai-zdr-list.mjs` (nothing scheduled notices a listed model that lost the mark), and compare the live catalog's ids with both lists (`unclassified()` in `app-ai-zdr-alert.ts`): an id spelled differently there goes through the ordinary gateway, without a refusal. Read the settings back: `GET /accounts/<account>/ai-gateway/gateways/firmkit-apps-zdr` must name every setting above with its value. If Cloudflare leaves one out, the code refuses: save it once by hand, and if it stays out, tell us before the secret is set. The proof script checks the same.
4. The proof of the setting (below).
5. Split the spend limits (below).
6. Turn it on: `npx wrangler secret put AI_GATEWAY_ZDR_ID --env prod`, value `firmkit-apps-zdr`. Then at once the proof of our side.

**Spend limits are per gateway.** Copying those of `firmkit-apps` doubles the most we can lose in a day. Proposal, with T the total there today:

- `firmkit-apps-zdr` gets 25% of T, and `firmkit-apps` goes down to 75% of T in the same minute, just before the secret is set. Together still T.
- After a week, set the shares by what each gateway really spent. The 25% is a guess: we haven't measured what EU companies spend.
- A limit per company (split by `companyId`), if there is one: an EU company uses both gateways, so give each half.
- At its limit a gateway answers 429, and the app hears "The model is busy". Our own daily limit and the wallet's budget hold over both gateways together, as before.
- Cloudflare calls these limits deprecated in favour of [policies](https://developers.cloudflare.com/ai-gateway/features/policies/). Existing rules keep working. With policies: as soon as a gateway has one, a call that matches none gets a 403.

## Proof

**Of the setting, before the secret is set**, on the ZDR gateway alone: `scripts/ai-zdr-proof.ts`. Not run yet.

    AI_GATEWAY_ZDR_ID=firmkit-apps-zdr AI_GATEWAY_ACCOUNT_ID=... AI_GATEWAY_TOKEN=... OP_ZDR_PROOF=go node scripts/check.mjs ai-zdr-proof

Without `OP_ZDR_PROOF=go` it only says what it would do. It stops at 42 calls, **at most about $0.43**: text by its price and longest answer, and an assumed $0.05 per small image.

- Each round calls a model that offers ZDR and one that doesn't: Haiku 5.5 and Opus 5.6 on `/ai/v1/messages` and `/ai/run`; Gemini 3.5 Flash Lite and Gemini Helium on `/ai/v1/chat/completions` (Claude's pages name only the Messages format); each also as a stream; and one small image pair on `/ai/run`.
- Three rounds: `zdr` on, only `zdr` off, on again. It asks a person to turn it, because our token can only read settings. It stops if any other setting changed.
- However it ends, also on Ctrl-C or an error, it reads the setting once more and says loudly "ZDR IS OFF" if it is, with the step to turn it on. (Not when it is killed outright.)
- It never sends `cf-aig-zdr`, so only the gateway's setting can decide. It prints each status and error code.
- **Yes** for an endpoint: the model without ZDR is refused, answers, and is refused again, while the other one answers all three times. A 401, 402, 429 or an outage counts as neither.
- The model without ZDR answers while it is on: not shown. The setting isn't read, or the call goes out without ZDR.

A yes shows that the setting is read. **It doesn't show that a maker keeps nothing**: that needs Cloudflare's written answer.

**Of our side, right after the secret is set**, with a throwaway EU company with a saved card and an app with `"ai": true`:

1. `anthropic/claude-haiku-5.5` answers. The log of `firmkit-apps-zdr` has the call, provider `anthropic`, metadata `zdr: "asked"`, without prompt or answer; `firmkit-apps` has none of it.
2. `anthropic/claude-opus-5.6` answers too, in the log of `firmkit-apps` with `zdr: "no"`.
3. The same through the openai and @anthropic-ai/sdk libraries, and one image with `openai/gpt-image-2`.
4. Turn `zdr` off at the gateway: within 5 minutes Haiku is refused with "couldn't confirm that setting", and Opus 5.6 still answers. Turn it on again: Haiku answers. (Every EU company feels this for those minutes: do it before others use AI, or skip it.)
5. A company outside the EU: Haiku answers, in the log of `firmkit-apps` with `zdr: "no"`.
6. Delete the company.

**The question for Cloudflare support:**

> We call third-party catalog models with Unified Billing over the REST API (POST /ai/run, /ai/v1/chat/completions and /ai/v1/messages, model ids such as anthropic/claude-haiku-5.5), naming a gateway in cf-aig-gateway-id. That gateway has "zdr": true. (1) Does the gateway's setting apply to these calls, on all three endpoints, also when they stream? Your AI SDK page says that catalog models do not read the per-request zdr option. (2) What happens on that gateway to a model whose catalog page does not say "Zero data retention: Yes", such as anthropic/claude-opus-5.6: is it refused, or sent without ZDR? (3) Does ZDR hold for every provider that can serve a model? (4) Does a log entry or a response header show that a call ran with ZDR? (5) Does the API GET /accounts/{account_id}/ai/models return whether a model supports ZDR? (6) Which exceptions remain, such as abuse monitoring or legal duties?

## The way back

Delete the secret: `npx wrangler secret delete AI_GATEWAY_ZDR_ID --env prod`. Within a minute or so EU companies' calls go through `firmkit-apps` again, without ZDR (log `"no"`). No release needed, and nothing is stored or migrated. Delete it, don't blank it: a blank one refuses. Take back any text that promised ZDR first. Pointing the secret at a gateway without `zdr` doesn't help: every call to a model that offers ZDR is then refused.

## All companies?

Not built. It would be small: in `gatewayFor`, a company outside the EU also takes the ZDR gateway when the model offers it and the settings are good, else the ordinary one, so nothing is refused, and the log says which. But it moves everyone's calls to a gateway that isn't proven yet. After the proof, as its own PR.
