# Social apps: every network's application

The code is built for all of them. What's left is each network's approval. One file per network, written so Jan only pastes, records and clicks Submit. Claude sets keys and switches (the /passwords skill: clipboard, never typed in a chat).

| Network | Unlocks | Jan's steps (minutes) | Wait (typical) | Status (19 Dec) |
|---|---|---|---|---|
| [Meta](meta.md): Instagram, Facebook Pages, Threads | Posts on all three for every founder; comments, mentions, DMs and "comment → DM" in the inbox; views per post; deleting Threads posts | Test accounts (20); screencast (60); paste texts, Submit (20) | Review 1–3 weeks | Built. Wilmake B.V. verified 18 Dec and owns the app; every permission is ready for testing and the Instagram configuration exists. Threads: test accounts only. Instagram, Facebook: no keys on prod. App review not submitted |
| [WhatsApp](whatsapp.md) (Meta Tech Provider, Twilio) | A WhatsApp Business number per company, in the inbox | New Meta app (15); 2 videos (30); Twilio ticket + Accept (10) | Review ~5 working days; Twilio 1–2 days | Built, off |
| [LinkedIn pages](linkedin.md) | Posts as a company page | Second app (10); access form (15); demo video (20) | Days to weeks per tier | Built, off. Denied 11 Dec (they couldn't verify the BV); appeal sent 18 Dec |
| [X DMs](x.md) | Reading and answering X DMs (posts and mentions are live) | Choose and make the X account that owns the app (15) | None: X has no review for it | Built, off: waits for that account |
| [TikTok](tiktok.md) | Public posts (now: test accounts only, and private) | Check the production review (5); audit form + video (30) | 1–4 weeks | Production review submitted 6 Dec; audit not yet |
| [YouTube](youtube.md) | No "unverified app" screen or 100-user cap; public videos | Consent screen + scope texts + video (40); YouTube audit form (20) | 1–4 weeks each | Live; branding verified, scopes not yet; uploads private |
| [Pinterest](pinterest.md) | Pins on a board | Create the app (10); Standard access + video (20) | Trial: days; Standard: 1–2 weeks | Trial access, keys and callbacks on prod (sandbox) since 18 Dec; Standard not asked |
| [Google Business](google-business.md) | Reviews and replies in the inbox; updates | Quota check (5); after access: OAuth client (10) | Days to 2 weeks | Built; no sign that access was ever asked: check the quota, then send the form |
| [Reddit](reddit.md) | A post in the subreddit the founder named | Send the form (10), once | Reddit answers only when it fits | Built, off; the form is ready to send |

Not here: Unipile (off for now: plans/social-and-ads.md in the Firmkit company files).

## Before the first submission (all networks check these)

1. **Privacy page**: reviewers (Meta, Google, TikTok, Pinterest) read it, and today it has one line on social accounts. Jan OKs this paragraph, then Claude adds it to `/privacy` (both `public/privacy.html` and `public/privacy-2027-02-01.html`, section 5, replacing "Your own accounts ..."). It only describes what the code already does, so no notice (terms rule: notice only for changes worse for users).

   > **Your social accounts.** When you connect a social account, to a company or to your own account (such as LinkedIn, X, Instagram, a Facebook Page, Threads, TikTok, YouTube, Pinterest or Google Business Profile), we keep its access tokens (encrypted), its id, name and handle, and what you allowed. We use them only for what you ask and approve: publish a post, answer a comment or message, read the comments, mentions, messages and reviews that come to that account, and your own posts' numbers. An account connected to your own account can be used in full by every company you are in, also by the other people there, until you disconnect it or leave; only you approve a post on your own TikTok. Comments, messages, reviews and post numbers are kept less than 30 days. We don't sell this data, use it for ads or train AI models on it. Disconnect an account and we delete its tokens at once and what we read from it within 24 hours, and revoke our access where the network allows; removing our app in the network's own settings does the same. Our use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Uploading to YouTube uses YouTube API Services: connecting a channel means you agree to [YouTube's Terms of Service](https://www.youtube.com/t/terms); [Google's Privacy Policy](https://policies.google.com/privacy) applies, and you can remove our access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

2. **firmkit.ai** in Search Console (TODO.md, Jan): Google's verification needs every authorized domain verified.
3. **Callback URLs** at each network, for all three sites: `https://firmkit.ai/connect/<network>/callback`, the same on `firmkit.cc` and `openpolsia.com`. The code makes links on all three (`SOCIAL_SITES` in `src/capabilities/social/social.ts`): LinkedIn, X, Meta, YouTube and Pinterest have them since 19 December 2026, so a new app needs all three before its keys go on prod. TikTok stays on `https://firmkit.cc/connect/tiktok/callback` only.

## Shared answers

- Company: Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, Netherlands (KvK 42216559).
- Website `https://firmkit.ai`, privacy `https://firmkit.ai/privacy`, terms `https://firmkit.ai/terms`. Logo: `public/logo-1024.png` (`logo-512.png` where smaller is asked).
- One sentence: *"Firmkit lets a small business run its own social accounts from its AI assistant (such as Claude): the assistant drafts posts and replies, and nothing is published until the owner approves it."*
- How it works for every network: the founder's AI calls `connectSocial`, the founder opens the link signed in to Firmkit and signs in at the network. A post is a card (`requestApproval` kind post) that only the founder's approval publishes (their click on the post's confirm link, which `decideApproval` and the approvals view give them; or their yes in the chat with "Confirm in the chat" on), now or at the time they approved. Only with the owner's posting rule (`decideApproval postingRule`, turned on by their own click with their passkey, never by a yes in the chat) does the owner's own AI approve its own posts, on the networks the rule names, from the accounts the owner connected and the members' own (they are told when they connect one and when they join); never on TikTok, an invited colleague's account, or one through Unipile. On a person's own TikTok only that person approves a post, whoever proposed it. `socialMedia posts` lists what went out, with its numbers; `socialInbox` and `replySocial` read and answer comments and DMs, each answer approved the same way. `connectSocial disconnect` deletes the tokens and revokes them where the network allows.
- Whose an account is: a person's own (connected once to their Firmkit account, usable in every company they are in, until they disconnect it or leave) or one company's (a Page, a channel, a brand's account). The page says which before the sign-in.
- Tokens are sealed for the person or the company the account belongs to, never logged, never shown to the AI or on a page. Everything a network sends is treated as outside text.

## After each approval (Claude)

Keys and switch on prod, one approved post and one reply from Firmkit's own accounts, then the founder skill and /social updated, and the network's line in `src/platform/business-fit.ts` (/works-with).
