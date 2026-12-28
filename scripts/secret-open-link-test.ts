// Checks for open secret links (src/mcp/mcp-secret.ts, uploadSecretLink
// open: true; migration 0216) and who may use a signed-in link's page: the
// real worker, D1 on Node's SQLite with every migration, a company DO's side
// on scripts/app-fakes.ts. Every console line, email, page and row is kept
// and searched for the values at the end.
// Run: node scripts/check.mjs secret-levels
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { secretLinkHash, secretLinkView, uploadSecretLinkTool, OPEN_LINKS_MAX } from "../src/mcp/mcp-secret";
import { openSecretFormHTML } from "../src/mcp/pages/mcp-secret";
import { cancelSecretLinkTool, companyInfoTools, deleteSecretTool } from "../src/mcp/tools/company";
import { accountSecretsFor, cancelOpenLinks, listSecrets, moveSecret, openLinksWaiting, saveSecret, secretValues } from "../src/platform/secrets";
import { companyPageHTML } from "../src/platform/pages/account-pages";
import { pruneRetention } from "../src/platform/retention-list";
import { readActivity } from "../src/platform/audit";
import { toolRole } from "../src/platform/tool-roles";
import { trialArgsProblem, TRIAL_TOOLS } from "../src/mcp/trial-rules";
import { currentSiteOrigin } from "../src/platform/brand";
import { CompanyDO } from "../src/platform/company-do";
import "../src/late-part";

const ROOT = process.env.OP_ROOT || process.cwd();
/** Everything that came out: searched for the values, and for the links' tokens */
const out: string[] = [];
const real = { log: console.log, error: console.error, warn: console.warn, info: console.info };
for (const k of ["log", "error", "warn", "info"] as const) console[k] = (...a: unknown[]) => (out.push(a.map((x) => (typeof x === "string" ? x : (JSON.stringify(x) ?? String(x)))).join(" ")), real[k](...a));
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    real.log("ok   " + name);
  } catch (e) {
    failed++;
    const err = e as Error;
    real.log("FAIL " + name + "\n  " + String(err?.message || e).slice(0, 700) + "\n  " + String(err?.stack || "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 3).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite (as in confirm-in-chat-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return !r ? null : col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => {
      const r = /\bRETURNING\b|^\s*SELECT/i.test(q) ? { results: (db.prepare(q).all(...args) as any[]).map((x) => ({ ...x })), meta: {} } : { results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } };
      return r;
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const r = list.map((s) => s._exec());
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const SECRET = "test-better-auth-secret-0123456789abcdef";
const SITE = "https://openpolsia.com";
const NEW = "0216_open_secret_link.sql";
const FORM = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
/** Values saved or tried: none may ever come out */
const VALUES: string[] = [];
let nth = 0;
const value = () => (VALUES.push(`sk_open_${"abcdefgh"[nth % 8]}Zq7${++nth}_neverShown`), VALUES[VALUES.length - 1]);
const tokens: string[] = [];
const mails: { to: string; subject: string; text: string; html?: string; from: string }[] = [];
let mailDown = false;
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = String(typeof input === "string" ? input : (input.url ?? input));
  if (url === "https://api.resend.com/emails") {
    if (mailDown) return Response.json({ message: "down" }, { status: 500 });
    const m = JSON.parse(String(init?.body));
    mails.push({ ...m, to: [m.to].flat().join() });
    return Response.json({ id: "m" + mails.length });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

/** A platform with the companies c1 (owner u1, admin u2, member u3) and c4
 *  (owner u4, admin u5); migrated: with this feature's migration */
function world(migrated = true) {
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && (migrated || f !== NEW)).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const DB = d1(main);
  const at = new Date().toISOString();
  const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
  const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
  for (const [id, who] of [["u1", "owner"], ["u2", "admin"], ["u3", "member"], ["u4", "rival"], ["u5", "rivaladmin"], ["u6", "stranger"]])
    run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, who, `${who}@example.com`, at, at);
  for (const [id, user, name] of [["c1", "u1", "Acme"], ["c4", "u4", "Rival"]]) run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`, id, user, name, name.toLowerCase(), at);
  for (const [c, u, role] of [["c1", "u2", "admin"], ["c1", "u3", "member"], ["c4", "u5", "admin"]]) run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`, c, u, role, at);
  for (const u of ["u1", "u2", "u3", "u4"]) run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`, "g_" + u, u, at);
  const cos: Record<string, ReturnType<typeof fakeCompany>> = {};
  /** Runs inside the company's save, before it (a name that appears, a cancel) */
  const hooks: { inSave?: () => unknown; saved?: () => unknown; free?: () => unknown } = {};
  const co = (id: string) => {
    if (!cos[id]) {
      cos[id] = fakeCompany({ companyId: id });
      cos[id].sql.exec("CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT, content TEXT, source TEXT, created_at TEXT)");
    }
    return cos[id];
  };
  const deps = (id: string) => ({ db: DB, sql: co(id).sql, companyId: id, env: { BETTER_AUTH_SECRET: SECRET } }) as any;
  /** A real CompanyDO on this company's database: its own methods, without its start */
  const real_ = (id: string) => {
    const mine = {
      env: { DB, BETTER_AUTH_SECRET: SECRET },
      ctx: { storage: { sql: co(id).sql, get: async () => id }, id: { toString: () => id } },
      apps: { near: { told: async () => null }, accountSecrets: () => accountSecretsFor(DB, co(id).sql, id) },
      regionGate: async () => {},
      ensureInit: async () => {},
      mcpDeps: async () => deps(id)
    };
    return Object.create(CompanyDO.prototype, Object.fromEntries(Object.entries(mine).map(([k, v]) => [k, { value: v }])));
  };
  const stub = (id: string) => ({
    mcpSecret: async (...a: any[]) => {
      await hooks.inSave?.();
      const r = await (CompanyDO.prototype as any).mcpSecret.apply(real_(id), a);
      await hooks.saved?.();
      return r;
    },
    mcpSecretFree: async (...a: any[]) => (hooks.free ? (hooks.free() as any) : (CompanyDO.prototype as any).mcpSecretFree.apply(real_(id), a)),
    // The object's own method, on this company's database
    secretsCardAction: (user: string, input: any) => (CompanyDO.prototype as any).secretsCardAction.call(real_(id), user, input),
    fetch: async () => Response.json({ ok: true })
  });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
  const env: any = { DB, COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => stub(id) }, BETTER_AUTH_URL: SITE, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", RESEND_API_KEY: "re_test" };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  };
  const call = async (url: string, init: RequestInit = {}) => {
    const res = await worker.fetch(new Request(url, { redirect: "manual", ...init }), env, ctx);
    const text = await res.text();
    out.push(text, JSON.stringify([...res.headers]).replaceAll(/opsl_[\w-]{43}/g, "opsl_*"));
    await settle();
    return { status: res.status, text, headers: res.headers };
  };
  const cookie = async (userId: string) => {
    const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
    run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), new Date(Date.now() + 86400_000).toISOString(), token, at, at, userId);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
    return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
  };
  const toolCtx = (user = "u1", role = "owner", company = "c1", more: Record<string, unknown> = {}) =>
    ({ db: DB, sql: co(company).sql, companyId: company, env: { BETTER_AUTH_SECRET: SECRET }, mcp: { grantId: "g_" + user, userId: user, role, origin: SITE, ...more } }) as any;
  const tool = async (make: (c: any) => any, c: any, args: Record<string, unknown>) => {
    const r = await make(c).execute(args, {} as any);
    out.push(JSON.stringify(r).replaceAll(/opsl_[\w-]{43}/g, (t) => (tokens.push(t), "opsl_*")));
    return r as any;
  };
  const link = async (args: Record<string, unknown>, c = toolCtx()) => {
    const r = await tool(uploadSecretLinkTool, c, args);
    assert.ok(r.url, JSON.stringify(r));
    return r as { url: string; name: string; expiresAt: string; note: string; open?: boolean; curl?: string };
  };
  const save = (url: string, v: string, headers: Record<string, string> = {}) => call(url, { method: "POST", headers: { ...FORM, ...headers }, body: new URLSearchParams({ value: v }).toString() });
  const stored = async (name: string, id = "c1") => (await secretValues(co(id).sql, SECRET, id, [name]))[name];
  return { main, DB, q, run, co, hooks, env, ctx, settle, call, cookie, toolCtx, tool, link, save, stored, deps };
}
const w = world();
const dead = await w.call(`${SITE}/mcp/secret/opsl_${"x".repeat(43)}`);
const same = (r: { status: number; text: string; headers: Headers }, what: string) => {
  assert.equal(r.status, dead.status, what);
  assert.ok(r.text === dead.text, `${what}: byte for byte the unknown link's page`);
  for (const h of ["content-type", "cache-control", "content-security-policy", "referrer-policy", "x-robots-tag"]) assert.equal(r.headers.get(h), dead.headers.get(h), `${what}: ${h}`);
};
const rowOf = (name: string) => w.q(`SELECT * FROM mcp_secret_link WHERE name = ? ORDER BY created_at DESC LIMIT 1`, name)[0];

// ---------- An open link ----------

await test("the whole way: made, opened without signing in, saved once, dead after, the emails, the activity, listSecrets with the date", async () => {
  const before = Date.now();
  const l = await w.link({ name: "partner_key", open: true, instructions: "1. Open [Keys](https://dash.partner.example/keys)\n2. Paste it <b>below</b>" }, w.toolCtx("u2", "admin"));
  assert.equal(l.open, true);
  assert.equal(l.curl, undefined, "no curl");
  assert.match(l.note, /private channel/);
  const life = Date.parse(l.expiresAt) - before;
  assert.ok(life > 23.9 * 3600_000 && life < 24.1 * 3600_000, "24 hours");
  assert.ok(!JSON.stringify(w.q("SELECT * FROM mcp_secret_link")).includes(l.url.slice(-43)), "only a hash stored");
  const waiting = await w.tool((c) => companyInfoTools(c).listSecrets, w.toolCtx(), {});
  assert.deepEqual(waiting.openLinks, [{ name: "PARTNER_KEY", level: "company", expiresAt: l.expiresAt }]);

  // Previews and opening it spend nothing
  assert.equal((await w.call(l.url, { method: "HEAD" })).status, 200);
  const page = await w.call(l.url);
  assert.equal(page.status, 200);
  assert.match(page.text, /PARTNER_KEY/);
  assert.match(page.text, /goes to <strong>Acme<\/strong>: its team and apps can then use it\. That is a customer of OpenPolsia, not OpenPolsia itself, and we don't check its name\. Continue only if you know who sent you this link/);
  assert.match(page.text, /From whoever made this link/);
  assert.match(page.text, /dash\.partner\.example/);
  assert.match(page.text, /for 23 more hours|for 24 more hours/);
  assert.equal((page.text.match(/<input/g) || []).length, 1, "one field");
  assert.doesNotMatch(page.text, /@example\.com|<b>below|<script|current value|Sign in/i, "nobody's address, no markup of theirs, nothing about a value there is");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'.*form-action 'self'; frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("x-robots-tag")!, /noindex/);
  assert.equal(page.headers.get("set-cookie"), null);

  // A value refused for its form doesn't spend it
  const v = value();
  for (const bad of ["", "abc", v + "\nsecond line"]) assert.equal((await w.save(l.url, bad)).status, 400);
  assert.equal(rowOf("PARTNER_KEY").used_at, null);

  const saved = await w.save(l.url, v);
  assert.equal(saved.status, 200);
  assert.match(saved.text, /PARTNER_KEY is saved/);
  assert.equal(await w.stored("PARTNER_KEY"), v);
  same(await w.call(l.url), "GET after it was used");
  same(await w.save(l.url, value()), "POST after it was used");
  assert.equal(await w.stored("PARTNER_KEY"), v, "the first value stays");

  // The owner, and the admin who made it
  assert.deepEqual(mails.map((m) => m.to).sort(), ["admin@example.com", "owner@example.com"]);
  for (const m of mails) {
    assert.match(m.subject, /PARTNER_KEY was set for Acme/);
    assert.match(m.text, /secret PARTNER_KEY of Acme was set through an open link on \d{4}-\d\d-\d\d at \d\d:\d\d UTC/);
    assert.match(m.text, /Delete the secret PARTNER_KEY of Acme/);
  }
  // The activity: nobody signed in
  const [a] = (await readActivity(w.DB, "c1", { actions: ["secretLink"] }))!;
  assert.equal(a.who, "someone with an open link");
  assert.equal(a.signedIn, "link, no sign-in");
  assert.match(a.detail!, /PARTNER_KEY/);
  assert.match(String(w.co("c1").sql.exec("SELECT content FROM chat_message").toArray()[0].content), /PARTNER_KEY.*open link, without signing in/);
  // listSecrets, and the dashboard's card
  const l2 = await w.tool((c) => companyInfoTools(c).listSecrets, w.toolCtx(), {});
  assert.equal(l2.openLinks, undefined);
  const s = l2.secrets.find((x: any) => x.name === "PARTNER_KEY");
  assert.equal(s.setBy, "open link, nobody signed in");
  assert.ok(Date.parse(s.setAt) >= before, "the new date");
});

await test("no hints: unknown, malformed, used, expired, cancelled, revoked, its maker out or a member now, the name taken: the same bytes and status, GET, HEAD and POST; curl's answer the unknown link's too", async () => {
  const states: [string, (l: { url: string }, name: string) => unknown, () => unknown][] = [
    ["used", (_l, n) => w.run(`UPDATE mcp_secret_link SET used_at = 1 WHERE name = ?`, n), () => {}],
    ["expired", (_l, n) => w.run(`UPDATE mcp_secret_link SET expires_at = ? WHERE name = ?`, Date.now() - 1, n), () => {}],
    ["cancelled", (_l, n) => cancelOpenLinks(w.DB, "c1", n, "company"), () => {}],
    ["connection revoked", () => w.run(`UPDATE mcp_grant SET revoked_at = ? WHERE id = 'g_u2'`, new Date().toISOString()), () => w.run(`UPDATE mcp_grant SET revoked_at = NULL WHERE id = 'g_u2'`)],
    ["maker left", () => w.run(`DELETE FROM company_member WHERE user_id = 'u2'`), () => w.run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', 'x')`)],
    ["maker a member now", () => w.run(`UPDATE company_member SET role = 'member' WHERE user_id = 'u2'`), () => w.run(`UPDATE company_member SET role = 'admin' WHERE user_id = 'u2'`)],
    ["the name exists by now", (_l, n) => saveSecret(w.co("c1").sql, SECRET, "c1", { name: n, value: value() }), () => {}]
  ];
  const putDead = await w.call(`${SITE}/mcp/secret/opsl_${"x".repeat(43)}`, { method: "PUT", body: value() });
  for (const [i, [what, kill, undo]] of states.entries()) {
    const name = `DEAD_${i}`;
    const l = await w.link({ name, open: true }, w.toolCtx("u2", "admin"));
    assert.equal((await w.call(l.url)).status, 200, `${what}: works first`);
    // curl never: as an unknown link, also while it works
    const put = await w.call(l.url, { method: "PUT", body: value() });
    assert.deepEqual([put.status, put.text], [putDead.status, putDead.text]);
    const raw = await w.call(l.url, { method: "POST", headers: { "content-type": "text/plain" }, body: value() });
    assert.deepEqual([raw.status, raw.text], [putDead.status, putDead.text]);
    await kill(l, name);
    same(await w.call(l.url), `${what}, GET`);
    same(await w.save(l.url, value()), `${what}, POST`);
    same(await w.save(l.url, ""), `${what}, POST without a value`);
    assert.equal((await w.call(l.url, { method: "HEAD" })).status, dead.status, what);
    await undo();
  }
  same(await w.call(`${SITE}/mcp/secret/opsl_short`), "malformed");
  same(await w.save(`${SITE}/mcp/secret/opsl_${"y".repeat(43)}`, value()), "unknown, POST");
  same(await w.call(`${SITE}/mcp/secret/opsl_${"y".repeat(43)}`, { headers: { cookie: await w.cookie("u1") } }), "unknown, signed in as the owner");
});

await test("new names only: refused when made (exists, reaches an app from another level, no such app); a name that appears before the save, or inside it, isn't replaced", async () => {
  const make = (args: Record<string, unknown>) => w.tool(uploadSecretLinkTool, w.toolCtx(), { open: true, ...args });
  assert.match((await make({ name: "PARTNER_KEY" })).error, /exists already: an open link adds new names only/);
  assert.match((await make({ name: "SHOP_KEY", level: "app", app: "nope" })).error, /no app nope/);
  assert.match((await make({ name: "PARTNER_KEY", level: "app", app: "nope" })).error, /open link/);
  // The name of a value that is there reaches the app: an app-level one would take its place
  const c = w.co("c1");
  c.write("apps/shop/openpolsia.json", JSON.stringify({ secrets: ["PARTNER_KEY"] }));
  c.write("apps/shop/index.js", "export default { fetch: () => new Response('x') };");
  await c.apps.deploy({ name: "shop" }, "acme");
  assert.match((await make({ name: "PARTNER_KEY", level: "app", app: "shop" })).error, /reaches an app \(shop\) already.*An open link adds new secrets only/);
  // Inside the save: after the page's check, before the INSERT
  const l = await w.link({ name: "RACE_KEY", open: true });
  const [theirs, ours] = [value(), value()];
  w.hooks.inSave = () => saveSecret(c.sql, SECRET, "c1", { name: "RACE_KEY", value: ours });
  const n = mails.length;
  same(await w.save(l.url, theirs), "the name appeared inside the save");
  w.hooks.inSave = undefined;
  assert.equal(await w.stored("RACE_KEY"), ours);
  assert.equal(mails.length, n, "no email: nothing was set");
  assert.equal(listSecrets(c.sql).find((s) => s.name === "RACE_KEY")!.openLink, undefined);
  // Deleted again: the link still works, nothing was spent
  await w.tool(deleteSecretTool, w.toolCtx(), { name: "RACE_KEY" });
  assert.equal((await w.save(l.url, theirs)).status, 200);
  // An app's secret by open link
  const app = await w.link({ name: "SHOP_ONLY", level: "app", app: "shop", open: true });
  assert.match((await w.call(app.url)).text, /A secret for app shop of <strong>Acme/);
  assert.equal((await w.save(app.url, value())).status, 200);
  assert.equal(listSecrets(c.sql).find((s) => s.name === "SHOP_ONLY")!.openLink, true);
});

await test("two saves at once: one wins, the other gets the dead page; one email", async () => {
  for (let i = 0; i < 5; i++) {
    const l = await w.link({ name: `TWO_${i}`, open: true });
    const vs = [value(), value(), value()];
    const n = mails.length;
    const rs = await Promise.all(vs.map((v) => w.save(l.url, v)));
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 404, 404]);
    rs.filter((r) => r.status !== 200).forEach((r) => same(r, "the other"));
    assert.equal(await w.stored(`TWO_${i}`), vs[rs.findIndex((r) => r.status === 200)]);
    assert.equal(mails.length, n + 1);
  }
});

await test("cancel: the owner or an admin, by name; never both cancelled and saved; a save under way stands and the link can't come back", async () => {
  const cancel = (name: string, c = w.toolCtx("u2", "admin"), more = {}) => w.tool(cancelSecretLinkTool, c, { name, ...more });
  assert.equal(toolRole("cancelSecretLink", { name: "X" }), "admin");
  const l = await w.link({ name: "CANCEL_ME", open: true, instructions: "Paste it" });
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM mcp_secret_link_instructions WHERE token_hash = ?`, await secretLinkHash(l.url.slice(l.url.indexOf("opsl_"))))[0].n, 1);
  assert.match((await cancel("CANCEL_ME", w.toolCtx("u4", "owner", "c4"))).error, /No open link waits/, "another company's");
  assert.deepEqual(await cancel("cancel_me"), { cancelled: true, name: "CANCEL_ME" });
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM mcp_secret_link_instructions WHERE token_hash = ?`, await secretLinkHash(l.url.slice(l.url.indexOf("opsl_"))))[0].n, 0);
  same(await w.save(l.url, value()), "cancelled");
  assert.match((await cancel("CANCEL_ME")).error, /No open link waits/);
  assert.match((await cancel("TWO_0")).error, /was used already/);
  // At once, many times
  let wins = { saved: 0, cancelled: 0 };
  for (let i = 0; i < 12; i++) {
    const name = `CS_${i}`;
    const x = await w.link({ name, open: true });
    const act = [() => w.save(x.url, value()), async () => (await new Promise((r) => setTimeout(r, i % 4)), cancel(name))];
    const [s, c] = await Promise.all(act.map((f) => f()));
    const [didSave, didCancel] = [s.status === 200, c.cancelled === true];
    assert.notEqual(didSave, didCancel, `${name}: one of the two`);
    assert.equal((await w.stored(name)) !== undefined, didSave);
    wins = { saved: wins.saved + +didSave, cancelled: wins.cancelled + +didCancel };
    if (didSave) await w.tool(deleteSecretTool, w.toolCtx(), { name });
  }
  // Exactly while the save has the link, and the save is then refused: it isn't given back
  const y = await w.link({ name: "MID_SAVE", open: true });
  const c = w.co("c1");
  let said: any;
  w.hooks.inSave = async () => {
    said = await cancel("MID_SAVE");
    await saveSecret(c.sql, SECRET, "c1", { name: "MID_SAVE", value: value() });
  };
  same(await w.save(y.url, value()), "refused");
  w.hooks.inSave = undefined;
  assert.match(said.error, /used already/);
  await w.tool(deleteSecretTool, w.toolCtx(), { name: "MID_SAVE" });
  same(await w.save(y.url, value()), "not given back once cancelled");
  // The dashboard: signed in as an admin or the owner, same origin
  const z = await w.link({ name: "CARD_KEY", open: true });
  const post = async (user: string | null, company = "c1", headers: Record<string, string> = { "sec-fetch-site": "same-origin", origin: SITE }) =>
    w.call(`${SITE}/api/company/${company}/secrets/cancelLink`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...(user ? { cookie: await w.cookie(user) } : {}) }, body: JSON.stringify({ name: "CARD_KEY", level: "company" }) });
  assert.equal((await post(null)).status, 401);
  for (const u of ["u3", "u4", "u5", "u6"]) assert.equal((await post(u)).status, 404, u);
  assert.equal((await w.call(z.url)).status, 200, "still waits");
  assert.equal((await post("u2")).status, 200);
  same(await w.call(z.url), "cancelled on the dashboard");
  assert.ok((await readActivity(w.DB, "c1", {}))!.some((a) => a.who === "admin@example.com" && /secrets\/cancelLink/.test(a.detail!)));
});

await test("who makes one: the owner or an admin; not a member, an agent trial, for an account secret or several names; hours 1 to 24, open links only; at most a few wait", async () => {
  const make = (args: Record<string, unknown>, c = w.toolCtx()) => w.tool(uploadSecretLinkTool, c, args);
  assert.match((await make({ name: "A_KEY", open: true }, w.toolCtx("u3", "member"))).error, /owner or an admin/);
  assert.equal(toolRole("uploadSecretLink", { name: "A_KEY", open: true }), "admin");
  assert.equal(toolRole("uploadSecretLink", { name: "A_KEY", open: "yes" }), "admin");
  assert.equal(toolRole("uploadSecretLink", { name: "A_KEY" }), "member");
  assert.equal(toolRole("uploadSecretLink", { name: "A_KEY", open: true, level: "account" }), "owner");
  assert.match((await make({ name: "A_KEY", open: true }, w.toolCtx("u1", "owner", "c1", { trial: true }))).error, /owner or an admin/);
  assert.ok(!(TRIAL_TOOLS as any).has?.("uploadSecretLink") && trialArgsProblem("uploadSecretLink", { name: "A_KEY", open: true }) !== undefined);
  assert.match((await make({ name: "A_KEY", open: true, level: "account" })).error, /can't set an account secret/);
  assert.match((await make({ names: ["A_KEY", "B_KEY"], open: true })).error, /one secret/);
  assert.match((await make({ name: "A_KEY", hours: 5 })).error, /only for an open link/);
  const schema = (uploadSecretLinkTool(w.toolCtx()) as any).inputSchema;
  for (const hours of [0, 25, 1.5, -1]) assert.equal(schema.safeParse({ name: "A", open: true, hours }).success, false, String(hours));
  const two = await w.link({ name: "HOURS_KEY", open: true, hours: 2 });
  assert.ok(Math.abs(Date.parse(two.expiresAt) - Date.now() - 2 * 3600_000) < 60_000);
  // A normal link: 15 minutes as before
  const normal = await w.link({ name: "NORMAL_KEY" });
  assert.ok(Math.abs(Date.parse(normal.expiresAt) - Date.now() - 15 * 60_000) < 60_000);
  // The cap: also when they are made at once; another company has its own
  w.run(`DELETE FROM mcp_secret_link WHERE open = 1`);
  const many = await Promise.all(Array.from({ length: OPEN_LINKS_MAX + 3 }, (_, i) => make({ name: `CAP_${i}`, open: true })));
  assert.equal(many.filter((r) => r.url).length, OPEN_LINKS_MAX);
  assert.match(many.find((r) => r.error)!.error, /wait already.*cancel one first/);
  assert.equal((await openLinksWaiting(w.DB, "c1")).length, OPEN_LINKS_MAX);
  assert.ok((await make({ name: "CAP_R", open: true }, w.toolCtx("u4", "owner", "c4"))).url);
  w.run(`DELETE FROM mcp_secret_link WHERE open = 1`);
  // Never a chat's yes for it (confirm-in-chat.ts)
  const o = await w.link({ name: "CHAT_KEY", open: true });
  assert.equal(await secretLinkView(w.env, await secretLinkHash(o.url.slice(o.url.indexOf("opsl_")))), null);
  w.run(`DELETE FROM mcp_secret_link WHERE open = 1`);
});

await test("the page: a stranger's company name and steps are text; time left; what fails for now spends nothing; an email that fails doesn't undo the save", async () => {
  const html = openSecretFormHTML({ name: "K", site: "Firmkit", companyName: `<img src=x>\u202Eevil\u200B "Co"`, minutesLeft: 45, instructions: "[Real](https://phish.example/x) <script>alert(1)</script> javascript:alert(1)" });
  assert.doesNotMatch(html, /<img|<script|\u202E|\u200B/);
  assert.match(html, /&lt;img src=x&gt;evil/);
  assert.match(html, /phish\.example/);
  assert.match(html, /for 45 more minutes/);
  // A name nobody can see isn't shown as nothing
  for (const unseen of ["\u3164", "\u200B\u115F", " "]) assert.match(openSecretFormHTML({ name: "K", site: "Firmkit", companyName: unseen, minutesLeft: 5 }), /goes to <strong>a company<\/strong>/);
  const l = await w.link({ name: "LATER_KEY", open: true });
  // Our name as on the site it opens on
  assert.match((await w.call(l.url)).text, /a customer of OpenPolsia, not OpenPolsia itself/);
  assert.match((await w.call(l.url.replace("openpolsia.com", "firmkit.ai"))).text, /a customer of Firmkit, not Firmkit itself/);
  w.hooks.free = () => null;
  assert.equal((await w.call(l.url)).status, 503);
  assert.equal((await w.save(l.url, value())).status, 503);
  w.hooks.free = undefined;
  assert.equal(rowOf("LATER_KEY").used_at, null);
  // A save that throws may have saved: spent, the visitor told
  const t = await w.link({ name: "THROWS_KEY", open: true });
  w.hooks.inSave = () => Promise.reject(new Error("object reset with " + VALUES[0]));
  assert.equal((await w.save(t.url, value())).status, 500);
  w.hooks.inSave = undefined;
  same(await w.save(t.url, value()), "after a save that threw");
  mailDown = true;
  const n = out.length;
  const v = value();
  assert.equal((await w.save(l.url, v)).status, 200);
  mailDown = false;
  assert.equal(await w.stored("LATER_KEY"), v);
  assert.ok(out.slice(n).some((x) => /email not sent/.test(x)), "logged");
});

await test("the owner always hears of it: a visitor who hangs up right after sending doesn't stop the save or its email; a save whose answer got lost is told as one that may have happened", async () => {
  // The runtime ends a request whose visitor is gone, but for what waitUntil has:
  // so by the time the link is taken, waitUntil must have the whole save
  const l = await w.link({ name: "HANGUP_KEY", open: true });
  const v = value();
  let kept: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void kept.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
  let release = () => {};
  const inSave = new Promise<number>((told) => (w.hooks.inSave = () => (told(kept.length), new Promise<void>((r) => (release = r)))));
  const n = mails.length;
  void worker.fetch(new Request(l.url, { method: "POST", headers: FORM, body: new URLSearchParams({ value: v }).toString() }), w.env, ctx);
  const had = await inSave;
  w.hooks.inSave = undefined;
  assert.ok(had > 0, "waitUntil has the save before it runs");
  const only = kept.slice(0, had);
  kept = [];
  release();
  await Promise.all(only);
  assert.equal(await w.stored("HANGUP_KEY"), v);
  await Promise.all(kept);
  assert.equal(mails.length, n + 1);

  // Saved, but the answer never came back
  const t = await w.link({ name: "LOST_KEY", open: true });
  w.hooks.saved = () => Promise.reject(new Error("object reset"));
  const m = mails.length;
  const lost = value();
  assert.equal((await w.save(t.url, lost)).status, 500);
  w.hooks.saved = undefined;
  assert.equal(await w.stored("LOST_KEY"), lost);
  assert.equal(mails.length, m + 1);
  assert.match(mails[m].subject, /LOST_KEY may have been set for Acme/);
  assert.match(mails[m].text, /we don't know whether it was saved/);
  assert.ok((await readActivity(w.DB, "c1", { actions: ["secretLink"] }))!.some((a) => a.who === "someone with an open link" && /LOST_KEY/.test(a.detail!) && !a.ok), "in the activity");
});

await test("per address: opens and saves on the page are limited before anything is looked up, with the same answer for any link; curl isn't", async () => {
  const keys: string[] = [];
  w.env.MINUTE_RATE_30 = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
  const l = await w.link({ name: "RATE_KEY" });
  const o = await w.link({ name: "RATE_OPEN", open: true });
  const from = { "cf-connecting-ip": "203.0.113.7" };
  const rs = [await w.call(o.url, { headers: from }), await w.save(o.url, value(), from), await w.call(`${SITE}/mcp/secret/opsl_nope`, { headers: from })];
  for (const r of rs) assert.deepEqual([r.status, r.text], [429, rs[0].text]);
  assert.ok(keys.length === 3 && new Set(keys).size === 1 && !keys[0].includes("203.0.113.7"), "one key per address, hashed");
  assert.equal((await w.call(l.url, { method: "PUT", body: value() })).status, 200);
  delete w.env.MINUTE_RATE_30;
  assert.equal(rowOf("RATE_OPEN").used_at, null);
});

await test("replaced later, or moved: 'set by link' goes with a new value and stays with a move; the dashboard's card shows both, escaped, with Cancel", async () => {
  const c = w.co("c1");
  const account = await accountSecretsFor(w.DB, c.sql, "c1");
  assert.equal(listSecrets(c.sql, account).find((s) => s.name === "PARTNER_KEY")!.openLink, true);
  const moved = await moveSecret({ sql: c.sql, db: w.DB, authSecret: SECRET, companyId: "c1", ownerId: "u1", name: "PARTNER_KEY", from: "company", to: "app:shop" });
  assert.ok(!("error" in moved));
  assert.equal(listSecrets(c.sql).find((s) => s.name === "PARTNER_KEY")!.openLink, true);
  await saveSecret(c.sql, SECRET, "c1", { name: "PARTNER_KEY", value: value() }, "app:shop");
  assert.equal(listSecrets(c.sql).find((s) => s.name === "PARTNER_KEY")!.openLink, undefined);
  const company = { id: "c1", name: "Acme", slug: "acme", role: "admin" as const, appsHost: "acme.openpolsia.app", address: "acme@openpolsia.app", domains: [], parked: [], repos: [], apps: [], people: [] };
  const secrets = { secrets: [{ name: "KEY", level: "company", apps: ["shop"], byLink: "2026-12-28T10:00:00.000Z" }, { name: "TYPED", level: "company", apps: [] }], openLinks: [{ name: "WAITS", level: `app:"><b>x`, expiresAt: "2026-12-29T09:30:00.000Z" }], owner: false, accountOn: false, shared: false };
  const html = companyPageHTML({ email: "admin@example.com", company, secrets });
  assert.match(html, /<span class="name">KEY<\/span><span class="end">By open link 2026-12-28 · shop<span class="pill off">Company/);
  assert.match(html, /<span class="name">TYPED<\/span><span class="end"><span class="pill off">Company/);
  assert.match(html, /<span class="name">WAITS<\/span><span class="end">Open link until 12-29 09:30 UTC<span class="pill off">App &quot;&gt;&lt;b&gt;x<\/span><button type="button" data-name="WAITS" data-level="app:&quot;&gt;&lt;b&gt;x" onclick="cancelSecretLink\(this\)">Cancel<\/button>/);
  assert.match(html, /secretsPost\('cancelLink'/);
});

// ---------- Links with a sign-in ----------

await test("a signed-in link: who made it, the owner or an admin of its company; not a member's colleague, a stranger, or another company's admin; the activity names who saved it", async () => {
  const by = async (user: string) => ({ cookie: await w.cookie(user) });
  // The owner's: the admin saves it
  const l = await w.link({ name: "TEAM_KEY", instructions: "Paste it" });
  for (const u of ["u3", "u4", "u5", "u6"]) {
    const p = await w.call(l.url, { headers: await by(u) });
    assert.equal(p.status, 403, u);
    assert.match(p.text, /Sign in as the owner or an admin of Acme to add this secret/);
    assert.equal((await w.save(l.url, value(), await by(u))).status, 403, u);
  }
  assert.equal((await w.call(l.url)).status, 401);
  assert.equal(rowOf("TEAM_KEY").used_at, null);
  const page = await w.call(l.url, { headers: await by("u2") });
  assert.equal(page.status, 200);
  assert.match(page.text, /From the AI of owner@example\.com/);
  assert.match(page.text, /A secret for Acme \(admin@example\.com\)/);
  const v = value();
  const n = mails.length;
  assert.equal((await w.save(l.url, v, await by("u2"))).status, 200);
  assert.equal(await w.stored("TEAM_KEY"), v);
  assert.equal(mails.length, n, "no email for a signed-in save");
  const [a] = (await readActivity(w.DB, "c1", { actions: ["secretLink"] }))!;
  assert.deepEqual([a.who, a.signedIn], ["admin@example.com", "website"]);
  // A member's link: themselves, and the owner; new names only whoever saves
  const m = await w.link({ name: "MEMBER_KEY" }, w.toolCtx("u3", "member"));
  assert.match((await w.call(m.url)).text, /owner or an admin of Acme, or with the account whose AI made this link/);
  assert.equal((await w.call(m.url, { headers: await by("u3") })).status, 200);
  await saveSecret(w.co("c1").sql, SECRET, "c1", { name: "MEMBER_KEY", value: value() });
  const now = await w.stored("MEMBER_KEY");
  assert.equal((await w.save(m.url, value(), await by("u1"))).status, 400);
  assert.equal(await w.stored("MEMBER_KEY"), now);
  // The role again at the save: taken away while the value was on its way
  const r = await w.link({ name: "ROLE_KEY" });
  const cookie = await by("u2");
  const body = new ReadableStream({
    start(c) {
      setTimeout(() => {
        w.run(`UPDATE company_member SET role = 'member' WHERE user_id = 'u2'`);
        c.enqueue(new TextEncoder().encode("value=" + value()));
        c.close();
      }, 50);
    }
  });
  const res = await w.call(r.url, { method: "POST", headers: { ...FORM, ...cookie }, body, duplex: "half" } as any);
  assert.equal(res.status, 403);
  assert.equal(await w.stored("ROLE_KEY"), undefined);
  assert.equal(rowOf("ROLE_KEY").used_at, null, "given back");
  w.run(`UPDATE company_member SET role = 'admin' WHERE user_id = 'u2'`);
  // The owner's account secret: only the owner
  const acc = await w.link({ name: "ACC_KEY", level: "account" });
  const no = await w.call(acc.url, { headers: cookie });
  assert.equal(no.status, 403);
  assert.match(no.text, /Sign in as the owner of Acme to add/);
  assert.equal((await w.save(acc.url, value(), await by("u1"))).status, 200);
});

// ---------- The domain ----------

await test("links are made on the brand's site now; a browser on firmkit.cc goes on there with its path; curl and the form still work on firmkit.cc; nothing is spent on the way", async () => {
  assert.equal(currentSiteOrigin("https://firmkit.cc"), "https://firmkit.ai");
  for (const same of ["https://firmkit.ai", "https://openpolsia.com", "http://localhost:8787"]) assert.equal(currentSiteOrigin(same), same);
  const l = await w.link({ name: "CC_KEY" }, w.toolCtx("u1", "owner", "c1", { origin: "https://firmkit.cc" }));
  assert.ok(l.url.startsWith("https://firmkit.ai/mcp/secret/opsl_") && l.curl!.includes("https://firmkit.ai/"));
  const old = l.url.replace("firmkit.ai", "firmkit.cc");
  const accept = { accept: "text/html,application/xhtml+xml" };
  for (const method of ["GET", "HEAD"]) {
    const r = await w.call(old, { method, headers: accept });
    assert.deepEqual([r.status, r.headers.get("location")], [301, l.url]);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  const there = await w.call(l.url, { headers: accept });
  assert.equal(there.status, 401, "no loop: firmkit.ai answers itself");
  assert.equal((await w.call(old + "?signin=1", { headers: accept })).headers.get("location"), l.url + "?signin=1");
  const token = l.url.slice(l.url.indexOf("opsl_"));
  assert.equal((await w.call(`https://firmkit.cc/sign-in?next=${encodeURIComponent("/mcp/secret/" + token)}`, { headers: accept })).headers.get("location"), `https://firmkit.ai/sign-in?next=${encodeURIComponent("/mcp/secret/" + token)}`);
  assert.equal(rowOf("CC_KEY").used_at, null);
  assert.equal((await w.call(old, { method: "PUT", headers: { accept: "*/*" }, body: value() })).status, 200, "an old link's curl");
  // The move kit takes links on the new site
  assert.match(readFileSync(join(ROOT, "packages/firmkit-move/index.js"), "utf8"), /FIRMKIT_ORIGINS = Object\.freeze\(\["https:\/\/firmkit\.ai"/);
});

// ---------- Before the migration, and after a day ----------

await test("before migration 0216: open answers that it isn't available yet; normal links, listSecrets and cancelling as before", async () => {
  const b = world(false);
  assert.match((await b.tool(uploadSecretLinkTool, b.toolCtx(), { name: "OLD_KEY", open: true })).error, /aren't available yet/);
  assert.equal(b.q("SELECT COUNT(*) AS n FROM mcp_secret_link")[0].n, 0);
  const l = await b.link({ name: "OLD_KEY" });
  const v = value();
  assert.equal((await b.save(l.url, v, { cookie: await b.cookie("u2") })).status, 200);
  assert.equal(await b.stored("OLD_KEY"), v);
  assert.equal((await b.call(l.url)).status, 410);
  assert.equal((await b.tool((c) => companyInfoTools(c).listSecrets, b.toolCtx(), {})).openLinks, undefined);
  assert.match((await b.tool(cancelSecretLinkTool, b.toolCtx(), { name: "OLD_KEY" })).error, /No open link waits/);
});

await test("a day after it ran out the row and its steps go, by the daily cleanup there is", async () => {
  w.run(`UPDATE mcp_secret_link SET expires_at = 1`);
  await pruneRetention(w.DB, Date.now(), ["mcp_secret_link", "mcp_secret_link_instructions"]);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM mcp_secret_link`)[0].n, 0);
});

// ---------- Nothing came out ----------

await test("no value in any log line, email, page, answer, D1 row or company row but the sealed ones; no link's token in a log line, an email or a stored row", async () => {
  assert.ok(VALUES.length > 30 && tokens.length > 20 && mails.length > 5);
  const dump = (db: DatabaseSync) => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as any[]).map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all(), (_k, v) => (typeof v === "bigint" ? String(v) : v))).join("\n");
  const rows = dump(w.main) + w.co("c1").sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t: any) => JSON.stringify(w.co("c1").sql.exec(`SELECT * FROM "${t.name}"`).toArray())).join("\n");
  const all = out.join("\n") + JSON.stringify(mails) + rows;
  for (const v of VALUES) assert.ok(!all.includes(v) && !all.includes(encodeURIComponent(v)), "a value came out");
  // (a page's own form posts to its own address, so its HTML has no token either)
  for (const t of tokens) assert.ok(!all.includes(t), "a token came out");
  assert.match(readFileSync(join(ROOT, "src/entry.ts"), "utf8"), /replace\(\/\^\(\\\/\(\?:mcp\\\/\[\^\/\]\*\|invite\|transfer\)\\\/\)\.\*\/, "\$1…"\)/, "the one log line with a path cuts it after /mcp/<kind>/");
});

real.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
