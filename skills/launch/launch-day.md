# Launch day

A launch is one day where the founder tells everyone at once, then two weeks of directories and follow-up. You prepare everything; the founder posts from their own accounts: by the share links, or by approving a post card (`requestApproval` kind post) that posts from the accounts they connected (`connectSocial`; the grow skill, Posting). Never say you posted.

## Share links

`socialMedia shareLinks` gives, per channel, the live address tagged ?ref=<channel> (getAnalytics counts each as a source) and, where the network has one, a link that opens the post filled in. Pass the post as text, without the link (it is added). One call per post; channels as they should show in analytics (x, linkedin, producthunt, newsletter, podcast-name). Use the tagged address everywhere else too: bios, directory listings, email signatures, replies.

## Where to post, by business type

All free to list. Many sell a faster or featured slot: never needed. Read each place's rules first: many ban self-promotion, links in posts or AI-written text. Write in the founder's voice and let them edit.

- **Everyone**: the founder's own LinkedIn, X, Bluesky and Threads; a personal message to 20 people who should know (friends who fit the buyer, past colleagues, old clients); their email signature; WhatsApp or Signal groups they are already in.
- **Software, SaaS, AI tools**: Product Hunt (the day starts 00:01 Pacific; tagline up to 60 characters; the maker writes the first comment), Show HN on Hacker News (only for something people can try now, no sign-up wall; title "Show HN: <name> – <what it does>"), Indie Hackers, BetaList (pre-launch, a queue of weeks), Uneed, Microlaunch, Peerlist Launchpad, SaaSHub, AlternativeTo (as an alternative to a known product), Reddit r/SideProject and r/alphaandbetausers.
- **Developer tools, open source**: Show HN, DevHunt, a GitHub repo with a clear README, a post on dev.to, and the awesome-lists of the field (a pull request).
- **Digital products** (templates, courses, e-books): the tool's own gallery (Notion, Figma Community, Framer), Product Hunt, the subreddit of the buyer's job or hobby, Pinterest for visual products.
- **Newsletter, content**: the founder's networks, a guest post or swap with a newsletter of the same audience, the subreddit or forum of the topic, LinkedIn for B2B topics.
- **Local services**: Google Business Profile, Apple Business Connect and Bing Places (free; Google verifies the address by postcard or video), the neighbourhood Facebook groups and Nextdoor, the directory customers in that country use (ask the founder which one).
- **Physical products**: Instagram and TikTok (the founder's account, video of the product in use), Pinterest, the subreddit of the hobby, local markets and shops.
- **B2B services, consulting**: a personal LinkedIn post (it reaches more than a company page), personal email to 20 people in the network, from the founder's own mailbox, the Slack or Discord communities of the buyer's field (their promotion channel only).

Pick 3 to 5 that fit; more is noise. Save the list with dates in the "Growth log".

## Checklist

**The week before**

- The page says who it's for, what they get and the price; the buy or sign-up button works: `testApp`, `testAppWrite` on the form, a test payment (payments.md).
- Legal pages live and linked in the footer (legal.md).
- Title, description and a share image (og:title, og:description, og:image) on the home page, so links show a card.
- A thank-you page after sign-up or payment, with one next step (share it, reply to the email).
- The posts: one per network, written for it (no copy-paste between networks), each from `socialMedia shareLinks`. A launch email to the sign-ups: a newsletter to those who confirmed (grow skill, "Launch to your list"). `sendMail` reaches at most 20 sign-ups a day, so for a short list, the warmest first, starting a few days before.
- The day: a weekday the founder has free to answer comments all day.

**The day**

- Product Hunt first (00:01 Pacific), then Show HN, then the founder's own networks, each with its tagged link.
- Never ask for upvotes: Hacker News bans it and Product Hunt penalises it. Ask for feedback.
- Answer every comment and email within the hour. Draft answers for the founder; real facts only.
- Midday and evening: `getAnalytics` (sources; today is included) and `stripeStatus`; fix what breaks (`appLogs`).

**The two weeks after**

- Day 1: thank everyone who helped; write the results per channel in the "Growth log" (visitors, sign-ups, sales by source).
- Submit to the slow directories of the list, one or two a day.
- Follow up personally with the sign-ups of launch day.
- The grow skill takes over from there.
