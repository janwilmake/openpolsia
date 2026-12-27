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

## Compliance (the `phoneCompliance` tool)

These steps all run in the subaccount, with its own credentials:

- **Addresses.**
- **Regulatory bundles** for non-US numbers (for example NL local: a KvK extract and a local address). The steps are: requirements, then documents uploaded from the company's files, then the end user, assignments, evaluation, and submit.
- **Trust Hub secondary customer profile** under our primary ISV profile (`TWILIO_PRIMARY_PROFILE_SID`). After that, a **SHAKEN/STIR** trust product with the company's US numbers, for A-level attestation.
- **Texting US numbers** isn't done here: see the next part.

A bundle, profile or SHAKEN/STIR can be made as a draft (`draft: true`): checked by Twilio's evaluation, not sent. `submit` sends a draft for review, and `remove` deletes one. Vetting takes 24 to 72 hours, and `status` reads each record again. US numbers for voice need no paperwork. Brand and campaign fees appear in the subaccount's usage and are charged with it.

## Texting US numbers (texting.ts, texting-page.ts, migration 0210)

27 December 2026. One page for the owner, `/texting/register?company=…`; `setupPhone` "a2p" and "campaign" only give its link (the tool definitions stay as they are). The founder fills in the business once, sees our texts for the carriers, the price with our 10% and the waiting time, and says yes once. `textingTick` (every 15 minutes) does the rest and mails only when something must change, credit is short, or texting is on.

- **Two routes, chosen for the founder** (`routeFor`; they can pick the other). A US or Canadian business with a tax number: its own US number, as a **Low-Volume Standard** brand and a `LOW_VOLUME` campaign (up to about 6,000 segments a day). Everyone else: **toll-free verification**. Twilio says a business outside the US and Canada may need extra vetting and then isn't low-volume any more; toll-free takes any country, has one check and no registration fee.
- **Left out:** the Standard brand ($46, for high volumes) and the Sole Proprietor brand (US and Canada only, one number, a code by text): toll-free covers one person without a tax number.
- **Fees** (`TEXTING_FEES`, Twilio's prices before the 10%): brand $4.50, vetting $15 (not given back), $1.50 a month. The page's total is what the wallet must have, and what must fit under the company's monthly limit.
- **No fee twice.** The founder's yes allows a number of fee-making calls (`allowed`). Each is noted before it is sent; after an answer that never came, Twilio's own list is read first and what is there is taken over. A lease on the row keeps two runs apart.
- **A refusal** shows the carriers' reason with what to do, on the same page with the answers still there. A brand is sent again without a fee (three times), a toll-free request too; a campaign is changed in place where Twilio lets us (a private beta), otherwise made again for $15, which the page says first.
- **What the founder typed** is kept encrypted (`facts_sealed`) and cleared once texting is on.
- **STOP, START, HELP** are Twilio's own (its default opt-out handling). Consent: the page gives the words to agree to, the phone app's "Send a text" asks if the person agreed.
- **Before approval** a text to a US number fails later, with code 30034 (local) or 30032 (toll-free); the phone app says why and emails the founder.

## Tools and recipe

Three tools, the same on both brands:

- `phone`: status, on, cap, rotate (a new key for the apps), close (the last days are charged first; a paused account is made active for that moment, since Twilio shows no usage of a closed subaccount). "on" after a close (by the founder, or unpaid past the grace) starts afresh: a new subaccount, the wallet checked again, numbers bought again.
- `phoneNumber`: search, buy, assign, release.
- `phoneCompliance`.

Skill add-phone holds the template app. It does the following:

- Forwards calls in opening hours to the founder's mobile. The founder hears "Call for <company>, press 1", so their own voicemail can't take the call.
- Takes voicemail otherwise, and emails the transcript.
- Emails incoming texts.
- Sends a text to someone who agreed, and says why one didn't arrive.
- Keeps a private call log page with recordings.
- Offers "call me first": Twilio calls the founder, then bridges to the customer from the company number.

Recording is off by default. When it is on, callers hear a notice. An AI receptionist comes later.

## One-time setup (ours, not per company)

- A Main API key on the main account. These are worker secrets: `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`.
- The main account's Auth Token as the secret `TWILIO_AUTH_TOKEN`. It is used only for the Accounts resource (create, suspend, resume, close): Twilio blanks a subaccount's auth token in every answer to an API key.
- SMS geo permissions on the main account.
- The primary customer profile (ISV) in Trust Hub. Its SID goes in `TWILIO_PRIMARY_PROFILE_SID`.
