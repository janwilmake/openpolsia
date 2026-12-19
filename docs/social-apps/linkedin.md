# LinkedIn company pages: the Community Management API

Founders post as their company's LinkedIn Page (network `linkedin_page`), next to their own profile (`linkedin`, live). Code: `src/capabilities/social/social.ts` (`SOCIAL_SCOPES.linkedin_page`, `linkedInKeys`, `linkedInPages`) and the Page picker in `social-connect.ts`. Off until `LINKEDIN_PAGES=1`.

LinkedIn grants this API only to an app with **no other product**, so it is a second app; the profile app (`LINKEDIN_CLIENT_ID`) stays as it is.

What the code does with it: sign-in asks `w_organization_social r_organization_admin`; lists the Pages where the member is ADMINISTRATOR (`organizationAcls`, then `organizations` for the names); one Page is stored at once, several get a picker; posts (text, images, a thread folded into the text) as `urn:li:organization:<id>`, the first comment as the organization, deleting a post on request. No comments inbox or analytics for Pages.

## Jan only

1. **Create the app** and verify it from Firmkit's LinkedIn Page (needs a Page admin).
2. **Send the access request**, then later the Standard tier upgrade with the demo video.
3. **Record the demo** with Firmkit's Page.

## 1. The app (10 min)

linkedin.com/developers/apps → Create app:

| Field | Value |
|---|---|
| App name | Firmkit Pages |
| LinkedIn Page | Firmkit's company page (then Settings → Verify: a Page admin approves the link) |
| Privacy policy URL | `https://firmkit.ai/privacy` |
| App logo | `public/logo-512.png` |

Auth tab → Authorized redirect URLs:

```
https://firmkit.ai/connect/linkedin_page/callback
https://firmkit.cc/connect/linkedin_page/callback
https://openpolsia.com/connect/linkedin_page/callback
```

## 2. Request access (15 min)

Products tab → **Community Management API** → Request access. Paste:

- **Legal name / address:** Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, Netherlands (KvK 42216559). Website `https://firmkit.ai`.
- **Use case:** *"Firmkit lets a small business run its own social accounts from its AI assistant (such as Claude). An administrator of the company's LinkedIn Page connects it once. The assistant drafts posts for the Page; each post is published only when the administrator approves it in Firmkit, now or at the time they chose. We use w_organization_social to publish the approved post (text, images) and its first comment as the organization, and to delete a post when the administrator asks. We use r_organization_admin only to list the Pages the member administers, so they pick the one to connect. We don't read followers, members' data or messages, and we don't post without the administrator's approval."*
- **Scopes:** `w_organization_social`, `r_organization_admin`.
- **Volume:** small businesses; at most 10 posts a day per company and Page (`POSTS_PER_DAY`).
- **Data:** the token (encrypted for the company it belongs to, never logged or shown), the Page's id and name. Deleted on disconnect or when the company is deleted; the token is revoked at LinkedIn.

When the first (development) tier is granted, Claude sets `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET` (from the clipboard, Auth tab) and `LINKEDIN_PAGES=1`, so the demo can be recorded on prod.

## 3. Demo video (2 minutes, for the Standard tier upgrade)

English UI, captions, no audio needed. claude.ai with Firmkit connected.

| # | Do | Say (caption) |
|---|---|---|
| 1 | Type "Connect our LinkedIn company page". Open the link | "Firmkit runs a small business's social accounts from its AI assistant." |
| 2 | LinkedIn's sign-in and consent screen with both permissions: hold 2 s. Allow | "An administrator of the Page signs in; LinkedIn shows the permissions." |
| 3 | Firmkit's page picker lists the Pages the member administers; pick Firmkit | "r_organization_admin: only to list the Pages they administer." |
| 4 | "Post on our LinkedIn page: We're hiring a part-time designer. First comment: Apply at firmkit.ai/jobs" → the approval card → Approve | "Nothing is posted until the administrator approves." |
| 5 | Open the link: the post and the first comment on the Page, as the organization | "w_organization_social: the approved post, as the Page." |
| 6 | "Delete that LinkedIn post" → confirm → it's gone | "The administrator can delete it from Firmkit." |
| 7 | "Disconnect the LinkedIn page" | "Disconnecting deletes the token and revokes it at LinkedIn." |

Upload it with the Standard tier upgrade form (Products → Community Management API → its access page).

## After Standard

Nothing to switch (already on). Claude: one approved post on Firmkit's Page, then the founder skill and /social.
