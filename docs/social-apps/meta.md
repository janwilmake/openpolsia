# Meta: one app review for Instagram, Facebook Pages and Threads

One submission: posting, the inbox (comments, mentions, DMs, "comment → DM"), views per post and deleting Threads posts. Code: `src/capabilities/social/social-meta.ts` (sign-in, posting, numbers, delete, Meta's callbacks), `social-meta-inbox.ts` (webhook), `inbox-meta.ts` (answers). Replaces the old `docs/meta-app-review-inbox.md`.

The scopes come from the code: `META_SCOPES` always, and with `META_INBOX=1` also `META_INBOX_SCOPES` and `META_EXTRA_SCOPES` (views, Threads delete). So `META_INBOX=1` must be on for the recording and the review.

## Jan only

1. **Business Verification** of Wilmake B.V.: done 18 December 2026 (Advanced Access needs it).
2. **Test accounts and the screencast** (below): Meta's dialogs need Jan's login.
3. **Submit.**

## 1. The app (15 min)

Use the Meta app that holds the Threads use case (its Threads app ID is `THREADS_APP_ID` on prod). The portfolio "Wilmake B.V." owns it since 19 December 2026. Add the use cases it misses:

- **Manage messaging & content on Instagram** (Instagram API with **Unified Login**: new apps can't use the older Instagram Login). It signs in with the Meta app's own ID and secret and a configuration, whose ID becomes `INSTAGRAM_LOGIN_CONFIG_ID`.
- **Manage everything on your Page** (Facebook Login for Business). The app's ID and secret become `META_APP_ID`, `META_APP_SECRET` (Pages and Instagram).
- **Engage with customers on Messenger from Meta**: only for `pages_messaging`, which the Page use case doesn't have.

Under each use case → Permissions and features, add every permission of section 3 ("Ready for testing"); Instagram's come with the configuration below.

**The Instagram configuration** (made 19 December 2026, ID `1861433915102343`; to make it again: Use cases → Manage messaging & content on Instagram → Customize → API setup with Unified login → Configure your app → Create new configuration; the tab only shows when a business portfolio owns the app, so move the app to the portfolio "Wilmake B.V." first). Edit permissions: exactly `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_messages`, `instagram_manage_insights`; take out `ads_management`, `ads_read` and the ad account. Token: System-user access token that never expires (we don't renew it). Use this configuration, then as Redirect URL `https://firmkit.cc/connect/instagram/callback` (any of the three); all three hosts are in the list below, which must match exactly.

If the dashboard won't add these to the Threads app, make one Business app "Firmkit" in the BV's portfolio with the Instagram and Page use cases, and submit the Threads permissions from the Threads app the same day, with the same texts and video.

**App settings → Basic**

| Field | Value |
|---|---|
| App domains | `firmkit.ai` `firmkit.cc` `openpolsia.com` |
| Privacy policy URL | `https://firmkit.ai/privacy` |
| Terms of service URL | `https://firmkit.ai/terms` |
| User data deletion | Data deletion callback URL: `https://firmkit.ai/connect/meta/data-deletion` |
| Category | Business and pages |
| App icon | `public/logo-1024.png` with the white made transparent (Meta refuses a white background); set on 19 Dec |
| Website (Add platform) | `https://firmkit.ai` |

**Callbacks.** Three hosts each: `firmkit.ai`, `firmkit.cc`, `openpolsia.com`.

| Where | Redirect URIs | Deauthorize / uninstall | Data deletion / delete |
|---|---|---|---|
| Facebook Login for Business → Settings (Pages and Instagram) | `https://<host>/connect/facebook/callback` and `https://<host>/connect/instagram/callback` | `https://firmkit.ai/connect/meta/deauthorize` | `https://firmkit.ai/connect/meta/data-deletion` |
| Threads → Settings | `https://<host>/connect/threads/callback` | same (Uninstall callback URL) | same (Delete callback URL) |

Each callback checks Meta's `signed_request` with that app's secret, deletes every stored account of that user on that network (tokens, ids, names, a Page choice in progress; its inbox messages and numbers within 24 hours), and answers with a status page `https://firmkit.ai/connect/meta/deletion/<code>`.

**To check with the first real connection:** Instagram's token belongs to the founder's business portfolio, not to a person, and Meta doesn't document which user id its callbacks then name. We match the token's own id (`/me`, else `debug_token`'s user, kept as `owner_id`) and the Instagram account's id. (The first real sign-in, 19 December 2026, got no number as `/me`'s id; the log line "instagram sign-in: /me has no number as id" says what kind of answer came, without its values.) Connect the test account, remove the app in Business settings → Integrations → Connected apps, and see that the account goes here; if not, fix it before submitting.

**Webhooks** (App Dashboard → Webhooks). Callback URL `https://firmkit.ai/connect/meta/webhook`, Verify token = `META_WEBHOOK_VERIFY_TOKEN` (Claude makes it and copies it to the clipboard).

| Product | Object | Fields |
|---|---|---|
| Facebook Page | Page | `feed`, `mention`, `messages` |
| Instagram (Unified Login) | Instagram | `comments`, `mentions`, `messages` |
| Threads | Threads | `replies`, `mentions` |

All of it set on 19 December 2026 (Threads: the objects Moderate and Interaction, with also `delete` and `publish`, which we ignore). **Meta sends real events only once the app is published**, also for testers; before that only the dashboard's test events. **Threads sends none until our permissions have Advanced Access** (Meta's Threads webhooks page; a real reply on 19 December 2026 indeed didn't come). Until then the cron asks Threads for replies and mentions itself, every 15 minutes, for the companies in `META_TEST_COMPANIES` only (`inbox-threads-read.ts`); once that is unset it reads nothing and the webhook takes over.

Pages and Instagram accounts are subscribed on connect (`subscribed_apps`); Threads needs nothing per account. Each event is checked against its own app's secret (`X-Hub-Signature-256`; Pages and Instagram: the Meta app's, Threads: its own) before it is read.

**Claude, before the recording:** `META_APP_ID`, `META_APP_SECRET`, `INSTAGRAM_LOGIN_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN` and `META_INBOX=1` on prod; migrations `0141_social_inbox.sql` and `0142_meta_inbox.sql` applied. **`META_TEST_COMPANIES` goes on first**: the ids (comma-separated) of "Firmkit Review" and "Firmkit". Until "Firmkit Review" exists (section 2) only Firmkit's; its id is added before Jan connects. Only those companies can then connect Instagram, Facebook and Threads; everyone else still reads "pending approval", since Meta would refuse them.

## 2. Test accounts (20 min)

- A **test Facebook Page** "Firmkit Review Cafe", owned by Jan.
- A **test Instagram professional account** in a business portfolio Jan manages, with **Allow access to messages** on (Instagram app: Settings → Messages and story replies → Message controls → Connected tools), and its **Threads profile**. While the app is in development it needs the **Instagram Tester** role (App roles; accept it in Instagram on the web: Settings → Website permissions → Apps and websites → Tester invites). Meta's test users don't work for this login.
- A **second, personal account** (Instagram + Facebook + Threads) to comment, mention and DM from in the video. On Threads it needs the **Threads Tester** role too (App roles; accept it in the browser, signed in as that account: threads.com → Settings → More settings → Website permissions → Invitations): before the approval Meta's `/mentions` returns only mentions made by a tester of our app ([Meta's docs](https://developers.facebook.com/docs/threads/threads-mentions/)). Replies come in without it.
- An Instagram mention arrives as ids only. Firmkit asks Meta for its text, and for a post who wrote it (`mentioned_media`, `mentioned_comment`); Meta gives no author for a comment and no link for either.
- A **reviewer login**: `meta-review@firmkit.ai` with a random password, in the secret `REVIEW_LOGIN_2` (`src/platform/review-login.ts`; no codes, and the other reviewers' `REVIEW_LOGIN` stays untouched). Jan signs in with it on firmkit.ai (Other, the address, the password), names the company "Firmkit Review", connects the test Page, Instagram and Threads to it once and uploads one photo as `photos/review.jpg`, so reviewers can try everything without Meta passwords of ours. They use their own Claude account: Google can ask a shared one for a code, and Claude's terms don't allow sharing an account.

Passwords go in 1Password and only into Meta's form, never in this repo.

## 3. Permissions and texts

Context, the same first line for each: *"Firmkit lets a small business run its own social accounts from its AI assistant (such as Claude). The owner connects their own Instagram professional account, Facebook Page or Threads profile. The assistant drafts posts and replies; nothing is published or sent until the owner approves it."*

Meta wants one successful API call per permission within 30 days before submitting, and logs it up to 2 days later (the request button stays grey until then): connect the test accounts and run every scene once, at least 2 days before submitting. Request Advanced Access for each. "Scene" is the screencast scene that shows it (upload the same video to each).

**Instagram**
- `instagram_basic` (scenes 1, 4): Read the professional account's id and username, to show the owner which account is connected and to publish to it.
- `instagram_content_publish` (4): Publish the photo, video or carousel posts the owner approved in Firmkit to their own account.
- `instagram_manage_comments` (6, 7, 8): Show comments on the business's own posts, and the comments and captions of others that mention the business, in the owner's inbox, reply to them as the business after the owner approves each reply, and send one private reply to a commenter.
- `instagram_manage_messages` (6, 8): Show DMs sent to the business, and answer them within 24 hours of the customer's last message, each answer approved by the owner. Private replies to comments.
- `instagram_manage_insights` (5): Show the owner the views and shares of their own posts, next to likes and comments, so they see what worked.

**Facebook Page**
- `pages_show_list` (2): List the Pages the owner manages so they pick the one Firmkit posts to.
- `pages_read_engagement` (2, 5): Read the Page's name and the reactions, comments and shares of its own posts, to show the owner how a post did. `pages_manage_posts` depends on it.
- `pages_manage_posts` (4, 9): Publish the text, link or photo posts the owner approved to their Page, and delete one when the owner asks.
- `pages_manage_engagement` (7): Reply to comments on the Page's posts as the Page, after the owner approves the reply; add the owner's first comment to their own post.
- `pages_read_user_content` (6): Read visitors' comments and posts on the Page, so the owner sees them in their inbox.
- `pages_messaging` (6, 8): Answer Messenger messages to the Page within 24 hours of the customer's last message, and send one private reply to a comment. No message tags; every message is approved by the owner.
- `pages_manage_metadata` (2, 6): Subscribe the Page to our webhook on connect, so new comments and messages arrive in the inbox.
- `read_insights` (5): Show the owner the impressions of their own Page posts.
- The feature **Business Asset User Profile Access** (6): Show the owner the name of the person who wrote to their Page in Messenger, instead of a number. Asked once when a message comes in, kept with the message for less than 30 days. (Without it the inbox shows the number; Instagram gives the username with the permissions above.)

**Threads**
- `threads_basic` (3, 4): Read the profile's id and username, to show which profile is connected and to publish to it.
- `threads_content_publish` (4): Publish the text, image, video or carousel posts (and their thread of replies) the owner approved.
- `threads_read_replies` (6): Show replies to the business's own threads in the owner's inbox.
- `threads_manage_replies` (7): Reply to those replies as the business, after the owner approves each one.
- `threads_manage_mentions` (6, 7): Show posts that mention the business, and reply to them after approval.
- `threads_manage_insights` (5): Show the owner the views, likes, replies, reposts and quotes of their own threads.
- `threads_delete` (9): Delete a thread (and the replies posted with it) when the owner asks Firmkit to.

## 4. Screencast (one video, ~5 minutes)

English UI everywhere. No audio needed: each scene gets an on-screen caption (the "say" line). Left: claude.ai with Firmkit (the founder). Right, from scene 6: the personal account on a phone (mirrored) or a second browser.

| # | Do | Say (caption) |
|---|---|---|
| 0 | Firmkit's home page, then claude.ai with Firmkit connected | "Firmkit: a small business runs its social accounts from its AI assistant. Nothing is posted or sent without the owner's approval." |
| 1 | Type "Connect our Instagram". Open the link Claude gives. Meta's dialog: log in with Instagram, pick the business portfolio and the test account, hold 2 s on the permissions. Allow. Firmkit's "Connected" page | "The owner connects their own Instagram professional account and sees each permission." |
| 2 | "Connect our Facebook Page". Facebook's dialog: pick "Firmkit Review Cafe", allow. Firmkit's page picker if it shows | "pages_show_list lists the owner's Pages; Firmkit subscribes the chosen Page to new comments and messages." |
| 3 | "Connect our Threads" → Threads' dialog → Allow | "The same for Threads." |
| 4 | "Post this photo on Instagram, Facebook and Threads: Fresh bread from 7 tomorrow!" with a photo from the company's files. The approval card shows the text, photo and networks. Click Approve. Open each link: the post is live | "The assistant drafts; only the owner's Approve publishes." |
| 5 | "How did my posts do?" → the numbers per network (likes, comments, shares, views) | "Insights: the owner sees views of their own posts." |
| 6 | Personal account: comment on the Instagram post, mention @the business, send it a DM; comment on the Page's post, message the Page in Messenger; reply to the thread, mention the profile on Threads. Then in Claude: "What's new in my social inbox?" — all of them listed | "Comments, mentions and DMs arrive by Meta's webhook in the owner's inbox." |
| 7 | "Reply to the Instagram comment: Yes, gluten-free too!" → card → Approve. Show the reply under the post. Same on the Facebook comment and the Threads reply | "Each public reply is approved by the owner first." |
| 8 | "Send a private reply to the Facebook comment: I sent you our price list." → Approve. Show it arriving in Messenger on the personal account. Answer it there; in Claude reply to that DM and approve. Same on Instagram | "One private reply per comment, within 7 days. DMs only within 24 hours of the customer's last message." |
| 9 | "Delete the Threads post" → confirm → the post is gone. Same for the Facebook post | "The owner can delete their own posts from Firmkit." |
| 10 | "Disconnect Instagram" → done. Optional: remove the app in Business settings → Integrations → Connected apps; Firmkit notes the deletion | "Disconnecting deletes the tokens and messages. Meta's deletion callback: firmkit.ai/connect/meta/data-deletion." |

## 5. Reviewer instructions (paste)

> Firmkit is used from an AI assistant. To test:
> 1. Sign in to https://claude.ai with your own account (a free one works).
> 2. Open https://claude.ai/customize/connectors: Add, Add custom connector, https://firmkit.ai/mcp, Continue, Add.
> 3. Connect it. On Firmkit's sign-in page choose Other, type the email address below and click "Email me a link". For this address a password field opens instead, and no email is sent. Enter the password, sign in and allow Claude.
> 4. New chat: "Use Firmkit. What's in my social inbox?" The company "Firmkit Review" has a test Instagram account, Facebook Page and Threads profile connected.
> 5. Comment on, mention or message those accounts from your test user, ask again, then "Reply to the newest comment: thanks!" and click Approve on the card. "Send a private reply to that comment" works on Facebook and Instagram.
> 6. "Post photos/review.jpg on Instagram, Facebook and Threads with the text: Hello from the review", then Approve. "How did my posts do?" shows the numbers; "Delete the Threads post" deletes it.
> 7. To connect your own account: "Connect Instagram" (or Facebook, Threads) and open the link.
>
> Login: (the address and password, from 1Password)

## 6. Data handling answers

- **Processors with access to Platform Data:** Cloudflare, Inc. (hosting, database and file storage: tokens, inbox messages); Resend (email delivery: a colleague's approval email and a failed-post email can include a post's text).
- **Responsible entity:** Wilmake B.V., the Netherlands (README: shared answers).
- **Requests from public authorities in the last 12 months:** none. Tick only the policies that are true; nothing beyond the privacy page is written down.
- **What we store and why:** the access token (sealed for the person or the company it belongs to, never logged or shown), the account's id, name and handle, the granted permissions; comments, mentions and DMs that came to the account, and our posts' numbers (less than 30 days: `src/capabilities/social/social-retention.ts`); our own posts' ids and links. Only to show the owner their inbox and numbers and to publish or send what they approved.
- **Deletion:** `connectSocial disconnect` deletes the tokens at once and that account's messages and numbers within 24 hours (retried by a cron until done); deleting a company or the account deletes all; Meta's deauthorize and data deletion callbacks do the same.
- **Rules we keep:** DMs only within 24 hours of the person's last message, no `HUMAN_AGENT` or other tags; one private reply per comment, within 7 days; nothing automated without the owner's approval, no bulk or promotional messaging; Graph calls with `appsecret_proof`; webhook payloads signed and treated as untrusted data.

## After approval

1. Jan: App Mode → **Live**.
2. Claude: first see a real Threads reply arrive by the webhook (`npx wrangler tail --env prod`: "meta webhook: filed threads 1"; the inbox alone proves nothing, we read it ourselves too), then delete `META_TEST_COMPANIES`, which also stops reading Threads ourselves (every company can connect), and set the three networks to `everyone` in `src/platform/business-fit.ts`; then the public pages that still say "waiting for Meta" or "soon": `src/platform/pages/capabilities.ts`, `guides.ts` and `for-doors.ts`.
3. Claude: keys stay as set; `META_LOGIN_CONFIG_ID` only if a Facebook Login for Business configuration is used (then its permissions must include all the Page permissions above: they replace our scope).
4. Claude: one approved post and one reply per network from Firmkit's own accounts; founders connected before get a hint to connect again (`socialMedia accounts` shows it).
