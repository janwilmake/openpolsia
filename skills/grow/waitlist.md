# Waitlist with referrals

Before launch: people join a list for the product, confirm their address, and get their place in line and a share link; each friend who joins through it and confirms moves them up. At launch the first places get an invite email, a few at a time. The app "waitlist". Its three files are below: copy them exactly, change only config.js.

Rules:

- Only the founder's facts: what the product is, when it comes (only a date the founder gave), what being early gets (only what they offer). Never invent a count of people waiting, a launch date, a prize or a discount.
- A place counts only once its address is confirmed (the link in the email), and so does a friend's referral, so made-up addresses move nobody up.
- The list is for the launch: the invite and the confirmation are the only emails it sends. A newsletter needs its own consent (list.md). Everyone can leave the list from their own page, and their row is deleted.
- `boost` and `invite` change places: change them only with the founder's yes, and never move one person by hand.
- Worker app: needs a saved card with a monthly top-up or auto-recharge (`deployApp`'s paywall answer says how).

## Build and test

1. Ask the founder in one message: the product's name and one line on it, what joining early gets (or nothing), how many places a confirmed friend is worth (default 3; 0 turns referrals off), and what happens at launch (the address the invite sends people to). Write the three files to apps/waitlist/ and fill in config.js; `invite` stays 0 until launch.
2. `deployApp` "waitlist". `testApp` "/". `testAppWrite` POST /join with contentType application/x-www-form-urlencoded and body `email=test%40example.com`: a 303 to /check. `appLogs emails` env preview with the email's id shows the confirm link (to example.com: logged, not sent); `testApp` its path (/me/<token>) shows the Confirm button; `testAppWrite` POST that path confirms (a 303), and `testApp` it again shows place 1 and the share link. A join through the share link (`testAppWrite` POST /join with `email=friend%40example.com&r=<code>`) and its confirm moves the first one up.
3. Show the founder the preview. With their yes: `promoteApp` "waitlist", and a "Join the waitlist" button on the website to its live address with ?ref=<channel> links where it is shared.

## The list

`queryAppDb` app "waitlist" (env production; 3 is `boost`):

```sql
SELECT COUNT(*) AS waiting, SUM(refs) AS referrals FROM entry WHERE confirmed_at IS NOT NULL
SELECT email, name, refs, ref, joined_at, invited_at FROM entry WHERE confirmed_at IS NOT NULL ORDER BY id - 3 * refs, refs DESC, id LIMIT 50
SELECT ref, COUNT(*) AS n FROM entry WHERE confirmed_at IS NOT NULL GROUP BY ref ORDER BY n DESC
```

## Launch: the invites

With the founder's yes on the invite text and how many: set `invite` to the number of places to invite (the first 50, say), `inviteUrl` and the texts, `deployApp`, `testApp`, `promoteApp`. Every 15 minutes the "invites" cron emails up to 5 people who are in those places and weren't invited yet (live app email has its limits per minute and day), and their page then says they're in. To try it in the preview: `runAppCron` app "waitlist", name "invites", env preview. Invite more by raising `invite`; `SELECT COUNT(*) FROM entry WHERE invited_at IS NOT NULL` counts who got one.

## apps/waitlist/config.js

```js
// The waitlist's settings. Change them with the founder, then deployApp.
export default {
  business: "Acme",
  // The emails' sender name is the company's name on the platform
  product: "Acme",
  pitch: "One line: what it is and who it's for.",
  // What being early gets, only what the founder offers; empty: nothing said
  perk: "",
  // Places a friend moves you up once they confirm (0: no referrals)
  boost: 3,
  privacy: "We email you only about the launch. Leave the list any time from your page.",
  // Launch: the first `invite` places get the invite email (0: nobody yet)
  invite: 0,
  inviteUrl: "", // where the invite sends them (https)
  inviteSubject: "You're in",
  inviteText: "Acme is ready for you. Start here:"
};
```

## apps/waitlist/openpolsia.json

```json
{ "email": true, "crons": [{ "name": "invites", "schedule": "*/15 * * * *" }] }
```

## apps/waitlist/index.js

```js
// A waitlist with referrals: join (POST /join), confirm by the emailed link
// (/me/<token>: a button, so mail scanners don't confirm), then the place in
// line and a share link (/?r=<code>). A confirmed friend moves the referrer
// up config.boost places. The "invites" cron emails the first config.invite
// places at launch, 5 per run. Addresses are confirmed before they count.
import { DurableObject } from "cloudflare:workers";
import config from "./config.js";

const PER_VISITOR_DAY = 5;
const RESEND_AFTER_MS = 10 * 60_000;
const INVITES_PER_RUN = 5;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
const refOf = (v) => (/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(String(v || "")) ? String(v).toLowerCase() : null);

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><meta name="description" content="${esc(config.pitch)}"><meta property="og:title" content="${esc(title)}">
<style>body{font:17px/1.5 system-ui,sans-serif;max-width:34em;margin:3em auto;padding:0 1em;color:#222}input[type=email],input[type=text]{width:100%;box-sizing:border-box;font:inherit;padding:.6em;border:1px solid #bbb;border-radius:6px;margin:.3em 0}button{font:inherit;padding:.6em 1.4em;border:0;border-radius:6px;background:#222;color:#fff;cursor:pointer}.big{font-size:2.4em;font-weight:700;margin:.2em 0}.hp{position:absolute;left:-10000px}.share a{margin-right:1em}small{color:#666}button.link{background:none;color:#666;padding:0;text-decoration:underline}</style>
<body>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}
const notFound = () => page("Not found", "<p>This link doesn't work. Join again from the start page.</p>", 404);

// A POST from this app's own pages
function sameSite(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS entry (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, code TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE,
      referred_by TEXT, ref TEXT, refs INTEGER NOT NULL DEFAULT 0, joined_at TEXT NOT NULL, confirmed_at TEXT, invited_at TEXT, emailed_ms INTEGER NOT NULL DEFAULT 0)`);
    sql.exec("CREATE TABLE IF NOT EXISTS visitor_day (day TEXT NOT NULL, hash TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, hash))");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec("INSERT INTO meta (key, value) VALUES ('salt', ?) ON CONFLICT(key) DO NOTHING", newToken());
  }

  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    const p = url.pathname;
    if (p === "/" && (request.method === "GET" || request.method === "HEAD")) return this.home(url);
    if (p === "/check") return page(config.product, `<h1>Check your inbox</h1><p>We sent a link to confirm your place. It may take a few minutes; look in spam too.</p>`);
    if (p === "/join" && request.method === "POST") return this.join(request, url);
    const me = p.match(/^\/me\/([0-9a-f]{32})(\/leave)?$/);
    if (!me) return notFound();
    const row = sql.exec("SELECT * FROM entry WHERE token = ?", me[1]).toArray()[0];
    if (!row) return notFound();
    if (request.method === "POST") {
      if (!sameSite(request, url)) return page(config.product, "<p>Please use the button on your page.</p>", 403);
      if (me[2]) {
        sql.exec("DELETE FROM entry WHERE id = ?", row.id);
        return page(config.product, "<h1>You left the list</h1><p>Your address is deleted.</p>");
      }
      this.ctx.storage.transactionSync(() => {
        const done = sql.exec("UPDATE entry SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL RETURNING referred_by", new Date().toISOString(), row.id).toArray()[0];
        if (done && done.referred_by) sql.exec("UPDATE entry SET refs = refs + 1 WHERE code = ? AND id != ?", done.referred_by, row.id);
      });
      return Response.redirect(`${url.origin}/me/${row.token}`, 303);
    }
    if (me[2]) return notFound();
    return this.mine(row, url);
  }

  home(url) {
    const r = refOf(url.searchParams.get("r")) || "";
    const ref = refOf(url.searchParams.get("ref")) || (r ? "friend" : "");
    return page(config.product, `<h1>${esc(config.product)}</h1><p>${esc(config.pitch)}</p>${config.perk ? `<p>${esc(config.perk)}</p>` : ""}
<form method="post" action="/join"><input type="email" name="email" required placeholder="you@example.com" aria-label="Email"><input type="text" name="name" maxlength="100" placeholder="Your name (optional)" aria-label="Name">
<input type="hidden" name="r" value="${esc(r)}"><input type="hidden" name="ref" value="${esc(ref)}"><label class="hp" aria-hidden="true">Leave this empty <input type="text" name="website_url" tabindex="-1" autocomplete="off"></label>
<button type="submit">Join the waitlist</button></form><p><small>${esc(config.privacy)}</small></p>`);
  }

  async join(request, url) {
    const sql = this.ctx.storage.sql;
    const form = await request.formData().catch(() => null);
    const check = Response.redirect(url.origin + "/check", 303);
    if (!form || String(form.get("website_url") || "").trim()) return check;
    const email = String(form.get("email") || "").trim().toLowerCase();
    if (email.length > 254 || !EMAIL.test(email)) return page(config.product, `<p>Please enter a valid email address.</p><p><a href="/">Back</a></p>`, 400);
    // At most PER_VISITOR_DAY joins per visitor a day (the IP hashed with a salt, kept one day)
    const day = new Date().toISOString().slice(0, 10);
    const salt = sql.exec("SELECT value FROM meta WHERE key = 'salt'").toArray()[0].value;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}|${day}|${request.headers.get("cf-connecting-ip") || ""}`));
    const visitor = hex(new Uint8Array(digest)).slice(0, 32);
    sql.exec("DELETE FROM visitor_day WHERE day < ?", day);
    sql.exec("INSERT INTO visitor_day (day, hash, n) VALUES (?, ?, 0) ON CONFLICT(day, hash) DO NOTHING", day, visitor);
    if (!sql.exec("UPDATE visitor_day SET n = n + 1 WHERE day = ? AND hash = ? AND n < ? RETURNING n", day, visitor, PER_VISITOR_DAY).toArray().length) {
      return page(config.product, "<p>Too many sign-ups from here today. Please try again tomorrow.</p>", 429);
    }
    let row = sql.exec("SELECT * FROM entry WHERE email = ?", email).toArray()[0];
    if (!row) {
      const r = refOf(form.get("r"));
      const referrer = r && config.boost > 0 ? sql.exec("SELECT code FROM entry WHERE code = ?", r).toArray()[0] : null;
      row = sql.exec(
        "INSERT INTO entry (email, name, code, token, referred_by, ref, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
        email, String(form.get("name") || "").trim().slice(0, 100) || null, newCode(), newToken(), referrer ? referrer.code : null, refOf(form.get("ref")), new Date().toISOString()
      ).toArray()[0];
    }
    // The same answer for a new and a known address; at most one email per address per 10 minutes
    if (Date.now() - row.emailed_ms >= RESEND_AFTER_MS) {
      sql.exec("UPDATE entry SET emailed_ms = ? WHERE id = ?", Date.now(), row.id);
      const link = `${url.origin}/me/${row.token}`;
      const confirmed = !!row.confirmed_at;
      await this.sendEmail({
        from: "hello@example.com",
        to: row.email,
        subject: confirmed ? `Your place on the ${config.product} waitlist` : `Confirm your place on the ${config.product} waitlist`,
        html: `<p>${confirmed ? "Here is the link to your place in line:" : "Confirm your place in line:"}</p><p><a href="${esc(link)}">${esc(link)}</a></p><p>If you didn't sign up, ignore this email: without a click you're not on the list.</p>`
      });
    }
    return check;
  }

  mine(row, url) {
    const sql = this.ctx.storage.sql;
    const action = `/me/${row.token}`;
    if (!row.confirmed_at) {
      return page(config.product, `<h1>Confirm your place</h1><p>${esc(row.email)}</p><form method="post" action="${action}"><button type="submit">Confirm my place</button></form>`);
    }
    const leave = `<form method="post" action="${action}/leave"><button class="link" type="submit">Leave the list</button></form>`;
    if (row.invited_at && /^https:\/\//.test(config.inviteUrl)) {
      return page(config.product, `<h1>You're in</h1><p>${esc(config.inviteText)}</p><p><a href="${esc(config.inviteUrl)}">${esc(config.inviteUrl)}</a></p>${leave}`);
    }
    const b = Math.max(0, Number(config.boost) || 0);
    const score = row.id - b * row.refs;
    // The order: id - boost * refs, then more referrals first, then who joined first
    const ahead = sql.exec(
      "SELECT COUNT(*) AS n FROM entry WHERE confirmed_at IS NOT NULL AND id != ? AND (id - ? * refs < ? OR (id - ? * refs = ? AND (refs > ? OR (refs = ? AND id < ?))))",
      row.id, b, score, b, score, row.refs, row.refs, row.id
    ).toArray()[0].n;
    const share = `${url.origin}/?r=${row.code}`;
    const text = `I joined the ${config.product} waitlist: ${config.pitch}`;
    const links = [
      ["Email", `mailto:?subject=${encodeURIComponent(config.product)}&body=${encodeURIComponent(text + "\n" + share)}`],
      ["WhatsApp", `https://wa.me/?text=${encodeURIComponent(text + " " + share)}`],
      ["X", `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(share)}`],
      ["LinkedIn", `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(share)}`]
    ];
    const referral = b > 0
      ? `<p>Each friend who joins with your link and confirms moves you up ${b} places. Friends so far: ${row.refs}.</p><input type="text" readonly value="${esc(share)}" aria-label="Your link" onfocus="this.select()"><p class="share">${links.map(([n, h]) => `<a href="${esc(h)}" target="_blank" rel="noopener">${n}</a>`).join("")}</p>`
      : "";
    return page(config.product, `<h1>You're on the list for ${esc(config.product)}</h1><p>Your place:</p><p class="big">${ahead + 1}</p>${referral}${leave}`);
  }

  // The "invites" cron: the first config.invite places, up to INVITES_PER_RUN a run
  async scheduled() {
    const sql = this.ctx.storage.sql;
    const n = Math.max(0, Math.floor(Number(config.invite) || 0));
    if (!n) return;
    if (!/^https:\/\//.test(config.inviteUrl)) return console.error("invite is set, but inviteUrl isn't an https address: no invites sent");
    const b = Math.max(0, Number(config.boost) || 0);
    const due = sql.exec(
      "SELECT * FROM (SELECT * FROM entry WHERE confirmed_at IS NOT NULL ORDER BY id - ? * refs, refs DESC, id LIMIT ?) WHERE invited_at IS NULL LIMIT ?", b, n, INVITES_PER_RUN
    ).toArray();
    for (const row of due) {
      const sent = await this.sendEmail({
        from: "hello@example.com",
        to: row.email,
        subject: config.inviteSubject,
        html: `<p>${esc(config.inviteText)}</p><p><a href="${esc(config.inviteUrl)}">${esc(config.inviteUrl)}</a></p>`
      });
      if (!sent) break;
      sql.exec("UPDATE entry SET invited_at = ? WHERE id = ?", new Date().toISOString(), row.id);
    }
  }

  // "email": true in openpolsia.json gives env.RESEND_KEY
  async sendEmail(mail) {
    if (!this.env.RESEND_KEY) {
      console.error('Email is off: add "email": true to openpolsia.json');
      return false;
    }
    const res = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + this.env.RESEND_KEY, "Content-Type": "application/json" }, body: JSON.stringify(mail) }).catch(() => null);
    if (res && res.ok) return true;
    console.error("email failed", res ? res.status : "network");
    return false;
  }
}
```
