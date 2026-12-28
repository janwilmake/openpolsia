# An AI on the phone: how it is built

"AI answers" and "AI calls" of the add-phone recipe (`skills/add-phone/ai.md`, `template-ai.md`). Prices and docs read on 27 December 2026.

## The parts

- **The app** decides everything a founder may want to change: when the AI answers, its words, voice, tools and limits, and what a call does before, during and after it.
- **The platform** has only what needs our OpenAI key: `src/capabilities/phone/phone-ai.ts` (may this call have an AI, the money, the stream's door) and `phone-ai-relay.ts` (the talking). Both load with the second part of the Worker, so serving an app loads none of it.

A session is opened by the app's answer to Twilio, not by an API: the app answers a voice request with TwiML that begins with what it asks for, base64 in a comment (`<Response><!--phone-ai eyJ...-->`), and then has the call's way on without AI. A platform that doesn't know the comment gives the TwiML to Twilio, which skips it, so the call is forwarded as before. That request carried Twilio's signature, so there is always a real call on the company's own account behind a session, and the app holds nothing that could open one elsewhere.

Before the app calls someone it asks `PHONE_URL/_ai/ready` if an AI could take a call now. That request never leaves us: AppGateway (apps.ts) answers it for the company whose app asks.

## Sound through our Worker, not SIP to OpenAI

Twilio's stream goes to our Worker and on to OpenAI, both μ-law at 8 kHz, so nothing is converted. With SIP, Twilio would call OpenAI directly: about 0.8 seconds faster per reply in Jan's Screenless (0.87 against 1.65 seconds), but each call then needs a webhook, a second socket for tools and usage, and a SIP address that anyone who learns it can call. The contract with the app names no stream, so SIP can replace the relay later without changing apps. Decide it on the first real calls' numbers.

The relay runs in the plain Worker, not in a Durable Object: an open WebSocket keeps the request alive without a time limit, and an object's outgoing socket keeps it awake for 15 minutes only. A runtime update gives a running call up to 20 minutes; after that Twilio asks `after`, which puts the call through or takes a message.

## Speed

Per reply: from the caller's last loud frame to the AI's first sound, at our Worker. The phone network's part (about 0.2 to 0.4 seconds) isn't in it. The log line `phone ai: call {...}` has every reply; `phone_ai_session` keeps `ready_ms`, `reply_ms` (median) and `reply_max_ms`; the app gets the same as `speed`.

## Limits

| What | Default (the app's) | Most (the platform's) | Why that most |
| --- | --- | --- | --- |
| Minutes a call | 10 | 60 | an hour is longer than any call an AI should have |
| AI calls at once, a company | 2 | 10 | ten of an hour cost about $33: the daily cap ($10) stops it before |
| AI calls at once, all companies | - | 50 | one key; raise it with OpenAI's own limit |
| AI again in one call | - | 3 | an app that hands the call back and forth |

A cap that is reached stops the whole phone, so the AI stops before: it starts only within 80% of the daily and the month's cap, and with $1 left in the wallet after its call (`PHONE_AI.capShare`, `keepUsd`). Twilio's spend of today counts, asked while the caller waits, at most a second; without an answer it counts as 0. The AI's own charge checks the caps in its own five-minute slot, and only when the call is over: never while the caller is put through.

The daily cap, the month's cap and the wallet are the brake. A call holds the most it can cost while it runs; with less left it is shorter (at least a minute), and near its longest time the AI is told to round off a minute ahead. The app then says what comes next, so nothing is cut in a sentence.

## Money

gpt-live-1.2 is $0.05 a minute by the second, at least 15 seconds a session; gpt-6-luna, which uses the tools, about $0.002 a minute. Charged once, at the end, as phone use (`phone:ai:<half the id>`), + 10%. A call that broke off with our server is charged from its last beat (every 20 seconds) by the 15-minute tick. `aiToday` (phone.ts) adds it to Twilio's usage wherever the daily cap is checked.

## Who may use it

Two Worker secrets, both needed, effective at once and without a deploy:

- `OPENAI_VOICE_KEY`: a key of an OpenAI project of its own, with a budget and only the Live and Responses models. Piped, never shown: `op read "op://<vault>/Firmkit OpenAI live voice/credential" | npx wrangler secret put OPENAI_VOICE_KEY`.
- `PHONE_AI_COMPANIES`: `*` for every company whose owner turned it on, and company ids (with commas) that have it without that: **only our own**. Both: `<our id>,*`. Never a customer's id: their owner has to say yes themselves (below). Empty: nobody, whatever they turned on. Taking it away starts no new AI calls; new calls then ring or go to voicemail. **Calls an AI has at that moment go on** to their end, at most their longest time (10 minutes by default, 60 at most).

The order of a release, of switching it on and of going back: `phone.md`, "The AI: release, switch on, go back".

The recipe files are only at /mcp/latest until then (`UNRELEASED_SKILL_FILES`), and SKILL.md names ai.md only there.

## The owner turns it on

Jan, 28 December 2026: everyone, opt-in; who opts in agrees to OpenAI as sub-processor, so no email to all users and no 30 days' wait. The page is `/phone/ai?company=<id>` (`phone-ai-page.ts`): the owner's sign-in, and their passkey for this company alone. `phoneStatus` gives the link; the founder's AI can't do it. Each yes is a row in `phone_ai_optin` (who, when, the text word for word, the versions of the terms and the DPA), kept as long as the DPA's acceptance. The gate (`phone-ai-gate.ts`) is asked for every call, and again when its sound connects.

- Off: one click there, no passkey. No new call gets an AI; one that runs goes on to its end.
- A new owner: off, also when the company comes back later. A phone moved to another company of the same owner: the yes goes along.
- Nobody can turn it on before the terms version with it (`phone-ai-terms.ts`) is in force and published.
- OpenAI's DPA is signed by both since 28 December 2026 (`dpa: true`), so it also works with the customer-data switch on.

## OpenAI's limit

One key, one project, one hard limit a month for all companies (50 dollars on 28 December 2026: about 950 minutes). At the limit OpenAI refuses every company. Then an incoming call rings the founder or goes to voicemail, also when it happens in the middle of a call; the AI calls nobody for ten minutes after each refusal (`aiReady`), and a person who had just picked up hears `sorry` and the founder gets an email. We are mailed at 50% and 80% of the limit (`PHONE_AI_MONTH_USD`, a secret or variable, 50 without it: change it together with the limit at OpenAI), and when OpenAI refused calls in the last half hour.

What to set: a limit of twice what the last 30 days cost, at least 200 dollars once `*` is on. One company can use at most 80% of its daily cap (10 dollars by default, so 8 dollars or about 145 minutes a day), so 200 dollars is 25 company-days at the most. The wallet pays first: a session holds its longest cost before it starts.

## What OpenAI keeps (docs read 27 December 2026)

- **The voice** (`/v1/live/sessions`): `store: false` is sent with every session, so no recording is stored. Abuse monitoring logs: up to 30 days ("Data controls in the OpenAI platform"). OpenAI Support, 28 December 2026: generally up to 30 days, with exceptions; not confirmed for the model below. So our pages say "generally up to 30 days, it says, with exceptions, so it can be longer", and no page promises 30 days.
- **The model that uses the tools** (gpt-6-luna, inside the session): there is no `store` setting. The API reference and OpenAI's own SDK type (`ResponsesDelegationConfig`) don't have it, and the data residency page says only that "Delegated backend models and tools have their own data controls". The Responses API itself stores a response 30 days when `store` is left out. So the docs don't say whether these are stored.
- To ask OpenAI: "In a /v1/live/sessions session with store: false and Responses delegation, are the delegated responses stored as application state (as /v1/responses does by default), and if so, how do we turn that off?"
- Until they answer: Zero Data Retention for this project settles it for both (it needs OpenAI's approval). The other way is client delegation, where our Worker calls /v1/responses itself with `store: false`: more code, and slower tools.

## When a call ends by itself

By the AI's tool, by its longest time, after 70 seconds without anyone speaking, or 5 seconds after a goodbye that both sides said and that isn't a question. The list of goodbyes is short on purpose: one it doesn't know only makes the call end by the tool or the silence, and hanging up on someone who thinks is worse.

## Recorded twice

With `record: true` the recording of an AI call runs until the call ends. A voicemail in that same call is then in it too, and is also saved as a voicemail of its own. That happens when the AI breaks off and nobody picks up, and when the AI puts someone through and nobody answers. Both have the same retention and the same Delete.

## What a caller can't do

The AI has no number: `put_through` takes a name from a list, and the app looks the number up. It has only the app's own functions, no web or code tools. Whatever a caller says, the most they reach is a message, a call to the founder, or the end of the call. The instructions can be talked out of an AI, which the recipe says: nothing secret goes in.
