# Polsia comparison

6 December 2026. What Polsia ships, what we have, and what Jan decided. Polsia's side is from [polsia.com/changelog](https://polsia.com/changelog) (read 6 Dec 2026) and the widget list of Polsia's dashboard (seen 6 Dec 2026, signed in). Our side is from the code and [TODO.md](../TODO.md) on the same day; social networks from `NETWORK_STATUS` in `src/platform/pages/capabilities.ts`. The public page is [/vs/polsia](https://openpolsia.com/vs/polsia) (`vsPolsia` in `src/platform/pages/guides.ts`).

## Polsia's changelog

| Date (2026) | Entry |
|---|---|
| 3 Sep | TikTok: writes the caption, composes a short video from the company's context, posts once or Daily / Weekdays / Weekly |
| 7 Sep | Instagram: writes the caption, creates the image, on a schedule |
| 16 Sep | Facebook Pages: image or video, generated or from the Media Library, on a schedule. A Page only; the owner connects it |
| 21 Sep | Pinterest: pick a board, image or video, on a schedule. "Joins X, Instagram, Facebook, TikTok, and YouTube Shorts" |
| 15 Oct | Better landing page design: from the founder's idea, inspired by real-world reference designs, motion and video, automatic visual QA by screenshots, protected core files, most live in under 10 minutes. New companies only |
| 21 Oct | Manage your domain (domains bought through Polsia): status, key dates, edit DNS, transfer to another registrar (5 to 7 days; the site keeps working until then) |
| 10 Nov | Test mode for payments (a test card) |

## Polsia's dashboard widgets

Polsia (her mood and current work); Routines (on a clock); Website (domain, versions, secrets); Tasks board; Business (numbers, Stripe); Teams (invite teammates); Documents. Marketing: Twitter, Instagram, TikTok, YouTube Shorts, Pinterest, Facebook, LinkedIn, each "on your cadence"; Google Business (local search visibility and reviews, turned into an action plan); Email (support, outreach, newsletter); Cold Outreach (finds prospects and emails them, replies to the inbox); Media (images and video for every channel); Meta Ads (campaigns, budgets, creatives). A dashboard background picture.

## Side by side

| | Polsia | OpenPolsia / Firmkit (6 Dec 2026) |
|---|---|---|
| Social networks | X, Instagram, Facebook Pages, TikTok, YouTube Shorts, Pinterest, LinkedIn | Live: LinkedIn profile, X, Bluesky, Threads, Mastodon, Telegram, Discord. Waiting: LinkedIn company pages (API approval), Instagram and Facebook Pages (coded; Meta temporarily blocks linking our app to the business portfolio, so no app review yet), TikTok (sandbox: private posts until the review, submitted 6 Dec), YouTube (Google's testing), Pinterest (app approval). Reddit built, not offered |
| Posting | Once or on a cadence (Daily / Weekdays / Weekly) | Every post is a card the founder approves; scheduled posts go out at the approved time, so a week can be approved in one sitting (#192) |
| Media | Generates images and video for every channel | None generated; the founder's own images and videos by upload link |
| Landing page | Designed from the idea, reference designs, motion, screenshot QA, new companies | Recipe (#214, merged): a design direction from the idea, CSS motion, screenshots on desktop and phone before every promote, at most 3 rounds of fixes |
| Domains | Bought through Polsia; DNS, dates, transfer out | The founder's own domain, connected (Cloudflare or a few records). Buying through Cloudflare Registrar: in progress |
| Payments test mode | Since 10 Nov, with a test card | From the start: test mode in previews; live writes wait for the founder's click |
| Routines | On a clock | The founder's own Claude routines: scheduled, or started by events (`setRoutineTrigger`: email, sign-up, payment, error); weekly review |
| Email | Support, outreach, newsletter | Company inbox, `answer-email` skill (drafts, `draftReply`), newsletter with double opt-in (`sendToList`) |
| Cold outreach | Finds prospects, emails them, replies to the inbox | The founder's AI finds business prospects with its own web search (grow skill) and writes each email; the platform finds first contacts by itself and caps them (20 a day per company, one per address in 30 days), adds the opt-out line, stops after a no, a bounce or a complaint, and pauses a company's outreach on bounces; replies tagged in the inbox. No prospect database of our own |
| Google Business | Local visibility and reviews, an action plan | Not built (a kit in `research/tools-roi.md`) |
| Ads | Meta Ads; ads from a shared account, 20% fee on ad spend (polsia.com/terms) | None |
| Teams | Invite teammates | Colleagues connect their own social accounts by invite and approve their posts by email (#196). No shared seats |
| Tasks, documents, numbers | Tasks board, Documents, Business | `listTasks`, the company's files, `overview` and `getAnalytics`, Stripe |

## Decisions (Jan, 6 Dec 2026)

- **No autopilot for posts.** No standing approval: every post is approved. A scheduled week can be approved in one sitting.
- **No media generation for now:** store review risk (the Claude directory) and cost.
- **Cold outreach: yes.** Personal emails, at most 20 a day per company, an opt-out line, replies to the company inbox. Prospects are found by the founder's own AI. A recipe (skill + template) on the platform's caps.
- **Google Business Profile API:** apply for access now (Jan, 6 Dec), build later.
- **Meta Ads:** after the Meta block is lifted.
- **Domain sales** through Cloudflare Registrar: in progress.
