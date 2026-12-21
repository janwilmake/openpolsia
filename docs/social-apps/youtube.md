# YouTube: Google's app verification and YouTube's audit

YouTube works today (`YOUTUBE_CLIENT_ID` on prod), with two limits:

1. **Google's OAuth verification** is missing for the sensitive scopes: founders see "Google hasn't verified this app" and at most 100 accounts can connect. Fixed by part A.
2. **YouTube's API audit** is missing: every upload from an unaudited project is locked private, whatever the founder chose (the answer says so). Fixed by part B.

Code: `src/capabilities/social/social-youtube.ts`, settings in `post-settings.ts`. Scopes: `https://www.googleapis.com/auth/youtube.upload` and `https://www.googleapis.com/auth/youtube.readonly`; offline access, PKCE. Callback `https://<host>/connect/youtube/callback`.

## Jan only

1. **Search Console**: firmkit.ai verified (TODO.md) by an owner of the Google Cloud project, so it can be an authorized domain.
2. **Record the demo video** and upload it to YouTube as unlisted.
3. **Submit** in the Verification Center, then the YouTube audit form.

## A. Google OAuth verification (40 min)

Google Cloud console → the project with the YouTube client → **Google Auth Platform**.

**Branding**

| Field | Value |
|---|---|
| App name | Firmkit |
| User support email | Jan's |
| App logo | `public/logo-512.png` (120×120 is enough; a logo also needs verification) |
| Application home page | `https://firmkit.ai` |
| Privacy policy | `https://firmkit.ai/privacy` (with "Google and YouTube" in section 5: Limited Use, YouTube's terms) |
| Terms of service | `https://firmkit.ai/terms` |
| Authorized domains | `firmkit.ai`, `firmkit.cc`, `openpolsia.com` |
| Developer contact | Jan's |

**Clients → the YouTube client → Authorized redirect URIs**: `https://firmkit.ai/connect/youtube/callback`, `https://firmkit.cc/connect/youtube/callback`, `https://openpolsia.com/connect/youtube/callback`.

**Data access → the scopes, with these justifications**

One field for all scopes, 1,000 characters (saved at Google 19 Dec 2026):

> Firmkit helps small businesses run their company from their AI assistant, including its social accounts. Owners connect their own YouTube channel.
>
> youtube.upload: uploads the one video the owner chose from their company's files, with the title, description and visibility (public, unlisted or private) they set. Each upload is a card a person approves: for a person's own channel only that person, for a business's channel its owner or an admin. They see the video, title, description and visibility, then approve that one upload on a Firmkit confirm page (or in their chat with the one-time code of that card, only if they turned that on themselves). Their AI assistant can draft the card but never approves a YouTube upload: posting rules don't cover YouTube. We don't edit or delete videos.
>
> youtube.readonly: reads the connected channel's id and name (channels.list, mine=true), to show which channel is connected. Nothing else is read.
>
> Narrower scopes don't work: youtube.upload can't read the channel's id and name, and youtube.readonly is the narrowest scope that can. Tokens are stored encrypted, used only for this, and deleted and revoked when the owner disconnects (unless another company here keeps that channel).

If Google Business Profile access is granted by then, add `https://www.googleapis.com/auth/business.manage` in the same submission ([google-business.md](google-business.md)).

**Demo video** (2 minutes, unlisted on YouTube, English): Google asks to see the consent screen with the app's name, the client ID in the address bar, and each scope in use.

| # | Do | Say (caption) |
|---|---|---|
| 1 | firmkit.ai home page, then claude.ai with Firmkit | "Firmkit: a small business runs its social accounts from its AI assistant." |
| 2 | "Connect our YouTube channel". Open the link: Google's consent screen. Zoom on the address bar (`client_id=...`) and on the two scopes. Continue | "OAuth consent: youtube.upload and youtube.readonly." |
| 3 | Firmkit's "Connected" page with the channel's name | "youtube.readonly: only the channel's id and name." |
| 4 | "Post videos/launch.mp4 on YouTube, title 'Our new bakery', unlisted" → the approval card: title, video, "Unlisted" → Approve | "The owner chooses who can see it, and approves the upload." |
| 5 | Open the link on YouTube: the video | "youtube.upload: the one video they approved." |
| 6 | "Disconnect YouTube"; myaccount.google.com/permissions shows how to remove access | "Disconnecting deletes the tokens and revokes Google's grant (unless another company here keeps that channel)." |

**Verification Center → Prepare for verification → Submit.** Google may write with questions; answers come from this page.

### Google's answer of 21 December 2026, and what changed

Google didn't approve the scopes as submitted (mail to jan@wilmake.com, 21 Dec 07:55 UTC), for two reasons: (1) an MCP server, API or AI connector that lets outside agents act on YouTube is not allowed by section III.I.15 of the YouTube API Services Developer Policies, and (2) uploads without the user's approval of each one (III.I.2, III.C.3, III.E.3.d). They asked to remove YouTube from the connector, **or** to require the user's approval of every upload, then update the home page and privacy policy and reply with the links.

What we did: a posting rule never covers YouTube (`ruleGap` and `cleanRuleInput` in `post-rule.ts`; `RULE_NETWORKS` keeps `youtube` only because it is the enum in the MCP schema, frozen during the store reviews: take it out when that freeze ends). Every upload is approved by a person on Firmkit's confirm page: on somebody's own channel only that person (`tiktokOwnYes` in `social.ts`, as for TikTok; `OWN_YES_NETWORKS`), on a company's channel its owner or an admin. There were no posting rules on prod when this changed (21 Dec). Privacy (section 5, both versions) says so. Firmkit is not an API for other apps: no other app or developer gets YouTube data or actions through it; the owner's own assistant only drafts a card for them.

## B. YouTube API audit (20 min, after or next to A)

Form: "YouTube API Services – Audit and Quota Extension" (support.google.com/youtube/contact/yt_api_form). Answers:

- **Organization:** Wilmake B.V.; website `https://firmkit.ai`; the project number (IAM & Admin → Settings).
- **Use:** uploads only (`videos.insert`, resumable) and the owner's own channel (`channels.list mine=true`). No search, no analytics, no data of other channels.
- **How users see it:** the founder's AI; each upload is a card the channel owner approves; links to the video on YouTube.
- **Quota:** the default is enough for now: uploads count in the project's video upload bucket (100 a day by default), shared by every company here, held under it by our cap `youtube_upload`. Ask for more only when founders use it.
- **Compliance:** privacy page names YouTube's Terms of Service and Google's Privacy Policy and the way to revoke access (section 5, "Google and YouTube"); tokens deleted on disconnect and revoked; no YouTube data stored beyond the channel id and name and our videos' ids.
- **Demo:** the same unlisted video as part A.

## After approval

Nothing to switch (same client). Claude: one public upload from Firmkit's channel, check it isn't locked private; founder skill and /social; /works-with's YouTube line.
