# Customer login

Use it when the business's customers need their own page: a client portal, a course or membership, a SaaS account, their orders or bookings. Two ways in, both without passwords:

- **Sign in with Google**: one click. It runs on OpenPolsia's Google sign-in, so the founder needs no Google account setup. Google's screen names OpenPolsia, the sign-in service. The app gets the customer's email address, name and picture, nothing else.
- **An email link**: for everyone else. The customer types their address and gets a link from the company's address; it works once, for 15 minutes.

Never build a password login, and never a login of your own: these two are safer and need nothing from the founder.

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
    // /auth/login, /auth/google, /auth/callback, /auth/email, /auth/logout
    const auth = await handleAuth(request, env, { name: "Acme Studio" });
    if (auth) return auth;
    const url = new URL(request.url);
    if (url.pathname === "/account") {
      const user = await getUser(request, env); // null, or { id, email, name, picture, via }
      if (!user) return Response.redirect(url.origin + "/auth/login?next=%2Faccount", 302);
      return new Response(
        `<h1>Hello ${esc(user.name || user.email)}</h1><p>Signed in as ${esc(user.email)}.</p><form method="post" action="/auth/logout"><button>Sign out</button></form>`,
        { headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
    return serveFiles(request);
  }
};
```

That is the whole login: /auth/login is a ready sign-in page (the Google button and the email form). For a page of your own, link to /auth/google?next=/account and post a form with an email field (and a hidden next) to /auth/email.

Only some people may sign in (the clients of a portal, the editors of a site)? Give `allowed`: `handleAuth(request, env, { name: "Acme Studio", allowed: async (email) => CLIENTS.includes(email) })`. Others get no link (everyone sees the same answer) and no session from Google.

The sign-in pages in the company's look: give `brand` too, the line from the "Brand" document (`{ ink, paper, primary, accent, font, logo, fontUrl }`): its colors, font and logo show on /auth/login.

## What the helper does

- /auth/google?next=/path: on to Google and back, then to next. next is a path on the same site only.
- POST /auth/email with an email field (a form on this site, or JSON from its own script): sends the sign-in link. Opening the link shows a "Sign in" button; the button signs in, once, so email scanners that open links sign no one in. Each visitor gets at most 10 links a day per app.
- POST /auth/logout (a form button on this site) signs out; a plain link to /auth/logout shows that button.
- The session is a cookie for 30 days. No database needed for the login itself.
- The user's email is always verified (Google accounts with an unverified address are refused). **Key the customer's data by user.email**, not by user.id: a customer who signs in with Google one day and by email the next has the same email, but not the same id.
- A POST, PUT or DELETE counts as signed in only when it comes from the app's own pages (other apps on the same apps domain can't act for the customer). Keep forms and fetch calls on the same site.
- The routes are under /auth/; other /auth/ paths stay the app's own.
- `callApp` (you, as the founder) comes in signed in: handleAuth checks it and `allowed`, and getUser returns the founder with via "agent", also for a POST. Call handleAuth first on every request, as above.

## The customer's data

Keep what belongs to each customer in the app's own database (`class App`, as in the add-booking skill's template), with the email as the key: their orders, bookings, progress. `queryAppDb` reads it. Check the signed-in email on every request that reads or changes a customer's data; never take an email or id from the page or the URL.

## Test

1. `deployApp`, then `testApp` /auth/google: a 302 to the sign-in page. `testApp` can't sign in with Google itself: give the founder the preview address and ask them to sign in once.
2. `testAppWrite` POST /auth/email with email=<the founder's address> (contentType application/x-www-form-urlencoded). In the preview the email goes to the founder; `appEmailLog` shows it with the link.
3. `promoteApp` once the founder says it can go live.

To sign everyone out (a lost laptop, a client who left): `setAppEnabled` with enabled true and signOutUsers "production" (or "preview"). Every session and unused link of that app stops working.

## Privacy

Add a line to the app's privacy text (the launch skill, legal.md): customers sign in with Google or an email link; the company receives their email address, name and profile picture; OpenPolsia runs the sign-in for the company and keeps none of it.

## Limits

2,000 Google sign-ins per app per day; email links up to half the company's app email a day (250 on the Company plan), and 10 per visitor a day. Email links also count toward the company's app email limits. Preview and live have separate sessions: a customer signs in on each.
