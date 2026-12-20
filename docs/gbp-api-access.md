# Google Business Profile API: access and setup

The `gbp` network (src/capabilities/social/social-gbp.ts) stays "Not available yet: Google Business Profile API access pending" until `GBP_CLIENT_ID` and `GBP_CLIENT_SECRET` are set. Set them only after Google has granted access.

## Which project and client

- Project: the Google Cloud project that already holds the YouTube client (`YOUTUBE_CLIENT_ID`). Its consent screen, brand and verified domains are reused.
- Client: a new OAuth client in that project, used only for Business Profile, so its grants stay apart from YouTube's.
- We never revoke a GBP grant at Google. One Google user may manage locations connected to several companies here, and a revoke would cut off all of them. A disconnect deletes the tokens here; the founder removes the access at myaccount.google.com → Security → Third-party connections.

## 1. Check whether access is granted

Cloud console, the project above:

1. IAM & Admin → Settings: note the **project number**.
2. APIs & Services → Library: enable **My Business Account Management API**, **My Business Business Information API** and **Google My Business API** (v4: reviews and updates).
3. APIs & Services → Enabled APIs → each of these → **Quotas**. If "Requests per minute" is **0**, access isn't granted yet. If it's **300**, it's granted.

## 2. Request access (if the quota is 0)

1. Open https://developers.google.com/my-business/content/prereqs and use its **access request form** ("Application for Basic API Access"; it opens https://support.google.com/business/workflow/16726127). Sign in with the account that manages the profile; the last "Continue" sends it.
2. Fill it in:
   - The project number from step 1.
   - The email of a Google account that owns or manages a **verified** Business Profile that has been active for 60+ days.
   - A website that names the business and matches that profile.
   - Use case: "Business owners connect their own profile to read and reply to their reviews and to publish updates, only after they approve each one."
3. Google answers by email, usually within a few days to two weeks. Then check the quota again (step 1.3).

## 3. Once granted

1. APIs & Services → OAuth consent screen → Data access: add the scope `https://www.googleapis.com/auth/business.manage`. Google may ask to verify the app for it. Until then, only test users can connect.
2. Credentials → Create credentials → OAuth client ID → Web application, named e.g. "Firmkit Business Profile". Authorized redirect URIs:
   - `https://openpolsia.com/connect/gbp/callback`
   - `https://firmkit.cc/connect/gbp/callback`
   - `https://firmkit.ai/connect/gbp/callback`
3. **First set `GBP_TEST_COMPANIES`** (not a secret, `npx wrangler secret put` or the dashboard) to Firmkit's own company id: then only Firmkit can connect it, and every other company still reads "access pending" until our live test is done (`connectOpen` in social.ts). Delete it to open it to everyone.
4. Set the two secrets without seeing them (the /passwords skill: copy in the console, then `pbpaste | npx wrangler secret put GBP_CLIENT_ID --env prod`, and the same for `GBP_CLIENT_SECRET`). Clear the clipboard after.
5. Test: `connectSocial gbp` on Firmkit, then sign in with a Google account that manages a verified location. Check that its reviews show in the inbox, then approve one reply and one update.

Status, 21 December 2026: access approved on 20 December (case 1-1158000041873, project "Firmkit Social", 1044024196773); the Business Information API shows 300 requests a minute. The scope `business.manage` waits until Google has finished verifying the YouTube scopes on the same consent screen (submitted 19 December): don't change that screen meanwhile. Google also launched a **Business Profile Reviews API** (`businessprofilereviews.googleapis.com`, v1alpha, 8 December 2026); our code reads and answers reviews through v4 (`mybusiness.googleapis.com`), which still documents them. Check in the live test that v4 answers for this project; if it doesn't, move reviews to the new API.

## Quota

Google's quota is per project, shared by every company here. The code stays well below it:

- Each location's reviews are polled at most once an hour, by the social inbox's cron.
- Replies: the inbox's daily limit per account. Updates: 5 per location and 15 per company a day.
- All requests together: 10,000 a day. Review polls may use 7,500 (`gbp_poll`, `GBP_DAILY` in social-gbp.ts), so replies, updates and deletes always have 2,500 (`gbp_write`). Each company gets at most 600 a day. If Google raises the project's quota, raise these too.

## Not built (yet)

- **New listings and verification.** The founder makes and verifies them at business.google.com or in Google's app. Video verification can't be done through the API.
- **Pub/Sub review notifications.** These need a topic, a push endpoint and `accounts.updateNotificationSetting`. The hourly poll covers it for now.
- **Performance numbers** (Business Profile Performance API: views, calls, direction requests). This costs one call per location and metric.
