# The App Store and Google Play, with Expo

Only after the founder's yes to the cost (SKILL.md, step 1) and with a setup that can run and see the app (step 2).

## Why Expo

Expo (React Native) makes a real native app from one codebase, and its build service (EAS) builds the iPhone app in the cloud: no Mac needed for the build, the store uploads use the API keys below, and later fixes to the app's JavaScript go out as updates without a new store version. Capacitor wraps the existing website instead: quicker to start, but it needs Xcode on a Mac (or a paid cloud build) for every iPhone build, and a wrapped website is what Apple rejects under 4.2. So: Expo.

The app talks to the company's worker apps for its data (their JSON routes; sign-in, bookings, orders stay there), so the website and the app share one backend.

## What only the founder can do (once)

Make this a checklist in plans/mobile-app.md and give them one step at a time, with the link. Use the company's own details: its address, email, and phone number (the add-phone skill), never the founder's private mobile, because Apple shows them publicly in the EU.

Apple:

1. Join the Apple Developer Program: https://developer.apple.com/programs/enroll/ (99 USD a year; an Apple Account with two-factor authentication). A company enrolls as an organization: it must be a legal entity with a D-U-N-S number (free from Dun & Bradstreet in most countries; it can take days), a public website on its own domain and a work email on that domain. A sole trader enrolls as an individual, with their legal name shown as the seller.
2. Trader status for the EU: App Store Connect, Business. A trader's address, phone and email are shown on the app's EU product page.
3. API access (the Account Holder, once): App Store Connect, Users and Access, Integrations, Request Access. Apple reviews it; wait for the approval.
4. The app record: App Store Connect, Apps, +, New App (name, language, the bundle ID). Apple's API can't create it.
5. Only when the app sells inside it: the Paid Apps Agreement, tax and bank details (Business).

Google:

1. A Google Play developer account: https://play.google.com/console/signup (25 USD once, ID check). An organization account needs a D-U-N-S number. A new personal account must run a closed test with at least 12 testers, opted in for 14 days in a row, before it may publish, and verify an Android phone with the Play Console app: plan that time in.
2. The app: Play Console, Create app.
3. The key for uploads: in Google Cloud (https://console.cloud.google.com), enable the Google Play Android Developer API, create a service account, and under Keys add a JSON key; then in Play Console, Users and permissions, invite the service account's email with release permissions for this app. A one-click Google sign-in for this is planned; until then, the key.

Expo: a free account at https://expo.dev/signup. Their plan decides how many builds a month.

## The keys

Ask with `uploadSecretLink`, one link each, with `instructions`: the exact steps below, in the founder's language, so the page shows them where they paste (markdown, at most 2,000 characters, one step a line, https links only). Never in the chat.

APPLE_ASC_KEY:

```text
1. Open https://appstoreconnect.apple.com/access/integrations/api (Users and Access, Integrations, App Store Connect API, Team Keys).
2. Click + (Generate API Key), name it "OpenPolsia", Access: Admin (Expo makes the app's signing certificate with it; App Manager is enough for uploads only). Generate.
3. Download the .p8 file. Apple lets you download it only once.
4. Open it in a text editor, copy everything (from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----) and paste it here.
5. Tell your AI the Key ID (in the row of the key) and the Issuer ID (above the list). They aren't secret.
```

GOOGLE_PLAY_KEY:

```text
1. Open the JSON key file you downloaded from Google Cloud (Service accounts, your account, Keys).
2. Copy all of it and paste it here.
3. Check that its email is invited in Play Console, Users and permissions, with release permissions for the app.
```

A secret is one line: the paste page joins the file's lines by itself, so the .p8 arrives as "-----BEGIN PRIVATE KEY----- MIGT... -----END PRIVATE KEY-----". Code that uses it takes the base64 between the two markers (store-check.md does), or rebuilds the PEM (the header line, the base64 in lines of 64 characters, the footer line) for a library that wants one. From a shell on the founder's computer (a new name only), send the file without them and without reading it: `tr -d '\r\n' < <the file> | ` and the answer's curl command.

Then check them with the store-check app (store-check.md) and tell the founder in one line: "Apple: works" or what to fix.

The build service needs the same keys where the build runs: the founder adds the .p8 and the JSON in the Expo dashboard (the project's Credentials), or your shell gives them to `eas credentials`. They never go into the repo.

## Build and upload

This needs a shell with Node.js (Claude Code or another coding tool on the founder's computer).

1. `npx create-expo-app@latest`, the app in the company's brand (the "Brand" document), its data from the company's apps. Keep the project in a company repo: `createRepo`, then git push after each step with `repoPushLink`.
2. Try it in a simulator, or on the founder's phone with Expo Go, before any build.
3. `npx eas-cli login` (the founder types their own Expo login), `npx eas-cli build:configure`. app.json: the bundle ID (iOS) and package name (Android) the founder chose in the consoles.
4. iOS signing with the API key, never with their Apple ID: set EXPO_ASC_API_KEY_PATH (the .p8 file), EXPO_ASC_KEY_ID, EXPO_ASC_ISSUER_ID, EXPO_APPLE_TEAM_ID and EXPO_APPLE_TEAM_TYPE for the build. If EAS still asks to log in to an Apple account, stop: the founder types it in themselves, in their own terminal, or skips it.
5. `npx eas-cli build --platform all`, then `npx eas-cli submit`: the iOS build goes to TestFlight (eas.json submit: the app's Apple ID from App Store Connect, the key), the Android build to a test track (the service account key). A first Android upload may stay a draft until the Play Console listing is complete.
6. The founder tries it from TestFlight and the Play test track. Then the store listings (text, screenshots, privacy details, age rating) with the founder: only their facts.

Automatic builds later: an EAS workflow (.eas/workflows/) starts from `eas workflow:run` or from a push to a GitHub repo linked in the Expo dashboard. OpenPolsia's repos have no CI of their own.

No shell in this chat: you can't build or upload. Write the plan and the founder's checklist, add the keys and check them, then say the build continues in Claude Code (https://openpolsia.com/claude-code).

## Review

Apple reviews every version, usually within a day or two; Google reviews new apps and updates too, sometimes for days. Before sending one, check:

- 4.2 Minimum functionality: more than a repackaged website; native screens and something the site can't do.
- 4.2.6: an app from a template or app-making service is accepted only from the business's own developer account. That is why the founder enrolls, never OpenPolsia.
- 5.1.1: a privacy policy link in the store listing and inside the app (the launch skill's legal pages); account creation in the app means account deletion in the app too (Google Play asks for deletion from the app and the web).
- 4.8: sign-in with Google or another social login needs an equal option that asks only name and email, lets people hide their email and doesn't track for ads (Sign in with Apple is one). The company's own email sign-in alone needs none.
- 3.1.1: digital things unlocked in the app (subscriptions, premium content) go through Apple's in-app purchase; outside the US storefront the app may not point to another way to pay. Physical goods and services used outside the app (bookings, orders) must not use it: Stripe as on the site (3.1.3(e)).

A rejection names the guideline: read it to the founder, fix, send again.

## Updates

A change to the app's JavaScript, images or texts can go out with EAS Update, without a store version: fixes and content within what the app was reviewed as. A new feature, a changed purpose, or anything native (a new permission, an SDK, the app's icon) needs a new build and review. Tell the founder which one each change is before you ship it.

Checked 17 December 2026: Apple Developer Program enrollment https://developer.apple.com/support/enrollment/; App Review https://developer.apple.com/distribute/app-review/ and its guidelines https://developer.apple.com/app-store/review/guidelines/; API keys https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api; EU trader https://developer.apple.com/help/app-store-connect/manage-compliance-information/manage-european-union-digital-services-act-trader-requirements; Google Play account https://support.google.com/googleplay/android-developer/answer/6112435 and https://support.google.com/googleplay/android-developer/answer/13628312; testing for new personal accounts https://support.google.com/googleplay/android-developer/answer/14151465; Play Developer API https://developers.google.com/android-publisher/getting_started; Expo https://docs.expo.dev/submit/ios/, https://docs.expo.dev/submit/android/, https://docs.expo.dev/build/building-on-ci/, https://docs.expo.dev/eas/workflows/get-started/, https://docs.expo.dev/billing/plans/; installable web apps https://web.dev/articles/install-criteria.
