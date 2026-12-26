# WhatsApp: Meta Tech Provider through Twilio

Each company gets WhatsApp Business on its own Twilio number; messages land in the social inbox (network `whatsapp`) and replies go out after approval. We are an Independent Tech Provider; Twilio is our Partner Solution. The full checklist, with the test, its lessons, both video scripts and reviewer notes, is **[docs/whatsapp-tech-provider.md](../whatsapp-tech-provider.md)**. This page is the order and who did what.

Status: live since 26 December 2026 (PR #974). Since 27 December 2026 (PR #986, and the follow-up that dropped its wait) every founder may sign up through `/mcp/latest`: it is Jan's own unpromoted test address, so it doesn't wait for Meta (WhatsApp) to become a listed sub-processor on 16 January 2027 (Jan: "that address never needs to wait for dpa notices and such"). Through `/mcp` and `/claude/mcp`, which are under store review and unchanged, only Firmkit's own company may (`WHATSAPP_TEST_COMPANIES`); any other company sees "Not available yet" there. After the MCP store approvals: delete that variable and deploy. The sign-up takes only a number that receives texts, with an app that takes them: Meta sends its code by text.

## Steps

| # | Who | What | Done |
|---|---|---|---|
| 1 | Jan | Business Verification of Wilmake B.V. | 18 Dec 2026 |
| 2 | Jan | Meta app "Firmkit Messages" (app id `2085864485460916`, type Business, the BV's portfolio), WhatsApp product → Independent Tech Provider, basic settings, allowed JS SDK domains `https://openpolsia.com`, `https://firmkit.ai`, App Mode Live | before the ticket |
| 3 | Jan | App Review for `whatsapp_business_messaging` and `whatsapp_business_management`, with the two videos. Passed; no separate Access Verification step was needed | before the ticket |
| 4 | Jan | Twilio support ticket. Twilio requested the Partner Solution "Firmkit <> Twilio" (id `1902358377859524`) on 25 Dec; Jan accepted it in the Meta app. An agreement: the founder accepts it, not the AI. Active | 26 Dec 2026 |
| 5 | Jan | Embedded Signup configuration `3069592336708345` | done |
| 6 | Claude | Prod vars `META_WA_APP_ID`, `META_WA_CONFIG_ID`, `TWILIO_WA_PARTNER_SOLUTION_ID`, `WHATSAPP_TEST_COMPANIES` (wrangler.json, env prod, vars); the prod secret `META_WA_APP_SECRET`; migration `0143_whatsapp.sql`; PR #974 | 26 Dec 2026 |
| 7 | Claude + Jan | End-to-end test on Firmkit's US number: sign-up through the popup, an inbound message in the social inbox, a reply through `replySocial` on the phone | 26 Dec 2026 |
| 8 | Claude | Open to all founders on `/mcp/latest` (its link carries a signed proof for the page), open at once since 27 Dec 2026, without waiting for Meta's listing on 16 Jan 2027 (an unpromoted test address); the sign-up refuses a number a text doesn't reach (calls-only, or its app takes no texts); PR #986 | 26 Dec 2026 (open since 27 Dec 2026) |
| 9 | Claude | Open to all founders on `/mcp` and `/claude/mcp`: delete `WHATSAPP_TEST_COMPANIES` | after the store approvals |

In the test the Twilio sender showed OFFLINE, "Something went wrong", for a short while during CREATING, then turned ONLINE by itself within minutes.

## What the test taught us

- Meta's popup won't let the portfolio that owns the app (Wilmake B.V.) sign up as a customer. Our own tests use another portfolio; founders always use their own.
- Meta allows 20 WhatsApp numbers per portfolio. Unverified leftovers count; deleting one needs the owner's Meta password.
- Meta sets the display name from the portfolio's name and reviews one name at a time. A new name waits until the current review is done.
- Meta's code comes as a text to the company's number, which the phone app forwards by email. The platform's app mail refuses a from-name with "Firmkit" or "OpenPolsia" in it. That only matters for Firmkit's own company.

## Tool names (as the founder's AI sees them)

- Status and the sign-up link: `phoneStatus whatsapp`. Templates: `setupPhone template`, `phoneStatus templates`. Off: `buyPhoneNumber closeWhatsApp` (with the founder's yes).
- Messages: `socialInbox`; replies: `replySocial` and its approval card.
