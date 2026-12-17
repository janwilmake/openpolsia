// Tests for the mobile-app skill (skills/mobile-app/): its files exactly as
// the skill serves them, deployed to a preview (scripts/recipe-app.ts).
// installable.md: the manifest, the offline page, the service worker and
// the icons are served with the types browsers need (manifest+json,
// javascript, image/png) from a static site, from the sign-up form's
// worker site (assets ".") and from a worker app that serves its files;
// a sw.js with an export line would be taken for code (why the skill
// forbids it); the manifest meets Chrome's install criteria; the service
// worker run in a fake worker scope (only page loads, the offline page
// when the network fails, old caches removed); the install button's script
// (Android's prompt, the iPhone hint, closed stays closed, installed shows
// nothing). store-check.md: the keys checked with Apple and Google faked
// (the JWTs verified with the test keys' public halves), a .p8 whose lines
// were joined, wrong keys and missing permissions said plainly, only in
// the preview, never a key in the answer or the logs.
// Run: node scripts/check.mjs mobile-app
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey, verify as verifySig } from "node:crypto";
import vm from "node:vm";
import { test, done, recipeFiles, skillFile, setup } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { SIGNUP_WORKER_TEMPLATE } from "../src/capabilities/hosting/signup-template";

const WEB = recipeFiles("mobile-app", "installable.md");
const CHECK = recipeFiles("mobile-app", "store-check.md");
// The two html blocks of step 1: the <head> lines and the install button
const HTML_BLOCKS = [...skillFile("mobile-app", "installable.md").split("## apps/")[0].matchAll(/```html\n([\s\S]*?)\n```/g)].map((m) => m[1]);
const HEAD = HTML_BLOCKS[0];
const BUTTON = HTML_BLOCKS[1];
// A 1 x 1 PNG (as an uploaded image is kept: base64)
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme</title>\n${HEAD}\n</head><body><h1>Acme</h1>\n${BUTTON}\n</body></html>`;
const siteFiles = (extra: Record<string, string> = {}) => ({ ...WEB, "index.html": page, "icon-192.png": PNG, "icon-512.png": PNG, ...extra });

async function servedRight(t: Awaited<ReturnType<typeof setup>>, label: string) {
  const types: Record<string, RegExp> = {
    "/manifest.webmanifest": /^application\/manifest\+json/,
    "/sw.js": /^application\/javascript/,
    "/icon-192.png": /^image\/png$/,
    "/icon-512.png": /^image\/png$/,
    "/offline.html": /^text\/html/,
    "/": /^text\/html/
  };
  for (const [path, type] of Object.entries(types)) {
    const r = await t.req(path);
    assert.equal(r.status, 200, `${label} ${path}`);
    assert.match(r.headers.get("content-type") || "", type, `${label} ${path}`);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", `${label} ${path}`);
    const body = await r.text();
    if (path === "/sw.js") assert.equal(body, WEB["sw.js"], `${label}: the service worker as written`);
    if (path === "/manifest.webmanifest") assert.deepEqual(JSON.parse(body), JSON.parse(WEB["manifest.webmanifest"]));
    if (path === "/") assert.match(body, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  }
}

await test("the skill serves its files; the manifest meets Chrome's install criteria; sw.js has no import or export line; the store-check settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(WEB).sort(), ["manifest.webmanifest", "offline.html", "sw.js"]);
  assert.deepEqual(Object.keys(CHECK).sort(), ["config.js", "index.js", "openpolsia.json"]);
  assert.equal(HTML_BLOCKS.length, 2);
  const m = JSON.parse(WEB["manifest.webmanifest"]);
  assert.ok(m.name && m.short_name && m.short_name.length <= 12);
  assert.ok(m.start_url && m.start_url.startsWith("/"));
  assert.ok(["standalone", "fullscreen", "minimal-ui"].includes(m.display));
  assert.ok(!m.prefer_related_applications);
  for (const size of ["192x192", "512x512"]) assert.ok(m.icons.some((i: any) => i.sizes === size && i.type === "image/png" && i.src === `/icon-${size.split("x")[0]}.png`), size);
  assert.doesNotMatch(WEB["sw.js"], /^\s*(import|export)\b/m);
  assert.match(HEAD, /rel="apple-touch-icon" href="\/icon-512\.png"/);
  const s: any = parseAppSettings(CHECK["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.deepEqual(s.secrets, ["APPLE_ASC_KEY", "GOOGLE_PLAY_KEY"]);
});

await test("a static site serves the manifest, the service worker, the icons and the offline page with the types browsers need", async () => {
  await servedRight(await setup("site", siteFiles()), "static");
});

await test("the sign-up form's worker site (assets \".\") serves them before its code, the same", async () => {
  const t = await setup("site", siteFiles({ "index.js": SIGNUP_WORKER_TEMPLATE, "openpolsia.json": JSON.stringify({ assets: { directory: "." } }) }));
  await servedRight(t, "worker site");
  const signup = await t.req("/signup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=a%40example.com" });
  assert.ok(signup.status < 400, "the form still works");
});

await test("a worker app that serves its files (serveFiles) serves them too; a sw.js with an export line would be taken for code", async () => {
  const index = `import { serveFiles } from "./__openpolsia.js";\nexport default { fetch: (request) => serveFiles(request) };\n`;
  await servedRight(await setup("book", siteFiles({ "index.js": index })), "worker app");
  const t = await setup("book", siteFiles({ "index.js": index, "sw.js": WEB["sw.js"] + "export {};\n" }));
  const r = await t.req("/sw.js");
  assert.notEqual(r.headers.get("content-type")?.startsWith("application/javascript") && r.status === 200, true, "not served as the file");
});

// ---------- The service worker, in a fake worker scope ----------

function swScope(online: boolean) {
  const handlers: Record<string, (e: any) => void> = {};
  const stores = new Map<string, Map<string, string>>([["offline-v0", new Map()]]);
  const added: string[] = [];
  const caches = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const s = stores.get(name)!;
      return { add: async (u: string) => (added.push(u), s.set(u, `<saved ${u}>`)) };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (u: string) => {
      for (const s of stores.values()) if (s.has(u)) return { saved: s.get(u) };
      return undefined;
    }
  };
  const self: any = { addEventListener: (type: string, fn: any) => (handlers[type] = fn), skipWaiting: async () => {}, clients: { claim: async () => {} } };
  const fetches: string[] = [];
  const fetch = async (r: any) => {
    fetches.push(r.url);
    if (!online) throw new TypeError("Failed to fetch");
    return { network: r.url };
  };
  vm.runInNewContext(WEB["sw.js"], { self, caches, fetch, Response: { error: () => ({ error: true }) }, Promise });
  const run = async (type: string, e: any = {}) => {
    let waited: any;
    let answered: any = "not answered";
    handlers[type]({ ...e, waitUntil: (p: any) => (waited = p), respondWith: (p: any) => (answered = p) });
    await waited;
    return answered === "not answered" ? answered : await answered;
  };
  return { run, stores, added, fetches };
}

await test("sw.js: saves only the offline page; removes old caches; page loads from the network, the offline page without one; other requests untouched", async () => {
  const on = swScope(true);
  await on.run("install");
  assert.deepEqual(on.added, ["/offline.html"]);
  await on.run("activate");
  assert.deepEqual([...on.stores.keys()], ["offline-v1"], "the old cache removed");
  assert.deepEqual(await on.run("fetch", { request: { method: "GET", mode: "navigate", url: "https://acme.example/menu" } }), { network: "https://acme.example/menu" });
  assert.equal(await on.run("fetch", { request: { method: "POST", mode: "navigate", url: "https://acme.example/signup" } }), "not answered", "a form post: the browser's own");
  assert.equal(await on.run("fetch", { request: { method: "GET", mode: "cors", url: "https://acme.example/api/slots" } }), "not answered", "data: never from a cache");
  const off = swScope(false);
  await off.run("install");
  assert.deepEqual(await off.run("fetch", { request: { method: "GET", mode: "navigate", url: "https://acme.example/" } }), { saved: "<saved /offline.html>" });
});

// ---------- The install button's script, in a fake page ----------

function installPage(o: { ua: string; installed?: boolean; closed?: boolean }) {
  const el = (hidden: boolean) => ({ hidden, textContent: "", onclick: null as any });
  const els: Record<string, any> = { install: el(true), "install-yes": el(true), "install-no": el(false), "install-text": el(false) };
  const listeners: Record<string, (e: any) => void> = {};
  const store = new Map<string, string>(o.closed ? [["install-hint", "no"]] : []);
  const registered: string[] = [];
  const ctx: any = {
    document: { getElementById: (id: string) => els[id] },
    navigator: { userAgent: o.ua, standalone: false, serviceWorker: { register: (u: string) => registered.push(u) } },
    matchMedia: () => ({ matches: !!o.installed }),
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    addEventListener: (type: string, fn: any) => (listeners[type] = fn)
  };
  vm.runInNewContext(BUTTON.match(/<script>([\s\S]*)<\/script>/)![1], ctx);
  return { els, listeners, store, registered };
}

await test("the install button: Android's prompt behind the button, the two taps on an iPhone, closed stays closed, nothing once installed; the service worker registered", async () => {
  const android = installPage({ ua: "Mozilla/5.0 (Linux; Android 14) Chrome/131" });
  assert.deepEqual(android.registered, ["/sw.js"]);
  assert.equal(android.els.install.hidden, true, "nothing until Chrome offers it");
  let prevented = false;
  let prompted = false;
  android.listeners.beforeinstallprompt({ preventDefault: () => (prevented = true), prompt: () => (prompted = true) });
  assert.ok(prevented);
  assert.equal(android.els.install.hidden, false);
  assert.equal(android.els["install-yes"].hidden, false);
  android.els["install-yes"].onclick();
  assert.ok(prompted, "the button starts Chrome's install");
  assert.equal(android.els.install.hidden, true);
  const iphone = installPage({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1" });
  assert.equal(iphone.els.install.hidden, false);
  assert.equal(iphone.els["install-yes"].hidden, true, "no install button on an iPhone: the hint");
  assert.match(BUTTON, /tap Share, then Add to Home Screen/);
  iphone.els["install-no"].onclick();
  assert.equal(iphone.els.install.hidden, true);
  assert.equal(iphone.store.get("install-hint"), "no");
  assert.equal(installPage({ ua: "iPhone", closed: true }).els.install.hidden, true, "closed once: stays away");
  assert.equal(installPage({ ua: "iPhone", installed: true }).els.install.hidden, true, "installed: nothing");
  assert.equal(installPage({ ua: "Mozilla/5.0 (Windows NT 10.0) Chrome/131" }).els.install.hidden, true, "a computer: only when Chrome offers it");
});

// ---------- store-check, with Apple and Google faked ----------

const apple = generateKeyPairSync("ec", { namedCurve: "P-256" });
// A secret is one line (secrets.ts; the paste page joins the lines): the
// .p8 and the JSON file arrive that way
const applePemFile = apple.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const applePem = applePemFile.replace(/\n/g, "");
const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const googleJson = JSON.stringify({ type: "service_account", client_email: "uploads@acme-play.iam.gserviceaccount.com", private_key: google.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), token_uri: "https://oauth2.googleapis.com/token" });
const otherApple = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString().replace(/\n/g, "");

const b64 = (s: string) => Buffer.from(s, "base64url");
/** A JWT's parts, its signature checked with this public key */
function readJwt(token: string, key: ReturnType<typeof createPublicKey>, alg: "ES256" | "RS256") {
  const [h, p, s] = token.split(".");
  const ok = verifySig("sha256", Buffer.from(`${h}.${p}`), alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key, b64(s));
  return { ok, header: JSON.parse(b64(h).toString()), payload: JSON.parse(b64(p).toString()) };
}

let appleApps = [{ attributes: { bundleId: "com.acme.bakery" } }];
let appleStatus = 0;
let playPermission = true;
const edits: string[] = [];
const outside = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === "api.appstoreconnect.apple.com") {
    const jwt = readJwt((req.headers.get("authorization") || "").replace("Bearer ", ""), createPublicKey(apple.privateKey), "ES256");
    if (appleStatus) return new Response("{}", { status: appleStatus });
    const p = jwt.payload;
    const good = jwt.ok && jwt.header.alg === "ES256" && jwt.header.kid === "ABC123DEFG" && jwt.header.typ === "JWT" && p.iss === "69a6de7e-0000-0000-0000-000000000000" && p.aud === "appstoreconnect-v1" && p.exp - p.iat <= 1200;
    if (!good) return Response.json({ errors: [{ status: "401" }] }, { status: 401 });
    assert.equal(u.pathname, "/v1/apps");
    return Response.json({ data: appleApps });
  }
  if (u.hostname === "oauth2.googleapis.com") {
    const form = new URLSearchParams(await req.text());
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const jwt = readJwt(form.get("assertion")!, createPublicKey(google.privateKey), "RS256");
    const p = jwt.payload;
    if (!jwt.ok || jwt.header.alg !== "RS256" || p.iss !== "uploads@acme-play.iam.gserviceaccount.com" || p.scope !== "https://www.googleapis.com/auth/androidpublisher" || p.aud !== "https://oauth2.googleapis.com/token") return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: "ya29.test", expires_in: 3600 });
  }
  if (u.hostname === "androidpublisher.googleapis.com") {
    assert.equal(req.headers.get("authorization"), "Bearer ya29.test");
    edits.push(`${req.method} ${u.pathname}`);
    if (!u.pathname.startsWith("/androidpublisher/v3/applications/com.acme.bakery/")) return Response.json({ error: { code: 404 } }, { status: 404 });
    if (!playPermission) return Response.json({ error: { code: 403 } }, { status: 403 });
    if (req.method === "POST") return Response.json({ id: "edit-1", expiryTimeSeconds: "9999999999" });
    return new Response(null, { status: 204 });
  }
  return outside(input, init);
}) as typeof fetch;

const checkConfig = (o: { keyId?: string; bundleId?: string; pkg?: string } = {}) =>
  CHECK["config.js"]
    .replace('keyId: ""', `keyId: ${JSON.stringify(o.keyId ?? "ABC123DEFG")}`)
    .replace('issuerId: ""', 'issuerId: "69a6de7e-0000-0000-0000-000000000000"')
    .replace('bundleId: ""', `bundleId: ${JSON.stringify(o.bundleId ?? "com.acme.bakery")}`)
    .replace('packageName: ""', `packageName: ${JSON.stringify(o.pkg ?? "com.acme.bakery")}`);
const storeCheck = async (secrets: Record<string, string>, config = checkConfig()) => {
  const t = await setup("store-check", { ...CHECK, "config.js": config }, { secrets });
  const r = await t.req("/");
  assert.equal(r.status, 200);
  const text = await r.text();
  const logs = (await t.logs()).join("\n");
  for (const secret of [applePem, googleJson, "PRIVATE KEY", "MIG"]) assert.ok(!text.includes(secret) && !logs.includes(secret), "never a key in the answer or the logs");
  return { t, answer: JSON.parse(text) };
};

await test("store-check: both keys work (the JWTs signed as Apple and Google ask); Google's draft edit is thrown away again", async () => {
  edits.length = 0;
  const { answer } = await storeCheck({ APPLE_ASC_KEY: applePem, GOOGLE_PLAY_KEY: googleJson });
  assert.deepEqual(answer, { apple: "works", google: "works" });
  assert.deepEqual(edits, ["POST /androidpublisher/v3/applications/com.acme.bakery/edits", "DELETE /androidpublisher/v3/applications/com.acme.bakery/edits/edit-1"]);
});

await test("store-check: Google's JSON file as downloaded (one field a line) arrives joined into one line and works; a secret can't hold a line break", async () => {
  const file = JSON.stringify(JSON.parse(googleJson), null, 2);
  assert.ok(file.includes("\n"));
  const { answer } = await storeCheck({ GOOGLE_PLAY_KEY: file.replace(/\n/g, "") });
  assert.equal(answer.google, "works");
  assert.match(answer.apple, /^no key yet: uploadSecretLink APPLE_ASC_KEY/);
  await assert.rejects(() => setup("store-check", CHECK, { secrets: { APPLE_ASC_KEY: applePemFile } }), /no line breaks/);
});

await test("store-check: no keys, a wrong key, a wrong Key ID, no API access, a missing app, no Play permission: each said plainly", async () => {
  assert.deepEqual((await storeCheck({})).answer, { apple: "no key yet: uploadSecretLink APPLE_ASC_KEY", google: "no key yet: uploadSecretLink GOOGLE_PLAY_KEY" });
  assert.match((await storeCheck({ APPLE_ASC_KEY: "not a key", GOOGLE_PLAY_KEY: "{not json" })).answer.apple, /isn't the \.p8 key/);
  assert.match((await storeCheck({ GOOGLE_PLAY_KEY: "{not json" })).answer.google, /isn't the JSON key file/);
  assert.match((await storeCheck({ APPLE_ASC_KEY: otherApple })).answer.apple, /Apple refused the key/);
  assert.match((await storeCheck({ APPLE_ASC_KEY: applePem }, checkConfig({ keyId: "WRONG12345" }))).answer.apple, /Key ID and Issuer ID/);
  assert.match((await storeCheck({ APPLE_ASC_KEY: applePem }, checkConfig({ keyId: "" }))).answer.apple, /config\.js/);
  appleStatus = 403;
  assert.match((await storeCheck({ APPLE_ASC_KEY: applePem })).answer.apple, /API access isn't approved yet/);
  appleStatus = 0;
  assert.match((await storeCheck({ APPLE_ASC_KEY: applePem }, checkConfig({ bundleId: "com.acme.other" }))).answer.apple, /^works, but there is no app with bundle ID com\.acme\.other/);
  assert.match((await storeCheck({ GOOGLE_PLAY_KEY: googleJson }, checkConfig({ pkg: "com.acme.other" }))).answer.google, /doesn't know com\.acme\.other yet/);
  playPermission = false;
  assert.match((await storeCheck({ GOOGLE_PLAY_KEY: googleJson })).answer.google, /invite uploads@acme-play\.iam\.gserviceaccount\.com in Play Console/);
  playPermission = true;
  const otherGoogle = JSON.stringify({ ...JSON.parse(googleJson), private_key: otherApple });
  assert.match((await storeCheck({ GOOGLE_PLAY_KEY: otherGoogle })).answer.google, /can't be read|refused/);
});

await test("store-check: only in the preview, only at /", async () => {
  const { t } = await storeCheck({ APPLE_ASC_KEY: applePem });
  assert.equal((await t.req("/keys")).status, 404);
  // Put live by mistake: it answers nothing there
  await t.c.apps.promote("store-check", "acme");
  const prod = await t.c.apps.serve("store-check", "production", new Request("https://store-check--acme.openpolsia.app/", { headers: { "cf-connecting-ip": "203.0.113.9" } }));
  assert.equal(prod.response?.status, 404, "never live");
});

done();
