# Pinterest: the app, Trial, then Standard access

A Pin with an image from the company's files, on the board the founder picked, linking to the card's link (`?ref=pinterest`). Code: `src/capabilities/social/social-pinterest.ts`. Scopes `boards:read,pins:write,user_accounts:read`. Off until `PINTEREST_CLIENT_ID` and `PINTEREST_CLIENT_SECRET` are set; with Trial access, `PINTEREST_SANDBOX=1` does the sign-in, the boards and the Pins in Pinterest's [sandbox](https://dev.pinterest.com/docs/developer-tools/sandbox/) (only the account sees them). Its tokens and boards are separate from the real ones, and it takes no video Pins.

## Jan only

1. **Create the app** with Firmkit's Pinterest business account.
2. **Record the demo** (below).
3. **Request Standard access** with it.

## 1. The app (10 min)

A Pinterest business account for Firmkit (or convert one: Settings → Account management). Then developers.pinterest.com → My apps → Connect app:

| Field | Value |
|---|---|
| App name | Firmkit |
| Company website | `https://firmkit.ai` |
| Privacy policy | `https://firmkit.ai/privacy` |
| Redirect URIs | `https://firmkit.ai/connect/pinterest/callback`, `https://firmkit.cc/connect/pinterest/callback`, `https://openpolsia.com/connect/pinterest/callback` |
| What it does | *"Firmkit lets a small business run its own social accounts from its AI assistant (such as Claude). The owner connects their Pinterest business account and picks a board. The assistant prepares a Pin (an image from the business's own files, a title, a description and a link to their site); it is created only when the owner approves it."* |
| Scopes, why | `user_accounts:read`: show which account is connected. `boards:read`: list the owner's boards once, so they pick one. `pins:write`: create the approved Pin on that board. |

Pinterest reviews it for **Trial** access (days). Then Claude sets `PINTEREST_CLIENT_ID`, `PINTEREST_CLIENT_SECRET` (from the clipboard) and `PINTEREST_SANDBOX=1`.

## 2. Demo video (2 minutes)

First a board in the sandbox, because one made on pinterest.com isn't there:

1. In Terminal on the Mac, paste this without pressing Enter: `printf 'Authorization: Bearer %s' "$(pbpaste)" | curl -sS -X POST https://api-sandbox.pinterest.com/v5/boards -H @- -H 'Content-Type: application/json' -d '{"name":"Bakery ideas"}'`
2. developers.pinterest.com → My apps → the app → Manage → Configure → Generate Access Token: environment **Sandbox**, Generate token, copy it. It works for 30 days.
3. Back in Terminal, press Enter: it reads the token from the clipboard and doesn't show it. The answer has the board's id and name. A 401 or 403: the token isn't a sandbox one, or may not make boards.

With one board Firmkit takes it at once. For the picker in scene 2, make a second: arrow up, another name ("Cafe"), Enter.

English UI, captions, no audio. claude.ai with Firmkit.

| # | Do | Say (caption) |
|---|---|---|
| 1 | "Connect our Pinterest". Open the link: Pinterest's consent screen with the three scopes. Allow | "The owner connects their own Pinterest business account." |
| 2 | Firmkit's board picker: pick "Bakery ideas" | "boards:read: only to pick the board." |
| 3 | "Pin photos/bread.jpg on Pinterest: title 'Sourdough every morning', link firmkit.ai" → the approval card: image, title, text, link → Approve | "Nothing is pinned until the owner approves." |
| 4 | Open the Pin (sandbox until Standard access) | "pins:write: the approved Pin, on the chosen board." |
| 5 | "Disconnect Pinterest" | "Disconnecting deletes the tokens, and the owner sees where to remove the app at Pinterest." |

## 3. Standard access (10 min)

developers.pinterest.com → My apps → the app → **Upgrade** (Standard access): the same description, the video, expected volume "small businesses; at most 10 Pins a day per Pinterest account (`POSTS_PER_DAY`)". About 1–2 weeks.

## After Standard

Claude removes `PINTEREST_SANDBOX` (accounts connected in the sandbox connect again); one real Pin from Firmkit's account; founder skill and /social; /works-with's Pinterest line.
