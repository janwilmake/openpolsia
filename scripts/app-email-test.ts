// Tests for mail to an app (src/capabilities/email/app-email.ts, the action
// "app" of mail-routes.ts, mailToApp and sweepAppMail in inbound-mail.ts,
// deliverEmail in hosting/apps.ts, EMAIL_JS in app-runtime.ts), whole: from
// Resend's signed webhook to the app's email handler and the company inbox.
// The handlers really run (Node imports the generated modules); the Worker
// Loader, facets and SQLite are fakes (scripts/app-fakes.ts), not workerd;
// Resend (its API and its file host) is stubbed, and the company DO here is
// only its /app-email and /emails routes.
// Run: npm run check:mail-domain (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleResendInbound, sweepAppMail } from "../src/capabilities/email/inbound-mail";
import { builtMime, cleanHead, verdictHeaders } from "../src/capabilities/email/app-email";
import { APP_MAILS_PER_DAY, listMailRoutes, removeMailRoute, routeFor, setMailRoute } from "../src/capabilities/email/mail-routes";
import { APP_EMAIL } from "../src/capabilities/hosting/app-serve";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { RUNTIMES, runtimeOrder } from "../src/capabilities/hosting/runtimes/index";
import { fakeCompany } from "./app-fakes";
import { setPaid } from "./paid-fixture";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const SECRET = "whsec_" + Buffer.from("a-test-webhook-secret").toString("base64");
const RAW_URL = "https://inbound-cdn.resend.com/receiving/raw/x?Signature=s";

/** D1 on Node's SQLite. */
function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) } as unknown as D1Database;
}

function setupDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, active INTEGER, created_at TEXT);
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, zone TEXT, active_at TEXT, added_by TEXT, app_name TEXT, env TEXT, status TEXT);
  `);
  for (const m of ["0026_mail_domain", "0064_mail_domains", "0109_mail_domain_pause", "0053_app_mail", "0041_mcp_secret_link", "0044_routine_triggers", "0047_brand", "0182_mail_to_app"]) db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  for (const [id, user, slug, domain] of [["c1", "u1", "acme", "acme.com"], ["c2", "u2", "beta", "beta.io"]]) {
    db.prepare(`INSERT INTO "user" (id, email, name) VALUES (?, ?, 'F')`).run(user, `${user}@founder.example`);
    setPaid(db, user, true);
    db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES (?, ?, 'Company', ?, 1, '2026-01-01')`).run(id, user, slug);
    db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES (?, ?, ?, 'hello', 1, 'verified', 1, '2026-11-01')`).run(id, domain, "rd-" + id);
  }
  return db;
}

/** What Resend has: by email id, and the original behind its raw link */
let received: Record<string, any> = {};
let original: (url: string) => Response | Promise<Response> = () => new Response("no", { status: 404 });
let fetched: { url: string; init: any }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(typeof input === "string" ? input : input.url);
  fetched.push({ url, init });
  const m = /^https:\/\/api\.resend\.com\/emails\/receiving\/([^/]+)$/.exec(url);
  if (m) return received[m[1]] ? Response.json(received[m[1]]) : Response.json({}, { status: 404 });
  if (url === "https://api.resend.com/emails") return Response.json({ id: "sent" });
  if (url.startsWith("https://inbound-cdn.resend.com/")) return original(url);
  throw new Error("unexpected fetch " + url);
}) as typeof fetch;

type Fake = ReturnType<typeof fakeCompany>;

/** Two companies with their mail domains, each with its apps. */
function setup(opts: { runtime?: string; paid?: boolean } = {}) {
  received = {};
  fetched = [];
  original = () => new Response("no", { status: 404 });
  const db = setupDb();
  const make = (companyId: string): Fake => fakeCompany({ companyId, paid: opts.paid, ...(opts.runtime ? { runtimes: { ...RUNTIMES, current: opts.runtime } } : {}) });
  const companies: Record<string, Fake> = { c1: make("c1"), c2: make("c2") };
  const inbox: { company: string; to: string; subject: string }[] = [];
  const heard: any[] = [];
  const contacts: any[] = [];
  const asked: { company: string; path: string }[] = [];
  let onAppEmail: (() => Response | void) | null = null;
  const env: any = {
    DB: fakeD1(db),
    RESEND_API_KEY: "re_test",
    RESEND_WEBHOOK_SECRET: SECRET,
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        outreachHeard: async (m: any) => void heard.push({ company: id, ...m }),
        outreachContact: async (a: string, s: string) => void contacts.push([id, a, s]),
        // As company-do.ts does
        fetch: async (req: Request) => {
          const u = new URL(req.url);
          asked.push({ company: id, path: u.pathname });
          const app = u.searchParams.get("app") || "";
          const rule = u.searchParams.get("rule") || "";
          if (u.pathname === "/app-email") {
            const early = onAppEmail?.();
            if (early) return early;
            return Response.json(await companies[id].apps.deliverEmail(app, rule, req.body, req.headers.has("x-mail-built")));
          }
          if (u.pathname === "/app-email/kept") {
            await companies[id].apps.emailKept(app, rule, ((await req.json()) as any).why);
            return Response.json({ ok: true });
          }
          const b = (await req.json()) as any;
          inbox.push({ company: id, to: b.to_addr, subject: b.subject });
          return Response.json({ id: "stored" });
        }
      })
    }
  };
  const c1 = companies.c1;
  const check = (c: Fake) => (app: string) => c.apps.mailTarget(app);
  return {
    db, env, c: c1, companies, inbox, heard, contacts, asked,
    onAppEmail: (f: typeof onAppEmail) => void (onAppEmail = f),
    route: (input: any, company = "c1") => setMailRoute(env, company, { domain: company === "c1" ? "acme.com" : "beta.io", ...input }, check(companies[company])) as Promise<any>,
    async deploy(name: string, files: Record<string, string>, o: { goLive?: boolean; company?: string } = {}) {
      const c = companies[o.company || "c1"];
      for (const [f, text] of Object.entries(files)) c.write(`apps/${name}/${f}`, text);
      const out = (await c.apps.deploy({ name, goLive: o.goLive !== false }, o.company === "c2" ? "beta" : "acme")) as any;
      assert.equal(out.error, undefined, String(out.error));
      return out;
    },
    /** One email from Resend's webhook to its end */
    async mail(id: string, to: string | string[], extra: any = {}, raw?: string | null) {
      received[id] = resendMail(id, extra);
      if (raw !== null) {
        received[id].raw = { download_url: RAW_URL, expires_at: "2027-01-01" };
        original = () => new Response(raw ?? RAW);
      }
      const res = await handleResendInbound(webhook(id, Array.isArray(to) ? to : [to]), env);
      return res.status;
    },
    logs: (app = "site", c = c1) => {
      c.apps.flushLogs();
      return readAppLogs(c.sql as any, { app, env: "production", limit: 200 }).map((l) => `${l.level} ${l.text}`);
    },
    lastError: (app = "site") => (c1.sql.exec("SELECT last_error FROM app WHERE name = ?", app).toArray()[0] as any)?.last_error as string | null,
    running: () => (db.prepare("SELECT COUNT(*) AS n FROM mail_app_run").get() as any).n as number,
    cleanup: () => Object.values(companies).forEach((c) => c.cleanup())
  };
}

const RAW = [
  "Return-Path: <ann.r@shop.example>",
  "Authentication-Results: resend.com; spf=pass; dkim=pass; dmarc=pass header.from=bank.example",
  "Received-SPF: pass (forged)",
  "From: Ann <ann@shop.example>",
  "To: orders@acme.com",
  "Subject: =?UTF-8?B?w5xiZXI=?=",
  "Message-ID: <m1@shop.example>",
  "List-Id: <news.shop.example>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "",
  "Hello \u00e9",
  "--b",
  'Content-Type: application/pdf; name="a.pdf"',
  "",
  "PDF",
  "--b--",
  ""
].join("\r\n");

const resendMail = (id: string, extra: any = {}) => ({
  object: "email",
  id,
  to: ["orders@acme.com"],
  from: "ann@shop.example",
  subject: "Über",
  text: "Hello é",
  html: null,
  headers: { from: "Ann <ann@shop.example>", "return-path": "<ann.r@shop.example>", "message-id": "<m1@shop.example>" },
  message_id: "<m1@shop.example>",
  authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
  ...extra
});

function webhook(id: string, to: string[], msg = "msg_" + Math.random()) {
  const body = JSON.stringify({ type: "email.received", data: { email_id: id, to, cc: [] } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${msg}.${ts}.${body}`).digest("base64");
  return new Request("https://openpolsia.com/webhooks/resend-inbound", { method: "POST", headers: { "svix-id": msg, "svix-timestamp": String(ts), "svix-signature": "v1," + sig }, body });
}

/** An app that writes down what its handler got */
const SAYS = `const got = {
      from: message.from, to: message.to, size: message.rawSize, raw: await new Response(message.raw).text(),
      auth: message.headers.get("authentication-results"), spf: message.headers.get("received-spf"), list: message.headers.get("list-id"), subject: message.headers.get("subject")
    };`;
const PLAIN = `export default {
  async fetch(request, env) { return new Response((await env.KV.get("got")) || "nothing"); },
  async email(message, env, ctx) {
    ${SAYS}
    console.log("got one");
    ctx.waitUntil((async () => { await new Promise((r) => setTimeout(r, 5)); await env.KV.put("got", JSON.stringify(got)); })());
  }
};`;
const KV = '{"kv": ["KV"]}';
const handler = (body: string) => `export default { async fetch() { return new Response("x"); }, async email(message, env, ctx) { ${body} } };`;
const got = async (c: Fake, name = "site") => {
  const r = await c.apps.serve(name, "production", new Request("https://acme.openpolsia.app/"));
  return JSON.parse(await r.response.text()) as Record<string, any>;
};

const SHAPES: Record<string, Record<string, string>> = {
  "export default { email }": { "index.js": PLAIN, "openpolsia.json": KV },
  "a WorkerEntrypoint class": {
    "index.js": `import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async fetch() { return new Response((await this.env.KV.get("got")) || "nothing"); }
  async email(message, env, ctx) { ${SAYS} console.log("got one"); this.ctx.waitUntil((async () => { await new Promise((r) => setTimeout(r, 5)); await env.KV.put("got", JSON.stringify(got)); })()); }
}`,
    "openpolsia.json": KV
  },
  "class App": {
    "index.js": `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) { super(ctx, env); ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS mail (j TEXT)"); }
  async fetch() { return new Response(this.ctx.storage.sql.exec("SELECT j FROM mail").toArray()[0]?.j || "nothing"); }
  async email(message) { ${SAYS} console.log("got one"); this.ctx.storage.sql.exec("INSERT INTO mail VALUES (?)", JSON.stringify(got)); }
}`
  },
  'class App with "entry": "default", the handler in the default export': {
    "index.js": `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject { async fetch() { return new Response("app"); } }
${PLAIN}`,
    "openpolsia.json": '{"kv": ["KV"], "entry": "default"}'
  }
};

for (const [shape, files] of Object.entries(SHAPES)) {
  await test(`${shape}: gets the original message once, with our verdict on top; not in the inbox`, async () => {
    const t = setup();
    try {
      await t.deploy("site", files);
      const r = await t.route({ address: "orders", action: "app" });
      assert.deepEqual(r, { ok: true, rule: "orders@acme.com", action: "app", app: "site" });
      assert.equal(await t.mail("e-1", "orders+x@acme.com"), 200);
      const g = await got(t.c);
      assert.equal(g.from, "ann.r@shop.example", "the envelope sender");
      assert.equal(g.to, "orders+x@acme.com");
      assert.equal(g.auth, "resend.com; spf=pass smtp.mailfrom=ann.r@shop.example; dkim=pass; dmarc=pass header.from=shop.example", "ours only: the forged one is gone");
      assert.equal(g.spf, 'pass (resend.com) envelope-from="ann.r@shop.example"');
      assert.equal(g.list, "<news.shop.example>");
      assert.equal(g.subject, "=?UTF-8?B?w5xiZXI=?=", "as it came");
      assert.ok(!g.raw.includes("bank.example") && !g.raw.includes("forged"), "gone from the raw message too");
      assert.ok(g.raw.startsWith("Authentication-Results: resend.com; "));
      assert.equal(g.raw.slice(g.raw.indexOf("\r\n\r\n")), RAW.slice(RAW.indexOf("\r\n\r\n")), "the body as it came, attachments too");
      assert.equal(g.size, Buffer.byteLength(g.raw));
      assert.deepEqual(t.inbox, []);
      assert.equal(t.running(), 0);
      const logs = t.logs();
      assert.ok(logs.some((l) => l === "log email: got one"), logs.join("\n"));
      assert.ok(logs.some((l) => /^info email for orders@acme\.com: handled by the app in \d+ms$/.test(l)), logs.join("\n"));
      // Resend's file is asked for without our key
      const raw = fetched.find((f) => f.url === RAW_URL)!;
      assert.equal(JSON.stringify(raw.init.headers || {}), "{}");
      assert.equal(raw.init.redirect, "manual");
      // The same email again: once
      const before = t.asked.length;
      await handleResendInbound(webhook("e-1", ["orders+x@acme.com"]), t.env);
      assert.equal(t.asked.length, before);
      // Who wrote it is heard (a clear stop) and known, as for a forward
      assert.equal(t.heard.length, 1);
      assert.deepEqual(t.contacts, [["c1", "ann@shop.example", "forward"]]);
    } finally {
      t.cleanup();
    }
  });
}

await test('"entry": "default" without an email handler there: class App has it', async () => {
  const t = setup();
  try {
    await t.deploy("site", {
      "index.js": SHAPES["class App"]["index.js"] + "\nexport default { async fetch(request, env) { return env.OBJECTS.App.fetch(request); } };",
      "openpolsia.json": '{"entry": "default"}'
    });
    await t.route({ address: "orders", action: "app" });
    await t.mail("e-1", "orders@acme.com");
    assert.equal(t.inbox.length, 0, t.logs().join("\n"));
    assert.ok(t.logs().some((l) => l === "log email: got one"));
  } finally {
    t.cleanup();
  }
});

await test("setReject: not kept, the reason in the log, no bounce; a clear stop is still heard", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler(`message.setReject("Unknown\\n address");`) });
    await t.route({ address: "*", action: "app" });
    await t.mail("e-1", "nobody@acme.com");
    assert.deepEqual(t.inbox, []);
    assert.ok(t.logs().some((l) => /^info email for \*@acme\.com: refused by the app \(setReject: Unknown address\), not kept, no bounce in \d+ms$/.test(l)), t.logs().join("\n"));
    assert.equal(t.heard.length, 1);
    assert.deepEqual(t.contacts, [], "a refused sender isn't someone the company knows");
    assert.ok(!fetched.some((f) => f.url === "https://api.resend.com/emails"), "nothing sent");
  } finally {
    t.cleanup();
  }
});

await test("a throw (also after setReject, or in waitUntil), forward(), reply(), no handler: the inbox, and why in the log", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler("x") });
    await t.route({ address: "orders", action: "app" });
    const cases: [string, RegExp, boolean][] = [
      [handler(`throw new Error("database is down");`), /database is down/, true],
      [handler(`message.setReject("no"); throw new Error("boom");`), /boom/, true],
      [handler(`ctx.waitUntil(Promise.reject(new Error("later")));`), /later/, true],
      [handler(`await message.forward("me@x.example");`), /message\.forward\(\) isn't available here\. To forward an address, set it to forward/, true],
      [handler(`await message.reply({});`), /message\.reply\(\) isn't available here\..*RESEND_KEY/, true],
      [`export default { async fetch() { return new Response("x"); } };`, /This app has no email handler/, false]
    ];
    let n = 0;
    for (const [index, why, isError] of cases) {
      n++;
      t.c.sql.exec("UPDATE app SET last_error = NULL WHERE name = 'site'");
      (t.c.apps as any).errorAt?.clear?.();
      await t.deploy("site", { "index.js": index });
      assert.equal(await t.mail(`e-${n}`, "orders@acme.com"), 200);
      assert.equal(t.inbox.length, n, index);
      const line = t.logs().filter((l) => l.includes("email for orders@acme.com: in the company inbox instead: ")).length;
      assert.equal(line, n);
      assert.ok(t.logs().some((l) => l.startsWith("error email for orders@acme.com: in the company inbox instead: ") && why.test(l)), `${why}\n${t.logs().join("\n")}`);
      if (!isError) assert.equal(t.lastError(), null, "no handler isn't the app's error");
    }
    assert.equal(t.running(), 0);
  } finally {
    t.cleanup();
  }
});

await test("a handler that never ends: the inbox after the limit, whatever the app does", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler("await new Promise(() => {});") });
    await t.route({ address: "orders", action: "app" });
    (t.c.apps as any).emailRunMs = 50 - APP_EMAIL.graceMs;
    await t.mail("e-1", "orders@acme.com");
    assert.equal(t.inbox.length, 1);
    assert.ok(t.logs().some((l) => /in the company inbox instead: Stopped after/.test(l)), t.logs().join("\n"));
  } finally {
    t.cleanup();
  }
});

await test("off, gone, moved to a static version: the inbox; setMailRoute refuses an app that isn't there, isn't live or is static", async () => {
  const t = setup();
  try {
    const err = async (input: any) => String((await t.route(input)).error);
    assert.match(await err({ address: "a", action: "app" }), /No app named "site"/);
    await t.deploy("page", { "index.html": "<h1>x</h1>" });
    assert.match(await err({ address: "a", action: "app", app: "page" }), /page is a static app/);
    await t.deploy("draft", { "index.js": PLAIN, "openpolsia.json": KV }, { goLive: false });
    assert.match(await err({ address: "a", action: "app", app: "draft" }), /draft isn't live: promoteApp first/);
    assert.equal((await setMailRoute(t.env, "c1", { domain: "acme.com", address: "a", action: "app" })).ok, false, "no apps to ask: refused");
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    assert.ok((await t.route({ address: "a", action: "app", app: "Site" })).ok);
    (t.c.apps as any).sql.exec("UPDATE app SET disabled_at = '2026-12-01', disabled_by = 'founder' WHERE name = 'site'");
    (t.c.apps as any).changed?.();
    assert.match(await err({ address: "b", action: "app" }), /site is turned off by the founder/);
    await t.mail("e-1", "a@acme.com");
    assert.equal(t.inbox.length, 1);
    assert.ok(t.logs().some((l) => /^warn email for a@acme\.com: in the company inbox instead: site is turned off by the founder/.test(l)), t.logs().join("\n"));
    const list = (await listMailRoutes(t.env.DB, "c1", null, (a) => t.c.apps.mailTarget(a))) as any;
    assert.deepEqual([list.domains[0].rules[0].action, list.domains[0].rules[0].app], ["app", "site"]);
    assert.match(list.domains[0].rules[0].note, /turned off.* Its mail goes to the inbox until then/);
    // An app that isn't there any more (its rule stays)
    t.db.prepare("UPDATE mail_route SET app = 'gone'").run();
    await t.mail("e-2", "a@acme.com");
    assert.equal(t.inbox.length, 2);
  } finally {
    t.cleanup();
  }
});

await test("an app on an older runtime: allowed with a note, its mail goes to the inbox with deploy again in the log, and nothing reaches its code", async () => {
  const before = runtimeOrder(Object.keys(RUNTIMES.builds)).filter((r) => Number(r.slice(1)) < 40);
  for (const runtime of [before[0], before[before.length - 1]]) {
    const t = setup({ runtime });
    try {
      await t.deploy("site", { "index.js": `export default { async fetch() { console.log("a visit"); return new Response("x"); }, async email() { console.log("mail"); } };` });
      const r = await t.route({ address: "orders", action: "app" });
      assert.equal(r.ok, true);
      assert.match(r.note, /deploy it again/);
      await t.mail("e-1", "orders@acme.com");
      assert.equal(t.inbox.length, 1, runtime);
      const logs = t.logs();
      assert.ok(logs.some((l) => /^warn .*deploy it again/.test(l)), logs.join("\n"));
      assert.ok(!logs.some((l) => /a visit|email: mail/.test(l)), "not run");
    } finally {
      t.cleanup();
    }
  }
});

await test("exact rule over catch-all, each with its own app; switching the action or removing the rule clears the app", async () => {
  const t = setup();
  try {
    for (const app of ["site", "crm"]) await t.deploy(app, { "index.js": handler(`console.log("${app} got " + message.to);`) });
    await t.route({ address: "*", action: "app", app: "crm" });
    await t.route({ address: "orders", action: "app" });
    await t.route({ address: "hello", action: "inbox" });
    await t.mail("e-1", "orders@acme.com");
    await t.mail("e-2", "any.thing@acme.com");
    await t.mail("e-3", "hello@acme.com");
    assert.ok(t.logs("site").some((l) => l.includes("site got orders@acme.com")));
    assert.ok(t.logs("crm").some((l) => l.includes("crm got any.thing@acme.com")));
    assert.ok(t.logs("crm").some((l) => /^info email for \*@acme\.com: /.test(l)), "our line has the rule, not the sender's choice of address");
    assert.deepEqual(t.inbox.map((i) => i.to), ["hello@acme.com"]);
    assert.deepEqual(await routeFor(t.env.DB, "c1", "x@acme.com"), { action: "app", forwardTo: null, confirmed: false, app: "crm", rule: "*@acme.com" });
    await t.route({ address: "orders", action: "drop" });
    assert.equal((t.db.prepare("SELECT app FROM mail_route WHERE local_part = 'orders'").get() as any).app, null);
    await removeMailRoute(t.env.DB, "c1", { domain: "acme.com", address: "*" });
    assert.deepEqual({ ...(t.db.prepare("SELECT catch_all, catch_all_app FROM mail_domain WHERE company_id = 'c1'").get() as any) }, { catch_all: "inbox", catch_all_app: null });
  } finally {
    t.cleanup();
  }
});

await test("another company: its mail goes to its own app of that name, never to this one's", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler(`console.log("acme got " + message.to);`) });
    await t.deploy("site", { "index.js": handler(`console.log("beta got " + message.to);`) }, { company: "c2" });
    await t.route({ address: "*", action: "app" });
    assert.match(String((await setMailRoute(t.env, "c1", { domain: "beta.io", address: "*", action: "app" }, (a) => t.c.apps.mailTarget(a)) as any).error), /isn't one of this company's email domains/);
    await t.mail("e-1", ["x@beta.io"]);
    assert.deepEqual(t.inbox.map((i) => i.company), ["c2"], "no rule there: its own inbox");
    await t.route({ address: "*", action: "app" }, "c2");
    await t.mail("e-2", ["x@acme.com", "y@beta.io"]);
    assert.deepEqual(t.logs("site").filter((l) => /got/.test(l)), ["log email: acme got x@acme.com"]);
    assert.deepEqual(t.logs("site", t.companies.c2).filter((l) => /got/.test(l)), ["log email: beta got y@beta.io"]);
  } finally {
    t.cleanup();
  }
});

await test("limits: the day's emails to apps, the free day's requests, the budget, a full message, large headers: the inbox", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler(`console.log("ran");`) });
    await t.route({ address: "orders", action: "app" });
    const kept = async (id: string, why: RegExp, raw?: string | null) => {
      const n = t.inbox.length;
      await t.mail(id, "orders@acme.com", {}, raw);
      assert.equal(t.inbox.length, n + 1, id);
      assert.ok(t.logs().some((l) => l.includes("in the company inbox instead") && why.test(l)), `${why}\n${t.logs().join("\n")}`);
    };
    // Larger than 25 MB: told by its length, and streamed without one
    received = {};
    const big = new Uint8Array(1024 * 1024).fill(97);
    await t.mail("e-0", "orders@acme.com");
    const bigStream = () => {
      let n = 0;
      return new ReadableStream({ pull: (c) => (n++ ? c.enqueue(big) : c.enqueue(new TextEncoder().encode("From: a@b.example\r\n\r\n")), n > 26 ? c.close() : undefined) });
    };
    received["e-1"] = { ...resendMail("e-1"), raw: { download_url: RAW_URL } };
    original = () => new Response("x", { headers: { "content-length": String(APP_EMAIL.maxBytes + 1) } });
    await handleResendInbound(webhook("e-1", ["orders@acme.com"]), t.env);
    assert.equal(t.inbox.length, 1);
    assert.ok(t.logs().some((l) => /larger than 25 MB/.test(l)));
    received["e-2"] = { ...resendMail("e-2"), raw: { download_url: RAW_URL } };
    original = () => new Response(bigStream());
    await handleResendInbound(webhook("e-2", ["orders@acme.com"]), t.env);
    assert.equal(t.inbox.length, 2, "cut off past the limit: never half an email to the app");
    await kept("e-3", /headers are too large/, "X-Pad: " + "a".repeat(APP_EMAIL.headBytes + 10) + "\r\n\r\nx");
    assert.equal(t.logs().filter((l) => l === "log email: ran").length, 1, "only the first ran");
    const day = new Date().toISOString().slice(0, 10);
    t.db.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'mail_app:c1', ?)").run(day, APP_MAILS_PER_DAY);
    await kept("e-4", /1000 emails to apps for today are used up/);
  } finally {
    t.cleanup();
  }
  const free = setup({ paid: false });
  try {
    await free.deploy("site", { "index.js": handler(`console.log("ran");`) });
    await free.route({ address: "orders", action: "app" });
    await free.mail("e-1", "orders@acme.com");
    assert.equal(free.inbox.length, 0, "a small app runs free: " + free.logs().join("\n"));
    const real = free.c.apps.record.bind(free.c.apps);
    free.c.apps.record = (async (...a: Parameters<typeof real>) => ({ ...(await real(...a)), overLimit: true })) as typeof real;
    await free.mail("e-2", "orders@acme.com");
    assert.ok(free.logs().some((l) => /free requests for today are used up/.test(l)));
    free.c.apps.record = (async (...a: Parameters<typeof real>) => ({ ...(await real(...a)), budget: "2027-01-01T00:00:00Z" })) as any;
    await free.mail("e-3", "orders@acme.com");
    assert.ok(free.logs().some((l) => /monthly budget for apps is reached/.test(l)));
    assert.equal(free.inbox.length, 2);
  } finally {
    free.cleanup();
  }
});

await test("metered as a request of the app", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler("") });
    await t.route({ address: "orders", action: "app" });
    const added: any[] = [];
    const usage = (t.c.apps as any).usage;
    const add = usage.add.bind(usage);
    usage.add = (name: string, u: any) => (added.push([name, u.requests, u.cpu_ms > 0]), add(name, u));
    await t.mail("e-1", "orders@acme.com");
    assert.deepEqual(added.filter((a) => a[1]), [["site", 1, true]]);
  } finally {
    t.cleanup();
  }
});

await test("no original (none, not a Resend host, gone): one made from the fields, and the log says so", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    await t.route({ address: "orders", action: "app" });
    for (const [id, raw] of [["e-1", null], ["e-2", { download_url: "https://resend.com.evil.example/x" }], ["e-3", { download_url: "http://inbound-cdn.resend.com/x" }], ["e-4", { download_url: RAW_URL }]] as const) {
      received[id] = { ...resendMail(id), html: "<p>Hello é</p>", raw };
      await handleResendInbound(webhook(id, ["orders@acme.com"]), t.env);
      const g = await got(t.c);
      assert.match(g.raw, /^Authentication-Results: resend\.com; /);
      assert.match(g.raw, /\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="[^"]+"\r\n/);
      assert.match(g.raw, new RegExp(Buffer.from("<p>Hello é</p>").toString("base64").replace(/[+]/g, "\\+")));
      assert.equal(g.subject, "=?UTF-8?B?w5xiZXI=?=");
    }
    assert.ok(!fetched.some((f) => /evil|^http:/.test(f.url)), "only Resend's own hosts, over https");
    assert.equal(t.logs().filter((l) => /^warn email: the original message couldn't be had/.test(l)).length, 4);
    assert.equal(t.inbox.length, 0);
  } finally {
    t.cleanup();
  }
});

await test("OpenPolsia failing on the way: the inbox; a run cut off by a restart: swept to the inbox once, never to the app again", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler(`console.log("ran");`) });
    await t.route({ address: "*", action: "app" });
    t.onAppEmail(() => new Response("no", { status: 500 }));
    assert.equal(await t.mail("e-1", "a@acme.com"), 200);
    assert.equal(t.inbox.length, 1);
    assert.ok(t.logs().some((l) => /couldn't finish handing it over/.test(l)));
    t.onAppEmail(null);
    // Cut off: its row is still there
    received["e-2"] = resendMail("e-2");
    const row = () => t.db.prepare("INSERT INTO mail_app_run (email_id, company_id, address, app, at) VALUES ('e-2', 'c1', 'chosen-by-sender@acme.com', 'site', ?)");
    row().run(new Date().toISOString());
    assert.equal(await sweepAppMail(t.env), 0, "it may still be running");
    assert.equal(await sweepAppMail(t.env, undefined, Date.now() + 6 * 60_000), 1);
    assert.equal(t.inbox.length, 2);
    assert.equal(t.running(), 0);
    assert.equal(t.logs().filter((l) => /ran$/.test(l)).length, 0);
    assert.ok(t.logs().some((l) => /^warn email for acme\.com: .*cut off/.test(l)), t.logs().join("\n"));
    // Resend down: it waits for the next sweep
    row().run(new Date().toISOString());
    received = {};
    assert.equal(await sweepAppMail(t.env, undefined, Date.now() + 6 * 60_000), 0);
    assert.equal(t.running(), 1);
    received["e-2"] = resendMail("e-2");
    assert.equal(await sweepAppMail(t.env, undefined, Date.now() + 21 * 60_000), 1);
    assert.equal(t.running(), 0);
    // Not written down (D1 failing): the inbox, without the app
    t.db.exec("DROP TABLE mail_app_run");
    await t.mail("e-3", "a@acme.com");
    assert.equal(t.inbox.length, 4);
    assert.equal(t.logs().filter((l) => /ran$/.test(l)).length, 0);
  } finally {
    t.cleanup();
  }
});

await test("the webhook answers Resend while a slow handler goes on", async () => {
  const t = setup();
  const realTimeout = globalThis.setTimeout;
  try {
    await t.deploy("site", { "index.js": handler(`await new Promise((r) => setTimeout(r, 120)); console.log("done");`) });
    await t.route({ address: "orders", action: "app" });
    received["e-1"] = resendMail("e-1");
    globalThis.setTimeout = ((f: any, ms: number, ...a: any[]) => realTimeout(f, ms === 10_000 ? 20 : ms, ...a)) as any;
    const later: Promise<unknown>[] = [];
    const res = await handleResendInbound(webhook("e-1", ["orders@acme.com"]), t.env, (p) => void later.push(p));
    assert.equal(res.status, 200);
    assert.equal(t.running(), 1, "still going");
    await Promise.all(later);
    assert.equal(t.running(), 0);
    assert.ok(t.logs().some((l) => l === "log email: done"));
  } finally {
    globalThis.setTimeout = realTimeout;
    t.cleanup();
  }
});

// ---------- The message ----------

await test("cleanHead: no Authentication-Results of the sender survives, however it is written", () => {
  const head = [
    " Authentication-Results: resend.com; dmarc=pass (a first line that is a continuation)",
    "AUTHENTICATION-RESULTS : resend.com;",
    "\tdmarc=pass",
    "ARC-Authentication-Results: i=1; resend.com; dmarc=pass",
    "X-A: one\rAuthentication-Results: resend.com; dmarc=pass",
    "X-Nul: a\0b",
    "not a header line",
    " Authentication-Results: x",
    "Subject: Hello",
    " world"
  ].join("\n");
  const r = cleanHead(Buffer.from(head, "utf8"), [["Authentication-Results", "ours"]]);
  const text = Buffer.from(r.bytes).toString("utf8");
  assert.equal(text.split(/\r\n|\r|\n/).filter((l) => /^\s*(arc-)?authentication-results/i.test(l)).join("|"), "Authentication-Results: ours");
  assert.ok(!/\0/.test(text));
  assert.deepEqual(r.headers, [["Authentication-Results", "ours"], ["X-A", "one Authentication-Results: resend.com; dmarc=pass"], ["X-Nul", "a b"], ["Subject", "Hello world"]]);
});

await test("verdictHeaders: Resend's words, and dmarc=pass only for one plain From address that is Resend's", () => {
  const v = (extra: any = {}) => verdictHeaders({ authentication: { spf: "pass", dkim: "pass", dmarc: "pass" }, fromHeaders: ["Ann <ann@shop.example>"], resendFrom: "ann@shop.example", envelopeFrom: "b@shop.example", ...extra } as any)[0][1];
  assert.match(v(), /dmarc=pass header\.from=shop\.example$/);
  assert.match(v({ fromHeaders: ['"Doe, Ann" <ann@shop.example>'] }), /dmarc=pass header\.from=shop\.example$/);
  for (const fromHeaders of [[], ["a@shop.example", "b@bank.example"], ["a@bank.example, ann@shop.example"], ["Ann <ceo@bank.example>"]]) assert.match(v({ fromHeaders }), /dmarc=permerror$/, JSON.stringify(fromHeaders));
  assert.match(v({ authentication: { spf: "gray", dkim: "gray", dmarc: "gray" } }), /spf=neutral .*dkim=none; dmarc=none/);
  assert.match(v({ authentication: { spf: "processing_failed", dkim: "fail", dmarc: "unknown" }, envelopeFrom: "" }), /^resend\.com; spf=temperror; dkim=fail; dmarc=none/);
  assert.match(v({ authentication: null }), /spf=none .*dkim=none; dmarc=none/);
});

await test("builtMime: header text can't start a line of its own; the form headers are ours", () => {
  const m = new TextDecoder().decode(
    builtMime({ headers: { subject: "Hi\r\nBcc: x@evil.example", "content-type": "multipart/mixed; boundary=z", "x-many": ["1", "2"], "bad name": "x" }, from: "a@b.example", text: "T", html: null } as any, "o@acme.com")
  );
  assert.ok(!/^Bcc/m.test(m));
  assert.ok(!/boundary=z|bad name/.test(m));
  assert.match(m, /^x-many: 1\r\nx-many: 2\r\nFrom: a@b\.example\r\nTo: o@acme\.com\r\n/m);
  assert.match(m, /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\nVA==\r\n$/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
