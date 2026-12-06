# A sign-up form that saves sign-ups

A form saves nothing on its own. Make the app (the website "site", or any app with a waitlist or contact form) a worker app with exactly this apps/<app>/index.js, and let every form post to /signup:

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

The other files of the folder (index.html, CSS, images) are served as they are.

The form, in plain HTML (no JavaScript needed; the visitor gets a thank-you page):

```html
<form method="post" action="/signup">
  <input type="email" name="email" required placeholder="you@example.com">
  <input type="text" name="name" placeholder="Your name">
  <button type="submit">Get early access</button>
</form>
```

Optional fields such as name and message are kept. Sign-ups land in the signups table of the app's database: email, name, message, fields (the other fields as JSON), page, ref (the ?ref= tag the visitor came with), created_at. One row per email, at most 5 per visitor a day.

Worker apps need the trial or subscription. On the free plan, use a mailto: link to the company address instead.

Test it after `deployApp`: `testAppWrite` with method POST, path /signup, contentType application/x-www-form-urlencoded and body email=test%40example.com. Read the sign-ups with `queryAppDb`:

```sql
SELECT email, name, ref, created_at FROM signups ORDER BY id DESC LIMIT 50
```

## A confirmation email to each new sign-up

Worker apps can send email from the company address. Add apps/<app>/openpolsia.json:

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

In the preview the email never reaches the address in the form: a copy goes to the founder's own address, with the intended recipient in its subject. After `testAppWrite` on /signup, `appEmailLog` with env preview shows it (with an id: its full text). Live, each address gets at most 3 emails an hour and 10 a day from the company's apps, and an address that bounced, complained or unsubscribed is never emailed again.
