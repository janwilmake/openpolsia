# lib.js: shared code and the magic-link login

Every recipe of this skill imports it. Copy it as it is into the app's folder, next to index.js. Nothing in it changes.

The login: the visitor types their email, gets a one-time link (15 minutes), and opens it; a session cookie keeps them logged in for 30 days. Only addresses the recipe allows get a link; everyone sees the same answer, so nobody learns who has access. At most 5 links an hour per visitor. Opening the link only shows a Log in button (mail scanners open links too); the click logs in.

Sign in with Google for apps is coming. When `deployApp` or whoami offers it, it can replace the email step; keep the same list of allowed addresses.

## apps/<app>/lib.js

```js
// Shared by the client-work recipes: HTML helpers, a same-site check for
// forms, hashing, email, and a magic-link login.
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

const LINK_MINUTES = 15;
const SESSION_DAYS = 30;
const LINKS_PER_HOUR = 5;
const COOKIE = "__Host-sid";

// Magic-link login. o: { name, from, home: "/admin", allowed: async (email) => true or false }
export class Login {
  constructor(sql, env, o) {
    this.sql = sql;
    this.env = env;
    this.o = o;
    sql.exec(`CREATE TABLE IF NOT EXISTS login_link (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS login_session (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_ask (who TEXT NOT NULL, at INTEGER NOT NULL)`);
  }

  // The logged-in visitor's email, or null
  async user(request) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(request.headers.get("cookie") || "");
    if (!m) return null;
    const row = this.sql.exec("SELECT email FROM login_session WHERE hash = ? AND expires > ?", await sha256(m[1]), Date.now()).toArray()[0];
    return row ? row.email : null;
  }

  // /login, /login/<token> and /logout; null for any other path
  async handle(request, url) {
    const p = url.pathname;
    const post = request.method === "POST";
    if (p !== "/login" && p !== "/logout" && !p.startsWith("/login/")) return null;
    if (post && !sameSite(request, url)) return page("Log in", "<p>Please use the form on this site.</p>", 403);
    if (p === "/logout") {
      const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(request.headers.get("cookie") || "");
      if (post && m) this.sql.exec("DELETE FROM login_session WHERE hash = ?", await sha256(m[1]));
      return new Response(null, { status: 303, headers: { location: "/", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
    }
    if (p === "/login") return post ? this.ask(request, url) : this.form();
    const token = p.slice(7);
    if (!/^[a-f0-9]{64}$/.test(token)) return page("Log in", `<p>This link doesn't work. <a href="/login">Get a new one</a>.</p>`, 404);
    // Mail scanners open links: a GET only shows the button
    if (!post) return page("Log in", `<form method="post"><button>Log in to ${esc(this.o.name)}</button></form>`);
    const now = Date.now();
    const row = this.sql.exec("UPDATE login_link SET used = 1 WHERE hash = ? AND used = 0 AND expires > ? RETURNING email", await sha256(token), now).toArray()[0];
    if (!row) return page("Log in", `<p>This link has expired or was used. <a href="/login">Get a new one</a>.</p>`, 410);
    const sid = randomId(32);
    this.sql.exec("DELETE FROM login_session WHERE expires < ?", now);
    this.sql.exec("INSERT INTO login_session (hash, email, expires) VALUES (?, ?, ?)", await sha256(sid), row.email, now + SESSION_DAYS * 86400000);
    return new Response(null, {
      status: 303,
      headers: { location: this.o.home, "cache-control": "no-store", "set-cookie": `${COOKIE}=${sid}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax` }
    });
  }

  form(note = "") {
    return page("Log in", `<h1>Log in to ${esc(this.o.name)}</h1>${note}<form method="post" action="/login"><p><input type="email" name="email" required autocomplete="email" placeholder="you@example.com"> <button>Email me a link</button></p></form>`);
  }

  async ask(request, url) {
    const form = await request.formData().catch(() => null);
    const email = String(form?.get("email") || "").trim().toLowerCase();
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return this.form("<p>Please enter a valid email address.</p>");
    const now = Date.now();
    const who = await ipHash(this.sql, request);
    this.sql.exec("DELETE FROM login_ask WHERE at < ?", now - 3600000);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM login_ask WHERE who = ?", who).toArray()[0].n >= LINKS_PER_HOUR) return page("Log in", "<p>Too many links asked for. Try again in an hour.</p>", 429);
    this.sql.exec("INSERT INTO login_ask (who, at) VALUES (?, ?)", who, now);
    if (await this.o.allowed(email)) {
      const token = randomId(32);
      this.sql.exec("INSERT INTO login_link (hash, email, expires) VALUES (?, ?, ?)", await sha256(token), email, now + LINK_MINUTES * 60000);
      const text = `Log in to ${this.o.name} with this link (it works ${LINK_MINUTES} minutes, once):\n\n${url.origin}/login/${token}\n\nDidn't ask for it? Ignore this email.`;
      await sendEmail(this.env, { from: this.o.from, to: email, subject: `Your login link for ${this.o.name}`, text });
    }
    return page("Check your email", `<p>If ${esc(email)} has access, a login link is on its way. It works ${LINK_MINUTES} minutes, once.</p>`);
  }
}
```
