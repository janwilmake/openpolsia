# WhatsApp: Meta Tech Provider through Twilio

Each company gets WhatsApp Business on its own Twilio number; messages land in the social inbox (network `whatsapp`) and replies go out after approval. We are an Independent Tech Provider; Twilio is our Partner Solution. The full checklist, with both video scripts and reviewer notes, is **[docs/whatsapp-tech-provider.md](../whatsapp-tech-provider.md)**. This page is the order and who does what.

Status: built, off. Until the values below are set, WhatsApp answers "Not available yet: WhatsApp onboarding pending."

## Jan only

1. **Business Verification** of Wilmake B.V. (the same one Meta's social review needs: do it once, [meta.md](meta.md)).
2. **Record the two videos** (scripts in the checklist, ~1 minute each, no audio) and submit App Review for `whatsapp_business_messaging` and `whatsapp_business_management`.
3. **Approve Twilio's partner request** in the Meta app (WhatsApp → Partner Solutions → Accept) after the Twilio support ticket.

## Steps (in order)

| # | Who | What | Minutes |
|---|---|---|---|
| 1 | Jan | Business Verification of the BV (Security Center), if not done | 15 |
| 2 | Jan | New Meta app "Firmkit" (type Business, the BV's portfolio), WhatsApp product → Become a Tech Provider → Independent Tech Provider. Basic settings: privacy `https://firmkit.ai/privacy`, terms `https://firmkit.ai/terms`, data deletion `https://firmkit.ai/privacy`, icon `public/logo-1024.png`, category Business. Facebook Login for Business → allowed JS SDK domains `https://openpolsia.com`, `https://firmkit.ai`; Login with the JavaScript SDK on. App Mode **Live** | 15 |
| 3 | Jan | Twilio Console → Help → new ticket "Part 2: Connect your Meta app to the Twilio Partner Solution" with the Meta App ID. When Twilio answers: Meta app → WhatsApp → Partner Solutions → **Accept**, reply on the ticket, copy the Partner Solution ID | 10 |
| 4 | Jan | Facebook Login for Business → Configurations → Create: WhatsApp Embedded Signup; WhatsApp Cloud API; only `whatsapp_business_management` and `whatsapp_business_messaging`. Copy the Configuration ID | 5 |
| 5 | Claude | `META_WA_APP_ID`, `META_WA_CONFIG_ID`, `TWILIO_WA_PARTNER_SOLUTION_ID` (wrangler.json, env prod, vars); the secret `META_WA_APP_SECRET` from the clipboard (Jan presses Copy in Settings → Basic); migration `0143_whatsapp.sql`; deploy | – |
| 6 | Claude + Jan | Firmkit's own company and number (the phone on and one number: TODO.md "12 Phone"): `phoneStatus whatsapp`, sign up through the link (the BV's own business: no advanced access needed yet), message it from a phone, answer in the inbox | 10 |
| 7 | Jan | The two videos on that setup, then App Review → `whatsapp_business_messaging` and `whatsapp_business_management` → Submit; afterwards Access Verification | 30 |

The order differs from the checklist's: the videos need a working sign-up, so the Partner Solution and the configuration come first (Meta normally allows both before App Review for the app's own business; if it refuses, record with Meta's test number and say so in the reviewer note).

Meta's App Review takes about 5 working days, then Access Verification; Twilio 1–2 working days.

## Video tool names (as the founder's AI sees them)

- Status and the sign-up link: `phoneStatus whatsapp`. Templates: `setupPhone template`, `phoneStatus templates`. Off: `buyPhoneNumber closeWhatsApp` (with the founder's yes).
- Messages: `socialInbox`; replies: `replySocial` and its approval card.
