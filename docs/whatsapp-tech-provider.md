# WhatsApp per company: Twilio's Tech Provider program

Each company gets WhatsApp Business on its own Twilio number, in its own Twilio subaccount. We are the Tech Provider: our Meta app runs Meta's Embedded Signup on our site, and Twilio (our Partner Solution) does the rest. Our server calls Meta once per sign-up: to prove the WhatsApp Business Account the page reports (the code exchanged, then `debug_token`).

Code: `src/capabilities/phone/whatsapp.ts`, `whatsapp-signup.ts`, the `_whatsapp` route in `phone-hook.ts`, migration `0143_whatsapp.sql`. Tests: `node scripts/check.mjs whatsapp`.

Status: live since 26 December 2026 (PR #974). PR #986 (26 December) opens it to every founder through `/mcp/latest`; since 27 December without waiting for Meta (WhatsApp) to become a listed sub-processor on 16 January 2027, as `/mcp/latest` is an unpromoted test address. Through `/mcp` and `/claude/mcp` only Firmkit's own company may sign up, until the MCP store approvals. Without the env vars and the secret below, WhatsApp answers "Not available yet: WhatsApp onboarding pending."

## Who may sign up: `WHATSAPP_TEST_COMPANIES`

A prod var: company ids, comma-separated. Unset: every company may sign up. Set: only the companies it names; any other company sees "Not available yet". Empty: none. Now it lists only Firmkit's own company. It gates new sign-ups only: a sender made before stays as it is.

**`/mcp/latest` passes it by** (Jan, 26 December 2026): a call through `/mcp/latest` may start the sign-up for any company. It doesn't wait for Meta (WhatsApp) to be a listed sub-processor on 16 January 2027 (the DPA's 30 days' notice, §5): Jan, 27 December 2026, "lets open it on /mcp/latest. that address never needs to wait for dpa notices and such, as it's an unpromoted test address for me personally." `/mcp` and `/claude/mcp` are under store review, so they keep the list, and what they serve (tools, descriptions, schemas, instructions) didn't change: `node scripts/check.mjs mcp-freeze` holds them to their snapshot. How:

- The phone tool knows its address by the connection's editions (`src/mcp/mcp-stable.ts` `atLatest`: no stable edition means `/mcp/latest`). There `phoneStatus whatsapp`, `setupPhone whatsapp` and `phoneStatus templates` open for every company (`whatsappOpenFor(env, company, open)`).
- The sign-up itself is a web page, which has no MCP address. So the link `/mcp/latest` gives carries a proof: `?company=<id>&open=<proof>`, the company id signed with `BETTER_AUTH_SECRET` (`whatsappOpenProof`), valid for 7 days. The page checks it, hands it to its two calls (`/start`, `/done`), and each checks it again. A link from `/mcp` or `/claude/mcp` has no proof, and a proof works only for the company it names. An expired one (or another company's) says so and asks for a new link. A company that the list already opens gets the plain link.

To open WhatsApp to all founders on every address (after the stores): delete the variable from `wrangler.json` (env prod, vars) and deploy. The proof then changes nothing.

## Only a number a text reaches

Meta sends its code to the number by text. The page offers, and the start takes, only a number where a text reaches the founder (`numberTexts` in `whatsapp.ts`, Twilio's `IncomingPhoneNumbers/<sid>.json` of the company's subaccount):

- `capabilities.sms` false: the number takes calls only. The founder reads that WhatsApp needs a number that receives texts, and to ask their AI for one.
- Its `sms_url` goes to no app (the `_none` sink of `phone.ts` `numberUrls`, for example an app whose `"phone"` has no `sms`): the founder reads that the app takes calls only and that their AI can let it take texts.
- Twilio doesn't answer: the page still lists the number, and the start refuses ("try again in a minute"). Nothing is stored in either case.

## Set up (done)

1. **Meta Business Verification of the BV**: done 18 December 2026 (portfolio "Wilmake B.V.").
2. **The Meta app "Firmkit Messages"** (app id `2085864485460916`), in the BV's portfolio, type Business. No "WhatsApp" or "Meta" in its name: founders see it in the popup.
   - WhatsApp product → Become a Tech Provider → **Independent Tech Provider**. App Mode **Live**.
   - Settings → Basic: privacy policy URL `https://firmkit.ai/privacy`, terms `https://firmkit.ai/terms`, data deletion URL `https://firmkit.ai/privacy`, app icon, category Business.
   - Facebook Login for Business → Settings: **Allowed domains for the JavaScript SDK**: `https://openpolsia.com`, `https://firmkit.ai`. "Login with the JavaScript SDK": on.
3. **App Review**: advanced access for `whatsapp_business_messaging` and `whatsapp_business_management`, with the two videos below. Passed before the Twilio ticket. No separate Access Verification step was needed.
4. **Twilio's Partner Solution "Firmkit <> Twilio"** (id `1902358377859524`). After our support ticket, Twilio support requested it on 25 December 2026. Jan accepted it in the Meta app (WhatsApp → Partner Solutions → Accept). It is an agreement: the founder accepts it, not the AI. Active since 26 December.
5. **The Embedded Signup configuration** (id `3069592336708345`): Facebook Login for Business → Configurations, login variation WhatsApp Embedded Signup, WhatsApp Cloud API, only `whatsapp_business_management` and `whatsapp_business_messaging`.
6. **Prod vars** (none is a secret: `wrangler.json`, env prod, vars), live with PR #974 on 26 December:
   - `META_WA_APP_ID`: `2085864485460916`
   - `META_WA_CONFIG_ID`: `3069592336708345`
   - `TWILIO_WA_PARTNER_SOLUTION_ID`: `1902358377859524`
   - `WHATSAPP_TEST_COMPANIES`: Firmkit's own company (above), written as `@ours` (its id is only in `src/platform/brand.ts`, `OUR_COMPANY_ID`)
   - And one prod secret: `META_WA_APP_SECRET`, the Meta app's secret (Settings → Basic), set with `wrangler secret put META_WA_APP_SECRET --env prod` from the clipboard, never typed into a chat. Our server exchanges the popup's code and asks Meta's `debug_token` whether the WhatsApp Business Account the page reports is really the one the founder granted. WhatsApp stays off without it.
7. **Migration** `0143_whatsapp.sql` on prod.

## Still open

- After the MCP store approvals: delete `WHATSAPP_TEST_COMPANIES` and deploy, so every founder can sign up on `/mcp` and `/claude/mcp` too.

## The end-to-end test (26 December 2026)

On Firmkit's own company and its US number:

1. The sign-up through the connect page and Meta's popup worked.
2. The Twilio sender showed OFFLINE, "Something went wrong", for a short while during CREATING. It turned ONLINE within minutes by itself. Wait before you retry.
3. A WhatsApp message from a phone reached the social inbox.
4. A reply through `replySocial` (its approval card) reached the phone.

## Lessons from the test

1. **Meta's popup won't let the portfolio that owns the app sign up as a customer.** Wilmake B.V. owns "Firmkit Messages", so our own tests use another business portfolio. Founders always use their own.
2. **Meta allows 20 WhatsApp numbers per portfolio.** Unverified leftovers count too. Deleting one needs the portfolio owner's Meta password.
3. **Meta sets the display name from the portfolio's name and reviews one name at a time.** A new name can only be submitted after the current review is done.
4. **Meta's code comes as a text to the company's number.** The phone app forwards texts by email. The platform's app mail refuses a from-name with "Firmkit" or "OpenPolsia" in it. That only matters for Firmkit's own company.

### App Review video 1 (passed): sending a message (`whatsapp_business_messaging`)

1. Show the Firmkit dashboard, signed in, a test company with WhatsApp on (`phoneStatus whatsapp`: "on", the number).
2. On a phone (screen mirrored, or a second recording side by side), open WhatsApp and send "Hi" to the company's number.
3. In Claude, connected to Firmkit: "Show my WhatsApp messages": the "Hi" appears in the inbox.
4. "Reply: Thanks, we're open 9 to 5." Approve the reply card.
5. The reply arrives on the phone.

Reviewer note: "Firmkit lets small businesses use their own WhatsApp Business number. A business connects through Embedded Signup; messages arrive in its inbox in Firmkit, and it replies from there after approving each reply. Messages are sent through Twilio, our Partner Solution."

### App Review video 2 (passed): a template (`whatsapp_business_management`)

1. In Claude, connected to Firmkit: "Make a WhatsApp template order_ready: Hi {{1}}, your order is ready to pick up. Utility. Example: Ada."
2. Show the answer: the template's ID, status "received" (sent to Meta).
3. `phoneStatus templates`: the template with its approval status; once approved, "approved".
4. Optional: WhatsApp Manager (business.facebook.com) showing the same template under the test business.

Reviewer note: "Businesses create message templates in Firmkit for messages outside the 24-hour window (order updates, booking reminders). Firmkit submits them for approval through Twilio's Content API and shows the approval status."

## A founder: each company

Needs: the phone on (`setupPhone on`), one Twilio number (`buyPhoneNumber buy`), the owner signed in.

1. Their AI: `phoneStatus whatsapp` gives `https://<site>/whatsapp/connect?company=<id>` (through `/mcp/latest`, for a company outside `WHATSAPP_TEST_COMPANIES`, with `&open=<proof>`).
2. One page (the only web page WhatsApp has: Meta's SDK needs our registered domain): they pick the number (only numbers a text reaches, above) and a display name (their business's own name; Meta reviews it). In our test Meta took the display name from the portfolio's name (lesson 3), so the portfolio should carry the business's name.
3. "Continue with Facebook" opens Meta's popup (60 minutes). They pick or create **their own** Meta business portfolio and WhatsApp Business Account. An agency that is admin of their portfolio can do it for them.
4. Meta asks for the number and texts it a code. The company's phone app passes the text on to the founder by email like any text to the number (so that app must be live); they type the code in the popup. We read no code and keep none.
5. Done: our page registers the number at Twilio (Senders API, the company's subaccount). "CREATING", then "ONLINE" within minutes (`phoneStatus whatsapp`).
6. Messages arrive in the social inbox (network `whatsapp`, kind `dm`). Replies go through `replySocial` and its approval card: free-form within 24 hours of the customer's last message; outside it, an approved template (card `meta: {contentSid, variables}`). Templates: `setupPhone template`, `phoneStatus templates`.

Status, templates and turning it off are tool answers in the founder's AI, never web pages. Off again: `buyPhoneNumber closeWhatsApp` (the founder's yes in the chat, confirm: true) deletes the sender at Twilio and Meta; the number stays. A number with WhatsApp on can't be released until then; closing the phone takes WhatsApp off first.

Rules: a MARKETING template goes only to someone who wrote to the company's WhatsApp before (our record, kept until the phone closes); UTILITY templates and replies follow Meta's rules (the 24-hour window).

Limits: 250 business-initiated conversations a day until Meta verifies the business (Meta's tier for the number; ours at most 1000 a day), 1000 replies a day, 20 new templates a day. Money: Meta's and Twilio's per-message fees land in the subaccount's usage and are charged daily with the phone's usage at + 10%; the phone's daily spend cap and pauses hold for WhatsApp too.
