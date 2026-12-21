# CMS: the client edits the site without AI

The website's text and photos that change often (headline, opening hours, menu, prices, a photo) become blocks in the site's own database. The client signs in at /admin (Google, Microsoft or a link by email) and edits them in a plain form; the site shows the new text at once. Everything else on the site stays the AI's work.

The site becomes a worker app (its sign-in needs a saved card with a monthly top-up or auto-recharge). Sign-ups keep working.

## 1. Agree on it

With the founder: who may edit (their email addresses), and which blocks: a short name, a label, and today's text or image. Five to fifteen blocks is plenty; whole pages stay the AI's.

## 2. Build it

1. In each page, put `{{name}}` where a block goes: `<h1>{{headline}}</h1>`, `<p>{{hours}}</p>`, `<img src="{{photo}}" alt="The shop">`. Text is shown as typed (no HTML; line breaks kept).
2. apps/site/lib.js from lib.md, apps/site/index.js below (change only the lines above `IMAGE_TYPES`), and `"email": true` and `"auth": true` in apps/site/openpolsia.json (keep what is already there).
3. `deployApp` "site", `testApp` "/" (the blocks show their text) and "/admin" (a 303 to /auth/login), `testAppWrite` POST /auth/email with the founder's or an example.com address (the preview really emails it; example.com is logged, not sent): `appLogs emails` env preview shows the sign-in email.
4. Show the founder the preview; `promoteApp` "site" after their yes. Tell them: the client edits at <site>/admin; edits in the preview stay in the preview.

## apps/site/index.js

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles, isSignup, handleSignup, handleAuth, getUser } from "./__openpolsia.js";
import { page, esc, sameSite } from "./lib.js";

const SITE = "Bakery De Vries";
const FROM = "Bakery De Vries <hello@bakery.example>"; // the name and address the sign-in email comes from
const EDITORS = ["owner@bakery.example"]; // who may edit, lowercase
// {{name}} in any .html page shows the block
const BLOCKS = {
  headline: { label: "Headline", text: "Fresh bread, every morning" },
  hours: { label: "Opening hours", text: "Tue-Sat 7:00-15:00\nSun 8:00-12:00", long: true },
  photo: { label: "Photo of the shop", image: "/images/shop.jpg" }
};
const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGE = 5 * 1024 * 1024;
const show = (key, value) => (BLOCKS[key].image ? esc(value) : esc(value).replace(/\n/g, "<br>"));

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cms_block (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cms_history (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL)`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (isSignup(request)) return handleSignup(request, this.sql);
    // Sign in (Google or an email link, the platform's): the editors only
    const auth = await handleAuth(request, this.env, { name: SITE, from: FROM, allowed: async (email) => EDITORS.includes(email) });
    if (auth) return auth;
    if (url.pathname === "/admin") return this.admin(request, url);
    if (url.pathname.startsWith("/cms/")) return this.image(url.pathname.slice(5));
    const res = await serveFiles(request);
    if (request.method !== "GET" || !(res.headers.get("content-type") || "").startsWith("text/html")) return res;
    const values = this.values();
    const html = (await res.text()).replace(/\{\{([a-z0-9_]+)\}\}/g, (all, key) => (key in BLOCKS ? show(key, values[key]) : all));
    const headers = new Headers(res.headers);
    headers.delete("etag"); // the file's, not this page's
    headers.set("cache-control", "no-cache");
    return new Response(html, { status: res.status, headers });
  }

  values() {
    const v = {};
    for (const [key, b] of Object.entries(BLOCKS)) v[key] = b.image ?? b.text;
    for (const r of this.sql.exec("SELECT key, value FROM cms_block").toArray()) if (r.key in BLOCKS) v[r.key] = r.value;
    return v;
  }

  async admin(request, url) {
    if (request.method === "POST" && !sameSite(request, url)) return page("Edit", "<p>Please use the form on this site.</p>", 403);
    // Checked on every request: an address taken out of EDITORS is out at once
    const user = (await getUser(request, this.env))?.email;
    if (!user || !EDITORS.includes(user)) return Response.redirect(url.origin + "/auth/login?next=%2Fadmin", 303);
    if (request.method === "POST") {
      const form = await request.formData();
      for (const [key, b] of Object.entries(BLOCKS)) {
        let value = null;
        const file = b.image ? form.get(key) : null;
        if (file && typeof file === "object" && file.size > 0) {
          const ext = IMAGE_TYPES[file.type];
          if (!ext || file.size > MAX_IMAGE) return page("Edit", `<p>${esc(b.label)}: a JPEG, PNG, WebP or GIF up to 5 MB, please.</p><p><a href="/admin">Back</a></p>`, 400);
          const name = `${key}-${Date.now()}.${ext}`;
          await this.env.FILES.put("cms/" + name, new Uint8Array(await file.arrayBuffer()), { contentType: file.type });
          value = "/cms/" + name;
        } else if (!b.image && form.has(key)) value = String(form.get(key)).replace(/\r\n/g, "\n").trim().slice(0, 5000);
        if (value !== null && value !== this.values()[key]) this.save(key, value, user);
      }
      return Response.redirect(url.origin + "/admin?saved=1", 303);
    }
    const v = this.values();
    const fields = Object.entries(BLOCKS).map(([key, b]) => {
      if (b.image) return `<p>${esc(b.label)}<br><img src="${esc(v[key])}" alt="" style="max-width:240px;display:block"><input type="file" name="${key}" accept="image/jpeg,image/png,image/webp,image/gif"></p>`;
      const input = b.long ? `<textarea name="${key}" rows="5" style="width:100%">${esc(v[key])}</textarea>` : `<input name="${key}" value="${esc(v[key])}" style="width:100%">`;
      return `<p><label>${esc(b.label)}<br>${input}</label></p>`;
    });
    const saved = url.searchParams.has("saved") ? `<p><b>Saved.</b> <a href="/">See the site</a></p>` : "";
    return page("Edit " + SITE, `<h1>Edit ${esc(SITE)}</h1>${saved}<form method="post" enctype="multipart/form-data">${fields.join("")}<p><button>Save</button></p></form><form method="post" action="/auth/logout"><p>Signed in as ${esc(user)}. <button>Sign out</button></p></form>`);
  }

  save(key, value, by) {
    const at = new Date().toISOString();
    this.sql.exec("INSERT INTO cms_history (key, value, at, by) VALUES (?, ?, ?, ?)", key, value, at, by);
    this.sql.exec("INSERT INTO cms_block (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by", key, value, at, by);
  }

  async image(name) {
    const f = /^[a-z0-9_]+-\d+\.(jpg|png|webp|gif)$/.test(name) ? await this.env.FILES.get("cms/" + name) : null;
    if (!f) return page("Not found", "<p>This image doesn't exist.</p>", 404);
    return new Response(f.body, { headers: { "content-type": f.contentType, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
  }
}
```

## Later

- A new block: add it to `BLOCKS` and the page, deploy, promote. A block taken out of `BLOCKS` keeps its rows but no longer shows.
- What changed: `queryAppDb` app "site" env production, `SELECT key, value, at, by FROM cms_history ORDER BY id DESC LIMIT 20`. To put an old text back: a scripts/undo.sql with an `UPDATE cms_block SET value = ... WHERE key = ...` and `changeAppData script` (preview first, then production).
- Another editor: add the address to `EDITORS`, deploy, promote.
- An editor leaves: take the address out of `EDITORS`, deploy, promote (they are out at the next request). A lost laptop or a shared session: `setAppEnabled` app "site", enabled true, signOutUsers "production" signs every editor out; they sign in again.
