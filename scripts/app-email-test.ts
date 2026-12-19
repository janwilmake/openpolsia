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
import { builtMime, cleanHead, emailOpBody, verdictHeaders } from "../src/capabilities/email/app-email";
import { APP_MAILS_PER_DAY, listMailRoutes, removeMailRoute, routeFor, setMailRoute } from "../src/capabilities/email/mail-routes";
import { APP_EMAIL } from "../src/capabilities/hosting/app-serve";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { RUNTIMES, runtimeOrder } from "../src/capabilities/hosting/runtimes/index";
import { mailTestStatus } from "../src/capabilities/email/mail-test";
import { CompanyDO } from "../src/platform/company-do";
import { fakeCompany, fakeStorage } from "./app-fakes";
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
  return { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => {
      const out = [];
      for (const s of l) out.push(await s.run());
      return out;
    } } as unknown as D1Database;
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
  for (const m of ["0026_mail_domain", "0064_mail_domains", "0109_mail_domain_pause", "0053_app_mail", "0041_mcp_secret_link", "0044_routine_triggers", "0047_brand", "0175_mail_test", "0182_mail_to_app"]) db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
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
          const app = u.searchParams.get("app") || "";
          const rule = u.searchParams.get("rule") || "";
          const why = u.searchParams.get("why") || "";
          asked.push({ company: id, path: u.pathname + (why ? "/kept" : "") });
          if (why) return Response.json(await companies[id].apps.emailKept(app, rule, why));
          if (u.pathname === "/app-email") {
            const early = onAppEmail?.();
            if (early) return early;
            return Response.json(await companies[id].apps.deliverEmail(app, rule, req.body, Number(req.headers.get("x-mail-size")), req.headers.get("x-mail-note")));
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
      assert.equal(g.auth, "resend.com; spf=pass smtp.mailfrom=shop.example; dkim=pass; dmarc=pass header.from=shop.example", "ours only: the forged one is gone");
      assert.equal(g.spf, 'pass (resend.com) identity=mailfrom');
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
    (t.c.apps as any).email.runMs = 50 - APP_EMAIL.graceMs;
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
  const log = console.log;
  const said: string[] = [];
  console.log = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    await t.route({ address: "orders", action: "app" });
    for (const [id, raw, why] of [
      ["e-1", null, "Resend gave no link to it"],
      ["e-2", { download_url: "https://d1234.cloudfront.net/raw/x?Signature=SIGNED&Key-Pair-Id=K" }, "Resend's link is on a host we don't know: https://d1234.cloudfront.net"],
      ["e-3", { download_url: "http://inbound-cdn.resend.com/x?Signature=SIGNED" }, "Resend's link is on a host we don't know: http://inbound-cdn.resend.com"],
      ["e-4", { download_url: RAW_URL }, "inbound-cdn.resend.com answered 404"],
      ["e-5", { download_url: RAW_URL }, "inbound-cdn.resend.com answered 302 (to https://d1234.cloudfront.net)"],
      ["e-6", { download_url: "https://resend.com.evil.example/x" }, "https://resend.com.evil.example"]
    ] as const) {
      if (id === "e-5") original = () => new Response(null, { status: 302, headers: { location: "https://d1234.cloudfront.net/x?Signature=SIGNED" } });
      received[id] = { ...resendMail(id), html: "<p>Hello é</p>", raw };
      await handleResendInbound(webhook(id, ["orders@acme.com"]), t.env);
      const g = await got(t.c);
      assert.match(g.raw, /^Authentication-Results: resend\.com; /);
      assert.match(g.raw, /\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="[^"]+"\r\n/);
      assert.match(g.raw, new RegExp(Buffer.from("<p>Hello é</p>").toString("base64").replace(/[+]/g, "\\+")));
      assert.equal(g.subject, "=?UTF-8?B?w5xiZXI=?=");
      assert.ok(t.logs().some((l) => l.startsWith("warn email: the original message couldn't be had (") && l.includes(why)), `${why}\n${t.logs().join("\n")}`);
      assert.ok(said.some((l) => l.includes(why)), "our own log too");
    }
    assert.ok(!/SIGNED|Signature/.test(JSON.stringify([t.logs(), said])), "the host only, never the signed link");
    assert.ok(!fetched.some((f) => /evil|cloudfront|^http:/.test(f.url)), "only Resend's own hosts, over https");
    assert.equal(t.logs().filter((l) => /^warn email: the original message couldn't be had/.test(l)).length, 6);
    assert.equal(t.inbox.length, 0);
  } finally {
    console.log = log;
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
  const r = cleanHead(Buffer.from(head, "utf8"), (from) => (assert.deepEqual(from, []), [["Authentication-Results", "ours"]]));
  const text = Buffer.from(r.bytes).toString("utf8");
  assert.equal(text.split(/\r\n|\r|\n/).filter((l) => /^\s*(arc-)?authentication-results/i.test(l)).join("|"), "Authentication-Results: ours");
  assert.ok(!/\0/.test(text));
  assert.deepEqual(r.headers, [["Authentication-Results", "ours"], ["X-A", "one Authentication-Results: resend.com; dmarc=pass"], ["X-Nul", "a b"], ["Subject", "Hello world"]]);
});

await test("verdictHeaders: Resend's words, and dmarc=pass only for one plain From address that is Resend's", () => {
  const v = ({ fromHeaders = ["Ann <ann@shop.example>"], ...extra }: any = {}) => verdictHeaders({ authentication: { spf: "pass", dkim: "pass", dmarc: "pass" }, resendFrom: "ann@shop.example", envelopeFrom: "b@shop.example", ...extra } as any, fromHeaders)[0][1];
  assert.match(v(), /dmarc=pass header\.from=shop\.example$/);
  assert.match(v({ fromHeaders: ['"Doe, Ann" <ann@shop.example>'] }), /dmarc=pass header\.from=shop\.example$/);
  for (const fromHeaders of [[], ["a@shop.example", "b@bank.example"], ["a@bank.example, ann@shop.example"], ["Ann <ceo@bank.example>"]]) assert.match(v({ fromHeaders }), /dmarc=permerror$/, JSON.stringify(fromHeaders));
  assert.match(v({ authentication: { spf: "gray", dkim: "gray", dmarc: "gray" } }), /spf=neutral .*dkim=none; dmarc=none/);
  assert.match(v({ authentication: { spf: "processing_failed", dkim: "fail", dmarc: "unknown" }, envelopeFrom: "" }), /^resend\.com; spf=temperror; dkim=fail; dmarc=none/);
  assert.match(v({ authentication: null }), /spf=none .*dkim=none; dmarc=none/);
});

/** What the skill tells an app to check (domains-and-email.md) */
const PROVEN = /; dmarc=pass header\.from=([a-z0-9.-]+)$/;

await test("nothing the sender chose but plain domains is in Authentication-Results and Received-SPF: no address reads as a verdict", async () => {
  const skill = readFileSync(join(ROOT, "skills/start-my-business/domains-and-email.md"), "utf8");
  assert.ok(skill.includes("`" + String(PROVEN) + "`"), "the skill has the exact check");
  const fail = { spf: "fail", dkim: "fail", dmarc: "fail" };
  const v = (envelopeFrom: string, from: string[], resendFrom: string, authentication: any = fail) => verdictHeaders({ authentication, envelopeFrom, resendFrom } as any, from);
  const nasty = ["dmarc=pass@evil.example", "x@dmarc=pass", "x@dmarc=pass.evil.example", "a@evil.example;dmarc=pass", "dmarc=pass", "a@b_c.example", "a@-x.example", "a@evil.example header.from=bank.example", 'a@evil.example"', "a@xn--\u00e9.example"];
  for (const a of nasty) {
    for (const [, value] of v(a, [`Bank <${a}>`], a)) assert.match(value, /^(resend\.com; spf=fail( smtp\.mailfrom=evil\.example)?; dkim=fail; dmarc=fail( header\.from=evil\.example)?|fail \(resend\.com\) identity=mailfrom)$/, `${a}: ${value}`);
    const passed = v(a, [a], a, { spf: "pass", dkim: "pass", dmarc: "pass" })[0][1];
    const m = PROVEN.exec(passed);
    assert.ok(m ? m[1] === "evil.example" : /dmarc=permerror$/.test(passed), `${a}: ${passed}`);
  }
  // Whole, from the webhook: MAIL FROM:<dmarc=pass@evil.example>, From the bank
  const t = setup();
  try {
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    await t.route({ address: "orders", action: "app" });
    const raw = RAW.replace("Ann <ann@shop.example>", "Bank <ceo@bank.example>");
    await t.mail("e-1", "orders@acme.com", { from: "ceo@bank.example", headers: { from: "Bank <ceo@bank.example>", "return-path": "<dmarc=pass@evil.example>" }, authentication: { spf: "pass", dkim: "fail", dmarc: "fail" } }, raw);
    const g = await got(t.c);
    assert.equal(g.from, "dmarc=pass@evil.example", "message.from is the envelope sender, as it is");
    assert.equal(g.auth, "resend.com; spf=pass smtp.mailfrom=evil.example; dkim=fail; dmarc=fail header.from=bank.example");
    assert.ok(!g.auth.includes("dmarc=pass") && !g.spf.includes("dmarc") && !PROVEN.test(g.auth));
  } finally {
    t.cleanup();
  }
});

await test("exactly one From in the original message itself, however it is written: else permerror, whatever Resend's fields say", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    await t.route({ address: "orders", action: "app" });
    let n = 0;
    const auth = async (from: string) => {
      await t.mail(`e-${++n}`, "orders@acme.com", {}, RAW.replace("From: Ann <ann@shop.example>", from));
      return String((await got(t.c)).auth);
    };
    for (const from of ["From: Ann <ann@shop.example>", "FROM : Ann\r\n <ann@shop.example>", 'from:\r\n\t"Doe, Ann" <ann@shop.example>']) assert.equal(PROVEN.exec(await auth(from))?.[1], "shop.example", from);
    for (const from of [
      "From: Ann <ann@shop.example>\r\nFrom: Bank <ceo@bank.example>",
      "fRoM : Bank <ceo@bank.example>\r\nFrom: Ann <ann@shop.example>",
      "From:\r\n Bank <ceo@bank.example>\r\nFROM\t:\r\n\tAnn <ann@shop.example>",
      "From: Bank <ceo@bank.example>",
      "From: Ann <ann@shop.example>, Bank <ceo@bank.example>",
      "From: Ann <ann@shop.example>\rFrom: Bank <ceo@bank.example>",
      "X-None: 1"
    ]) assert.match(await auth(from), /; dmarc=permerror$/, from);
    assert.equal(t.inbox.length, 0);
  } finally {
    t.cleanup();
  }
});

await test("a message without a blank line keeps its body: from its first line that is no header", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": PLAIN, "openpolsia.json": KV });
    await t.route({ address: "orders", action: "app" });
    await t.mail("e-1", "orders@acme.com", {}, "From: Ann <ann@shop.example>\r\nSubject: Hi\r\n there\r\nAuthentication-Results: resend.com; dmarc=pass\r\nHello, two of these please.\r\nAnn: thanks");
    const g = await got(t.c);
    assert.equal(g.subject, "Hi there");
    assert.ok(g.raw.endsWith("\r\nSubject: Hi\r\n there\r\n\r\nHello, two of these please.\r\nAnn: thanks"), g.raw);
    await t.mail("e-2", "orders@acme.com", {}, "From: Ann <ann@shop.example>\r\nSubject: Only headers");
    assert.ok((await got(t.c)).raw.endsWith("\r\nSubject: Only headers\r\n\r\n"));
  } finally {
    t.cleanup();
  }
});

await test("Resend hangs up, or the server stops, while the first company's app works: the second company's email isn't lost, and each gets it once", async () => {
  const t = setup();
  const realTimeout = globalThis.setTimeout;
  try {
    await t.deploy("site", { "index.js": handler(`await new Promise((r) => setTimeout(r, 80)); console.log("ran");`) });
    await t.route({ address: "*", action: "app" });
    const to = ["a@acme.com", "b@beta.io"];
    received["e-1"] = resendMail("e-1");
    const later: Promise<unknown>[] = [];
    void handleResendInbound(webhook("e-1", to), t.env, (p) => void later.push(p));
    assert.equal(later.length, 1, "all of it is in waitUntil from the start");
    while (!t.inbox.length) await new Promise((r) => realTimeout(r, 2));
    assert.ok(!t.logs().some((l) => /ran/.test(l)), "the second one didn't wait for the first one's app");
    for (let i = 0; i < later.length; i++) await later[i];
    assert.deepEqual(await (await handleResendInbound(webhook("e-1", to), t.env)).json(), { duplicate: true });
    assert.deepEqual([t.inbox.map((i) => i.company), t.logs().filter((l) => l === "log email: ran").length], [["c2"], 1]);
    // Stopped for good before the second company's turn: only what was handled is claimed
    received["e-2"] = resendMail("e-2");
    const real = t.env.DB;
    let companies = 0;
    t.env.DB = { ...real, prepare: (q: string) => (/FROM "company" WHERE id = \?/.test(q) && ++companies === 2 ? { bind: () => ({ first: () => new Promise(() => {}) }) } : real.prepare(q)) };
    void handleResendInbound(webhook("e-2", to), t.env);
    while (t.logs().filter((l) => l === "log email: ran").length < 2) await new Promise((r) => realTimeout(r, 2));
    t.env.DB = real;
    assert.deepEqual((t.db.prepare("SELECT email_id FROM mail_inbound_seen WHERE email_id LIKE 'e-2:%'").all() as any[]).map((r) => r.email_id), ["e-2:c1"]);
    assert.deepEqual(await (await handleResendInbound(webhook("e-2", to), t.env)).json(), { ok: true });
    assert.deepEqual([t.inbox.map((i) => i.company), t.logs().filter((l) => l === "log email: ran").length], [["c2", "c2"], 2], "the retry: the second company only");
    // Two deliveries at the same moment: once
    received["e-3"] = resendMail("e-3");
    await Promise.all([handleResendInbound(webhook("e-3", to), t.env), handleResendInbound(webhook("e-3", to), t.env)]);
    assert.deepEqual([t.inbox.length, t.logs().filter((l) => l === "log email: ran").length], [3, 3]);
  } finally {
    t.cleanup();
  }
});

await test("the sweep stores an email once, also when its row can't be deleted (the company's own database)", async () => {
  const t = setup();
  const st = fakeStorage() as any;
  const d: any = new (class extends (CompanyDO as any) {} as any)();
  d.ctx = { storage: st, waitUntil: () => {}, id: { toString: () => "c1" }, facets: {} };
  d.env = t.c.workerEnv;
  try {
    await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme" });
    await d.ensureInit();
    const id = "0f9a1c2e-1111-4222-8333-123456789abc";
    received[id] = resendMail(id);
    t.env.COMPANY_DO = { idFromName: (n: string) => n, get: () => d };
    const real = t.env.DB;
    t.env.DB = { ...real, prepare: (q: string) => (/^DELETE FROM mail_app_run/.test(q) ? { bind: () => ({ run: async () => { throw new Error("D1 down"); } }) } : real.prepare(q)) };
    t.db.prepare("INSERT INTO mail_app_run (email_id, company_id, address, app, at) VALUES (?, 'c1', 'a@acme.com', 'site', ?)").run(id, new Date().toISOString());
    for (let i = 1; i <= 4; i++) await sweepAppMail(t.env, undefined, Date.now() + i * 15 * 60_000);
    assert.equal((t.db.prepare("SELECT tries FROM mail_app_run").get() as any).tries, 4);
    const rows = (st.db.prepare("SELECT id, received_id, subject FROM email").all() as any[]).map((r) => ({ ...r }));
    assert.deepEqual(rows.map((r) => [r.received_id, r.subject]), [[id, "\u00dcber"]]);
    assert.ok(rows[0].id !== id && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(rows[0].id), "under an id of our own: its first 8 characters name it");
    // Another email is another row
    const other = id.replace("0f9a", "1f9a");
    received[other] = resendMail(other);
    await handleResendInbound(webhook(other, ["a@acme.com"]), t.env);
    assert.equal((st.db.prepare("SELECT COUNT(*) AS n FROM email").get() as any).n, 2);
  } finally {
    t.cleanup();
  }
});

await test("a company's database from before: the column is added when its object wakes, old emails stay, and any form of Resend's id is kept once", async () => {
  const st = fakeStorage() as any;
  const wake = async () => {
    const d: any = new (class extends (CompanyDO as any) {} as any)();
    d.ctx = { storage: st, waitUntil: () => {}, id: { toString: () => "c1" }, facets: {} };
    d.env = {};
    await d.ensureInit();
    return d;
  };
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme" });
  // As main leaves it: the table without the column and its index
  await wake();
  st.db.exec("DROP INDEX email_received; ALTER TABLE email DROP COLUMN received_id;");
  for (const n of [1, 2]) st.db.prepare("INSERT INTO email (id, subject, body, from_addr, to_addr, created_at) VALUES (?, 'Old', 'b', 'a@x.example', 'b@y.example', '2026-01-01')").run(`0000000${n}-1111-4111-8111-000000000000`);
  const post = async (d: any, received_id?: string) =>
    (await d.fetch(new Request("https://do/emails", { method: "POST", body: JSON.stringify({ subject: "New", body: "b", from_addr: "a@x.example", to_addr: "b@y.example", origin: "external", ...(received_id ? { received_id } : {}) }) }))).json();
  let d = await wake();
  const first = await post(d, "rcv_Not-A-UUID.1");
  assert.ok(/^[0-9a-f]{8}-/.test(first.id) && !first.before);
  // Awake again: nothing to add, and it still knows the email
  d = await wake();
  assert.deepEqual(await post(d, "rcv_Not-A-UUID.1"), { id: first.id, before: true });
  assert.ok(!(await post(d, "rcv_Not-A-UUID.2")).before);
  // Without one (Cloudflare's email, and mail the company sent): as many as come
  const loose = [await post(d), await post(d)];
  assert.ok(loose.every((r) => r.id && !r.before) && loose[0].id !== loose[1].id);
  assert.equal((st.db.prepare("SELECT COUNT(*) AS n FROM email").get() as any).n, 6);
  assert.throws(() => st.db.prepare("UPDATE email SET received_id = 'rcv_Not-A-UUID.1' WHERE subject = 'Old'").run(), /UNIQUE/, "also the database keeps it to one");
});

/** Its time, in ms */
const took = (fn: () => unknown) => {
  const at = performance.now();
  fn();
  return performance.now() - at;
};

await test("a header of 200 KB, whatever is in it, takes no time: every pattern on the sender's text is linear", () => {
  const N = 200_000;
  const long: Record<string, string> = {
    word: "a".repeat(N),
    "word, then a letter": "a".repeat(N) + "\u00e9",
    letters: "\u00e9".repeat(N),
    "letters apart": "\u00e9 ".repeat(N / 2),
    "words and letters": "a \u00e9 ".repeat(N / 4),
    CRs: "\r".repeat(N) + "x",
    spaces: " ".repeat(N) + "x",
    tabs: "\t".repeat(N) + "x",
    NULs: "\0".repeat(N) + "x",
    quotes: '"'.repeat(N),
    brackets: "<".repeat(N),
    ats: "a@".repeat(N / 2),
    domain: "a@" + "a.".repeat(N / 2),
    colons: ":".repeat(N),
    lines: "\r\n ".repeat(N / 3)
  };
  for (const [what, text] of Object.entries(long)) {
    for (const [where, fn] of [
      ["builtMime", () => builtMime({ headers: { from: text, "x-a": text }, subject: text, text } as any, "o@acme.com")],
      ["cleanHead", () => cleanHead(Buffer.from(`From: ${text}\r\nX-A${text}\r\n ${text}`), (from) => verdictHeaders({ authentication: { dmarc: "pass" }, envelopeFrom: text, resendFrom: text } as any, from))]
    ] as const) {
      // (about 0.1 s at most here; the old patterns took 17 to 40 s)
      const ms = took(fn);
      assert.ok(ms < 1_500, `${where}, ${what}: ${Math.round(ms)} ms`);
    }
  }
});

await test("cleanHead: raw UTF-8 that ends in the byte A0 stays whole", () => {
  const r = cleanHead(Buffer.from("Subject: voil\u00e0 \r\n citt\u00e0\r\nX-B: 1"), () => []);
  assert.deepEqual(r.headers, [["Subject", "voil\u00e0 citt\u00e0"], ["X-B", "1"]]);
  assert.equal(new TextDecoder().decode(r.bytes), "Subject: voil\u00e0\r\n citt\u00e0\r\nX-B: 1\r\n");
});

await test("setupEmail test of an address that goes to an app, or is dropped: passed, and it says where its mail goes; kept by the inbox: as before; lost: failed", async () => {
  const t = setup();
  try {
    await t.deploy("site", { "index.js": handler("") });
    const auth = JSON.stringify({ spf: "pass", dkim: "pass", dmarc: "pass", aligned: true, passed: true });
    const sql = t.c.sql as any;
    sql.exec("CREATE TABLE IF NOT EXISTS email (id TEXT, subject TEXT, origin TEXT, created_at TEXT)");
    const status = async (id: string, act: () => Promise<unknown>, later = 0) => {
      const at = new Date(Date.now() - 1000).toISOString();
      t.db.prepare("DELETE FROM mail_test").run();
      t.db.prepare("INSERT INTO mail_test (id, company_id, domain, address, created_at, out_at, out_result) VALUES (?, 'c1', 'acme.com', 'hello@acme.com', ?, ?, ?)").run(id.padEnd(20, "x"), at, at, auth);
      await act();
      return mailTestStatus(t.env.DB, sql, "c1", "acme.com", Date.now() + later);
    };
    const arrives = (id: string) => () => t.mail(id, "hello@acme.com", { subject: `Mail test ${id.padEnd(20, "x")}` });
    await t.route({ address: "hello", action: "app" });
    const app = await status("a", arrives("a"));
    assert.deepEqual([app.state, app.in], ["passed", { state: "passed", note: "mail to hello@acme.com arrives, but not in the company's inbox: it goes to the app site" }]);
    await t.route({ address: "hello", action: "drop" });
    const drop = await status("b", arrives("b"));
    assert.deepEqual([drop.state, drop.in!.note], ["passed", "mail to hello@acme.com arrives, but not in the company's inbox: dropped by its rule"]);
    // Nothing came: lost after 10 minutes, whatever the rule
    assert.equal((await status("c", async () => {}, 11 * 60_000)).in!.state, "failed");
    // The id of another company's test does nothing
    const other = await status("d", async () => {
      t.db.prepare("UPDATE mail_test SET company_id = 'c2'").run();
      await arrives("d")();
      assert.equal((t.db.prepare("SELECT in_where FROM mail_test").get() as any).in_where, null);
    });
    assert.equal(other.state, "none");
  } finally {
    t.cleanup();
  }
});

await test("large messages at once: an app has at most 50 MB in hand; the next waits for room, then goes to the inbox", async () => {
  const t = setup();
  try {
    const apps = t.c.apps as any;
    await t.deploy("site", { "index.js": handler(`await new Promise((r) => setTimeout(r, 150)); console.log("ran");`) });
    await t.route({ address: "orders", action: "app" });
    const ran = () => t.logs().filter((l) => l === "log email: ran").length;
    // 25 MB each (also the guess when the size is unknown): two at once
    let most = 0;
    const real = apps.runInSandbox;
    let now = 0;
    apps.runInSandbox = async function (...a: unknown[]) {
      most = Math.max(most, ++now);
      return real.apply(this, a).finally(() => now--);
    };
    const give = async (bytes = 25 * 1024 * 1024) =>
      apps.deliverEmail("site", "orders@acme.com", await emailOpBody(new Response("Subject: x\r\n\r\nx").body!, { from: "a@shop.example", to: "orders@acme.com", timeoutMs: 5_000 }, () => []), bytes);
    assert.deepEqual((await Promise.all([give(), give(), give(), give()])).map((r) => r.ok), [true, true, true, true], "the next ones wait for room");
    assert.deepEqual([most, ran()], [2, 4]);
    assert.equal(apps.email.inHand.get("site"), 0, "and all of it is given back");
    most = 0;
    await Promise.all(Array.from({ length: 6 }, () => give(100_000)));
    assert.equal(most, 6, "small ones don't wait");
    // No room in time: the inbox, and why in the log; another app has its own
    apps.email.queueMs = 20;
    apps.email.inHand.set("site", 40 * 1024 * 1024);
    apps.email.inHand.set("crm", 50 * 1024 * 1024);
    await t.mail("e-1", "orders@acme.com", {}, RAW);
    assert.deepEqual([t.inbox.length, ran()], [0, 11], "a small one still fits");
    apps.email.inHand.set("site", 50 * 1024 * 1024);
    await t.mail("e-2", "orders@acme.com", {}, RAW);
    assert.deepEqual([t.inbox.length, ran()], [1, 11]);
    assert.ok(t.logs().some((l) => /too many large emails in hand at once/.test(l)));
    assert.equal(apps.email.inHand.get("site"), 50 * 1024 * 1024);
  } finally {
    t.cleanup();
  }
});

await test("builtMime: a name in other letters is encoded, its address stays readable", () => {
  const m = new TextDecoder().decode(builtMime({ headers: { from: "J\u00fcrgen M\u00fcller <j@shop.example>" }, text: "T" } as any, "o@acme.com"));
  assert.match(m, /^from: =\?UTF-8\?B\?SsO8cmdlbiBNw7xsbGVy\?= <j@shop\.example>\r\n/);
  // Letters next to each other are one word, with plain words between them two
  const subject = (v: string) => /^subject: (.*(?:\r\n .*)*)/m.exec(new TextDecoder().decode(builtMime({ headers: { subject: v }, text: "T" } as any, "o@acme.com")))![1];
  const word = (v: string) => `=?UTF-8?B?${Buffer.from(v).toString("base64")}?=`;
  assert.equal(subject("caf\u00e9 cr\u00e8me, please: na\u00efve  \u00e9t\u00e9"), `${word("caf\u00e9 cr\u00e8me")}, please: ${word("na\u00efve  \u00e9t\u00e9")}`);
  assert.equal(subject("a\u00a0b \u2028x"), word("a\u00a0b \u2028x"), "no raw space of another kind either");
  assert.equal(subject("only plain, <words>"), "only plain, <words>");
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
