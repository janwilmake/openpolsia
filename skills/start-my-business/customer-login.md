# Customer login

Use it when people need their own page: a client portal, a course or membership, a SaaS account, an admin panel, an internal tool. Three ways in, all without passwords, all always on:

- **Sign in with Google** and **Sign in with Microsoft**: one click, on OpenPolsia's own sign-in (the founder sets nothing up). The provider's screen names OpenPolsia, the sign-in service. The app gets the email address, name and (Google) picture, nothing else.
- **An email link**: the person types their address and gets a link from the company's address; it works once, for 15 minutes.

Never build a password login, and never a login of your own.

## Set up

A worker app (index.js; needs a saved card). In apps/<app>/openpolsia.json:

```json
{ "auth": true }
```

That one switch is all. Who may do what is decided in the app's code (below).

The helper module does the rest. First thing in the app's fetch, let it answer its routes, then ask who is signed in:

```js
import { serveFiles, handleAuth, getUser } from "./__openpolsia.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export default {
  async fetch(request, env) {
    // /auth/login, /auth/google, /auth/microsoft, /auth/callback, /auth/email, /auth/logout
    const auth = await handleAuth(request, env, { name: "Acme Studio" });
    if (auth) return auth;
    const url = new URL(request.url);
    if (url.pathname === "/account") {
      const user = await getUser(request, env); // null, or { id, email, name, picture, via, team }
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

That is the whole login: /auth/login is a ready sign-in page (Google, Microsoft, the email form). For a page of your own, link to /auth/google or /auth/microsoft?next=/account and post a form with an email field (and a hidden next) to /auth/email.

## Who may do what

`user.team` is the person's role in this company on Firmkit: "owner", "admin", "member", or null for everyone else. It is read live on each request, so removing someone from the team (`manageTeam`) counts at once.

- **Customer app with an admin panel**: everyone signs in; the admin pages check the team.
  ```js
  if (url.pathname.startsWith("/admin") && !user?.team) return new Response("Forbidden", { status: 403 });
  ```
- **Internal tool** (only the team signs in): `handleAuth(request, env, { name: "Acme Ops", allowed: (email, u) => !!u.team })`. Others get no link (everyone sees the same answer) and no session.
- **A list of people** (the clients of a portal): `allowed: async (email) => CLIENTS.includes(email)`.
- **Roles beyond the team** (editor, client of project X): keep them in the app's own database, keyed by email.

The sign-in pages in the company's look: give `brand` too, the line from the "Brand" document (`{ ink, paper, primary, accent, font, logo, fontUrl }`): its colors, font and logo show on /auth/login.

## The company's own data: env.COMPANY

An admin page on the company, as the signed-in team member with their role:

```js
const co = await env.COMPANY.as(request.headers, request.method); // null: not signed in, or not in the team
if (!co) return Response.redirect(url.origin + "/auth/login?next=%2F", 302);
const [me, files, firm, apps] = await Promise.all([co.me(), co.listFiles(""), co.readFile("FIRM.md"), co.apps()]);
return Response.json({ me, files: files.documents.map((d) => d.path), firm: firm.content, apps });
```

Also `co.overview()`, `co.fileLink(path)`, `co.domains()`, `co.members()`, `co.usage()`. Writes (files only, from the app's own pages): `co.writeFile(path, text)`, `co.editFile(path, edits)`, `co.uploadFile(path, bytes, type)`, `co.deleteFile(path)` (7-day trash, logged). Preview writes change the real files. No deploys, team, secrets, money or settings.

Sign in with Google or Microsoft to use company data in apps (or `useAppAsFounder`), for 12 hours; an email link doesn't. With "This company holds customer data" on: not in the browser until Google or Microsoft has a DPA; `useAppAsFounder` still works. `env.AUTH_SECRET` or someone who left the team reaches no company file.

## What the helper does

- /auth/google?next=/path: on to Google and back, then to next. next is a path on the same site only.
- POST /auth/email with an email field (a form on this site, or JSON from its own script): sends the sign-in link. Opening the link shows a "Sign in" button; the button signs in, once, so email scanners that open links sign no one in. Each visitor gets at most 10 links a day per app.
- POST /auth/logout (a form button on this site) signs out; a plain link to /auth/logout shows that button.
- The session is a cookie for 30 days. No database needed for the login itself.
- The user's email is always verified (accounts with an unverified address are refused). **Key the customer's data by user.email**, not by user.id: someone who signs in with Google one day and by email the next has the same email, but not the same id.
- A POST, PUT or DELETE counts as signed in only when it comes from the app's own pages (other apps on the same apps domain can't act for the customer). Keep forms and fetch calls on the same site.
- The routes are under /auth/; other /auth/ paths stay the app's own.
- `useAppAsFounder` (you, as the founder) comes in signed in: handleAuth checks it and `allowed`, and getUser returns the founder with via "agent" and their own team role, also for a POST. Call handleAuth first on every request, as above.

## The customer's data

Keep what belongs to each customer in the app's own database (`class App`, as in the add-booking skill's template), with the email as the key: their orders, bookings, progress. `queryAppDb` reads it. Check the signed-in email on every request that reads or changes a customer's data; never take an email or id from the page or the URL.

## Test

1. `deployApp`, then `testApp` /auth/login: the sign-in page. `testApp` can't sign in with Google or Microsoft itself: give the founder the preview address and ask them to sign in once; `useAppAsFounder` shows what getUser gives the founder (team "owner").
2. `testAppWrite` POST /auth/email with email=<the founder's address> (contentType application/x-www-form-urlencoded). The preview sends it for real; `appLogs emails` shows it with the link.
3. `promoteApp` once the founder says it can go live.

To sign everyone out (a lost laptop, a client who left): `setAppEnabled` with enabled true and signOutUsers "production" (or "preview"). Every session and unused link of that app stops working.

## Privacy

Add a line to the app's privacy text (the launch skill, legal.md): people sign in with Google, Microsoft or an email link; the company receives their email address, name and profile picture; OpenPolsia runs the sign-in for the company and keeps none of it.

## Limits

2,000 Google and Microsoft sign-ins per app per day; email links up to half the company's app email a day (250 once something has been paid, 50 with only a saved card), and 10 per visitor a day. Email links also count toward the company's app email limits. Preview and live have separate sessions: a customer signs in on each.
