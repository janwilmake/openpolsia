# Phone: calls and texts for companies, on Twilio

7 December 2026. Calls & meetings, part 2. Agreed with Jan: we resell Twilio ISV-style. Every company gets its own Twilio subaccount, made through the API. There is no browser step per company. The founder's AI drives everything over MCP.

## How it works

- **One subaccount per company.** It is made when a paid company turns phone on (`phone` action "on"). All usage bills to our main account. We charge the company's usage wallet.
- **Prices.** Twilio's price + 10% (`PHONE_MARKUP_BPS = 1000` in phone.ts). Jan's rule (7 Dec 2026): every third-party service we resell carries a default 10% mark-up, like our 10% share on Stripe payments. It applies to everything phone charges: numbers' monthly fees, calls, texts, recordings, and Twilio's A2P and compliance fees (they come with the usage). The daily cap, the monthly wallet cap and the wallet check count our price too (the daily cap leaves out carrier registration fees, `a2p-registration-fees`: $15 at once would stop a $10 phone); Twilio's usage trigger is set at the cap less the mark-up (rounded up to the cent). A number's monthly price is rounded to the cent, so the price shown is the price charged.
  - Numbers: the first month is charged before buying. The next month is charged when the month is up.
  - Calls and texts: Twilio's usage records per subaccount and day, less the numbers' fees. They are charged daily for the last 3 days, so late numbers are caught up without charging twice. A company registered for US texting is read once more over 35 days: registration and carrier fees can settle later.
- **Guardrails.**
  - Turning on, buying and coming back after a stop all need $10 available in the wallet.
  - A daily spend cap: $10 by default, $1 to $200. A Twilio usage trigger on the subaccount fires at the cap, and a 15-minute check backs it up. At the cap, the subaccount is suspended until the next UTC day.
  - The daily cap can't be set above the company's monthly wallet cap. Raising that cap needs the founder's own click. Phone's charges in a month also stop at that cap.
  - Calls still running aren't in Twilio's usage until they end. The 15-minute check counts them at $0.25 a minute, ends calls longer than 2 hours, and stops phone for the day at more than 20 calls at once. Before a suspension, every running call is ended.
  - The company's current owner pays, also after a transfer.
  - At most 5 numbers per company and 3 buys a day.
- **Wallet empty** (or the company leaves the plan): the subaccount is suspended, calls in progress are ended, and the founder gets an email. Phone resumes within 15 minutes once there is credit again. After 14 days the subaccount is closed, and Twilio releases its numbers. A deleted company is closed at once.
- **Dialing permissions.** Set per subaccount through the API, with inheritance off. Ordinary numbers are on in US, CA, GB, IE, NL, BE, LU, DE, AT, CH, FR, ES, PT, IT, DK, SE, NO, FI, AU and NZ. Every other country is off, and so is every high-risk range.
- **SMS geo permissions can't be set by API.** Subaccounts inherit the main account's, which we set once in the console: US, Canada, EU/EEA, UK, Switzerland, Australia and New Zealand.

## The app

`"phone": true` in openpolsia.json (or `{"voice": "/path", "sms": "/path"}`) gives a worker app these values:

- `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY` and `TWILIO_API_SECRET`: a **restricted key** in the company's subaccount.
  - It may use calls, recordings, conferences, queues, transcriptions and Conversation Intelligence, call insights, messages, Lookup, and read usage and alerts.
  - It may not touch phone numbers, caller ID verification, SIP or trunks, messaging services and A2P, accounts, keys, webhook settings, dialing permissions, or Trust Hub. It has no permission for these at all.
  - If Twilio refuses a permission name, the platform falls back to a core list.
- `PHONE_URL`: where Twilio calls the app back, through the platform.
- `PHONE_SECRET`: what the platform signs forwarded requests with.

**Webhooks.** Checking Twilio's signature needs the subaccount's auth token, which is full access, so apps never get it. Instead:

- Every number's voice and SMS URL, and every callback an app gives (`PHONE_URL + "/path"`), point at `/api/phone/<company>/<app>/<live|preview>/<path>` on the brand site.
- The platform checks `X-Twilio-Signature` with the subaccount's token and checks that the AccountSid is the company's.
- The company DO forwards the request to the app's `/<path>`, signed with HMAC-SHA256 of the app's `PHONE_SECRET` (`x-phone-signature`). It returns the app's TwiML to Twilio within 12 seconds.
- Apps check the signature with `phoneRequest(request, env)` from the helper module.
- Apps that create calls themselves use `PHONE_URL` for the Url and StatusCallback.

**From the platform itself.** Three signed requests to a number's live app don't come from Twilio. They are only for our own company's inbox app so far (`APP_COMPANY_MAIL`), and an app without the path answers 404:

- `/phone/forget` (`CallSid` or `MessageSid`): delete your copy of it.
- `/phone/reply` (`MessageSid`, `To`, `Body`, `Key`, `Again`): the owner answers a text. The app sends each `Key` once and answers JSON: `{"sent": true}`, `{"unsure": true, "error": "..."}` or `{"error": "..."}`. `Again=1`: send it although the last try may have gone out (not when it surely did). Twilio keeps a STOP per pair of numbers, so an app that answers from another number than the one that was texted keeps STOPs itself.
- `/phone/social` (`Messages`, as `network:id,network:id`): new direct messages in the social inbox. Never their words.

## Compliance (the `phoneCompliance` tool)

These steps all run in the subaccount, with its own credentials:

- **Addresses.**
- **Regulatory bundles** for non-US numbers (for example NL local: a KvK extract and a local address). The steps are: requirements, then documents uploaded from the company's files, then the end user, assignments, evaluation, and submit.
- **Trust Hub secondary customer profile** under our primary ISV profile (`TWILIO_PRIMARY_PROFILE_SID`). After that, a **SHAKEN/STIR** trust product with the company's US numbers, for A-level attestation.
- **Texting US numbers** isn't done here: see the next part.

A bundle, profile or SHAKEN/STIR can be made as a draft (`draft: true`): checked by Twilio's evaluation, not sent. `submit` sends a draft for review, and `remove` deletes one. Vetting takes 24 to 72 hours, and `status` reads each record again. US numbers for voice need no paperwork. Brand and campaign fees appear in the subaccount's usage and are charged with it.

## Texting US numbers (texting.ts, texting-page.ts, migration 0210)

27 December 2026. One page for the owner, `/texting/register?company=…`; `setupPhone` "a2p" and "campaign" only give its link (the tool definitions stay as they are). One page since 28 December 2026: the business and the texts as a summary with everything editable, our texts for the carriers, the price with our 10%, the waiting time, and one yes; what is missing comes first. The yes carries a signature (`seen`) of our texts and the price made from the answers: an answer that changes either brings the page back with the new ones. `textingTick` (every 15 minutes) does the rest and mails only when something must change, credit is short, or texting is on.

- **Filled in before it is opened** (`texting-prefill.ts`, `platform/form-prefill.ts`; any form can use it, without a tool of its own). The form declares its fields once. `setupPhone` "a2p" gives the founder's AI what is known and what is missing (the fields only then), and the price and waiting time of both kinds of number. The owner's AI sees the values with where each comes from, so it can check them with the founder; not what was typed on the page or is in the profile at Twilio (names only). Who the business is goes into the saved details (`company_identity`, migration 0214) through `fields` of the same step, for the owner only; the rest into a draft in the company's files, `forms/texting.json`. The draft is untrusted (the team can write it): known fields, sizes and answers only, never the personal ones, never over what the founder typed. It can also hold the texts for the carriers (`description`, `samples`, `confirm`): each passes the check typed ones get (`readTexts`) or ours is used and the AI is told why; the page says which the AI wrote, and the yes is still only to the texts posted with it. How people agree stays ours, made from the answers. When an answer changes later (`texting-keep.ts`), a text that they or their AI wrote stays: the page names the answers that changed and offers ours to tick; only a text that still is ours is made anew. While an answer is missing, the texts go along in hidden fields. The website is filled in only when it is clear (`texting-website.ts`): the company has one live address that doesn't redirect, or its email domain or its site's canonical address names one. Else the AI and the page list the addresses, also the website that a forwarding domain leads to, and the founder picks. The main address set here (`is_primary`) decides nothing: that is the first one added. Characters that hide text are taken out of every answer and text (`visible`). What is on record is said with its source, and facts of two businesses are never combined. It goes to the trash (7 days) after the yes. No route of the AI sends the form.
- **Both names** (legal and trade name) are in the words we write since then (`bothNames`), in a text only when they are short; what was filled in before keeps its words, which can be on the founder's page already.
- **Two routes, chosen for the founder** (`routeFor`; they can pick the other). A US or Canadian business with a tax number: its own US number, as a **Low-Volume Standard** brand and a `LOW_VOLUME` campaign (up to about 6,000 segments a day). Everyone else: **toll-free verification**. Twilio says a business outside the US and Canada may need extra vetting and then isn't low-volume any more; toll-free takes any country, has one check and no registration fee.
- **Left out:** the Standard brand ($46, for high volumes) and the Sole Proprietor brand (US and Canada only, one number, a code by text): toll-free covers one person without a tax number.
- **Fees** (`TEXTING_FEES`, Twilio's prices before the 10%): brand $4.50, vetting $15 (not given back), $1.50 a month. The page's total is what the wallet must have, and what must fit under the company's monthly limit.
- **No fee twice.** The founder's yes allows a number of fee-making calls (`allowed`). Each is noted before it is sent; after an answer that never came, Twilio's own list is read first and what is there is taken over. A lease on the row keeps two runs apart.
- **A refusal** shows the carriers' reason with what to do, on the same page with the answers still there. A brand is sent again without a fee (three times), a toll-free request too; a campaign is changed in place where Twilio lets us (a private beta), otherwise made again for $15, which the page says first.
- **What the founder typed**, and the texts made from it, are kept encrypted together (`facts_sealed`) and cleared once texting is on, or after 90 days untouched (`FACTS_KEEP_DAYS`, in the tick; /privacy says so). Once it is on, `texts` holds what the carriers read, in plain text. Twilio's answers can quote what was filled in: `phone_compliance.detail` keeps none of their words for these records (only the campaign's messaging service), in the reason the founder reads, their words name the field or the page instead (`unquoted`, only over their words: "[legal name]", "your privacy page"; a short or everyday name only where it is written like a name), and our log and the emails to us have Twilio's status and code only. After the 90 days the reason goes too; the SIDs and statuses stay, so stopping still works.
- **Another owner** (`NEW_OWNER_SQL`, in the handover's own batch, and checked before each run, on the page and before a fee): the facts, the texts and the yes go, Twilio's profile and brand of the owner before aren't used again (kinds `old_…`), and the new owner says yes themselves. A registration that is on stays on; the page says whose name it is in, and the new owner never gets Twilio's words about it.
- **Failures.** Twilio's clear no (400, 409, 422) in any step stops it for the founder, once by email, and tells us. One about the profiles we keep at Twilio is ours to solve: the founder reads that it isn't about their answers. Anything else is tried again, slower each time (15 minutes to 6 hours); after a day we and the founder are told. An email that didn't go out is kept with the state and sent later.
- **Stopping** (the page): the campaign is deleted at Twilio, which ends its monthly fee, then the messaging service. What Twilio doesn't delete is tried again (no answer: 15 minutes to 6 hours apart; after a clear no, or a day without an answer: once a day, and we are told), and the page says that the fee goes on until then; the owner is mailed when it is really gone, and once when it takes over three days (`ending`); a new owner too, about what the one before left. A stopped toll-free request, or a number still in the stopped messaging service, holds up a new registration until it is deleted: ours to solve, not the founder's answers. "Ended" is only said when no campaign, service or toll-free request is left, also when a stop broke off halfway (the tick sets those records aside first). A suspended one can't be deleted there (looked at once a day, the owner told that the carriers hold it, deleted once they let go) and blocks a new registration: Twilio forbids sending the same another way.
- **A Dutch (or other non-US) tax number** for a brand: Twilio wants the identifier `EIN` and "the numeric portion of your VAT ID number" (article 4405758341659), so `NL001234567B01` goes as `00123456701`. Check it in VIES first.
- **Toll-free and Trust Hub.** The verification's `CustomerProfileSid` is optional in the API reference, but Twilio's guides want the platform's own primary profile approved before it verifies for others (console guide; error 30474). The company's own profile isn't needed.
- **The words people agree to** go to the carriers exactly as on the company's page: its own (`consent`) or ours. The page compares them, and the privacy and terms links there, and warns: Twilio wants the links to match the opt-in's (articles 11847054539547, 13264118705051). Words found only in hidden parts (a form that opens in a popup) are no fault, but the founder is asked to check that they show.
- **A registration number is a must for toll-free** since 17 February 2026 (article 38266268244507), with the country and the register's name; only a `SOLE_PROPRIETOR` goes without. An optional trade name goes along as `DoingBusinessAs`.
- **`OptInImageUrls`** takes the direct link to a public sign-up page too, not only an image (article 13264118705051; error 30476).
- **The daily cap on the day of a fee.** Twilio's own trigger counts the whole `totalprice`, so a $15 fee can fire it; it fires once a day and we then see that it was a fee and don't stop the phone. For the rest of that day (UTC) only our check every 15 minutes guards the cap.
- **STOP, START, HELP** are Twilio's own (its default opt-out handling). Consent: the page gives the words to agree to, the phone app's "Send a text" keeps how and when the person agreed, and sends a US number the confirming text first (the carriers are told so). The confirming text is claimed before it is sent, and goes again when it didn't arrive. A text is logged before it is sent, with the line's id in the address Twilio reports to, so a report that comes before the answer is kept; without an answer the log says "maybe sent", until Twilio's report settles it. It sends at most `textsPerDay` in 24 hours: who has the call log's secret link can send.
- **Before approval** a text to a US number fails later, with code 30034 (local) or 30032 (toll-free); the phone app says why and emails the founder.

## Tools and recipe

Three tools, the same on both brands:

- `phone`: status, on, cap, rotate (a new key for the apps), close (the last days are charged first; a paused account is made active for that moment, since Twilio shows no usage of a closed subaccount). "on" after a close (by the founder, or unpaid past the grace) starts afresh: a new subaccount, the wallet checked again, numbers bought again.
- `phoneNumber`: search, buy, assign, release.
- `phoneCompliance`.

Skill add-phone holds the template app. It does the following:

- Forwards calls in opening hours to the founder's mobile. The founder hears "Call for <company>, press 1", so their own voicemail can't take the call.
- Takes voicemail otherwise. A voicemail is always emailed: with its text, or without it when it can't be written out within a few tries (about three minutes). Emails wait in an outbox (log.js) that is emptied only by a sent email: tried again every hour, several in one email, texts first. App email allows 10 an hour and 30 a day from this app to the company's owner or a member, 3 and 10 to any other address (`APP_MAIL_LIMITS`), so once a day's emails reach 8 in 10 (texts 9 in 10) of that, the next ones wait (80 minutes apart, or four hours with 3 and 10). A text is sent from Twilio's request itself, so it doesn't wait for a call that is being written out. A recording of 5 seconds or less without words isn't emailed.
- Saves recordings as files: when a recording is there, the app's alarm fetches it from Twilio, writes it out with env.AI (Whisper; calls in the languages Nova-3 knows with Nova-3, each side apart), and saves `calls/<date>-<time>-<id>.mp3` and `.md` in env.FILES. Then it deletes Twilio's copy. readFile gives these files between untrusted markers, as every company file. A failure is tried five times, the last a day later (the daily AI limit is over then); a run that was cut off counts as a try.
- Keeps the sound 30 days and the text until it is deleted; both are settings in config.js. Delete on the call log page removes the files, the text, the line and Twilio's copy (tried again until Twilio did it).
- Emails incoming texts.
- Sends a text to someone who agreed, and says why one didn't arrive.
- Keeps a private call log page with recordings.
- Offers "call me first": Twilio calls the founder, then bridges to the customer from the company number.
- Optional: calls in the browser (below).

Recording is off by default. When it is on, the caller or customer hears a notice first; that is a default the founder can change or turn off (they are responsible for the rules where they call). The founder's own phone gives no notice: the AI tells them when it turns recording on, and their yes covers their side (Jan, 27 Dec 2026).

Costs: recording is in Twilio's usage (`PHONE_MARKUP_BPS`); writing out is the app's AI use (`USAGE_MARKUP_BPS`). Each carries our 10% once. An AI receptionist comes later.

## The AI: release, switch on, go back

How it works: `phone-ai.md`. The order matters, because a call's next step is asked of whatever code runs then.

Release (nothing changes for callers):

1. Migration 0211. The 15-minute check and the daily cap read its table, so it comes before the code.
2. The platform's code, with `PHONE_AI_COMPANIES` empty: no AI for anyone.
3. The recipe. Its files are only at /mcp/latest.

Open it to every company whose owner turns it on (`phone-ai.md`, "The owner turns it on"):

1. Migration 0217, then the code, with the date of the terms set (`notice-mailer.md`, 2027-02-01-i).
2. Publish the terms. Until then the page says "not available yet".
3. The limit at OpenAI, and `PHONE_AI_MONTH_USD` to the same.
4. `PHONE_AI_COMPANIES` from `<our id>` to `<our id>,*`. Our own number notices nothing of all four steps.
5. A company of ours that isn't in the list by its id: turn it on on the page, call, turn it off, call again.

Our own company, by its id:

1. `OPENAI_VOICE_KEY` (once), then the company's id in `PHONE_AI_COMPANIES`.
2. The company's app with ai.js, on the preview first, then live with `answer` as wanted. **For Firmkit's own number** its settings must match our privacy text ("Calls with us"):
   - config.js: `recordNotice` filled in while `record: true`; `keepAudioDays: 30` (0 would keep the sound for good).
   - ai-config.js: `greeting` and `opening` say that it is an AI; `putThrough` "open" or "always", not "never"; `tasks` keeps the line about whoever asks for a person; `mail: true`.
   - ai.js: the tool `take_message` stays.
   - AI calls of our own never use `anyway: true`: the privacy text says that who doesn't want calls from our AI isn't called by it again. If we stop making AI calls, that list (table `ai_no` in the app) is emptied: it is kept only for this.
3. Real calls: the AI answers, puts through, takes a message; an AI call out; the log and the email.

Known, for later (review of PR 1059): a session can cost slightly more than its hold. The ten-minute stop after a refusal ends with any caller who hangs up early, and misses some failures (not ready in time, `server_error`, a dropped connection, an error without a code). Caller ID can be faked: `onlyFrom` is a way to test, not a lock.

Go back:

1. Empty `PHONE_AI_COMPANIES`. New calls go on without AI at once; calls an AI has go on to their end.
2. Wait until `SELECT COUNT(*) FROM phone_ai_session WHERE state != 'charged'` is 0 (at most the longest call, plus 15 minutes for the check that charges what broke off). Older code knows neither the stream nor the step after it: a call that is with the AI then would drop, and its AI time would not be charged.
3. Only then the older code. The apps can stay as they are: their answer is TwiML that forwards the call, with the question for an AI in a comment that Twilio skips. An AI call out says "sorry" and hangs up; but the app asks before it dials, older code refuses that question, and nobody is called.
4. Migration 0211 stays: it only adds a table.

## Calls in the browser

27 December 2026; not released: the recipe's two files are only at /mcp/latest (`unreleased.ts`). Sources: Twilio's docs for access tokens, the Voice JavaScript SDK, `<Client>` and `<Dial>`, read that day.

- **Split.** The app has the page `/call`, who may open it, and what a call does (template-browser.md, template-browser-page.md). The platform has what an app can't do itself: sign the token (`phone-browser.ts`), and hold the key for it (`phone-browser-key.ts`).
- **The key.** Twilio takes no token signed by a restricted key, and the apps' key is one. So per subaccount there is one standard key and one TwiML app, made over the API with the subaccount's own credentials at the first token. No console step. The key is sealed in `phone_browser` (by account SID, so it goes along when the phone moves) and no app gets it. "rotate" and "close" delete it, which ends every token; when Twilio doesn't, its secret is erased here and the row keeps its SID, so the next token deletes it first.
- **Who gets a token.** The app asks `PHONE_URL/_browser`; the request never leaves the platform (`AppGateway`), which knows company, app and environment itself. The app must also show the company's phone key, which only a version of the owner or an admin has, and the number must be one this app answers. In the app: someone signed in as owner or admin, or named in config.js; never the call log's secret link, never an AI signed in for the founder. Someone taken off the team loses the token, calls and ringing at once (asked live at each).
- **What a token can do.** For 15 minutes: ring as that person, and start calls that ask our hook what to do. It names no number: the app checks and dials (E.164 only, the company's number as caller ID).
- **Limits.** One call at a time per person (Twilio's list of calls, and for two started at the same moment 5 seconds between starts), 30 tokens an hour per person, 60 calls and 240 tokens an hour per company (only tokens given count; while Twilio is away, making the key is tried at most 5 times a minute per account), plus what holds for every call: dialing permissions, the daily cap, the wallet, two hours. Twilio's app leg ($0.004 a minute) is in `totalprice`, so metering books it with our 10%.
- **Ringing.** `browser.ring` in the recipe's config.js block is the only place with the default ("together"). A real call with the mobile switched off decides whether it becomes "first": change that one word.
- **The call log's link** is on the page for the owner only: it is a permanent secret, so someone taken off the team would keep it. The recipe says how to replace it.
- **With an AI that answers** (ai.js): browser.js then stands in front of `Ai(Phone)` in index.js's last class, so it sees the TwiML of `/phone/ai-after` too and adds the pages where that dials forwardTo.
- **Sound sides.** A call from the page is the parent call, so channel 1 is the company, as in "call me first"; incoming calls are as before.
- **The SDK** isn't on Twilio's CDN since 2.0: the page loads one fixed version from jsDelivr, checked by its hash.
- **Not in the docs, so only a real call tells:** what happens to the ringing pages when the founder's own voicemail picks up their mobile before "press 1", and how long a `<Client>` leg without an open page takes to fail.

## Ireland: phones of EU companies

29 December 2026; built, off until `TWILIO_IE1_AUTH_TOKEN` is set. Never run against Twilio: everything here is from Twilio's docs, read 28 and 29 December 2026, and tests against a fake with two regions (`phone-ireland-test`). "Release tests" below is what only a real account can tell.

**What goes there.** For an EU company (`company.region = 'eu'`): calls, voicemail, recordings, media streams (also the AI's), calls in the browser, and texts of numbers outside +1. **What stays in the US:** texts of +1 numbers and WhatsApp (Twilio has neither in Ireland), and what a Twilio account shares between regions: the subaccount, owned numbers and their routing, usage, its trigger and billing, regulatory bundles, Trust Hub. Every other company: exactly as before, not one request to Ireland.

**A text number in Ireland can't text US or Canadian numbers** (Twilio: no +1 "to or from"). So the texts have a choice of their own per number (`text_choice`), while the calls go to Ireland:

- A number that ever texted with a +1 number, by Twilio's own records (13 months, up to 5,000 texts each way; more counts as yes), keeps its texts in the US. This is the proposed default for existing numbers, and how the step below works. Can't be read: the number isn't moved.
- Any other number: Ireland. New numbers too, as they never texted.
- `"texts": "us1"` or `"ie1"` in the step below overrules it, and is kept. For founders this goes through support: the tools are frozen.
- An app that tries it gets a refusal that says what to do, and phoneStatus says it at the number.
- WhatsApp put on a number later: its texts go back to the US within 15 minutes.

**How the code knows.** Credentials carry their region and `twilio()` picks the host from it (`regionUrl`), so a token and a host can't be mixed. `phone-region.ts` has the credentials: `phone_region` keeps the subaccount's Ireland token, sealed by account SID. A number's own row says where it is: `voice_region`, `text_region` (NULL: the US), `region_due` (a move not finished). The company's region only decides where a *new* number goes.

- **The host needs the edge**: `api.dublin.ie1.twilio.com`. Without "dublin" Twilio uses the US without an error. The token we read must also differ from the US one, or the account isn't used there.
- **The limits see both regions.** Twilio's list of calls in the US doesn't show Irish ones. `allRunningCalls` (phone.ts) asks every region of the account; ending calls, the cap, the two hours and closing all use it. If Ireland's list can't be read by the account or by our main account, or a call there doesn't end, we get an email. An Ireland list that doesn't answer is given up after 8 seconds. Spend itself (usage records) is one figure for both.
- **A pause** (accounts that are ready in Ireland): Twilio refuses a paused account's own token, so our record goes first. From then on the gateway refuses the apps' requests to Twilio in both regions (`phoneApi`) and the hook hangs up calls that come in, so nothing new begins. Then the running calls are ended until none is found, Twilio is told, and we look once more. `settleStatus` does this, and makes Twilio's status what our record says, reading both again until they agree.
- **Every 15 minutes** `settlePhones` does the same for each paused account, and for each whose status we were changing (`phone_region.status_at`). It emails us when that fails. Active here and paused at Twilio, right after a change of ours: made active once at most, as it can also be someone in Twilio's console. Paused again: it stays so and we get an email. Without a change of ours it is never made active.
- **Other accounts** (never in Ireland) are paused as before: Twilio first, then our record, and nothing checks them afterwards.
- **Signatures**: a region signs with its own token; we take the account's own two. Ireland's token unreadable: 503, so Twilio tries again.
- **The phone apps need no update.** Their code has `api.twilio.com` in it and a restricted US key. Their requests already pass `AppGateway` (first its WhatsApp check, `whatsapp-gate.ts`, which so also sees Ireland's answers); with the company's own phone key, `phoneApi` (phone-ireland.ts) sends them to the region the number is in, with the token the platform holds. A call or recording by its id: first where the numbers are, then the other region, so recordings from before a move can still be deleted. No app gets a key for Ireland, only the paths its own key may use go there, and a stopped phone's never do.
- **Calls in the browser**: a key and TwiML app of its own per region; the token's header says `twr: ie1`.
- **Dialing permissions** are set in Ireland too, and a number only goes there once that worked.

**One existing number to Ireland, and back.** Never by itself. `POST /admin/api/company/<id>/phone/region` (admin, logged):

1. `{"number": "+…", "to": "ie1", "check": true}` (with `"texts"` if you choose): changes nothing; where it is, what Twilio says, where the texts would go and why, `problems`.
2. The same without `check`. In order: the account made ready in Ireland, the number's addresses copied there and read back, our own record, then Twilio's routing, read back. If any step fails the number is put back. If Twilio does half and doesn't undo it, our record says what Twilio says, we get an email, and it is brought back every 15 minutes until it is. One change at a time per number (`region_lock`, 10 minutes at most).
3. `check` again after 5 minutes and after a real call: `callsSince` says in which region the calls since the move were.
4. Back: `{"number": "+…", "to": "us1"}`. The US addresses were never removed, so it needs nothing of Ireland: it works without the platform's secret, and for a paused phone. That one is made active at Twilio for the seconds this takes, as Twilio's routing (`routes.twilio.com`) takes only the subaccount's own credentials. Our record stays paused, so its apps and calls are refused meanwhile.

Without the secret, or with a wrong one, nothing goes to Ireland, also not what was on its way; the way back goes on. Unfinished moves run after the limits, and start for at most a minute per round.

No call is lost: Twilio takes up to 5 minutes, and in that time both regions have the addresses, both signatures count, and a text refused for the wrong region (21663, so not sent) goes to the other one. Running calls end where they began. The number, its price and its registrations stay. Old call records stay in the US until they expire.

**Going back to an older version.** A version from before `phone-region.ts` refuses calls from Ireland (403), doesn't see them running, and says nothing. So while any number has `voice_region`, `text_region` or `region_due`, it must not go live.

- `npm run deploy`, `deploy:one-file` and `check-release.mjs before` ask `scripts/deploy-guard.mjs`, which refuses such code. That covers code that undoes this change and keeps the guard. **An older commit has no guard**: from a checkout that has it, run `node scripts/deploy-guard.mjs <commit>` first.
- **Cloudflare's dashboard asks nothing.** Before a rollback there to a version from before this change:
  1. List the numbers: `SELECT company_id, number FROM phone_number WHERE released_at IS NULL AND (voice_region IS NOT NULL OR text_region IS NOT NULL OR region_due IS NOT NULL)`.
  2. Bring each back: `POST /admin/api/company/<id>/phone/region {"number": "+…", "to": "us1"}`, until that list is empty. Then delete `TWILIO_IE1_AUTH_TOKEN`, so that no new number goes there.
  3. Wait 5 minutes (Twilio's time to follow), and until no call runs in Ireland (Twilio's console, region Ireland): the older version can't end one.
  4. Now roll back.
- The site is down and can't wait: roll back, then at once set each number's voice and messaging region to US1 in Twilio's console, and end the calls running in region Ireland there. Until then calls to these numbers fail.

**What Twilio keeps, and shortening it (a proposal; nothing deletes records yet).**

| At Twilio | Who still needs it | Proposal |
|---|---|---|
| Recording | the app until it saved its copy (then it deletes Twilio's, in either region) | as now; 40 days of metadata stay |
| Call record (13 months) | the limits while the call runs; the app's callbacks right after. The app's call log is its own table; our metering reads usage records, not calls | delete 7 days after the call ended |
| Text record (13 months) | status callbacks; carrier complaints on US texts | delete non-US ones after 30 days; US texts after 60 (their fees are read again for 35) |

Before switching that on: check on the test account that deleting a call leaves its usage records as they are (release test 9), keep 7 days for a dispute about a charge, and tell founders whose own app reads old calls from Twilio. The console's own setting for message records (7 to 400 days) is the simpler way if it holds for subaccounts in both regions.

**Before the secret is set:** the provider list (`src/platform/subprocessor-list.ts`, Twilio's region, shown on /dpa and /security) says Ireland too, and is live. New numbers of EU companies go there from the moment the secret is there.

**Release tests** (a new subaccount of our own, one +31 or +49 number and one +1; before any founder's number). With "stop": don't go live when it fails.

1. The token: `GET https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/<subaccount>.json` with our main account's SID and Ireland token gives an `auth_token`, and another one than the US request. Twilio's help article says so; its API docs don't. **Stop.**
2. Dialing: `voice.dublin.ie1.twilio.com/v1/Settings` and `/DialingPermissions/BulkCountryUpdates` answer the subaccount's Ireland token. Then call a country that is off, from Ireland: refused (21215 or alike). The docs name no region for these. If the host doesn't exist but the US settings hold for Irish calls, `prepareIreland` may leave them out; if neither holds, **stop**.
3. Move the +31/+49 number with the admin step; the same number SID must work on the Ireland host. Call it: the app answers (so the signature fits), voicemail is recorded, the recording arrives and is gone at Twilio, `callsSince.ie1` is 1.
4. The brake, **stop**: with an Irish call running, set the daily cap to $1 and wait for the 15-minute check, or suspend: the call must end. Then try a new call from Ireland while suspended: refused.
5. Spend: the call's price is in the US usage records of the subaccount that day, and counts for the usage trigger. **Stop** when not. Compare the price with the list: a surcharge isn't ruled out for calls (Twilio says there is none for texts).
6. The AI on the phone answers a call there (`<Connect><Stream>`, its signature).
7. A call from the browser page, and one that rings it. No CSP errors. Recording links: note the host Twilio gives (`RecordingUrl`); the gateway knows `api.twilio.com`, `api.dublin.ie1.` and `api.ie1.twilio.com`.
8. A number with no texts to the US so far: a text in and out; one sent right after a move; one to a +1 number (expected: refused).
9. The +1 number: calls in Ireland, texts still in the US. Delete one call record: the usage stays.
10. The way back: the number to the US, call again, and only then delete the secret (in that order: without it a stopped phone's calls in Ireland are harder to end). Then the same with the phone paused: it is paused at Twilio again after it, and an app's call during it is refused.

## One-time setup (ours, not per company)

- A Main API key on the main account. These are worker secrets: `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`.
- The main account's Auth Token as the secret `TWILIO_AUTH_TOKEN`. It is used only for the Accounts resource (create, suspend, resume, close): Twilio blanks a subaccount's auth token in every answer to an API key.
- For EU companies: the main account's Auth Token of the Ireland region (console, region Ireland, another token than the US one) as the secret `TWILIO_IE1_AUTH_TOKEN`. Only used for reading a subaccount's own Ireland token and as the fallback that lists and ends its calls.
- SMS geo permissions on the main account.
- The primary customer profile (ISV) in Trust Hub. Its SID goes in `TWILIO_PRIMARY_PROFILE_SID`.
