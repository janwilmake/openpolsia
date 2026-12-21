# Review links: the client comments on a preview and approves

A preview's address (`deployApp` gives it) is a secret link: anyone who has it can open the preview, without an account, and search engines don't index it. This recipe adds a small Review box to every page of the preview: the client types their name, comments on the page they're on, and clicks Approve when it's right. The founder gets an email for an approval and for new comments (at most one an hour). The live app never shows the box, and its review addresses answer 404.

Share the preview address only with the client. On the company's own domain, when the founder wants a nicer name: `setupDomain` {domain: "test.example.com", app, env: "preview"}; anyone who knows that name sees the preview. It stays the same across deploys and doesn't expire; there is no tool yet to make a new one. To stop taking comments, set `open: false` and deploy.

Needs a worker app that sends email (a saved card with a monthly top-up or auto-recharge). For the website, "site" becomes one; sign-ups keep working.

## 1. Build it

1. apps/<app>/lib.js from lib.md; apps/<app>/review.js and apps/<app>/review-bar.js below (change only `REVIEW`); `"email": true` in openpolsia.json.
2. index.js: the one below for an app that only serves its pages. An app that has an index.js already (the CMS, a shop) gets the two marked lines: the review routes first, the box on each page it serves.
3. `deployApp`, then `testApp` "/" (the page ends with the review-bar.js script tag) and `testAppWrite` POST /_review/comment, contentType application/json, body {"name": "Test", "page": "/", "text": "A test comment"}: {"ok": true}, and an email to the founder (`appLogs emails` env preview).
4. Give the founder the preview address to send to the client, with one line on how it works.

## 2. Read the review

`queryAppDb` app "<app>" env preview:

- `SELECT page, name, text, created_at FROM review_comment ORDER BY id DESC LIMIT 50`
- `SELECT name, page, created_at FROM review_approval ORDER BY id DESC`

Make the changes, deploy again (the same address), and tell the client. An approval is for what the preview showed at that time: when they approve, `promoteApp` that version with the founder's yes, before any new deploy.

## apps/<app>/index.js

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles, isSignup, handleSignup } from "./__openpolsia.js";
import { Review } from "./review.js";

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.review = new Review(ctx.storage.sql, env);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (isSignup(request)) return handleSignup(request, this.ctx.storage.sql);
    const r = await this.review.handle(request, url); // review: the routes
    if (r) return r;
    return this.review.addBar(url, await serveFiles(request)); // review: the box on each page
  }
}
```

## apps/<app>/review.js

```js
// A comment-and-approve box on the PREVIEW of this app (never on the live app)
import { page, sameSite, ipHash, sendEmail } from "./lib.js";

export const REVIEW = {
  open: true, // false: comments and approvals are refused
  owner: "founder@acme.example", // gets the emails
  from: "Acme Studio <hello@acme.example>"
};
const PER_HOUR = 30; // comments and approvals per visitor
const isPreview = (url) => /--preview-[a-z0-9]+--/.test(url.hostname);
const json = (v, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });

export class Review {
  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
    sql.exec(`CREATE TABLE IF NOT EXISTS review_comment (id INTEGER PRIMARY KEY, page TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, who TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_approval (id INTEGER PRIMARY KEY, page TEXT NOT NULL, name TEXT NOT NULL, who TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  // The box on an HTML page of the preview
  async addBar(url, res) {
    if (!isPreview(url) || !(res.headers.get("content-type") || "").startsWith("text/html")) return res;
    const tag = `<script src="/review-bar.js" defer></script>`;
    const html = await res.text();
    const at = html.lastIndexOf("</body>");
    const headers = new Headers(res.headers);
    headers.delete("etag"); // the file's, not this page's
    headers.set("cache-control", "no-store");
    return new Response(at < 0 ? html + tag : html.slice(0, at) + tag + html.slice(at), { status: res.status, headers });
  }

  // /_review/comment, /_review/approve, /_review/comments; null for other paths
  async handle(request, url) {
    if (!url.pathname.startsWith("/_review/")) return null;
    if (!isPreview(url)) return page("Not found", "<p>This page doesn't exist.</p>", 404);
    if (url.pathname === "/_review/comments" && request.method === "GET") {
      const rows = this.sql.exec("SELECT name, text, created_at FROM review_comment WHERE page = ? ORDER BY id DESC LIMIT 100", url.searchParams.get("page") || "/").toArray();
      return json({ comments: rows });
    }
    const kind = { "/_review/comment": "comment", "/_review/approve": "approve" }[url.pathname];
    if (!kind || request.method !== "POST") return json({ error: "Not found" }, 404);
    if (!sameSite(request, url)) return json({ error: "Please use the review box on this site." }, 403);
    if (!REVIEW.open) return json({ error: "This review is closed." }, 403);
    const b = await request.json().catch(() => ({}));
    const name = String(b.name || "").trim().slice(0, 80);
    const text = String(b.text || "").trim();
    const where = String(b.page || "/");
    if (!name) return json({ error: "Your name, please." }, 400);
    if (!where.startsWith("/") || where.length > 300) return json({ error: "Which page?" }, 400);
    if (kind === "comment" && (!text || text.length > 2000)) return json({ error: "A comment of up to 2,000 characters, please." }, 400);
    const who = await ipHash(this.sql, request);
    const hour = new Date(Date.now() - 3600000).toISOString();
    const n = this.sql.exec("SELECT (SELECT COUNT(*) FROM review_comment WHERE who = ? AND created_at > ?) + (SELECT COUNT(*) FROM review_approval WHERE who = ? AND created_at > ?) AS n", who, hour, who, hour).toArray()[0].n;
    if (n >= PER_HOUR) return json({ error: "That's a lot for one hour. Please try again later." }, 429);
    const now = new Date().toISOString();
    if (kind === "approve") {
      this.sql.exec("INSERT INTO review_approval (page, name, who, created_at) VALUES (?, ?, ?, ?)", where, name, who, now);
      await this.mail(`Approved by ${name}`, `${name} approved the preview at ${url.origin}${where} (${now} UTC).`);
      return json({ ok: true });
    }
    this.sql.exec("INSERT INTO review_comment (page, name, text, who, created_at) VALUES (?, ?, ?, ?, ?)", where, name, text, who, now);
    // At most one email an hour about comments
    const due = this.sql.exec("UPDATE review_meta SET value = ? WHERE key = 'mailed' AND value < ? RETURNING key", now, hour).toArray().length || this.sql.exec("INSERT INTO review_meta (key, value) VALUES ('mailed', ?) ON CONFLICT(key) DO NOTHING RETURNING key", now).toArray().length;
    if (due) {
      await this.mail(`New comments on the preview`, `${name} on ${where}:\n\n${text}\n\nMore may follow: they are all in the review_comment table (queryAppDb, env preview).`);
    }
    return json({ ok: true });
  }

  mail(subject, text) {
    return sendEmail(this.env, { from: REVIEW.from, to: REVIEW.owner, subject, text });
  }
}
```

## apps/<app>/review-bar.js

```js
(() => {
  const page = location.pathname;
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;width:280px;max-width:calc(100vw - 32px);padding:10px;font:14px/1.4 system-ui,sans-serif;color:#111;background:#fff;border:1px solid #bbb;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.2)";
  box.innerHTML = '<b>Review</b> <button data-x="hide" style="float:right">Hide</button><div data-x="body"><input data-x="name" placeholder="Your name" style="width:100%;margin:6px 0;box-sizing:border-box"><textarea data-x="text" rows="3" placeholder="A comment on this page" style="width:100%;box-sizing:border-box"></textarea><button data-x="send">Comment</button> <button data-x="ok">Approve</button><p data-x="msg"></p><div data-x="list" style="max-height:30vh;overflow:auto"></div></div>';
  document.body.appendChild(box);
  const $ = (x) => box.querySelector('[data-x="' + x + '"]');
  const say = (t) => ($("msg").textContent = t);
  $("name").value = localStorage.getItem("review-name") || "";
  const load = async () => {
    const j = await (await fetch("/_review/comments?page=" + encodeURIComponent(page))).json();
    $("list").replaceChildren(...j.comments.map((c) => Object.assign(document.createElement("p"), { textContent: c.name + ": " + c.text })));
  };
  const post = async (kind, extra) => {
    const name = $("name").value.trim();
    if (!name) return say("Your name first, please.");
    localStorage.setItem("review-name", name);
    const r = await fetch("/_review/" + kind, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, page, ...extra }) });
    const j = await r.json().catch(() => ({}));
    say(j.ok ? (kind === "approve" ? "Approved. Thank you!" : "Sent. Thank you!") : j.error || "That didn't work. Please try again.");
    if (j.ok && kind === "comment") {
      $("text").value = "";
      load();
    }
  };
  $("send").onclick = () => ($("text").value.trim() ? post("comment", { text: $("text").value }) : say("Write a comment first."));
  $("ok").onclick = () => confirm("Approve this version?") && post("approve", {});
  $("hide").onclick = () => ($("body").hidden = !$("body").hidden);
  load();
})();
```
