# A sign-up form that saves sign-ups

Let every form post to /signup. On a static site (index.html, no index.js) OpenPolsia saves the sign-ups itself, on every plan, the free one included: nothing else to add. The form, in plain HTML (no JavaScript needed; the visitor gets a thank-you page):

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <input type="text" name="name" placeholder="Your name">
  <button type="submit">Get early access</button>
</form>
```

Optional fields such as name and message are kept, with the page and ref (the ?ref= tag the visitor came with). One sign-up per email, at most 5 per visitor a day. A company keeps up to 500 live sign-ups on the free plan (50 a day), 5,000 on the Company plan (500 a day); test sign-ups in the preview don't count. `changeAppData` deleteSignups deletes some (by address, or all before a date) when the founder asks.

An older page whose form posts to itself (`action="#signup"`, no action or no method) saves too: OpenPolsia serves such a plain sign-up form pointed at /signup, so `testApp` shows another `action` than the file. Still write `action="/signup"` in what you make or edit: a form with JavaScript, a date, a password or an email field outside a form is left as it is and saves nothing.

Turnstile: when `listSubscribers` shows `turnstile.siteKey`, every form on the apps-domain address must have the widget, or its sign-ups are refused: add `<div class="cf-turnstile" data-sitekey="SITE_KEY"></div>` inside the form and `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` to the page. On the company's own domain leave it out. Without a site key, leave out both.

Test it after `deployApp`: `testAppWrite` with method POST, path /signup, contentType application/x-www-form-urlencoded and body email=test%40example.com. Read the sign-ups with `queryAppDb` (app "site", env preview or production): on a static site it lists the sign-ups, newest first, whatever the SQL.

## With the Company plan: the app's own database

A worker app keeps sign-ups in its own database instead, and can email each new sign-up. Make the app a worker app with exactly this apps/<app>/index.js:

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles, isSignup, handleSignup } from "./__openpolsia.js";

// Serves the files of this folder as they are, and saves forms posted to
// /signup in the signups table of this app's own database.
export class App extends DurableObject {
  async fetch(request) {
    if (isSignup(request)) return handleSignup(request, this.ctx.storage.sql);
    return serveFiles(request);
  }
}
```

The other files of the folder (index.html, CSS, images) are served as they are, and the same form works. Sign-ups land in the signups table of the app's database: email, name, message, fields (the other fields as JSON), page, ref, created_at. One row per email, at most 5 per visitor a day. Sign-ups saved while the site was static aren't moved into that database: read them with `queryAppDb` before the switch. Read the database's with SQL:

```sql
SELECT email, name, ref, created_at FROM signups ORDER BY id DESC LIMIT 50
```

## A confirmation email to each new sign-up

Worker apps can send email from the company address. Add apps/<app>/openpolsia.json (or firmkit.json: the same settings file):

```json
{"email": true}
```

and send the email in index.js when the sign-up saved a new address (the from address is the company's: any address on its verified own email domains, e.g. hello@its-domain, is used as written; any other goes out from the company's default address. The name before it is yours to choose):

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles, isSignup, handleSignup } from "./__openpolsia.js";

export class App extends DurableObject {
  async fetch(request) {
    if (isSignup(request)) {
      const form = await request.clone().formData().catch(() => null);
      const res = await handleSignup(request, this.ctx.storage.sql);
      const email = form ? String(form.get("email") || "") : "";
      // Only for a new sign-up (not a repeat of the same address)
      if (email && res.headers.get("x-openpolsia-signup") === "1") {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.env.RESEND_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "Company Name <hello@example.com>",
            to: email,
            subject: "You're on the list",
            html: "<p>Thanks for signing up! We'll write when it's ready.</p>"
          })
        }).catch(() => null);
      }
      return res;
    }
    return serveFiles(request);
  }
}
```

Write the email with the founder: what they signed up for and what happens next, in the company's own words. Only what the person asked for: no newsletter or offers in it. A newsletter needs its own consent: the newsletter box and OpenPolsia's double opt-in (the grow skill's list.md).

The preview emails the address in the form too (at most 20 a day); one on example.com is logged, not sent. After `testAppWrite` on /signup, `appLogs emails` with env preview shows it (with an id: its full text). Each address gets at most 3 emails an hour and 10 a day from the company's apps, and an address that bounced, complained or unsubscribed is never emailed again.
