# X: DMs (X Chat)

Posts, replies and mentions on X are live. DMs are built and off. X moved DMs to X Chat (end-to-end encrypted); the old DM endpoints stop on 31 December 2026 and only `/2/chat/*` stays. Code: `src/capabilities/social/inbox-x-dm.ts`, `xchat-kit.ts`, `xchat-config.ts`, X's own encryption kit in `src/vendor/chat-xdk/`. Test: `node scripts/check.mjs xchat`. X's documentation: https://docs.x.com/xchat (Connected apps).

## What X costs, and who pays

X bills every request of our app (https://docs.x.com/x-api/getting-started/pricing, read 26 December 2026). From `X_CHARGED` (`src/capabilities/social/x-price.ts`: 1 February 2027) the company pays X's price + 10% from its wallet (`x-costs.ts`, ledger kind `x_reads`; test: `node scripts/check.mjs x-costs`).

| What | X's price | The company pays | Started by |
| --- | --- | --- | --- |
| A post, each of a thread, a first comment | $0.015 | $0.0165 | the founder's approval, or the planned time |
| ... with a link, or a quote (its link) | $0.20 | $0.22 | the same |
| A reply to a post that mentions or quotes the account, also from the inbox ("summoned") | $0.010 | $0.011 | the founder's approval |
| Alt text of an image | $0.005 | $0.0055 | with the post |
| A DM | $0.015 | $0.0165 | the founder's approval |
| A post read: numbers, the post a card quotes or answers | $0.005 | $0.0055, once a UTC day | the AI, or the founder |
| ... who wrote that post, for the name on the card (not for numbers, not for the account's own) | $0.010 | $0.011, only a name the company doesn't know yet | the same |
| Who liked and reposted | $0.005 the post, $0.001 a person (lower bound) | $0.0055 and $0.0011, already now | the AI |
| A new mention for the inbox | $0.005 | $0.0055 | our hourly cron |
| ... who wrote it (also a DM), for the name in the inbox | $0.010, once a UTC day a person | $0.011, only a name the company doesn't know yet | our hourly cron |
| A DM event for the inbox | $0.010 | $0.011 | our hourly cron |
| The look at a newly connected account; its X Premium, for a long text or a video (`GET /2/users/me`) | $0.010 a profile on the list; the console billed none of 13 (28 December 2026) | nothing | us |
| Is a post up that X didn't answer for (`x-landed.ts`, `GET /2/users/:id/tweets`: the account's own posts since that try, usually 0 to 2) | $0.005 a post | nothing | us |
| Deleting a post | $0.005 or $0.010 (the list has both kinds) | nothing | the founder |
| Uploading images and video | not on the list; the console billed none | nothing | with the post |

**Expansions.** Since 22 November 2026 X bills each object that a request's `expansions` add as a read of its own: a post, media, poll or place $0.005, a user $0.010 ([X's announcement](https://devcommunity.x.com/t/inform-x-api-ppu-expansions-update/279110), 23 October 2026). X's staff [answered](https://devcommunity.x.com/t/ppu-expansions-per-resource-rate-for-media-poll-place-and-owned-read-eligibility-for-get-2-users-id-tweets/279443) (28 October): each once a UTC day, as every resource; at $0.001 only in the owned reads of the account that owns the app, never for a founder's account. Fields (`tweet.fields`) cost nothing more, as we read it: X's pages speak only of objects. So we ask for no expansions at all; a new one fails `node scripts/check.mjs x-costs` (it looks for the word in all of `src/`, also inside a URL).

- **Names** (Jan, 30 December 2026: the founder pays them) are asked apart, `GET /2/users?ids=` ($0.010 a user, X's list; `x-read.ts` `readXNames`), once per poll for mentions and DMs together, and for the post a card quotes or answers. Only of people the company doesn't know, and not for a message too old to keep (29 days). A name bought is kept for 29 days from when X gave it (`x-known.ts`, `social_x_name` in the company's object; we may keep it at most 30), whatever happens to its message; then it goes, also from the messages and cards it was copied to (`social-retention.ts`), and is read again when needed. A disconnect of the account takes its names along. Booked per name X returned, once per X account, person and UTC day; a failed call costs nothing. The inbox's names count in its $3 a month. No credit or month left: the message or card comes without the name (the inbox shows X's id), and the account's note says so; it isn't filled in later, the person's next message has it.
- Whose post a mention answers or quotes comes from its own fields (`in_reply_to_user_id`; for a quote, the name in its link, against the account's name as the mentions in `entities` give it with our id: the stored handle is only as new as the last sign-in). Where they don't say it (no name in the link, no mention with our id, our stored name after a rename), an answer may be tried: X refuses it if the post isn't ours, and the charge is given back. Still wrong: once our current name is known, a quote whose link has any other former name than the stored handle counts as someone else's (after two renames, or an old link after a rename and a new sign-in); so can a quote when X leaves the id out of the mention that gives our name. We then refuse the answer unless the post also names the account on purpose; the founder answers it in the X app. A post card (`x-parent.ts`) knows only the stored handle: after a rename it can refuse an answer to a post that uses the new name, until the founder connects X again.

A mention by someone new so costs us $0.015 and the company $0.0165 from the start date; the inbox's $3 a month is about 181 of those, or 545 mentions by people it knows.

Check in X's Developer Console after the first weeks: a delete, a profile of who liked, and that a name asked by id costs $0.010. The console's Usage page counts expansions; its Analytics page, by endpoint, doesn't.

Every read uses only credit that is there and never starts a recharge of the card (a post may); an X account in two companies pays a read once a day, by the first that reads. The cron's reads cost at most $3 a month per company (`X_INBOX_MONTH_MICROS`); then the inbox's note says why and they wait: of the mentions waiting the newest 60 are read (`X_BURST`), over as many polls as the credit needs, the older ones never, and the note says so. Until the start date we pay: at most 10 posts with a link a day per person's companies, 200 for the platform.

## Who liked and reposted a post

`socialMedia engagement` (`postEngagement`, `src/capabilities/social/x-engagement.ts`; test: `node scripts/check.mjs x-engagement`): first the post (`GET /2/tweets/:id`, author_id and counts: one post read), then one page (100) of `GET /2/tweets/:id/liking_users` and of `/retweeted_by` per call, never more (X bills each profile read); a list X counts as empty isn't asked. Likes need the `like.read` scope, asked on connect since this was added, of every account but an invited colleague's (never read); an X connection made before it gets the reposters and a line to connect X again. Only the connection's own posts are read (checked by author_id): another account's post stops after the post read, with neither list asked. Nothing is stored; the follow-up is on X itself (a reply or post the founder approves), never a lookup of these people elsewhere. Limits: 30 calls and 1,000 profiles a day per X account and per owner's companies, 10,000 profiles for the platform (`x_people`). Money: what X returned (the post $0.005; each profile $0.001, the lower bound of X's pay-per-use list, which also has User: Read at $0.010: to check in X's Developer Console after the first real calls) + 10% from the company owner's wallet, one ledger row per call (kind `x_reads`, "X reads" on /billing), a post's reads once per UTC day as X counts them; a wallet that can't pay the most a call can cost gets one line and nothing more is read (`src/capabilities/social/x-price.ts`). No review at X: `like.read` is a standard OAuth 2.0 scope of the app's Read permission.

## How it works

- X has no review for this: an app with "Read and write and Direct message" permission, and an X Chat key of **the X account that owns the app**.
- A founder connects X and allows DMs. From then on X's apps also lock each new 1:1 chat key for our app's key, so our server can read and answer. The founder never gives a key or a PIN.
- So the owner's key, together with a founder's token, opens that founder's chats. It is only a secret of the Worker. The same account can't be one founders' customers write to: an owner can't be a connected account of its own app.
- A chat from before the connection can't be read: the inbox says someone wrote. It can be read after their next message made a new key, or after an answer from here (that makes one).
- Each chat with news gets a row in `social_x_chat` (migration 0183, no text, no keys) and is read in turn, the longest waiting first. The row goes only once the inbox has its messages. What X doesn't give, or the day's reads don't cover, stays and comes later; the account's note says so. A chat X doesn't give for two weeks gets one line in the inbox that says so.
- Only a founder's sign-in for the company's own account asks for DMs: a colleague's, a contributor's or a person's own account (connected once for all their companies) never does.
- Not covered: edits people make later, groups, attachments (the inbox says there is one), message requests (the founder accepts them in X; the account's note says so).

## Switches

Migration 0183 must be on prod first: without it no DM is read (posts and mentions go on).

Off until all four are set on prod: `X_CHAT_KEYS` (the key, 64 bytes in base64: secret), `X_CHAT_KEY_VERSION`, `X_CHAT_OWNER_ID`, `X_CHAT_APP_ID` (the app's numeric id, not the client id). Any of them gone turns DMs off again: no DM scopes asked, nothing read or sent, mentions and posts go on.

## Jan only

1. **Choose the X account that owns the app.** Today the app "Firmkit" (33715119) is under Jan's own developer account. Advice: a separate X account only for the app (e.g. `@firmkit_app`), never Jan's own (a new key there breaks its old chats, and its key would be on our server) and not `@firmkit_ai` (it could then not answer its own DMs here).
2. With that account: sign in to https://console.x.com, accept the developer terms, buy a little credit.
3. Say yes to Claude making the app's keys there (client ID and secret, the X Chat key).

## Claude, after that

1. In the new account's project: an app "Firmkit", type web app, permission **Read and write and Direct message**, the three callbacks `https://<site>/connect/x/callback` (firmkit.ai, firmkit.cc, openpolsia.com).
2. Make the X Chat key on this machine with the kit (`generateKeypairs`, `exportKeys`), register its public half (`POST /2/users/{owner}/public_keys`, the owner's own token), and put the private half on prod straight from the script, never printed. **No script for this yet.**
3. `X_CLIENT_ID` and `X_CLIENT_SECRET` of the new app on prod, then the four switches. **Every founder connects X again**: tokens of the old app stop working with the new client. Tell the founders who have X connected first.
4. Test with Firmkit's own account: a DM from another account, read it in the inbox, answer it, see it on their side. Check on the live API what is assumed from the documentation: the conversation list's `start_time` goes by the last message, event ids are in order of time, which events come without a sender, whether `newest_event_id` can be newer than what the events page gives, a conversation id has the lower user id first; and look at Cloudflare's limits per cron run (requests, D1 queries) with many busy accounts.
5. Read X's usage page: the listed prices are $0.010 per DM event read and $0.015 per DM sent, and X doesn't say whether `/2/chat/*` uses them. Limits: 200 DM events read a day per company (`X_DM_READS_PER_DAY`), 3,000 for the platform (`x_dm_read`, about $30 at that price), 10 answers a day per account.

## Before it opens to founders

- The sign-in asks for DMs of every X account connected as the company's, also when that is really a founder's own. Decide whether reading DMs should be a choice of its own.
- The privacy paragraph ([README](README.md), "Before the first submission") must be live: it names messages.
- Texts that say X has no DMs: `skills/grow/social.md` ("X DMs are answered in the X app"), `src/platform/pages/guides.ts` (INBOX_NETWORKS and the networks line), `src/platform/pages/compare.ts`, `src/platform/pages/capabilities.ts`, `src/platform/business-fit.ts`; and the exception for X in `scripts/social-inbox-test.ts` (public pages promise DMs only where they work).
