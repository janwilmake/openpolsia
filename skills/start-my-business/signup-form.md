# A sign-up form that saves sign-ups

The website is a small worker app with its own /signup: it runs on every plan, without a card. In apps/site/: index.html (landing-page.md) and index.js below, where only LANG and TEXT change (the page's language and words).

The form posts to /signup; keep the hidden _gotcha field (it catches bots):

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <input type="text" name="name" placeholder="Your name">
  <input type="text" name="_gotcha" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <button type="submit">Get early access</button>
</form>
```

## apps/site/index.js

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles, subscribe } from "./__openpolsia.js";

// The answers after the form: the page's own words, in its language
const LANG = "en";
const TEXT = {
  thanks: "Thanks! You're on the list.",
  confirm: "Thanks! Check your inbox and confirm your subscription (the email may take a few minutes).",
  robot: "Thanks, you're signed up. For the newsletter, tick \"I'm not a robot\" and send the form again.",
  invalid: "Please enter a valid email address.",
  later: "Too many sign-ups today. Please try again tomorrow."
};

// Serves this folder's files; keeps a form posted to /signup in the signups table
export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/signup") return serveFiles(request);
    const form = await request.formData().catch(() => new FormData());
    const field = (k) => String(form.get(k) || "").trim();
    if (field("_gotcha")) return answer(TEXT.thanks); // the hidden field: only bots fill it
    const email = field("email").toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return answer(TEXT.invalid, 400);
    const sql = this.ctx.storage.sql;
    const day = new Date().toISOString().slice(0, 10);
    sql.exec("CREATE TABLE IF NOT EXISTS signup_limit (day TEXT, visitor TEXT, n INTEGER, PRIMARY KEY (day, visitor))");
    sql.exec("DELETE FROM signup_limit WHERE day < ?", day);
    const visitor = request.headers.get("cf-connecting-ip") || "";
    const [{ n }] = sql.exec("INSERT INTO signup_limit VALUES (?, ?, 1) ON CONFLICT (day, visitor) DO UPDATE SET n = n + 1 RETURNING n", day, visitor).toArray();
    if (n > 5) return answer(TEXT.later, 429);
    sql.exec("CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, ref TEXT, created_at TEXT NOT NULL)");
    const ref = (new URL(request.headers.get("referer") || url).searchParams.get("ref") || "").toLowerCase().slice(0, 40) || null;
    const added = sql.exec("INSERT INTO signups (email, name, ref, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING RETURNING id", email, field("name").slice(0, 100) || null, ref, new Date().toISOString()).toArray().length > 0;
    // The newsletter box: OpenPolsia emails the confirmation link (and checks Turnstile)
    const listed = field("newsletter") ? await subscribe(request, { email, consent: field("consent"), form: field("form") || "signup", ref, token: field("cf-turnstile-response") }) : null;
    const res = answer(listed === "pending" ? TEXT.confirm : listed === "robot" ? TEXT.robot : TEXT.thanks);
    if (added) res.headers.set("x-openpolsia-signup", "1"); // the founder hears of it
    return res;
  }
}

function answer(text, status = 200) {
  const page = `<!doctype html><html lang="${LANG}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${text}</title><body style="font:18px system-ui;max-width:32rem;margin:20vh auto;padding:1rem;text-align:center"><p>${text}</p><p><a href="/">&larr;</a></p></body></html>`;
  return new Response(page, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
}
```

One row per address in the signups table, at most 5 sign-ups per visitor a day. `whoami` counts them; the founder hears of new ones. Another field: add its column to the CREATE TABLE and the INSERT.

A newsletter box (grow skill, list.md): `subscribe` hands it to OpenPolsia, which checks Turnstile and emails the confirmation link. The sign-up is always saved. Another form for people only (a contact form): `verifyHuman(request, token)` checks our Turnstile widget's token (yes on an own domain and in the preview).

Test after `deployApp`: `testAppWrite` POST /signup, contentType application/x-www-form-urlencoded, body email=test%40example.com; then `queryAppDb` (env preview):

```sql
SELECT email, name, ref, created_at FROM signups ORDER BY id DESC LIMIT 50
```

## A site that was static

On a static site (no index.js) OpenPolsia still saves the sign-ups, but that is being phased out (`deployApp` says so). Move it, with the founder's yes:

1. `queryAppDb` app "site", env production lists the saved sign-ups (200 at a time).
2. Add index.js above, `deployApp`, test, `promoteApp`.
3. apps/site/scripts/copy-signups.sql: the CREATE TABLE line from index.js, then `INSERT OR IGNORE INTO signups (email, name, ref, created_at) VALUES (...);` per sign-up. `changeAppData script` env preview, then production.
4. `changeAppData` deleteSignups env production with those addresses (100 at a time); until then `whoami` counts both. More than 200: again from step 1.

## A confirmation email to each new sign-up

App email needs a saved card. apps/site/openpolsia.json (or firmkit.json):

```json
{"email": true}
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
