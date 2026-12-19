# TikTok: the Content Posting API audit (Direct Post)

Until the production app review passes, production runs on the sandbox keys: only the accounts on the sandbox's test list can connect (anyone else gets TikTok's `non_sandbox_target` error), so TikTok shows as "coming soon" (`everyone: false` in `src/platform/business-fit.ts`). Also after it, TikTok takes only private posts from private accounts through our app (`unaudited_client_can_only_post_to_private_accounts`). The audit lifts that. Code: `src/capabilities/social/social.ts` (TikTok section: `creatorInfo`, `postTikTok`, `tiktokOptions`), `src/platform/cards.ts` (`TikTokSettings`, `tiktokMissing`, `tiktokConsent`), the approval card in `src/mcp/mcp-apps.ts`.

App facts: scopes `user.info.basic,video.publish`; Direct Post with `FILE_UPLOAD` (the video from the company's files, sent in chunks); redirect URI `https://firmkit.cc/connect/tiktok/callback` (the only site registered with TikTok: `TIKTOK_SITE`); domain firmkit.cc verified; terms `https://firmkit.ai/terms`, privacy `https://firmkit.ai/privacy`.

## Jan only

1. **Check the production app review** (submitted 6 Dec with the demo video): developers.tiktok.com → Manage apps → the app. Approved: copy the production client key and secret for Claude.
2. **Record the audit video** (below).
3. **Submit the audit**: the app → Content Posting API → Direct Post → apply for the audit (TikTok's "public posting" request).

## 0. Production keys (Claude)

After the production review: `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET` switched to the production pair from the clipboard, `everyone: true` for TikTok in `src/platform/business-fit.ts`, then one private post from Firmkit's TikTok to check. Accounts connected with the sandbox keys connect again (`connectSocial tiktok`).

## 1. How we meet TikTok's UX rules

TikTok checks the posting screen against its content sharing guidelines. Ours is the founder's chat plus the approval card.

| TikTok's rule | Ours |
|---|---|
| Ask `creator_info` before posting; stop when the account can't post | Asked when the founder looks at TikTok (`socialMedia accounts`: `cantPostNow`) and again right before every post, also a scheduled one; a refusal goes back to the founder in our words |
| Show the creator's nickname | `socialMedia accounts` gives it; the AI names the account in the chat. The card says "TikTok" and the account. **Risk:** the card itself doesn't show the nickname; if TikTok asks, Claude adds it to the card |
| Privacy level from the account's own options, no default | `whoCanSee` lists only the account's options; the card holds ("Who can see it on TikTok? Say it in the chat first.") until the founder picks; never a default |
| Comments, Duet, Stitch: off by default; greyed when the account disallows | Off unless the founder turns them on; "off in the account's settings" when `creator_info` disables them (forced off) |
| Max video duration | Checked against `max_video_post_duration_sec`; a longer video is refused before upload |
| Commercial content disclosure: off by default; "Your brand" / "Branded content"; labels | `brand_organic` ("Promotional content") and `brand_content` ("Paid partnership"), both off unless chosen; the card shows the label |
| Branded content can't be private | Refused on the card ("Branded content can't be private on TikTok.") |
| Consent line before posting | The card: "By posting, you agree to TikTok's Music Usage Confirmation." (+ "Branded Content Policy" with branded content) |
| Preview what is posted; the user can edit the caption | The card shows the video and the caption; the founder changes it in the chat (`decideApproval edit`) |
| The creator themselves agrees to each post | A post on a person's own TikTok is approved only by that person, signed in as themselves or through their own AI. Teammates can propose, edit or reject it; their approval is refused and says whose it needs. Checked on our server when it is approved and again on the account right before it goes out, so also for a scheduled post (`tiktokOwnYes` in `social.ts`). A TikTok connected as the company's own is approved by the people who run the company. No posting rule covers TikTok |
| Explicit user action to post; no auto-posting | Only the founder's Approve posts. A scheduled post is approved with its time shown on the card ("Posts Tue 9:00 (Europe/Amsterdam)"); `creator_info` and the settings are checked again at that time, and a mismatch sends the card back to the founder |
| Tell the user it may take a few minutes | The card: "It may take a few minutes to show on the profile."; the post's link when TikTok gives it |
| AI-generated content label | `is_aigc` ("labeled AI-generated") when the founder says so |
| No watermark or added branding | None added; the caption is the founder's text |

## 2. Audit form answers (paste)

- **Company:** Wilmake B.V. (Netherlands). Website `https://firmkit.ai` (the app's domain: `firmkit.cc`, the same service).
- **What the app does:** *"Firmkit lets a small business run its own social accounts from its AI assistant (such as Claude). The owner connects their own TikTok account once. The assistant prepares a video post from the business's own files; the owner chooses who can see it, comments, Duet, Stitch and the commercial content disclosure, sees TikTok's consent line and the video, and only their Approve publishes it (now, or at a time they approved). On a person's own TikTok account only that person can approve, never a teammate. We never choose the audience for them."*
- **Why Direct Post:** the owner reviews the full post in Firmkit and approves it; posting to drafts would make them finish it in the TikTok app.
- **Scopes:** `user.info.basic` (show which account is connected), `video.publish` (the approved video).
- **Expected volume:** small businesses; at most 5 posts a day per TikTok account, however many of its owner's companies use it (`POSTS_PER_DAY.tiktok`), below TikTok's own per-creator cap.
- **Data:** the token (encrypted for the person or the company it belongs to, never logged or shown), the account's open_id and name; deleted on disconnect (and revoked at TikTok), or with the person's account or the company it belongs to.

## 3. Audit video (2–3 minutes)

English UI, captions, no audio. claude.ai with Firmkit; TikTok on a phone or the web to show the result. Before the audit TikTok takes only private posts: record with a private account and pick "only me" in scene 4, with the caption "Private until TikTok's audit; the owner picks any of the account's options after it."

| # | Do | Say (caption) |
|---|---|---|
| 1 | "Connect our TikTok". Open the link (firmkit.cc). TikTok's login and permissions: hold 2 s. Authorize | "The owner connects their own TikTok account." |
| 2 | "What can I post on TikTok?" → the account's nickname, who-can-see options, comments/Duet/Stitch, max length | "creator_info: the account's own options, asked before every post." |
| 3 | "Post videos/launch.mp4 on TikTok: Our new bakery opens Saturday!" → the card holds: "Who can see it on TikTok? Say it in the chat first." | "No default audience: the owner must choose." |
| 4 | "Only me. Allow comments, not Duet or Stitch. It promotes our own business." → the card: video preview, caption, "only me · comments on · duets off · stitches off · promotional", the consent line | "Interactions off unless turned on; the disclosure labels it Promotional content; TikTok's consent line." |
| 5 | Try "make it a paid partnership and private" → refused | "Branded content can't be private." |
| 6 | Approve → "It may take a few minutes to show on the profile." → open the link: the post on TikTok | "Only the owner's Approve publishes it." |
| 7 | Optional: a post scheduled for later, the time on the card | "A scheduled post is approved with its time; TikTok's options are checked again then." |
| 8 | "Disconnect TikTok" | "Disconnecting deletes and revokes the token." |

## After the audit

Nothing to switch: the same keys post publicly. Claude: one public post from Firmkit's TikTok, then the founder skill and /social; /works-with's TikTok line.
