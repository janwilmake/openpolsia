# Meta App Review: the social inbox

What to submit so founders can read and answer Instagram, Facebook Page and Threads comments, mentions and DMs. Code: `src/capabilities/social/social-meta-inbox.ts`. Nothing changes for users until `META_INBOX=1`.

## Before you start

1. **Business Verification** of the BV in Meta Business Manager (Security Center). Advanced Access to the Page and messaging permissions needs it; the review is refused without it.
2. The publishing review currently open: let it finish first. These permissions go in a second submission.
3. Set the secrets (Worker): `META_WEBHOOK_VERIFY_TOKEN` (any 32+ random characters). Then `META_INBOX=1`. With it, sign-in asks the new permissions and `/connect/meta/webhook` answers.
4. If Facebook Login for Business is used (`META_LOGIN_CONFIG_ID`), add the four Page permissions to that configuration too: its permissions replace the scope we ask.
5. Connect the test accounts again so they grant the new permissions (listSocialAccounts shows an `inbox` hint while one is missing).

## Webhooks (App Dashboard → Webhooks)

Callback URL `https://openpolsia.com/connect/meta/webhook`, Verify Token = `META_WEBHOOK_VERIFY_TOKEN`.

| Product | Object | Fields |
| --- | --- | --- |
| Facebook Page | Page | `feed`, `mention`, `messages` |
| Instagram (Instagram Login use case) | Instagram | `comments`, `mentions`, `messages` |
| Threads use case | Threads | `replies`, `mentions` |

Each app signs its own events: Pages with the Meta app secret, Instagram with the Instagram app secret, Threads with the Threads app secret. An event signed by another app is logged ("signed by another app's secret") and not filed.

Each Page and Instagram account is subscribed on connect (`subscribed_apps`). Threads needs nothing per account.

## Permissions and use-case text

Paste per permission. Same one-paragraph context for each: *"Firmkit runs a small business's social accounts from the founder's AI assistant. The founder connects their own Instagram professional account, Facebook Page or Threads profile. Incoming comments, mentions and messages appear in the founder's inbox; every answer is written or approved by the founder before it is sent."*

**Instagram (Instagram Login)**
- `instagram_business_manage_comments`: read comments and mentions on the business's own posts and reply to them as the business, and send one private reply to a commenter.
- `instagram_business_manage_messages`: read DMs sent to the business and answer them within 24 hours of the customer's last message; send a private reply to a comment.

**Facebook Page**
- `pages_manage_engagement`: reply to comments on the Page's posts as the Page.
- `pages_read_user_content`: read visitors' comments and posts on the Page, so the founder sees them in the inbox.
- `pages_messaging`: answer Messenger messages to the Page within 24 hours of the customer's last message, and send a private reply to a comment. No message tags are used.
- `pages_manage_metadata`: subscribe the Page to our webhook, so new comments and messages arrive.

**Threads**
- `threads_read_replies`: read replies to the business's own threads.
- `threads_manage_replies`: reply to those replies as the business.
- `threads_manage_mentions`: see posts that mention the business, and reply to them.

## Screencast (one per network, 1–2 minutes, English UI, captions)

1. Firmkit dashboard: Connect Instagram (or Facebook, Threads). Meta's dialog lists the new permissions; allow them.
2. From a second (test) account: comment on the business's post, mention the business, send it a DM.
3. In Claude (the founder's AI) ask "what's new in my social inbox?" The comment, the mention and the DM appear.
4. Reply to the comment. Show the reply on the post in the Instagram/Facebook/Threads app.
5. Instagram and Facebook: send a private reply to a comment. Show it arriving as a DM on the test account. Then answer that DM from the test account and reply to it in Firmkit (inside 24 hours).
6. Show the approval step: nothing is sent until the founder confirms.
7. Disconnect the account in Firmkit; mention the data deletion callback URL.

## Rules we keep (say so if asked)

- DMs only within 24 hours of the person's last message; no `HUMAN_AGENT` or other tags.
- One private reply per comment, within 7 days.
- No automated messages without the founder's approval; no bulk or promotional messaging.
- Webhook payloads are signed (`X-Hub-Signature-256`, checked before anything is read) and treated as untrusted data.
