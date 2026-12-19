# Google Business Profile: API access, then the client

Reviews (and replying to them) in the social inbox, and updates posted to the profile. Code: `src/capabilities/social/social-gbp.ts`, `inbox-gbp.ts`. Off ("Not available yet: Google Business Profile API access pending") until `GBP_CLIENT_ID` and `GBP_CLIENT_SECRET` are set. Callback `https://<host>/connect/gbp/callback`; scope `https://www.googleapis.com/auth/business.manage`.

The full checklist (quota check, the access form, the client, quota limits, what isn't built) is **[docs/gbp-api-access.md](../gbp-api-access.md)**. Status (19 December 2026): access was asked on 19 December, from a Google account that manages a verified profile of 60+ days (the form requires one). Google says 7 to 10 business days, and not to send a second request. The account management API is enabled in the project; the other two aren't yet.

## Jan only

1. **Check the quota** (gbp-api-access.md §1): Requests per minute 300 = granted, 0 = not yet (send the form in §2 if it was never sent).
2. **Create the OAuth client** once granted (§3.2) and press Copy for each value.
3. **Add the scope** to Data access, and submit verification if Google asks (together with YouTube's when that is still open: [youtube.md](youtube.md)).

## After access is granted (in order)

| # | Who | What |
|---|---|---|
| 1 | Jan | Data access → add `https://www.googleapis.com/auth/business.manage`. Justification: *"Business owners connect their own Business Profile location to read their reviews and reply to them, and to publish updates, each only after the owner approves it in Firmkit. Nothing else is read or changed."* |
| 2 | Jan | Credentials → OAuth client ID → Web application "Firmkit Business Profile"; redirect URIs `https://firmkit.ai/connect/gbp/callback`, `https://firmkit.cc/connect/gbp/callback`, `https://openpolsia.com/connect/gbp/callback` |
| 3 | Claude | `GBP_CLIENT_ID`, `GBP_CLIENT_SECRET` from the clipboard (`pbpaste \| npx wrangler secret put ... --env prod`), clipboard cleared |
| 4 | Jan + Claude | `connectSocial gbp` on Firmkit, sign in with the Google account that manages a verified location, pick it in the chat (`connectSocial pick`) |
| 5 | Claude | Its reviews in `socialInbox`; one reply and one update approved and checked on the profile |
| 6 | Claude | The founder skill and /social; /works-with's Google Business line (`google-business` in `src/platform/business-fit.ts`) |

If Google marks `business.manage` as needing verification, founders see its "unverified app" screen (at most 100 accounts) until it is verified, as with YouTube today.
