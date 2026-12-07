# Customer login

Use it when the business's customers need their own page: a client portal, a course or membership, a SaaS account, their orders or bookings. Two ways in, both without passwords:

- **Sign in with Google**: one click. It runs on OpenPolsia's Google sign-in, so the founder needs no Google account setup. Google's screen names OpenPolsia (the sign-in service); our page before it says "Sign in to <company>". The app gets the customer's email address, name and picture, nothing else.
- **An email link**: for everyone else. The customer types their address and gets a link from the company's address, valid 15 minutes.

Never build a password login: these two are safer and need nothing from the founder.

## Set up

A worker app (index.js; the Company plan). In apps/<app>/openpolsia.json:

```json
{ "auth": { "google": true }, "email": true }
```

"email": true sends the email links; without it only Google works. `"auth": {}` is email links only.

The helper module does the rest. First thing in the app's fetch, let it answer its routes, then ask who is signed in:

```js
import { serveFiles, handleAuth, getUser } from "./__openpolsia.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export default {
  async fetch(request, env) {
    const auth = await handleAuth(request, env); // /auth/google, /auth/callback, /auth/email, /auth/logout
    if (auth) return auth;
    const url = new URL(request.url);
    if (url.pathname === "/account") {
      const user = await getUser(request, env); // null, or { id, email, name, picture, via }
      if (!user) return Response.redirect(url.origin + "/login", 302);
      return new Response(
        `<h1>Hello ${esc(user.name || user.email)}</h1><p>Signed in as ${esc(user.email)}.</p><p><a href="/auth/logout?next=/">Sign out</a></p>`,
        { headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
    return serveFiles(request);
  }
};
```

And the login page, apps/<app>/login.html:

```html
<h1>Sign in</h1>
<p><a href="/auth/google?next=/account">Sign in with Google</a></p>
<form method="post" action="/auth/email">
  <input type="hidden" name="next" value="/account">
  <input type="email" name="email" placeholder="you@example.com" required>
  <button type="submit">Email me a sign-in link</button>
</form>
```

That is the whole login. Style the button and the form like the rest of the site.

## What the helper does

- /auth/google?next=/path: on to Google and back, then to next. next is a path on the same site only.
- POST /auth/email with an email field (a form, or JSON from a script): sends the sign-in link. Opening the link shows a "Sign in" button; the button signs in, so email scanners that open links sign no one in.
- /auth/logout?next=/path: signs out.
- The session is a cookie for 30 days. No database needed for the login itself.
- The user's email is always verified (Google accounts with an unverified address are refused). **Key the customer's data by user.email**, not by user.id: a customer who signs in with Google one day and by email the next has the same email, but not the same id.
- The routes are under /auth/; other /auth/ paths stay the app's own.

## The customer's data

Keep what belongs to each customer in the app's own database (`class App`, as in the add-booking skill's template), with the email as the key: their orders, bookings, progress. `queryAppDb` reads it. Check the signed-in email on every request that reads or changes a customer's data; never take an email or id from the page or the URL.

## Test

1. `deployApp`, then `testApp` /auth/google: a 302 to the sign-in page. `testApp` can't sign in with Google itself: give the founder the preview address and ask them to sign in once.
2. `testAppWrite` POST /auth/email with email=<the founder's address> (contentType application/x-www-form-urlencoded). In the preview the email goes to the founder; `appEmailLog` shows it with the link.
3. `promoteApp` once the founder says it can go live.

## Privacy

Add a line to the app's privacy text (the launch skill, legal.md): customers sign in with Google or an email link; the company receives their email address, name and profile picture; OpenPolsia runs the sign-in for the company and keeps none of it.

## Limits

2,000 Google sign-ins per app per day. Email links count toward the company's app email limits. Preview and live have separate sessions: a customer signs in on each.
