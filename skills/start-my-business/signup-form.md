# A sign-up form that saves sign-ups

The website is a small worker app with its own /signup: it runs on every plan, without a card. Three files in apps/site/:

- index.html (landing-page.md), with the form below.
- index.js: `readSkill` start-my-business file signup-index.js (or the resource skill://start-my-business/signup-index.js), written as it is. Change only LANG, CONSENT and TEXT: the page's language, the newsletter box's label word for word, and the answers in the page's words.
- openpolsia.json: `{"assets": {"directory": "."}}`, so the pages, CSS and images are served before the code and never count toward the free daily limit; only a form post runs it.

The form posts to /signup; keep the hidden _gotcha field (it catches bots):

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <input type="text" name="name" placeholder="Your name">
  <input type="text" name="_gotcha" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <button type="submit">Get early access</button>
</form>
```

One row per address in the signups table, at most 5 sign-ups per visitor a day. `whoami` counts them; the daily ideas tell the founder. Another field: add its column to the CREATE TABLE and the INSERT.

A newsletter box (grow skill, list.md): `subscribe` hands it to OpenPolsia, which checks Turnstile and emails the confirmation link. The sign-up is always saved.

Test after `deployApp`: `testAppWrite` POST /signup, contentType application/x-www-form-urlencoded, body email=test%40example.com; then `queryAppDb` (env preview):

```sql
SELECT email, name, ref, created_at FROM signups ORDER BY id DESC LIMIT 50
```

## A site that was static

On a static site (no index.js) a form saves nothing: since 24 December 2026 a post gets "This form can't be sent" (`deployApp` says so). The sign-ups OpenPolsia saved there before stay until they are moved. Move it, with the founder's yes:

1. `queryAppDb` app "site", env production lists the saved sign-ups (200 at a time).
2. Add index.js and openpolsia.json above, `deployApp`, test, `promoteApp`.
3. apps/site/scripts/copy-signups.sql: the CREATE TABLE line from index.js, then `INSERT OR IGNORE INTO signups (email, name, ref, created_at) VALUES (...);` per sign-up. `changeAppData script` env preview, then production.
4. `changeAppData` deleteSignups env production with those addresses (100 at a time); until then `whoami` counts both. More than 200: again from step 1.

## A confirmation email to each new sign-up

App email needs a saved card. In apps/site/openpolsia.json:

```json
{"assets": {"directory": "."}, "email": true}
```

In index.js, after the INSERT:

```js
if (added) await fetch("https://api.resend.com/emails", {
  method: "POST",
  headers: { Authorization: `Bearer ${this.env.RESEND_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ from: "Company Name <hello@example.com>", to: email, subject: "You're on the list", html: "<p>Thanks for signing up! We'll write when it's ready.</p>" })
}).catch(() => null);
```

From: an address on the company's verified own email domains is used as written; any other goes out from the app's mail domain, else the default. Write it with the founder, in the page's language: what they signed up for, what happens next. A newsletter needs its own consent (the box above).

The preview emails the address in the form (20 a day; example.com is only logged: `appLogs emails`). An address gets at most 3 emails an hour and 10 a day from the company's apps; one that bounced, complained or unsubscribed never again.
