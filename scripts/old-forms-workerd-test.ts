// Old sign-up forms that save nothing (old-forms.ts), in workerd itself
// (Miniflare, headless: HTMLRewriter exists only there): the real AppEdge,
// with a company's object that keeps the sign-ups as the real one does
// (storeStaticSignup on its SQLite). A visitor gets the page, sends the form
// it holds as a browser would, and the address is in the list. And every
// form that must stay as it is: the page goes out byte for byte. Turnstile is
// faked (the Worker's fetch). The pages are made up here. Only for a company
// whose owner was told and didn't say no (the record's oldForms).
// Run: node scripts/check.mjs old-forms
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { AppEdge } from "./src/capabilities/hosting/app-edge";
import { readStaticSignups, storeStaticSignup } from "./src/capabilities/hosting/static-signups";
import { saveOldForms } from "./src/capabilities/hosting/old-forms";
const tokens = [];
globalThis.fetch = async (url, init) => {
  if (!String(url).includes("/turnstile/v0/siteverify")) throw new Error("no network here: " + url);
  const token = new URLSearchParams(String(init.body)).get("response");
  tokens.push(token);
  return Response.json({ success: token === "good", hostname: "acme.openpolsia.app" });
};
export class CompanyDO extends DurableObject {
  subscribed = [];
  set(site) { this.site = site; }
  appEdgeRecord(app, env) {
    const s = this.site;
    return { app, env, found: true, main: s.main ?? true, disabled: false, previewToken: "tok", tier: s.tier || "free", overLimit: false, stamp: "s", ...(s.oldForms === false ? {} : { oldForms: true }),
      version: { id: "v", filesId: "v", hash: "h", kind: s.kind || "static", database: false, files: Object.keys(s.files), serverModules: s.serverModules || [], loaderId: s.loaderId ?? null, ...(s.redirects ? { redirects: s.redirects } : {}), ...(s.assets ? { assets: s.assets } : {}) } };
  }
  appEdgeFile(id, path) { return this.site.files[path] ?? null; }
  appStaticSignup(app, env, s, visitor) { return storeStaticSignup(this.ctx.storage.sql, app, env, "free", s, visitor); }
  listSubscribe(app, env, input) { this.subscribed.push(input.email); return { ok: true, status: "pending" }; }
  edgeReport() { return { overLimit: false }; }
  saved() { return { subscribed: this.subscribed, rows: ["production", "preview"].flatMap((e) => readStaticSignups(this.ctx.storage.sql, "site", e).rows.map((r) => ({ ...r, env: e, fields: JSON.parse(r.fields) }))) }; }
}
export default {
  async fetch(request, env, ctx) {
    const company = request.headers.get("x-company");
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company));
    const u = new URL(request.url);
    if (u.pathname === "/.set") return Response.json(await stub.set(await request.json()) ?? null);
    if (u.pathname === "/.tokens") return Response.json(tokens);
    if (u.pathname === "/.saved") return Response.json(await stub.saved());
    const on = request.headers.get("x-turnstile") ? { TURNSTILE_SITE_KEY: "0xSITE", TURNSTILE_SECRET_KEY: "secret" } : {};
    const preview = request.headers.get("x-preview");
    // (the runtime's own host: the site's address comes in a header)
    const to = new Request("https://" + (request.headers.get("x-host") || "acme.openpolsia.app") + u.pathname + u.search, request);
    const edge = new AppEdge();
    edge.saveOldForms = saveOldForms;
    return edge.serve(to, { ...env, ...on }, ctx, { companyId: company, slug: "acme", app: "site", env: preview ? "preview" : "production", via: "subdomain", ...(preview ? { token: "tok" } : {}) });
  }
};`;

const worker = (await build({ stdin: { contents: SOURCE, resolveDir: process.cwd(), loader: "js" }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary" }, logLevel: "error" })).outputFiles[0].text;
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { COMPANY_DO: { type: "durable-object", worker: "w", exportName: "CompanyDO" }, BETTER_AUTH_SECRET: { type: "text", value: "test-secret" } },
        exports: { CompanyDO: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

let companies = 0;
type Site = { files: Record<string, string>; oldForms?: boolean; kind?: string; tier?: string; loaderId?: string | null; main?: boolean; serverModules?: string[]; redirects?: unknown[]; assets?: unknown };
async function site(files: string | Record<string, string>, more: Partial<Site> = {}, headers: Record<string, string> = {}) {
  const base = { "x-company": "c" + ++companies, ...headers };
  const go = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => mf.dispatchFetch("http://x" + path, { redirect: "manual", ...init, headers: { ...base, ...init.headers } } as any);
  await go("/.set", { method: "POST", body: JSON.stringify({ files: typeof files === "string" ? { "index.html": files } : files, ...more }) });
  return {
    go,
    page: async (path = "/") => (await go(path)).text(),
    saved: async () => (await (await go("/.saved")).json()) as { subscribed: string[]; rows: any[] },
    /** The nth form of a page, sent as a browser without JavaScript would */
    async send(values: Record<string, string>, o: { path?: string; nth?: number; ip?: string; token?: string } = {}) {
      const path = o.path || "/";
      const html = await this.page(path);
      const form = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)][o.nth || 0][0];
      const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}=["']([^"']*)`, "i"))?.[1];
      const tag = form.match(/<form\b[^>]*>/i)![0];
      const body = new URLSearchParams();
      for (const [control] of form.matchAll(/<(input|textarea|select)\b[^>]*>/gi)) {
        const name = attr(control, "name");
        if (name && name in values) body.append(name, values[name]);
      }
      if (o.token) body.append("cf-turnstile-response", o.token);
      const at = new URL(attr(tag, "action") || path, "http://x" + path);
      const to = at.pathname + at.search;
      const post = attr(tag, "method")?.toLowerCase() === "post";
      return post
        ? go(to, { method: "POST", body: body.toString(), headers: { "content-type": attr(tag, "enctype") || "application/x-www-form-urlencoded", referer: `https://${headers["x-host"] || "acme.openpolsia.app"}${path}`, "cf-connecting-ip": o.ip || "198.51.100.7" } })
        : go(at.pathname + "?" + body);
    }
  };
}
const FORM = (attrs: string, fields = '<input type="email" name="email" required>', button = "Join the waitlist") => `<!doctype html><html><body>\n<h1>Kites & more</h1>\n<form ${attrs}>${fields}<button type="submit">${button}</button></form>\n</body></html>`;

await test("a form that posts to its own page is saved: no action, an empty one, #signup, #, the page's own path, another page, multipart; the rest of the page is the same", async () => {
  const pages = ['method="post" action="#signup"', 'method="post" action=""', 'method="POST" action="#"', 'class="signup" method="post"', "method=post action='/'", 'method="post" action="?sent=1"', 'method="post" action="thanks.html"', 'method="post" action="/thanks"', 'method="post" enctype="multipart/form-data"', 'method="post" action="https://acme.openpolsia.app/"'];
  for (const attrs of pages) {
    const html = FORM(attrs);
    const s = await site({ "index.html": html, "thanks.html": "<h1>Thanks</h1>" });
    const res = await s.go("/");
    assert.equal(res.headers.get("content-type"), "text/html;charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "public, max-age=60");
    const sent = await res.text();
    const rest = (h: string) => h.replace(/<form\b[^>]*>/, "<form>").replace(/<input type="text" name="website_url"[^>]*>/, "");
    assert.equal(rest(sent), rest(html), attrs);
    assert.match(sent, /<form [^>]*action="\/signup\?f=old"/, attrs);
    const ok = await s.send({ email: "Ann@example.com" });
    assert.equal(ok.status, 200, attrs);
    assert.match(await ok.text(), /Thanks! You're on the list\.|Thanks! You&#39;re on the list\./);
    const { rows } = await s.saved();
    assert.deepEqual(rows.map((r) => [r.email, r.page, r.env]), [["ann@example.com", "/", "production"]], attrs);
  }
});

await test("a form without a method (the address went into the URL) is posted; an email field without a name gets one; every form of the page; other fields kept", async () => {
  const get = await site(FORM("", '<input type="text" name="name" placeholder="Your name"><input type="email" name="email"><textarea name="message" placeholder="Your message"></textarea>'));
  assert.equal((await get.send({ name: "Bo", email: "bo@example.com", message: "Hi" })).status, 200);
  assert.deepEqual((await get.saved()).rows.map((r) => [r.name, r.email, r.message]), [["Bo", "bo@example.com", "Hi"]]);

  const two = FORM('method="post"', '<input type=email placeholder="Your email">') + FORM('method="post" action="#b"', '<input type="email" name="correo"><input name="telefono" type="tel" placeholder="Tel&eacute;fono">');
  const s = await site(two);
  assert.equal((await s.send({ email: "a@example.com" })).status, 200);
  assert.equal((await s.send({ email: "b@example.com", telefono: "123" }, { nth: 1 })).status, 200);
  assert.deepEqual((await s.saved()).rows.map((r) => [r.email, r.fields]), [["b@example.com", { telefono: "123" }], ["a@example.com", {}]]);
});

await test("onsubmit=\"return false\" on a page without any script only blocks the form: taken off; with a script it stays", async () => {
  const form = FORM('class="cta" onsubmit="return false;"', '<input type="email">');
  const s = await site(form);
  assert.doesNotMatch(await s.page(), /onsubmit/);
  assert.equal((await s.send({ email: "a@example.com" })).status, 200);
  assert.equal((await s.saved()).rows.length, 1);
  const prevented = await site(FORM('onsubmit="event.preventDefault()"'));
  assert.doesNotMatch(await prevented.page(), /onsubmit/);
  const scripted = form + "<script>document.querySelector('button').onclick = join</script>";
  assert.equal(await (await site(scripted)).page(), scripted);
});

await test("left as they are, byte for byte: forms with a target, sensitive fields, other kinds of form, a newsletter box that isn't a tick, fields that would be lost, forms a script handles", async () => {
  const post = 'method="post" action="#"';
  const email = '<input type="email" name="email">';
  const left: Record<string, string> = {
    "already /signup": FORM('method="post" action="/signup"'),
    "mailto": FORM('method="post" action="mailto:hi@example.com"'),
    "another site": FORM('method="post" action="https://forms.example.com/x"'),
    "an API": FORM('method="post" action="/api/subscribe"'),
    "a path that isn't a page": FORM('method="post" action="/subscribe"'),
    "an explicit GET": FORM('method="get" action=""'),
    "GET to another page": FORM('action="/thanks"'),
    "another window": FORM(`${post} target="_blank"`),
    "a base": "<base href='https://other.example/'>" + FORM(post),
    "a CSP of its own": `<meta http-equiv="Content-Security-Policy" content="form-action 'none'">` + FORM(post),
    "no email": FORM(post, '<input name="name">'),
    "two emails": FORM(post, email + '<input type="email" name="friend">'),
    "an email field by name": FORM(post, email + '<input name="confirm_email">'),
    "no button": `<form ${post}>${email}</form>`,
    "a button that isn't submit": `<form ${post}>${email}<button type="button">Join</button></form>`,
    "a password": FORM(post, email + '<input type="password" name="p">'),
    "a password as text": FORM(post, email + '<input type="text" name="password">'),
    "a file": FORM(post, email + '<input type="file" name="cv">'),
    "a card by name": FORM(post, email + '<input name="card_number">'),
    "a card by autocomplete": FORM(post, email + '<input name="x" autocomplete="cc-number">'),
    "a card by label": FORM(post, email + '<label>Card number <input name="x"></label>'),
    "an IBAN": FORM(post, email + '<input name="x" placeholder="Your IBAN">'),
    "an ID": FORM(post, email + '<label for="x">Passport number</label><input id="x" name="x">'),
    "an ID in Spanish": FORM(post, email + '<input name="dni">'),
    "a password in Spanish": FORM(post, email + '<label>Contrase&ntilde;a <input name="x"></label>'),
    "a birth date": FORM(post, email + '<input type="date" name="day">'),
    "a birth date as text": FORM(post, email + '<input name="geburtsdatum">'),
    "a login": FORM(post, email, "Log in"),
    "a login by class": FORM(`class="login-form" ${post}`, email, "Continue"),
    "a login in Dutch": FORM(post, email, "Inloggen"),
    "a search": FORM(`role="search" ${post}`, email, "Go"),
    "a search field": FORM(post, email + '<input type="search" name="q">'),
    "unsubscribe": FORM(post, email, "Unsubscribe"),
    "a payment": FORM(post, email, "Pay now"),
    "a hidden newsletter yes": FORM(post, email + '<input type="hidden" name="newsletter" value="yes">'),
    "a newsletter box ticked already": FORM(post, email + '<input type="checkbox" name="newsletter" value="yes" checked>'),
    "a field without a name": FORM(post, email + '<textarea placeholder="Your question"></textarea>'),
    "a field outside the form": FORM(`id="f" ${post}`) + '<input form="f" name="x">',
    "onsubmit": FORM(`${post} onsubmit="join(event)"`),
    "onsubmit that says thanks": FORM("onsubmit=\"event.preventDefault();this.innerHTML='Thanks!'\""),
    "a click handler": `<form ${post}>${email}<button onclick="join()">Join</button></form>`,
    "htmx": FORM(`${post} hx-post="/x"`),
    "formaction": `<form ${post}>${email}<button formaction="/api/x">Join</button></form>`,
    "a script that sends": FORM(post) + "<script>document.forms[0].addEventListener('submit', (e) => fetch('/x'))</script>",
    "a script that only says thanks": FORM(post) + "<script>f.addEventListener('submit', (e) => { e.preventDefault(); thanks() })</script>",
    "no method, and the page reads the URL": FORM("") + "<script>show(new URLSearchParams(location.search).get('email'))</script>",
    "a form that isn't closed": `<form ${post}>${email}<button>Join</button>`,
    "a form in a form": `<form ${post}><form ${post}>${email}<button>Join</button></form></form>`,
    "in a comment": `<!-- ${FORM(post)} -->`,
    "in a script": `<script>const t = \`${FORM(post)}\`</script>`,
    "no form at all": '<input type="email" placeholder="Email"><a href="mailto:hi@example.com">Join</a>',
    "eleven fields": FORM(post, email + Array.from({ length: 10 }, (_, i) => `<input name="q${i}">`).join("")),
    "a very long page": FORM(post) + " ".repeat(1_000_000),
    // Only what we know: a name we don't know, or a word, and it stays
    "a password called pwd": FORM(post, email + '<input name="pwd" placeholder="Password">'),
    "Kennwort": FORM(post, email + '<label for="k">Kennwort</label><input id="k" name="kennwort">'),
    "mot de passe": FORM(post, email + '<input name="motdepasse" placeholder="Mot de passe">'),
    "a password in a name field": FORM(post, email + '<label for="n">Password</label><input id="n" name="name">'),
    "a one-time code": FORM(post, email + '<input name="code" inputmode="numeric" placeholder="6-digit code">'),
    "a one-time code by autocomplete": FORM(post, email + '<input name="name" autocomplete="one-time-code" placeholder="Name">'),
    "Kontonummer": FORM(post, email + '<input name="kontonummer" placeholder="Kontonummer">'),
    "Kontonummer in a message field": FORM(post, email + '<label for="m">Kontonummer</label><input id="m" name="message">'),
    "N&uacute;mero de cuenta": FORM(post, email + '<label>N&uacute;mero de cuenta <input name="mensaje"></label>'),
    "Num&eacute;ro de carte": FORM(post, email + '<input name="message" placeholder="Num&eacute;ro de carte">'),
    "Codice fiscale": FORM(post, email + '<label for="c">Codice fiscale</label><input id="c" name="cognome">'),
    "personnummer": FORM(post, email + '<input name="personnummer" placeholder="Personnummer">'),
    "cpfCliente": FORM(post, email + '<input name="cpfCliente" placeholder="CPF">'),
    "health": FORM(post, email + '<label for="h">Any health conditions?</label><textarea id="h" name="message"></textarea>'),
    "pregnancy": FORM(post, email + '<input name="comments" placeholder="Are you pregnant?">'),
    "religion": FORM(post, email + '<select name="type"><option>Christian</option><option>Muslim</option><option>Jewish</option></select>'),
    "ethnicity": FORM(post, email + '<label>Ethnicity <input name="type"></label>'),
    "a criminal record": FORM(post, email + '<input name="question" placeholder="Do you have a criminal record?">'),
    "a child's name": FORM(post, email + '<label for="c">Your child&rsquo;s name</label><input id="c" name="name">'),
    "a child's age": FORM(post, email + '<input name="message" placeholder="Child\'s age">'),
    "a birthday by autocomplete": FORM(post, email + '<input name="name" placeholder="Name" autocomplete="bday">'),
    "Accedi": FORM(post, email, "Accedi"),
    "Entrar": FORM(post, email, "Entrar"),
    "Acceder": FORM(post, email, "Acceder"),
    "Anmelden": FORM(post, email, "Jetzt anmelden"),
    "Logga in": FORM(post, email, "Logga in"),
    "a login form by id": FORM(`id="loginForm" ${post}`, email, "Get started"),
    "Reset password": FORM(post, email, "Reset password"),
    "send a reset link": FORM(post, email, "Send me a reset link"),
    "pay": FORM(post, email, "Pagar"),
    "a payment by class": FORM(`class="checkout" ${post}`, email, "Get it"),
    "delete my data": FORM(post, email, "Delete my data"),
    "request deletion": FORM(post, email, "Request deletion of my data"),
    "a question outside a label": FORM(post, email + "<div>Passport number</div><input name=\"x1\">"),
    "a question outside a label, a known name": FORM(post, email + "<div>Passport number</div><input name=\"message\">"),
    "a field without words": FORM(post, email + '<input name="name">'),
    "a handler on an element around the form": `<div onsubmit="send(event)">${FORM(post)}</div>`,
    "data-action around the form": `<div data-controller="signup" data-action="submit->signup#send">${FORM(post)}</div>`,
    "data-action on the button": `<form ${post}>${email}<button data-action="signup#send">Join</button></form>`,
    "a friend's address": FORM(post, email + '<input type="email" name="friend_email" placeholder="Your friend&rsquo;s email">'),
    "a button that says nothing of signing up": FORM(post, email, "Send"),
    // Short words are known only from a short list: an ID's never
    "Your ID number": FORM(post, email + '<label for="m">Your ID number</label><input id="m" name="message">'),
    "NI number": FORM(post, email + '<input name="message" placeholder="NI number">'),
    "Tu numero de CI": FORM(post, email + '<input name="mensaje" placeholder="Tu n&uacute;mero de CI">'),
    "Seu RG": FORM(post, email + '<input name="mensagem" placeholder="Seu RG">'),
    "Your ID in a name field": FORM(post, email + '<input name="name" placeholder="Your ID">'),
    "BSN": FORM(post, email + '<input name="message" placeholder="BSN">'),
    // What stands just before the form, or what a field points to
    "a heading above: passport number": `<h2>Your passport number</h2><p>We check it within a day.</p><form ${post}>${email}<input name="name" placeholder="Name"><button>Join the waitlist</button></form>`,
    "a paragraph above: symptoms": `<h1>Book a call</h1><p>Describe your symptoms and we'll call you back.</p><form ${post}>${email}<textarea name="message" placeholder="Your message"></textarea><button>Request a call</button></form>`,
    "aria-describedby: passport": `${FORM(post, email + '<input name="name" placeholder="Name" aria-describedby="hint">')}<small id="hint">Write it as in your passport</small>`,
    "aria-describedby on the form": `<div id="why"><span>We need your <b>date of birth</b> too</span></div>${FORM(`${post} aria-describedby="why"`)}`,
    // Nothing chosen beforehand, and a yes only as a tick the visitor makes
    "a radio chosen beforehand": FORM(post, email + '<label><input type="radio" name="role" value="owner" checked> Owner</label><label><input type="radio" name="role" value="agency"> Agency</label>'),
    "a hidden consent": FORM(post, email + '<input type="hidden" name="consent" value="yes">'),
    "a hidden marketing yes": FORM(post, email + '<input type="hidden" name="marketing_opt_in" value="1">'),
    "a consent radio": FORM(post, email + '<label><input type="radio" name="terms" value="yes"> Agree</label>'),
    // A field called as a honeypot that visitors see is a question
    "a visible website_url": FORM(post, email + '<input name="website_url" placeholder="Your website">'),
    "a visible hp": FORM(post, email + '<label>Leave this empty <input name="hp"></label>'),
    "a visible honeypot": FORM(post, email + '<input name="honeypot" placeholder="Your website" class="field">')
  };
  for (const [what, html] of Object.entries(left)) assert.equal(await (await site({ "index.html": html, "thanks.html": "x" })).page(), html, what);
  // The post of such a form is refused as before, and nothing is kept
  const s = await site(left["a password"]);
  const refused = await s.go("/", { method: "POST", body: "email=a%40example.com&p=x", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(refused.status, 405);
  assert.equal((await s.saved()).rows.length, 0);
});

await test("not mistaken for another kind: a script that does something else, smooth scrolling, structured data, 'no credit card required' beside the form, a card-like class", async () => {
  const post = 'class="card signup" method="post" action="#"';
  for (const more of ["<script>year.textContent = new Date().getFullYear()</script>", "<script>a.addEventListener('click', (e) => { e.preventDefault(); scroll() })</script>", "<script>f.addEventListener('submit', () => { thanks.hidden = false })</script>", '<script src="/menu.js"></script>', '<script type="application/ld+json">{"potentialAction":"fetch(submit) preventDefault"}</script>', "<p>No credit card required. Already in? Log in.</p>"]) {
    assert.match(await (await site(FORM(post) + more)).page(), /action="\/signup\?f=old"/, more);
  }
  // Ordinary contact fields, and a newsletter box nobody ticked yet
  const s = await site(FORM(post, '<input type="email" name="email"><input name="name" placeholder="Name"><input name="business_name" placeholder="Business name"><select name="type"><option>a</select><input type="checkbox" name="newsletter" value="yes">'));
  assert.equal((await s.send({ email: "a@example.com", name: "Ann", business_name: "Kites Ltd", type: "a" })).status, 200);
  assert.deepEqual((await s.saved()).rows.map((r) => [r.name, r.fields]), [["Ann", { business_name: "Kites Ltd", type: "a" }]]);
  assert.deepEqual((await s.saved()).subscribed, [], "no tick, no newsletter");
  await s.send({ email: "b@example.com", newsletter: "yes" });
  assert.deepEqual((await s.saved()).subscribed, ["b@example.com"], "the tick asks for the double opt-in");
});

await test("the forms of the real pages: other languages, an example name, the site's name on the button, a question with a label; mensaje and mensagem are the message", async () => {
  const es = await site(FORM('method="post" action=""', '<label for="n">Nombre</label><input id="n" name="nombre" placeholder="Ej. Mar&iacute;a P&eacute;rez"><input type="email" name="correo" placeholder="Tu correo"><textarea name="mensaje" placeholder="&iquest;Qu&eacute; necesitas?"></textarea>', "Quiero acceso anticipado"));
  assert.equal((await es.send({ nombre: "Ana", email: "ana@example.com", mensaje: "Hola" })).status, 200);
  assert.deepEqual((await es.saved()).rows.map((r) => [r.name, r.email, r.message]), [["Ana", "ana@example.com", "Hola"]]);
  const pt = await site(FORM('method="post"', '<input name="nome" placeholder="Seu nome"><input type="email" name="email" placeholder="Seu melhor email"><textarea name="mensagem" placeholder="Mensagem (opcional)"></textarea>', "Quero participar"));
  assert.equal((await pt.send({ nome: "Rui", email: "rui@example.com", mensagem: "Ol&aacute;" })).status, 200);
  assert.deepEqual((await pt.saved()).rows.map((r) => r.message), ["Ol&aacute;"]);
  const fr = await site(FORM('method="post"', '<label for="p">Pr&eacute;nom</label><input id="p" name="prenom" placeholder="Jean Dupont"><input type="email" name="email" placeholder="Votre email">', "Je m&rsquo;inscris"));
  assert.match(await fr.page(), /action="\/signup\?f=old"/);
  const brand = await site(FORM('method="post"', '<input type="email" name="email" placeholder="you@example.com">', "Join Roar Kingdom"), {}, { "x-host": "roar-kingdom.openpolsia.app" });
  assert.match(await brand.page(), /action="\/signup\?f=old"/);
  const select = await site(FORM('method="post"', '<input type="email" name="email"><label for="r">What best describes you?</label><select id="r" name="role"><option>Business owner</option><option>Agency</option></select>'));
  assert.match(await select.page(), /action="\/signup\?f=old"/);
});

await test("honeypots of the page's own that are out of sight are no question: taken over, and what a bot puts there isn't kept; prose before the form doesn't stop it", async () => {
  for (const hp of [
    '<label class="hp" aria-hidden="true">Leave this empty <input type="text" name="website_url" tabindex="-1" autocomplete="off"></label>',
    '<div style="position:absolute; left:-5000px"><input name="_gotcha"></div>',
    '<input type="text" name="hp" hidden>',
    '<input type="hidden" name="honeypot">'
  ]) {
    const html = `<h2>Be the first to know when we launch</h2><p>We'll email you once, no spam.</p>${FORM('method="post"', '<input type="email" name="email">' + hp)}`;
    const s = await site(html);
    assert.match(await s.page(), /action="\/signup\?f=old"/, hp);
  }
});

await test("a field for bots, as in our recipes: in every form we change, out of sight; filled in, nothing is kept", async () => {
  const s = await site(FORM('method="post"'));
  const html = await s.page();
  assert.match(html, /<input type="text" name="website_url" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute!important;width:1px!important;height:1px!important;[^"]*opacity:0!important;[^"]*">/);
  assert.equal((await s.send({ email: "bot@example.com", website_url: "https://spam.example" })).status, 200);
  assert.equal((await s.saved()).rows.length, 0);
  assert.equal((await s.send({ email: "ann@example.com", website_url: "" })).status, 200);
  assert.equal((await s.saved()).rows.length, 1);
});

await test("a second address (a friend's, confirm_email) and a box ticked beforehand are never kept", async () => {
  const s = await site(FORM('method="post"'));
  await s.go("/signup?f=old", { method: "POST", body: "email=a%40example.com&confirm_email=a%40example.com&friend_email=b%40example.com&company=Kites", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.9" } });
  assert.deepEqual((await s.saved()).rows.map((r) => r.fields), [{ company: "Kites" }]);
  const ticked = FORM('method="post"', '<input type="email" name="email"><label><input type="checkbox" name="newsletter" value="yes" checked> Send me news</label>');
  assert.equal(await (await site(ticked)).page(), ticked);
});

await test("the gate: a company whose owner wasn't told (or said no) gets its page byte for byte, and a post from an old form is refused; /signup itself still saves", async () => {
  const html = FORM('method="post"');
  const s = await site(html, { oldForms: false });
  assert.equal(await s.page(), html);
  const post = (path: string) => s.go(path, { method: "POST", body: "email=a%40example.com", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.8" } });
  // A page that was still open from before the no
  assert.equal((await post("/signup?f=old")).status, 405);
  assert.equal((await s.saved()).rows.length, 0);
  assert.equal((await post("/signup")).status, 200);
  assert.equal((await s.saved()).rows.length, 1);
});

await test("the limits are /signup's: honeypots, a bad address, a repeat, 5 a visitor a day", async () => {
  const s = await site(FORM('method="post"', '<input type="email" name="email"><div style="display:none"><input name="_gotcha"></div>'));
  assert.equal((await s.send({ email: "bot@example.com", _gotcha: "x" })).status, 200);
  assert.equal((await s.send({ email: "nope" })).status, 400);
  assert.equal((await s.saved()).rows.length, 0);
  for (const i of [1, 1, 2, 3, 4, 5]) assert.equal((await s.send({ email: `v${i}@example.com` })).status, 200);
  assert.equal((await s.send({ email: "v6@example.com" })).status, 429);
  assert.equal((await s.saved()).rows.length, 5);
});

await test("Turnstile: the widget where /signup asks for its token (a live site on an apps domain), once in each form, its script once; not on an own domain, in a preview, or when off", async () => {
  const two = FORM('method="post"') + FORM('method="post" action="#b"');
  const on = await site(two, {}, { "x-turnstile": "1" });
  const html = await on.page();
  assert.equal(html.match(/<div class="cf-turnstile" data-sitekey="0xSITE" data-appearance="interaction-only"><\/div>/g)?.length, 2);
  assert.equal(html.match(/turnstile\/v0\/api\.js/g)?.length, 1);
  assert.match(html, /<\/button><input type="text" name="website_url"[^>]*><div class="cf-turnstile"/, "inside the form");
  assert.equal((await on.send({ email: "a@example.com" })).status, 400, "no token");
  assert.equal((await on.send({ email: "a@example.com" }, { token: "bad" })).status, 400);
  assert.equal((await on.saved()).rows.length, 0);
  assert.equal((await on.send({ email: "a@example.com" }, { token: "good" })).status, 200);
  assert.equal((await on.saved()).rows.length, 1);
  assert.deepEqual(await (await on.go("/.tokens")).json(), ["bad", "good"]);
  // A widget that is there already isn't added twice
  const own = await site(FORM('method="post"', '<input type="email" name="email"><div class="cf-turnstile" data-sitekey="0xSITE"></div>') + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>', {}, { "x-turnstile": "1" });
  const kept = await own.page();
  assert.equal(kept.match(/cf-turnstile/g)?.length, 1);
  assert.equal(kept.match(/api\.js/g)?.length, 1);
  for (const headers of [{ "x-turnstile": "1", "x-host": "www.kites.example" }, { "x-turnstile": "1", "x-preview": "1" }, {}] as Record<string, string>[]) {
    const s = await site(two, {}, headers);
    assert.doesNotMatch(await s.page(), /turnstile/);
    assert.equal((await s.send({ email: "a@example.com" })).status, 200);
    assert.deepEqual((await s.saved()).rows.map((r) => r.env), [headers["x-preview"] ? "preview" : "production"]);
  }
});

await test("which sites: every page of a static app, its 404 page, a worker website served as files; never a worker app, never a site that redirects /signup, never a file that isn't HTML; HEAD has no body", async () => {
  const html = FORM('method="post"');
  const s = await site({ "index.html": "home", "pricing.html": html, "blog/index.html": html, "404.html": html, "form.txt": html }, { main: false });
  for (const path of ["/pricing", "/pricing.html", "/blog/", "/nowhere"]) assert.match(await s.page(path), /action="\/signup\?f=old"/, path);
  assert.equal((await s.go("/nowhere")).status, 404);
  assert.equal(await s.page("/form.txt"), html);
  assert.equal((await s.send({ email: "a@example.com" }, { path: "/pricing" })).status, 200);
  assert.deepEqual((await s.saved()).rows.map((r) => r.page), ["/pricing"]);
  const head = await s.go("/pricing", { method: "HEAD" });
  assert.equal(await head.text(), "");

  const files = { "index.html": html, "index.js": "export default {}" };
  const free = await site(files, { kind: "worker", serverModules: ["index.js"] });
  assert.equal((await free.send({ email: "a@example.com" })).status, 200);
  assert.equal((await free.saved()).rows.length, 1);
  // The files a running worker app serves before its code: its own code may take the post
  const assets = await site({ "public/index.html": html, "index.js": "export default {}" }, { kind: "worker", tier: "paid", loaderId: "l", serverModules: ["index.js"], assets: { dir: "public" } });
  assert.equal(await assets.page(), html);
  // Its code answers for itself (not run here), and an app that isn't the website is paused: nothing is kept
  for (const more of [{ tier: "paid", loaderId: "l" }, { main: false }]) {
    const own = await site(files, { kind: "worker", serverModules: ["index.js"], ...more });
    assert.doesNotMatch(await own.page(), /\/signup/);
    await own.go("/", { method: "POST", body: "email=a%40example.com", headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal((await own.saved()).rows.length, 0);
  }
  const moved = await site(html, { redirects: [{ from: "/signup", to: "/join" }] });
  assert.equal(await moved.page(), html);
});

await mf.dispose();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
