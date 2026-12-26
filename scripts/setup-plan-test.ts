// The setup plan (setup-plan.ts): the menu, what marks each item done (our
// data, never the AI), the default per business type, the plan's line, the
// facts read from D1 (Node's SQLite with the real migrations) and from a
// company's own object (funnelFacts), and /admin/setup.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APP_ITEMS, defaultPlan, firstOpen, isSetupItem, itemState, noFacts, planLine, planRows, readSetupFacts, setupReport, SETUP_ITEM_IDS, SETUP_MAX, SETUP_MENU, type SetupFacts, type SetupItemId } from "../src/platform/setup-plan";
import { BUSINESS_TYPES } from "../src/platform/business-fit";
import { keptMilestones } from "../src/platform/founder-step";
import { companyFunnelFacts } from "../src/platform/source-funnel";
import { adminSetupHTML } from "../src/platform/pages/admin-setup";
import { SKILL_NAMES } from "../src/mcp/mcp-stage";

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const main = new DatabaseSync(":memory:");
const conv = (a: unknown) => (a === undefined ? null : a);
const stmt = (q: string, args: any[] = []): any => ({
  bind: (...a: unknown[]) => stmt(q, a.map(conv)),
  first: async () => ((r) => (r ? { ...r } : null))((main.prepare(q).all(...args) as any[])[0]),
  all: async () => ({ results: (main.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
  run: async () => ({ success: true, results: [], meta: { changes: Number(main.prepare(q).run(...args).changes) } })
});
const DB = { prepare: (q: string) => stmt(q), batch: async (s: any[]) => Promise.all(s.map((x) => x.all())) } as unknown as D1Database;
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));

/** A row with what it needs: NOT NULL columns not given get "" or 0 */
function put(table: string, row: Record<string, unknown>) {
  const cols = main.prepare(`PRAGMA table_info("${table}")`).all() as any[];
  const all: Record<string, unknown> = {};
  for (const c of cols)
    if (c.name in row) all[c.name] = row[c.name];
    else if (c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type))) all[c.name] = /INT|REAL/i.test(c.type) ? 0 : "";
  for (const k of Object.keys(row)) assert.ok(k in all, `${table}.${k}`);
  main.prepare(`INSERT INTO "${table}" (${Object.keys(all).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`).run(...(Object.values(all) as any[]));
}
const NOW = Date.parse("2026-12-26T12:00:00Z");
const at = (days: number) => new Date(NOW - days * 86400_000).toISOString();
const f = (o: Partial<SetupFacts> = {}): SetupFacts => ({ ...noFacts(), ...o });

await test("the menu: 22 items, each with its words, what marks it done and a skill that exists (voice: a setting, no skill)", () => {
  assert.equal(SETUP_ITEM_IDS.length, 22);
  for (const id of SETUP_ITEM_IDS) {
    const m = SETUP_MENU[id];
    assert.ok(/^[a-z-]+$/.test(id) && m.label.length >= 3 && m.label.length <= 32 && m.done.length > 5, id);
    assert.ok(m.skill === null ? id === "voice" : (SKILL_NAMES as readonly string[]).includes(m.skill), `${id}: ${m.skill}`);
  }
  assert.ok(isSetupItem("booking") && !isSetupItem("toString") && !isSetupItem("Booking") && !isSetupItem(null));
  // The apps the skills make, by the name each skill gives them
  for (const [item, app] of Object.entries(APP_ITEMS)) {
    const skill = SETUP_MENU[item as SetupItemId].skill!;
    const text = readdirSync(join(ROOT, "skills", skill)).map((x) => readFileSync(join(ROOT, "skills", skill, x), "utf8")).join("\n");
    assert.ok(text.includes(`apps/${app}/`), `${skill} makes apps/${app}/`);
  }
});

await test("done, begun or open: from the milestones and what is there now, never from what the AI says", () => {
  const s = (item: SetupItemId, o: Partial<SetupFacts>) => itemState(item, f(o));
  assert.deepEqual(s("site", {}), { state: "open" });
  assert.deepEqual(s("site", { apps: ["site"] }), { state: "done" });
  assert.deepEqual(s("form", { m: { form: at(1) } }), { state: "done" });
  assert.deepEqual(s("domain", { domain: "waiting" }), { state: "started", note: "waiting for DNS" });
  assert.deepEqual(s("domain", { domain: "active" }), { state: "done" });
  assert.deepEqual(s("email", { email: "waiting" }).state, "started");
  assert.deepEqual(s("payments", { m: { payForm: at(2) } }), { state: "started", note: "Stripe's form begun" });
  assert.deepEqual(s("payments", { m: { payForm: at(2), payReady: at(1) } }), { state: "started", note: "nothing to buy yet" });
  assert.deepEqual(s("payments", { m: { payReady: at(1), offerTest: at(1) } }).state, "started", "a test offer is no live one");
  assert.deepEqual(s("payments", { m: { payReady: at(1), offer: at(1) } }), { state: "done" });
  assert.deepEqual(s("payments", { m: { offer: at(1) } }).state, "open", "something to buy, Stripe not ready: not begun by the founder here");
  assert.deepEqual(s("orders", { m: { order: at(1) } }).state, "done");
  assert.deepEqual(s("whatsapp", { whatsapp: "PENDING_VERIFICATION" }), { state: "started", note: "Meta reviews it" });
  assert.deepEqual(s("whatsapp", { whatsapp: "ONLINE" }).state, "done");
  assert.deepEqual(s("phone", { phone: true }).state, "done");
  assert.deepEqual(s("booking", { apps: ["site", "book"] }).state, "done");
  assert.deepEqual(s("booking", { apps: ["site", "booking"] }).state, "open", "only the skill's own name");
  assert.deepEqual(s("meetings", { apps: ["meet"] }).state, "done");
  assert.deepEqual(s("google-business", { gbp: true }).state, "done");
  assert.deepEqual(s("socials", { m: { social: at(1) } }), { state: "started", note: "no post out yet" });
  assert.deepEqual(s("socials", { m: { social: at(2), posted: at(1) } }).state, "done");
  assert.deepEqual(s("messages", { m: { dms: at(1) } }).state, "started");
  assert.deepEqual(s("messages", { m: { firstTen: at(1) } }).state, "done");
  assert.deepEqual(s("ads", { ads: "made" }).state, "started");
  assert.deepEqual(s("ads", { ads: "launched" }).state, "done");
  assert.deepEqual(s("newsletter", { object: { newsletter: "made" } }).state, "started");
  assert.deepEqual(s("newsletter", { object: { newsletter: "sent" } }).state, "done");
  assert.deepEqual(s("newsletter", { object: null }).state, "open", "the object not read: open, not done");
  assert.deepEqual(s("daily-ideas", { m: { ideasTried: at(1) } }).state, "started");
  assert.deepEqual(s("daily-ideas", { m: { ideasOn: at(1) } }).state, "done");
  assert.deepEqual(s("privacy", { object: { privacy: true } }).state, "done");
  assert.deepEqual(s("mobile-app", { object: { installable: true } }).state, "done");
  assert.deepEqual(s("voice", { m: { allowSaid: at(1) } }), { state: "started", note: "Confirm in the chat off" });
  assert.deepEqual(s("voice", { m: { allowSaid: at(1) }, confirmOn: true }).state, "started", "said is no proof");
  assert.deepEqual(s("voice", { m: { allowSeen: at(1) }, confirmOn: true }).state, "done");
  // Every item answers, and with nothing known each is open
  for (const id of SETUP_ITEM_IDS) assert.equal(itemState(id, noFacts()).state, "open", id);
});

await test("the default: site and form, then 3 to 5 of what the type needs; payments as orders where Stripe takes no businesses; every type fits", () => {
  const ids = (t: string | null, o = {}) => defaultPlan(t, o).map((p) => p.item);
  assert.deepEqual(ids("salon"), ["site", "form", "booking", "whatsapp", "google-business", "socials"]);
  assert.deepEqual(ids("bakery"), ["site", "form", "booking", "socials", "google-business"]);
  assert.deepEqual(ids("trades"), ["site", "form", "booking", "payments", "google-business", "ads", "phone"]);
  assert.deepEqual(ids("coach"), ["site", "form", "booking", "payments", "socials", "meetings"]);
  assert.deepEqual(ids("saas"), ["site", "form", "payments", "domain", "messages"], "topped up to three of its own");
  assert.deepEqual(ids(null), ["site", "form", "domain", "messages", "payments", "socials"]);
  assert.deepEqual(ids("other"), ids(null));
  assert.deepEqual(ids("not-a-type"), ids(null));
  assert.deepEqual(ids("trades", { noStripe: true }), ["site", "form", "booking", "orders", "google-business", "ads", "phone"]);
  for (const t of BUSINESS_TYPES) {
    const p = ids(t.id);
    assert.ok(p.length >= 5 && p.length <= 7 && p.length <= SETUP_MAX, `${t.id}: ${p}`);
    assert.deepEqual(p.slice(0, 2), ["site", "form"], t.id);
    assert.equal(new Set(p).size, p.length, `${t.id}: no item twice`);
  }
});

await test("the plan's rows and its line: done over a click, 'Not for us' and ideas turned off are later, the first open one; under 250 tokens for 8 items", () => {
  const items = [{ item: "site" as const }, { item: "whatsapp" as const, why: "customers ask by WhatsApp" }, { item: "booking" as const, why: "customers book a haircut by phone today" }, { item: "ads" as const, why: "x" }, { item: "daily-ideas" as const }];
  const rows = planRows(items, f({ apps: ["site"], whatsapp: "PENDING", ads: null, ideasStopped: true }), { ads: at(1), site: at(1) });
  assert.deepEqual(rows.map((r) => r.state), ["done", "started", "open", "later", "later"]);
  assert.equal(planLine(rows), "✓ site · … whatsapp: Meta reviews it · ○ booking: customers book a haircut by phone today · – ads: not for us · – daily-ideas: not for us");
  assert.equal(firstOpen(rows)?.item, "booking");
  assert.equal(firstOpen(rows.filter((r) => r.item !== "booking")), null);
  // A why with newlines and too long: one line, cut
  assert.equal(planLine(planRows([{ item: "phone", why: "a\nb\u2028" + "c".repeat(300) }], noFacts())).length, "○ phone: ".length + 120);
  // Eight items, each with the longest why: about 4 characters a token
  const eight = SETUP_ITEM_IDS.slice(0, 8).map((item) => ({ item, why: "w".repeat(60) }));
  assert.ok(planLine(planRows(eight, noFacts())).length / 4 < 250);
});

// ---------- From the data ----------

put("user", { id: "u1", name: "U", email: "u1@example.com", createdAt: at(10), updatedAt: at(10), country: "NL" });
put("user", { id: "u2", name: "V", email: "u2@example.com", createdAt: at(10), updatedAt: at(10), country: "NG" });
put("company", { id: "c1", user_id: "u1", name: "Canal Cuts", method: "describe", slug: "canal-cuts", created_at: at(9), last_used_at: at(1) });
put("company", { id: "c2", user_id: "u1", name: "Second", method: "describe", slug: "second", created_at: at(5), last_used_at: at(2) });
put("company", { id: "c3", user_id: "u2", name: "Lagos Bakes", method: "describe", slug: "lagos-bakes", created_at: at(5), last_used_at: at(3) });
put("company", { id: "c4", user_id: "u2", name: "Old", method: "describe", slug: "old", created_at: at(90), last_used_at: at(60) });
put("company_app", { company_id: "c1", name: "site", live: 1 });
put("company_app", { company_id: "c1", name: "book", live: 0 });
put("company_app", { company_id: "c2", name: "meet", live: 2 });
put("custom_domain", { hostname: "canalcuts.nl", company_id: "c1", token: "t", status: "active", active_at: at(3), created_at: at(4), updated_at: at(3) });
put("custom_domain", { hostname: "x.second.nl", company_id: "c2", token: "t", status: "pending", created_at: at(4), updated_at: at(3) });
put("custom_domain", { hostname: "user.example", company_id: "c3", token: "t", status: "active", active_at: at(3), created_at: at(4), updated_at: at(3), added_by: "app" });
put("mail_domain", { domain: "canalcuts.nl", company_id: "c1", status: "pending", created_at: at(3) });
put("phone_number", { sid: "PN1", company_id: "c1", number: "+31201234567", country: "NL", type: "local", monthly_micros: 1, paid_until: at(-20), created_at: at(3), updated_at: at(3) });
put("phone_number", { sid: "PN2", company_id: "c2", number: "+31201234568", country: "NL", type: "local", monthly_micros: 1, paid_until: at(-20), released_at: at(1), created_at: at(3), updated_at: at(3) });
put("whatsapp_sender", { company_id: "c1", number: "+31201234567", status: "pending_verification", created_at: at(2), updated_at: at(2) });
put("social_account", { company_id: "c3", network: "gbp", account_id: "a", account_key: "k", connected_at: at(2), updated_at: at(2) });
put("ad_campaign", { id: "ad1", company_id: "c2", user_id: "u1", network: "google", name: "n", status: "draft", created_at: at(2), updated_at: at(2) });
put("ad_campaign", { id: "ad2", company_id: "c3", user_id: "u2", network: "google", name: "n", status: "live", launched_at: at(1), created_at: at(2), updated_at: at(1) });
put("business_fit", { company_id: "c1", type_id: "salon", gaps: "", at: at(8) });
put("confirm_in_chat", { user_id: "u1", agreed: "yes", on_at: at(2) });
put("ideas_state", { user_id: "u2", stopped_at: at(1) });
put("founder_step", {
  user_id: "u1",
  milestones: JSON.stringify({ signedUp: at(10), allowSeen: at(2), ideasOn: at(1), form: at(4), social: at(3) }),
  companies: JSON.stringify({ c1: { step: "post", m: { form: at(4), live: at(5) } }, c2: { step: "live", m: {} } }),
  updated_at: at(0)
});

await test("keptMilestones: the founder's own in each company, a company's only in that one; a broken row is nothing", () => {
  const row = { milestones: JSON.stringify({ ideasOn: at(1), form: at(4), social: at(3) }), companies: JSON.stringify({ c1: { m: { form: at(4) } } }) };
  assert.deepEqual(keptMilestones(row, "c1"), { ideasOn: at(1), form: at(4) });
  assert.deepEqual(keptMilestones(row, "c2"), { ideasOn: at(1) }, "the founder's form and social were another company's");
  assert.deepEqual(keptMilestones({ milestones: "{", companies: null }, "c1"), {});
});

await test("readSetupFacts: each company's own rows only; an app's users' domain and a released number don't count; the owner's switches and country", async () => {
  const cos = [{ id: "c1", user_id: "u1" }, { id: "c2", user_id: "u1" }, { id: "c3", user_id: "u2" }, { id: "nope", user_id: "nobody" }];
  const all = await readSetupFacts({ DB }, cos);
  const c1 = all.get("c1")!;
  assert.deepEqual(c1.apps, ["site"], "book isn't live");
  assert.equal(c1.domain, "active");
  assert.equal(c1.email, "waiting");
  assert.equal(c1.phone, true);
  assert.equal(c1.whatsapp, "PENDING_VERIFICATION");
  assert.equal(c1.confirmOn, true);
  assert.equal(c1.noStripe, false);
  assert.deepEqual(c1.m, { signedUp: at(10), allowSeen: at(2), ideasOn: at(1), form: at(4), live: at(5) }, "the founder's own, and the form and page of this company");
  assert.equal(c1.object, null, "the object not asked");
  const c2 = all.get("c2")!;
  assert.deepEqual([c2.apps, c2.domain, c2.phone, c2.ads, c2.m.form], [["meet"], "waiting", false, "made", undefined]);
  const c3 = all.get("c3")!;
  assert.deepEqual([c3.domain, c3.gbp, c3.ads, c3.ideasStopped, c3.noStripe, c3.confirmOn], [null, true, "launched", true, true, false]);
  assert.deepEqual(all.get("nope"), noFacts());
  // Rows as the plan shows them
  const rows = planRows(defaultPlan("salon"), c1);
  assert.equal(planLine(rows), "✓ site · ✓ form · ○ booking · … whatsapp: Meta reviews it · ○ google-business · ○ socials");
  // A table that isn't there: nothing, no throw
  const bare = new DatabaseSync(":memory:");
  const BARE = { prepare: (q: string) => ({ bind: () => ({ all: async () => ({ results: bare.prepare(q).all() }) }) }) } as unknown as D1Database;
  assert.deepEqual((await readSetupFacts({ DB: BARE }, [{ id: "c1", user_id: "u1" }])).get("c1"), noFacts());
});

await test("readSetupFacts with the object: funnelFacts' privacy, installable and newsletter; an object that doesn't answer in time is null", async () => {
  const objects: Record<string, () => Promise<unknown>> = {
    c1: async () => ({ live: true, signup: false, privacy: true, newsletter: "made" }),
    c2: () => new Promise(() => {})
  };
  const COMPANY_DO = { idFromName: (id: string) => id, get: (id: string) => ({ funnelFacts: () => objects[id]() }) } as any;
  const all = await readSetupFacts({ DB, COMPANY_DO }, [{ id: "c1", user_id: "u1" }, { id: "c2", user_id: "u1" }], { object: true, waitMs: 50 });
  assert.deepEqual(all.get("c1")!.object, { privacy: true, installable: false, newsletter: "made" });
  assert.equal(all.get("c2")!.object, null);
});

await test("funnelFacts in the object: a privacy statement (a document or a live page), the live site's web manifest, a newsletter card; nothing of a preview", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...b: unknown[]) => ({ toArray: () => (db.prepare(q).all(...(b as any[])) as any[]).map((r) => ({ ...r })) }) };
  const facts = () => companyFunnelFacts(sql);
  const none = facts();
  assert.ok(!("privacy" in none) && !("installable" in none) && !("newsletter" in none), "no tables: none of them, as before");
  db.exec(`CREATE TABLE app (name TEXT PRIMARY KEY, folder TEXT, kind TEXT, created_at TEXT, preview_version TEXT, production_version TEXT);
    CREATE TABLE app_version (id TEXT PRIMARY KEY, app TEXT, env TEXT, kind TEXT, hash TEXT, files TEXT, created_at TEXT);
    CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT, content TEXT, created_at TEXT);
    CREATE TABLE card (id TEXT PRIMARY KEY, kind TEXT, title TEXT, status TEXT, payload TEXT, created_at TEXT, decided_at TEXT)`);
  db.exec(`INSERT INTO app VALUES ('site', 'apps/site/', 'static', '', 'v1', NULL); INSERT INTO app_version VALUES ('v1', 'site', 'preview', 'static', 'h', '{"index.html":1,"privacy.html":2,"manifest.webmanifest":3}', '')`);
  assert.ok(!facts().privacy && !facts().installable, "a preview only");
  db.exec(`UPDATE app SET production_version = 'v2'; INSERT INTO app_version VALUES ('v2', 'site', 'production', 'static', 'h', '{"index.html":1,"manifest.webmanifest":3}', '')`);
  assert.deepEqual([facts().privacy, facts().installable], [undefined, true]);
  db.exec(`INSERT INTO document VALUES ('d1', 'Privacy statement', 'x', '')`);
  assert.equal(facts().privacy, true);
  db.exec(`INSERT INTO card VALUES ('k1', 'newsletter', 't', 'pending', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "made");
  db.exec(`INSERT INTO card VALUES ('k2', 'newsletter', 't', 'rejected', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "made");
  db.exec(`INSERT INTO card VALUES ('k3', 'newsletter', 't', 'approved', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "sent");
});

await test("/admin/setup: companies used in the last 30 days with their type's default and its states, not ours; per item counts; escaped", async () => {
  put("eval_company", { id: "c2", tier: "x", created_at: at(5) });
  const r = await setupReport({ DB }, { leaveOut: ["U2@example.com"], now: NOW });
  assert.deepEqual(r.companies.map((c) => c.id), ["c1"], "c2 an eval, c3 ours, c4 not used in 30 days");
  assert.equal(r.companies[0].type, "salon");
  assert.equal(r.items.site.planned, 1);
  assert.equal(r.items.site.done, 1);
  assert.equal(r.items.whatsapp.started, 1);
  main.exec(`DELETE FROM eval_company`);
  const all = await setupReport({ DB }, { now: NOW });
  assert.deepEqual(all.companies.map((c) => [c.id, c.type]), [["c1", "salon"], ["c2", "other"], ["c3", "other"]]);
  assert.ok(all.companies[2].rows.some((r) => r.item === "orders") && !all.companies[2].rows.some((r) => r.item === "payments"), "Nigeria: orders without Stripe");
  main.exec(`UPDATE "company" SET name = '<b>x</b>' WHERE id = 'c1'`);
  const html = adminSetupHTML(await setupReport({ DB }, { now: NOW }));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;") && !html.includes("<b>x</b>"));
  assert.ok(html.includes("… whatsapp") && html.includes("Meta reviews it"));
  assert.match(adminSetupHTML(null), /Not available/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
