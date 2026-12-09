# lib.js: shared code, and the login

Every recipe of this skill imports it. Copy it as it is into the app's folder, next to index.js. Nothing in it changes.

The login is the platform's, not this file's: `handleAuth` and `getUser` from "./__openpolsia.js", with `"auth": true` in the app's openpolsia.json (the start-my-business skill's customer-login.md has the details). The visitor signs in with Google or Microsoft, or types their email and gets a link that works once, for 15 minutes; a session cookie keeps them signed in for 30 days. The recipes pass `allowed`: only those addresses get a link or a session, and everyone sees the same answer, so nobody learns who has access (not from its speed either: the link goes out after it). The sign-in page is /auth/login, signing out a POST to /auth/logout. `setAppEnabled` with signOutUsers signs everyone out of an app.

## apps/<app>/lib.js

```js
// Shared by the client-work recipes: HTML helpers, a same-site check for
// forms, hashing and email.
const enc = new TextEncoder();
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const randomId = (bytes = 16) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export const sha256 = async (text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text))));

export function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:44em;margin:2em auto;padding:0 1em">${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

// A POST from this site's own pages, not from another site
export function sameSite(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

// The visitor's IP, hashed with this app's own salt (never stored as it is)
export async function ipHash(sql, request) {
  sql.exec("CREATE TABLE IF NOT EXISTS lib_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql.exec("INSERT INTO lib_meta (key, value) VALUES ('salt', ?) ON CONFLICT(key) DO NOTHING", randomId());
  const salt = sql.exec("SELECT value FROM lib_meta WHERE key = 'salt'").toArray()[0].value;
  return (await sha256(salt + "|" + (request.headers.get("cf-connecting-ip") || ""))).slice(0, 32);
}

// One email ("email": true in openpolsia.json gives env.RESEND_KEY). False: not sent
export async function sendEmail(env, mail, key) {
  if (!env.RESEND_KEY) {
    console.error('Email is off: add "email": true to openpolsia.json');
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_KEY, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify(mail)
  });
  if (res.ok) return true;
  console.error("email failed", res.status, (await res.text()).slice(0, 200));
  return false;
}
```
