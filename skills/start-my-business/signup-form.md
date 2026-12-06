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
