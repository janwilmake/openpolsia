// The setup plan (setup-plan.ts): the menu, what marks each item done (our
// data, never the AI), the default per business type, the plan's line, the
// facts read from D1 (Node's SQLite with the real migrations) and from a
// company's own object (funnelFacts), and /admin/setup.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accountOf, channelDone, channelLine, channelOf, CHANNEL_FACTS, CHANNELS, channelsShown, DEFAULT_CHANNELS, needOn, standing, type AccountRow, type ChannelAccount, type ChannelChoice, type ChannelId } from "../src/platform/social-channels";
import { APP_ITEMS, CHANNELS_TODO, planAiStep, type PlanItem, defaultPlan, firstOpen, hideItem, isSetupItem, itemState, noFacts, planChange, planLine, planNext, planOf, planRows, plansNext, readPlans, readSetupFacts, savePlan, setupReport, SETUP_ITEM_IDS, SETUP_MAX, SETUP_MENU, WAITING_NOTES, type SetupFacts, type SetupItemId } from "../src/platform/setup-plan";
import { BUSINESS_TYPES, connectableByAnyone, GAPS } from "../src/platform/business-fit";
import { keptMilestones } from "../src/platform/founder-step";
import { companyFunnelFacts, companySetupFacts } from "../src/platform/source-funnel";
import { ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { APP_CRON_SQL } from "../src/capabilities/hosting/app-crons";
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
const q1 = (sql: string) => ({ ...(main.prepare(sql).all() as any[])[0] });

await test("the menu: 24 items, each with its words, what marks it done and a skill that exists (voice: a setting, fix: its own words, no skill)", () => {
  assert.equal(SETUP_ITEM_IDS.length, 24);
  for (const id of SETUP_ITEM_IDS) {
    const m = SETUP_MENU[id];
    assert.ok(/^[a-z-]+$/.test(id) && m.label.length >= 3 && m.label.length <= 32 && m.done.length > 5, id);
    assert.ok(m.skill === null ? id === "voice" || id === "fix" : (SKILL_NAMES as readonly string[]).includes(m.skill), `${id}: ${m.skill}`);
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
  assert.deepEqual(s("site", { apps: ["thinwalls"] }), { state: "done" }, "any live app, not only the one called site");
  assert.deepEqual(s("site", { redirect: true }), { state: "started", note: "only a redirect" }, "a redirect to LinkedIn is no website");
  assert.deepEqual(s("site", { apps: ["book"] }), { state: "open" }, "a booking page alone is no website");
  assert.deepEqual(s("site", { apps: ["phone"] }), { state: "open" }, "add-phone's app alone is no website");
  assert.deepEqual(s("site", { m: { live: at(9) } }), { state: "open" }, "live once, nothing live now: open");
  assert.deepEqual(s("form", { m: { form: at(1) } }), { state: "done" });
  assert.deepEqual(s("domain", { domain: "waiting" }), { state: "started", note: "waiting for DNS" });
  assert.deepEqual(s("domain", { domain: "serving" }), { state: "done" });
  assert.deepEqual(s("domain", { domain: "idle" }), { state: "started", note: "serves no live page" }, "a placeholder");
  assert.deepEqual(s("domain", { domain: "lapsed" }), { state: "started", note: "lapsed" });
  assert.deepEqual(s("email", { email: "waiting" }).state, "started");
  assert.deepEqual(s("email", { email: "verified" }).state, "done");
  assert.deepEqual(s("payments", { m: { payForm: at(2) } }), { state: "started", note: "Stripe's form begun" });
  assert.deepEqual(s("payments", { m: { payForm: at(2), payDone: at(1) } }), { state: "started", note: "Stripe checks the details" });
  // The notes the next step goes by (planNext's WAITING, planAiStep) are notes itemState gives
  const src = readFileSync(join(ROOT, "src/platform/setup-plan.ts"), "utf8");
  const body = src.slice(src.indexOf("export function itemState"), src.indexOf("export function planRows"));
  for (const n of [...WAITING_NOTES, "no post out yet", "nothing to buy yet", "Stripe's form begun", "Confirm in the chat off"]) assert.ok(body.includes(`"${n}"`), `itemState gives "${n}"`);
  assert.deepEqual(s("payments", { m: { payForm: at(2), payReady: at(1) } }), { state: "started", note: "nothing to buy yet" });
  assert.deepEqual(s("payments", { m: { payReady: at(1), offerTest: at(1) } }).state, "started", "a test offer is no live one");
  assert.deepEqual(s("payments", { m: { payReady: at(1), offer: at(1) } }), { state: "started", note: "no real payment yet" }, "Stripe ready and an offer: checkout live, no money yet");
  assert.deepEqual(s("payments", { m: { payReady: at(1), offer: at(1), paid: at(1) } }), { state: "done" }, "a first real payment");
  assert.deepEqual(s("payments", { m: { offerTest: at(1) } }), { state: "started", note: "in test mode" });
  assert.deepEqual(s("payments", { m: { offer: at(1) } }), { state: "started", note: "no real payment yet" }, "a live link on the shared Stripe");
  assert.deepEqual(s("orders", { m: { order: at(1) } }).state, "done");
  // whatsapp.ts's statuses (read upper case)
  assert.deepEqual(s("whatsapp", { whatsapp: "CREATING" }), { state: "started", note: "Meta reviews it" });
  assert.deepEqual(s("whatsapp", { whatsapp: "SIGNUP" }), { state: "started", note: "Meta's popup not finished" });
  assert.deepEqual(s("whatsapp", { whatsapp: "OFFLINE" }), { state: "started", note: "offline at Meta" });
  for (const st of ["ONLINE", "ONLINE:UPDATING"]) assert.deepEqual(s("whatsapp", { whatsapp: st }).state, "done", st);
  assert.deepEqual(s("whatsapp", { whatsapp: "FAILED" }), { state: "started", note: "failed" });
  assert.deepEqual(s("whatsapp", { whatsapp: "CLOSED" }), { state: "open" }, "turned off");
  assert.deepEqual(s("phone", { phone: "works" }).state, "done");
  assert.deepEqual(s("phone", { phone: "paused" }), { state: "started", note: "paused" }, "paused for the wallet: not done");
  assert.deepEqual(s("phone", { phone: "idle" }), { state: "started", note: "nothing answers it" });
  assert.deepEqual(s("booking", { apps: ["site", "book"] }).state, "done");
  assert.deepEqual(s("booking", { apps: ["site", "booking"] }).state, "open", "only the skill's own name");
  assert.deepEqual(s("meetings", { apps: ["meet"] }).state, "done");
  assert.deepEqual(s("google-business", { gbp: true }).state, "done");
  // socials: the accounts usable now, not the milestone (social-channels.ts)
  const xs = [{ channel: "x" as const, kind: "personal" as const, broken: false }];
  assert.deepEqual(s("socials", { m: { social: at(1) } }), { state: "open" }, "connected once, nothing there now");
  assert.deepEqual(s("socials", { social: xs }), { state: "started", note: "no post out yet" });
  assert.deepEqual(s("socials", { social: xs, m: { posted: at(1) } }).state, "done", "no channels chosen: any working account");
  assert.deepEqual(s("socials", { social: [{ ...xs[0], broken: true }], m: { posted: at(1) } }), { state: "started", note: "login expired" }, "a broken one never counts");
  assert.deepEqual(s("socials", { m: { socialOpened: at(1) } }), { state: "started", note: "link opened" });
  assert.deepEqual(s("messages", { m: { dms: at(1) } }).state, "started");
  assert.deepEqual(s("messages", { m: { firstTen: at(1) } }).state, "done");
  assert.deepEqual(s("ads", { ads: "made" }).state, "started");
  assert.deepEqual(s("ads", { ads: "ran" }).state, "done");
  assert.deepEqual(s("newsletter", { object: { newsletter: "made" } }).state, "started");
  assert.deepEqual(s("newsletter", { object: { newsletter: "sent" } }).state, "done");
  assert.deepEqual(s("newsletter", { object: null }).state, "open", "the object not read: open, not done");
  assert.deepEqual(s("daily-ideas", { m: { ideasTried: at(1) } }).state, "started");
  assert.deepEqual(s("daily-ideas", { m: { ideasOn: at(1) } }).state, "done");
  assert.deepEqual(s("daily-ideas", { m: { ideasOn: at(1) }, ideasStopped: true }).state, "open", "on once, turned off now: not done (planRows: later)");
  assert.deepEqual(s("privacy", { object: { privacy: true } }).state, "done");
  assert.deepEqual(s("mobile-app", { object: { installable: true } }).state, "done");
  assert.deepEqual(s("voice", { m: { allowSaid: at(1) } }), { state: "started", note: "Confirm in the chat off" });
  assert.deepEqual(s("voice", { m: { allowSaid: at(1) }, confirmOn: true }).state, "started", "said is no proof");
  assert.deepEqual(s("voice", { m: { allowSeen: at(1) }, confirmOn: true }).state, "done");
  // first-customer: a live payment kept, never the milestone "paid" nor what was sent; refunded: not done any more
  assert.deepEqual(s("first-customer", { sale: "kept" }), { state: "done" });
  assert.deepEqual(s("first-customer", { m: { paid: at(1) }, sale: "returned" }), { state: "started", note: "the payment went back" });
  assert.deepEqual(s("first-customer", { m: { paid: at(1) } }), { state: "open" }, "the milestone alone");
  assert.deepEqual(s("first-customer", { m: { dms: at(1) } }), { state: "started", note: "no payment yet" });
  assert.deepEqual(s("first-customer", { apps: ["pipeline"] }), { state: "started", note: "no payment yet" });
  assert.deepEqual(s("first-customer", { noStripe: true, m: { order: at(1), dms: at(1) } }), { state: "open", note: "can't be seen here without Stripe" }, "an orders page is no customer");
  // fix: from the company's object only
  const health = (h: unknown) => s("fix", { object: { health: h } as any });
  assert.deepEqual(health("ok"), { state: "done" });
  assert.deepEqual(health("errors"), { state: "started", note: "visitors got server errors this week" });
  assert.deepEqual(health("jobs"), { state: "started", note: "a scheduled job failed" });
  assert.deepEqual(health("new"), { state: "started", note: "new version live, watching for errors" });
  assert.deepEqual(health("quiet"), { state: "open", note: "no visits this week to judge by" }, "no visitors: no errors proves nothing");
  for (const r of [health(null), health(undefined), s("fix", { object: null })]) assert.deepEqual(r, { state: "open", note: "not known: no live app, or its errors weren't read" }, "never done, never broken");
  // Every item answers, and with nothing known each is open
  for (const id of SETUP_ITEM_IDS) assert.equal(itemState(id, noFacts()).state, "open", id);
});

await test("the default: site and form, then 3 to 5 of what the type needs; payments as orders where Stripe takes no businesses; every type fits", () => {
  const ids = (t: string | null, o = {}) => defaultPlan(t, o).map((p) => p.item);
  assert.deepEqual(ids("salon"), ["site", "form", "booking", "google-business", "socials"], "booking first; no WhatsApp for a salon's own numbers");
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
    assert.ok(!p.includes("daily-ideas"), `${t.id}: daily ideas are the founder's, for all their companies`);
    assert.ok(!p.includes("fix") && !p.includes("first-customer"), `${t.id}: only in a plan an AI wrote (/mcp/latest)`);
  }
});

await test("the default's channels: only types where one is obvious, each valid as an AI's would be; the others and 'other' none", () => {
  const socials = (t: string | null) => defaultPlan(t).find((p) => p.item === "socials");
  const of = (t: string) => socials(t)?.channels?.map((c) => `${c.channel}: ${c.need}`);
  assert.deepEqual(of("salon"), ["instagram: company", "facebook: company"]);
  assert.deepEqual(of("coach"), ["linkedin: personal"]);
  assert.deepEqual(of("video-creator"), ["youtube: personal", "tiktok: personal"]);
  // Every type whose default has socials: channels, or one of these (none is obvious)
  const without = BUSINESS_TYPES.filter((t) => socials(t.id) && !socials(t.id)!.channels).map((t) => t.id);
  assert.deepEqual(without.sort(), ["content-site", "downloads", "podcast", "sponsorships"]);
  assert.deepEqual([socials("other"), socials(null)], [{ item: "socials" }, { item: "socials" }]);
  for (const [t, channels] of Object.entries(DEFAULT_CHANNELS)) {
    assert.ok(BUSINESS_TYPES.some((b) => b.id === t) && socials(t), `${t}: a type whose default has socials`);
    // (as an AI sends it: nothing cut, no need the network can't have)
    assert.deepEqual(planChange([{ item: "socials", channels }]), { items: [{ item: "socials", channels }] }, t);
    assert.ok(planLine(planRows(defaultPlan(t), noFacts())).length / 4 < 250, `${t}: under 250 tokens`);
  }
  // A copy each time: a plan changed by its reader doesn't change the next company's
  socials("salon")!.channels!.pop();
  assert.equal(of("salon")!.length, 2);
});

await test("a type's default channels never hold a founder back: one not everyone can connect yet is a later step; from the day it opens it counts, not for who posted before", () => {
  const LATER = "Instagram: company profile, once connecting opens here. Facebook: company profile, once connecting opens here.";
  const P = (channel: ChannelId, broken = false): ChannelAccount => ({ channel, kind: "personal", broken });
  const C = (channel: ChannelId): ChannelAccount => ({ channel, kind: "company", broken: false });
  const row = (type: string, o: Partial<SetupFacts>) => planRows(defaultPlan(type).filter((p) => p.item === "socials"), f(o))[0];
  const step = (r: ReturnType<typeof row>) => { const n = planNext([r]); return n && planAiStep(n, { origin: "https://firmkit.ai" })!.id; };
  const done = { social: [P("linkedin")], m: { posted: "2027-01-10T10:00:00.000Z" } };
  // The salon with the owner's LinkedIn and one post: done, as before there were default channels
  const was = row("salon", done);
  assert.deepEqual([was.state, planLine([was]), step(was)], ["done", `✓ socials: ${LATER}`, null]);
  // An AI that chose the same channels: not done
  const { byType: _, ...chosen } = defaultPlan("salon").find((p) => p.item === "socials")!;
  assert.equal(planRows([chosen], f(done))[0].state, "open");
  // A new salon: any account will do; today's step, then the first post
  const fresh = row("salon", {});
  assert.deepEqual([fresh.state, planLine([fresh]), step(fresh)], ["open", `○ socials: Any account that works counts until the company's own is here. ${LATER}`, "social"]);
  const one = row("salon", { social: [P("linkedin")] });
  assert.deepEqual([one.state, one.note, step(one)], ["started", "no post out yet", "post"]);
  const expired = row("salon", { social: [P("linkedin", true)], m: { posted: at(1) } });
  assert.deepEqual([expired.state, planLine([expired]), step(expired)], ["started", `… socials: login expired. Any account that works counts until the company's own is here. ${LATER}`, "social"]);
  // Some that count, some later: those that count decide
  const video = row("video-creator", { social: [P("youtube")], m: { posted: at(1) } });
  assert.deepEqual([video.state, planLine([video])], ["done", "✓ socials: YouTube ✓ personal. TikTok: once connecting opens here."]);
  assert.match(planLine([row("video-creator", {})]), /^○ socials: YouTube: personal is fine .* TikTok: once connecting opens here\.$/);
  // Instagram opens to everyone on 20 January
  const ig = GAPS["social-networks"].networks!.find((n) => n.ids.includes("instagram"))!;
  try {
    Object.assign(ig, { everyone: true, since: "2027-01-20" });
    const still = row("salon", done);
    assert.deepEqual([still.state, planLine([still])], ["done", "✓ socials: Instagram: company profile, later. Facebook: company profile, once connecting opens here."], "posted before: still done");
    const next = row("salon", {});
    assert.deepEqual([next.state, step(next)], ["open", "setup:socials"]);
    assert.match(planLine([next]), /^○ socials: Instagram: company profile needed .*, then connect it\. Facebook: company profile, once connecting opens here\.$/);
    const after = { posted: "2027-01-21T10:00:00.000Z" };
    assert.equal(row("salon", { social: [P("linkedin")], m: after }).state, "started", "posted since: Instagram counts");
    assert.equal(row("salon", { social: [C("instagram")], m: after }).state, "done", "Facebook still doesn't");
  } finally {
    ig.everyone = false;
    delete ig.since;
  }
  // Turning a network on takes its day (YouTube was open before there were default channels)
  for (const n of GAPS["social-networks"].networks!) if (n.everyone && !n.ids.includes("youtube")) assert.match(n.since ?? "", /^\d{4}-\d\d-\d\d$/, `${n.name}: everyone needs since, the day it opened`);
});

await test("the plan's rows and its line: done over a click, 'Not for us' and ideas turned off are later, the first open one; under 250 tokens for 8 items", () => {
  const items = [{ item: "site" as const }, { item: "whatsapp" as const, why: "customers ask by WhatsApp" }, { item: "booking" as const, why: "customers book a haircut by phone today" }, { item: "ads" as const, why: "x" }, { item: "daily-ideas" as const }];
  const rows = planRows(items, f({ apps: ["site"], whatsapp: "CREATING", ads: null, ideasStopped: true, m: { ideasOn: at(3) } }), { ads: at(1), site: at(1) });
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

await test("socials per channel: the network's facts, the AI's choice, where each stands; personal counts only where the choice takes it", () => {
  // The facts: no personal Page; LinkedIn's two networks one channel; gbp is its own item
  assert.equal(needOn("facebook", "personal"), "company");
  assert.equal(needOn("facebook", "company-later"), "company");
  assert.equal(needOn("x", "personal"), "personal");
  assert.equal(channelOf("linkedin_page"), "linkedin");
  assert.equal(channelOf("gbp"), null);
  for (const c of CHANNELS) assert.ok(CHANNEL_FACTS[c].kinds.includes("company") && CHANNEL_FACTS[c].make.startsWith("make "), c);
  // Whose an account is
  const row = (o: Partial<AccountRow>): AccountRow => ({ network: "x", scope: "c1", owner_kind: "founder", last_error: null, expires_at: null, refresh: 0, ...o });
  assert.deepEqual(accountOf(row({})), { channel: "x", kind: "company", broken: false }, "the company's own row");
  assert.equal(accountOf(row({ scope: "user:u1" }))!.kind, "personal", "a person's own scope");
  assert.equal(accountOf(row({ network: "linkedin" }))!.kind, "personal", "a LinkedIn profile is a person's");
  assert.equal(accountOf(row({ network: "linkedin_page", scope: "user:u1" }))!.kind, "company", "a page is the company's");
  assert.equal(accountOf(row({ owner_kind: "colleague" }))!.kind, "personal", "an invited colleague's own");
  assert.equal(accountOf(row({ network: "facebook", owner_kind: "colleague" }))!.kind, "company", "a Page, whoever connected it");
  assert.equal(accountOf(row({ network: "gbp" })), null);
  assert.equal(accountOf(row({ last_error: "reconnect" }))!.broken, true);
  assert.equal(accountOf(row({ expires_at: NOW - 1 }), NOW)!.broken, true, "expired, no refresh");
  assert.equal(accountOf(row({ expires_at: NOW - 1, refresh: 1 }), NOW)!.broken, false, "expired, renewed when used");
  assert.equal(accountOf(row({ expires_at: NOW - 1, refresh: 1, refresh_expires_at: NOW - 1 }), NOW)!.broken, true, "the refresh token ran out too (LinkedIn's 60 days)");
  assert.equal(accountOf(row({ expires_at: NOW + 1000, refresh: 1, refresh_expires_at: NOW - 1 }), NOW)!.broken, false, "its token still works");
  // Where each stands, and done for each choice
  const P = (channel: ChannelId, broken = false): ChannelAccount => ({ channel, kind: "personal", broken });
  const C = (channel: ChannelId, broken = false): ChannelAccount => ({ channel, kind: "company", broken });
  assert.deepEqual(standing("instagram", [P("instagram"), C("x")]), { state: "personal", companyBroken: false });
  assert.deepEqual(standing("instagram", [P("instagram"), C("instagram", true)]), { state: "personal", companyBroken: true });
  assert.deepEqual(standing("instagram", [P("instagram", true)]), { state: "broken", companyBroken: false });
  assert.deepEqual(standing("instagram", []), { state: "none", companyBroken: false });
  for (const need of ["personal", "company-later"] as const) assert.ok(channelDone(need, standing("x", [P("x")])) && channelDone(need, standing("x", [C("x")])) && !channelDone(need, standing("x", [P("x", true)])), need);
  assert.ok(!channelDone("company", standing("x", [P("x")])) && channelDone("company", standing("x", [C("x")])));
  // The lines
  const line = (c: ChannelChoice, a: ChannelAccount[]) => channelLine(c, standing(c.channel, a));
  assert.equal(line({ channel: "instagram", need: "company", why: "salon: customers look there" }, [P("instagram")]), "Instagram: company profile needed (salon: customers look there). Only personal connected. Next: make a business account (Instagram: Add account, then Account type and tools); connecting it here isn't open yet.");
  assert.equal(line({ channel: "facebook", need: "company" }, []), "Facebook: company profile needed. None connected. Next: make a Facebook Page; connecting it here isn't open yet.", "Meta still reviews us");
  assert.equal(line({ channel: "linkedin", need: "company" }, [P("linkedin")]), "LinkedIn: company profile needed. Only personal connected. Next: make a LinkedIn company page; connecting it here isn't open yet.", "the page is a network of its own");
  assert.equal(line({ channel: "linkedin", need: "personal" }, []), "LinkedIn: personal is fine. None connected. Next: connect it.");
  assert.equal(line({ channel: "reddit", need: "personal" }, []), "Reddit: personal is fine. None connected; connecting it here isn't open yet.", "no API access yet");
  assert.equal(line({ channel: "tiktok", need: "personal" }, []), "TikTok: personal is fine. None connected; connecting it here isn't open yet.");
  assert.equal(line({ channel: "linkedin", need: "company-later" }, [P("linkedin")]), "LinkedIn ✓ personal; company page later (customers or ads).");
  assert.equal(line({ channel: "x", need: "personal" }, [P("x")]), "X ✓ personal");
  assert.equal(line({ channel: "x", need: "company" }, [C("x")]), "X ✓");
  assert.equal(line({ channel: "x", need: "personal", why: "the founder's voice" }, []), "X: personal is fine (the founder's voice). None connected. Next: connect it.");
  assert.equal(line({ channel: "x", need: "personal" }, [P("x", true)]), "X: personal is fine. Login expired. Next: connect it again.");
  assert.equal(line({ channel: "x", need: "company" }, [P("x"), C("x", true)]), "X: company profile needed. Login expired. Next: connect it again.");
  assert.equal(line({ channel: "tiktok", need: "no" }, [P("tiktok")]), "TikTok: not for us.");
  assert.equal(line({ channel: "x", need: "company" }, [P("x", true)]), "X: company profile needed. Only personal connected, its login expired. Next: make an X account for the business, then connect it.");
  // The item: every chosen channel, and a post
  const salon = { item: "socials" as const, channels: [{ channel: "instagram" as const, need: "company" as const, why: "customers look there" }, { channel: "facebook" as const, need: "company" as const }, { channel: "tiktok" as const, need: "no" as const }] };
  const st = (o: Partial<SetupFacts>, p: PlanItem = salon) => itemState("socials", f(o), p);
  assert.equal(st({}).state, "open");
  assert.deepEqual(st({ social: [P("instagram")], m: { posted: at(1) } }).state, "started", "personal where the company's is needed: not enough yet");
  assert.equal(st({ social: [P("instagram")], m: { posted: at(1) } }).note, "not open to connect yet", "what is left can't be connected here yet");
  assert.equal(itemState("socials", f({ social: [P("x")] }), { item: "socials", channels: [{ channel: "x", need: "company" }] }).note, CHANNELS_TODO);
  assert.equal(st({ social: [C("instagram"), C("facebook")] }).note, "no post out yet");
  assert.equal(st({ social: [C("instagram"), C("facebook")], m: { posted: at(1) } }).state, "done");
  assert.equal(st({ social: [C("instagram"), C("facebook", true)], m: { posted: at(1) } }).state, "started", "broken never counts");
  assert.equal(st({ m: { socialOpened: at(1) } }).state, "open", "a link opened, but these can't be connected here yet: not begun");
  assert.equal(st({ m: { socialOpened: at(1) } }, { item: "socials", channels: [{ channel: "x", need: "personal" }] }).state, "started");
  // The plan's line: each channel, the ones to do first; every channel not for us: later
  const rows = planRows([{ item: "site" }, salon], f({ apps: ["site"], social: [P("instagram")] }));
  assert.equal(planLine(rows), "✓ site · … socials: no post out yet. Instagram: company profile needed (customers look there). Only personal connected. Next: make a business account (Instagram: Add account, then Account type and tools); connecting it here isn't open yet. Facebook: company profile needed. None connected. Next: make a Facebook Page; connecting it here isn't open yet. TikTok: not for us.");
  assert.equal(planRows([{ item: "socials", channels: [{ channel: "x", need: "no" }] }], f())[0].state, "later");
  assert.equal(planLine(planRows([{ item: "socials", channels: [{ channel: "linkedin", need: "company-later" }] }], f({ social: [P("linkedin")] }))), "… socials: no post out yet. LinkedIn ✓ personal; company page later (customers or ads).");
  // nextStep: the first channel to do, not today's "connect LinkedIn"; channels done, no post: the first post
  assert.equal(planAiStep(rows[1], { origin: "https://firmkit.ai" })!.id, "post", "one works, the rest can't be connected yet: post from it");
  const xy = { item: "socials" as const, channels: [{ channel: "instagram" as const, need: "company" as const }, { channel: "bluesky" as const, need: "company" as const, why: "w" }] };
  const mixed = planRows([xy, { item: "booking" }], f());
  const next = planAiStep(planNext(mixed)!, { origin: "https://firmkit.ai" })!;
  assert.equal(next.id, "setup:socials");
  assert.match(next.next, /^Social account and first post: Bluesky: company profile needed \(w\)/, "the one that can be connected now first");
  // Nothing left but networks that aren't open here yet: on the line, but no step to offer; the next item is
  const waits = planRows([salon, { item: "booking" }], f());
  assert.deepEqual([waits[0].state, waits[0].note, planNext(waits)?.item], ["open", "not open to connect yet", "booking"]);
  assert.match(planLine(waits), /^○ socials: Instagram: company profile needed .* isn't open yet\. TikTok: not for us\. · ○ booking$/);
  assert.equal(planNext(planRows([salon], f({ social: [C("instagram"), P("x")], m: { posted: at(1) } }))), null);
  assert.equal(planNext(planRows([salon], f({ social: [C("instagram", true)] })))?.item, "socials", "a login that expired: they can connect it again");
  // Open to everyone (the review done: business-fit.ts everyone): "then connect it", and a step again
  const nets = GAPS["social-networks"].networks!;
  const kept = nets.map((n) => n.everyone);
  try {
    for (const n of nets) n.everyone = true;
    assert.ok(connectableByAnyone("instagram"));
    assert.equal(line({ channel: "facebook", need: "company" }, []), "Facebook: company profile needed. None connected. Next: make a Facebook Page, then connect it.");
    assert.equal(channelsShown(salon.channels, []).waits, false);
    assert.equal(planNext(planRows([salon, { item: "booking" }], f()))?.item, "socials");
  } finally {
    nets.forEach((n, i) => (n.everyone = kept[i]));
  }
  // The two new items' next step: their own words
  const step = (item: SetupItemId, o: Partial<SetupFacts>) => planAiStep(planRows([{ item }], f(o))[0], { origin: "https://firmkit.ai" })!;
  assert.match(step("fix", { object: { health: "errors" } as any }).next, /^Fix errors in your site and apps \(visitors got server errors this week\)$/);
  assert.match(step("fix", { object: { health: "jobs" } as any }).yes!, /fix it on the preview, test it, and ask me before it goes live$/);
  assert.match(step("first-customer", {}).yes!, /the way the grow skill says .*I send them myself$/);
  for (const [item, o] of [["fix", { object: { health: "new" } }], ["fix", { object: { health: "quiet" } }], ["fix", { object: { health: null } }], ["first-customer", { m: { dms: at(1) } }], ["first-customer", { noStripe: true }]] as const) assert.equal(planNext(planRows([{ item }], f(o as any))), null, `${item}: waits`);
  assert.equal(planNext(planRows([{ item: "fix" }], f()), { objectRead: false }), null, "the object not read: not known");
  assert.equal(planAiStep(planRows([salon], f({ social: [C("instagram"), C("facebook")] }))[0], { origin: "https://firmkit.ai" })!.id, "post");
  assert.equal(planAiStep(planRows([{ item: "socials" }], f())[0], { origin: "https://firmkit.ai" })!.id, "social", "no channels: today's step");
  // planChange: channels on socials only, from the list, each once; personal where none exists reads as company
  const ok = planChange([{ item: "socials", why: "w", channels: [{ channel: "facebook", need: "personal", why: "a\nb" }, { channel: "x", need: "company-later" }] }]);
  assert.deepEqual(ok, { items: [{ item: "socials", why: "w", channels: [{ channel: "facebook", need: "company", why: "a b" }, { channel: "x", need: "company-later" }] }] });
  // socials without its channels: refused (a stored plan without them still reads)
  for (const no of [["socials"], [{ item: "socials", why: "w" }], [{ item: "socials", channels: [] }], [{ item: "socials", channels: null }]]) assert.match((planChange(no) as any).error, /socials needs its channels/, JSON.stringify(no));
  assert.match((planChange([{ item: "booking", channels: [{ channel: "x", need: "personal" }] }]) as any).error, /only on socials/);
  assert.match((planChange([{ item: "socials", channels: [{ channel: "gbp", need: "company" }] }]) as any).error, /google-business is an item of its own/);
  assert.match((planChange([{ item: "socials", channels: [{ channel: "x", need: "personal" }, { channel: "x", need: "company" }] }]) as any).error, /x twice/);
  assert.match((planChange([{ item: "socials", channels: [{ channel: "x", need: "maybe" }] }]) as any).error, /need is one of personal, company-later, company, no/);
  assert.match((planChange([{ item: "socials", channels: CHANNELS.slice(0, 7).map((channel) => ({ channel, need: "personal" })) }]) as any).error, /at most 6/);
  // Under about 250 tokens: eight items with long whys, socials with six channels each to do
  const long = SETUP_ITEM_IDS.filter((i) => i !== "socials").slice(0, 7).map((item) => ({ item, why: "w".repeat(60) }));
  const six = { item: "socials" as const, channels: (["instagram", "facebook", "linkedin", "x", "tiktok", "youtube"] as const).map((channel) => ({ channel, need: "company" as const, why: "w".repeat(40) })) };
  const tokens = planLine(planRows([...long, six], f())).length / 4;
  assert.ok(tokens < 450, `the worst case: ${tokens}`);
  const three = { item: "socials" as const, channels: (["instagram", "facebook", "x"] as const).map((channel, i) => ({ channel, need: i < 2 ? ("company" as const) : ("personal" as const), why: "w".repeat(30) })) };
  const usual = planLine(planRows([...long.slice(0, 5), three], f())).length / 4;
  assert.ok(usual < 280, `six items, three channels: ${usual}`);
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
put("company_app", { company_id: "c2", name: "line", live: 0 });
put("custom_domain", { hostname: "canalcuts.nl", company_id: "c1", token: "t", status: "active", active_at: at(3), created_at: at(4), updated_at: at(3) });
put("custom_domain", { hostname: "x.second.nl", company_id: "c2", token: "t", status: "pending", created_at: at(4), updated_at: at(3) });
put("custom_domain", { hostname: "placeholder.nl", company_id: "c3", token: "t", status: "active", active_at: at(3), app_name: "site", created_at: at(4), updated_at: at(3) });
put("custom_domain", { hostname: "user.example", company_id: "c3", token: "t", status: "active", active_at: at(3), created_at: at(4), updated_at: at(3), added_by: "app" });
put("mail_domain", { domain: "canalcuts.nl", company_id: "c1", status: "pending", created_at: at(3) });
// Verified once, failed since (mail-domain.ts keeps verified_at)
put("mail_domain", { domain: "second.nl", company_id: "c2", status: "failed", verified_at: at(4), created_at: at(5) });
put("mail_domain", { domain: "lagosbakes.ng", company_id: "c3", status: "verified", verified_at: at(4), created_at: at(5) });
put("phone_number", { sid: "PN1", company_id: "c1", number: "+31201234567", country: "NL", type: "local", app: "site", monthly_micros: 1, paid_until: at(-20), created_at: at(3), updated_at: at(3) });
put("phone_account", { company_id: "c1", user_id: "u1", status: "active", created_at: at(3), updated_at: at(3) });
// c2: one released, one whose app is only a preview; c3: paused for the wallet
put("phone_number", { sid: "PN3", company_id: "c2", number: "+31201234569", country: "NL", type: "local", app: "line", monthly_micros: 1, paid_until: at(-20), created_at: at(3), updated_at: at(3) });
put("phone_number", { sid: "PN4", company_id: "c3", number: "+2341234567", country: "NG", type: "local", app: "site", monthly_micros: 1, paid_until: at(-20), release_after: at(-5), created_at: at(3), updated_at: at(3) });
put("phone_account", { company_id: "c3", user_id: "u2", status: "suspended", created_at: at(3), updated_at: at(3) });
put("phone_number", { sid: "PN2", company_id: "c2", number: "+31201234568", country: "NL", type: "local", monthly_micros: 1, paid_until: at(-20), released_at: at(1), created_at: at(3), updated_at: at(3) });
put("whatsapp_sender", { company_id: "c1", number: "+31201234567", status: "CREATING", created_at: at(2), updated_at: at(2) });
put("whatsapp_sender", { company_id: "c3", number: "+2341234567", status: "closed", created_at: at(2), updated_at: at(2) });
put("social_account", { company_id: "c3", network: "gbp", account_id: "a", account_key: "k", connected_at: at(2), updated_at: at(2) });
// Socials: c1's own Instagram, broken; u1's personal LinkedIn (in c1 and c2); a member's personal X in c3; nobody's in c4
put("social_account", { company_id: "c1", network: "instagram", account_id: "ig", account_key: "k1", last_error: "reconnect", connected_at: at(2), updated_at: at(2) });
put("social_account", { company_id: "user:u1", network: "linkedin", account_id: "li", account_key: "k2", owner_kind: "user", connected_at: at(2), updated_at: at(2) });
put("user", { id: "u3", name: "W", email: "u3@example.com", createdAt: at(10), updatedAt: at(10) });
put("company_member", { company_id: "c3", user_id: "u3", role: "member", created_at: at(2) });
put("social_account", { company_id: "user:u3", network: "x", account_id: "xx", account_key: "k3", owner_kind: "user", expires_at: Date.parse(at(1)), refresh_enc: "r", connected_at: at(2), updated_at: at(2) });
put("ad_campaign", { id: "ad1", company_id: "c2", user_id: "u1", network: "google", name: "n", status: "draft", created_at: at(2), updated_at: at(2) });
put("ad_campaign", { id: "ad2", company_id: "c3", user_id: "u2", network: "google", name: "n", status: "active", launched_at: at(1), created_at: at(2), updated_at: at(1) });
// Launched and left paused, never spent: made, not ran
put("ad_campaign", { id: "ad3", company_id: "c1", user_id: "u1", network: "google", name: "n", status: "paused", launched_at: at(1), created_at: at(2), updated_at: at(1) });
put("business_fit", { company_id: "c1", type_id: "salon", gaps: "", at: at(8) });
put("confirm_in_chat", { user_id: "u1", agreed: "yes", on_at: at(2) });
put("ideas_state", { user_id: "u2", stopped_at: at(1) });
put("founder_step", {
  user_id: "u1",
  milestones: JSON.stringify({ signedUp: at(10), allowSeen: at(2), ideasOn: at(1), form: at(4), social: at(3) }),
  companies: JSON.stringify({ c1: { step: "post", m: { form: at(4), live: at(5) } }, c2: { step: "live", m: {} } }),
  updated_at: at(0)
});

await test("keptMilestones: the founder's own in each company, a company's only in that one; a broken row is null (setupOf then reads the founder now)", () => {
  const row = { milestones: JSON.stringify({ ideasOn: at(1), form: at(4), social: at(3) }), companies: JSON.stringify({ c1: { m: { form: at(4) } } }) };
  assert.deepEqual(keptMilestones(row, "c1"), { ideasOn: at(1), form: at(4) });
  assert.deepEqual(keptMilestones(row, "c2"), { ideasOn: at(1) }, "the founder's form and social were another company's");
  assert.equal(keptMilestones({ milestones: "{", companies: null }, "c1"), null);
});

await test("readSetupFacts: each company's own rows only; an app's users' domain and a released number don't count; the owner's switches and country", async () => {
  const cos = [{ id: "c1", user_id: "u1" }, { id: "c2", user_id: "u1" }, { id: "c3", user_id: "u2" }, { id: "nope", user_id: "nobody" }];
  const all = await readSetupFacts({ DB }, cos);
  const c1 = all.get("c1")!;
  assert.deepEqual(c1.apps, ["site"], "book isn't live");
  assert.equal(c1.domain, "serving", "active, and the site it serves (no app_name: site) live");
  assert.equal(c1.email, "waiting");
  assert.equal(c1.phone, "works", "not paused, its app live");
  assert.equal(c1.whatsapp, "CREATING");
  assert.equal(c1.ads, "made", "launched and paused, never spent");
  assert.equal(c1.confirmOn, true);
  assert.equal(c1.noStripe, false);
  assert.deepEqual(c1.m, { signedUp: at(10), allowSeen: at(2), ideasOn: at(1), form: at(4), live: at(5) }, "the founder's own, and the form and page of this company");
  assert.equal(c1.object, null, "the object not asked");
  const c2 = all.get("c2")!;
  assert.deepEqual([c2.apps, c2.redirect, c2.domain, c2.email, c2.phone, c2.ads, c2.m.form], [[], true, "waiting", null, "idle", "made", undefined], "meet only a redirect; mail failed after verifying; the number's app a preview");
  const c3 = all.get("c3")!;
  assert.deepEqual([c3.domain, c3.email, c3.phone, c3.whatsapp, c3.gbp, c3.ads, c3.ideasStopped, c3.noStripe, c3.confirmOn], ["idle", "verified", "paused", "CLOSED", true, "ran", true, true, false], "the app's users' domain doesn't count, the placeholder one serves nothing live");
  assert.deepEqual(all.get("nope"), noFacts());
  // The social accounts usable in each now: its own, its owner's and its members' personal ones (gbp: its own item)
  assert.deepEqual(c1.social.slice().sort((a, b) => a.channel.localeCompare(b.channel)), [{ channel: "instagram", kind: "company", broken: true }, { channel: "linkedin", kind: "personal", broken: false }]);
  assert.deepEqual(c2.social, [{ channel: "linkedin", kind: "personal", broken: false }], "the owner's personal one in each of their companies");
  assert.deepEqual(c3.social, [{ channel: "x", kind: "personal", broken: false }], "a member's personal one; expired but renewable");
  // The salon's choice: Instagram the company's own (broken now), LinkedIn personal is fine
  const choice = { item: "socials" as const, channels: [{ channel: "instagram" as const, need: "company" as const }, { channel: "linkedin" as const, need: "personal" as const }] };
  assert.equal(planLine(planRows([choice], c1)), "… socials: Instagram: company profile needed. Login expired. Next: connect it again. LinkedIn ✓ personal");
  assert.equal(planLine(planRows([choice], c2)), "… socials: no post out yet. Instagram: company profile needed. None connected. Next: make a business account (Instagram: Add account, then Account type and tools); connecting it here isn't open yet. LinkedIn ✓ personal", "the other company: the personal one there too, the company's not");
  // Rows as the plan shows them
  const rows = planRows(defaultPlan("salon"), c1);
  assert.equal(planLine(rows), "✓ site · ✓ form · ○ booking · ○ google-business · … socials: no post out yet. Instagram: company profile needed (customers look at photos there first). Login expired. Next: connect it again. Facebook: company profile, once connecting opens here.", "the default: the owner's personal LinkedIn is enough for now, no post from here yet");
  assert.equal(planLine(planRows([{ item: "whatsapp" }, { item: "phone" }], c1)), "… whatsapp: Meta reviews it · ✓ phone");
  // A table that isn't there: nothing, no throw
  const bare = new DatabaseSync(":memory:");
  const BARE = { prepare: (q: string) => ({ bind: () => ({ all: async () => ({ results: bare.prepare(q).all() }) }) }) } as unknown as D1Database;
  assert.deepEqual((await readSetupFacts({ DB: BARE }, [{ id: "c1", user_id: "u1" }])).get("c1"), noFacts());
});

await test("readSetupFacts with the object: its setupFacts; an object that doesn't answer in time is null; a list asks only those", async () => {
  const asked: string[] = [];
  const objects: Record<string, () => Promise<unknown>> = {
    c1: async () => ({ privacy: true, installable: false, newsletter: "made" }),
    c2: () => new Promise(() => {}),
    c3: async () => ({ privacy: false, installable: true, newsletter: null })
  };
  const COMPANY_DO = { idFromName: (id: string) => id, get: (id: string) => ({ setupFacts: () => (asked.push(id), objects[id]()) }) } as any;
  const all = await readSetupFacts({ DB, COMPANY_DO }, [{ id: "c1", user_id: "u1" }, { id: "c2", user_id: "u1" }], { object: true, waitMs: 50 });
  assert.deepEqual(all.get("c1")!.object, { privacy: true, installable: false, newsletter: "made", health: null }, "an object of an older release: no health, not known");
  assert.equal(all.get("c2")!.object, null);
  asked.length = 0;
  const some = await readSetupFacts({ DB, COMPANY_DO }, [{ id: "c1", user_id: "u1" }, { id: "c3", user_id: "u2" }], { object: ["c3"] });
  assert.deepEqual(asked, ["c3"]);
  assert.deepEqual([some.get("c1")!.object, some.get("c3")!.object?.installable, some.get("c1")!.domain], [null, true, "serving"]);
});

await test("plansNext: the apps' errors not read (or no live app) is not known: fix isn't the next item, and says so", async () => {
  main.exec(`UPDATE "company" SET setup_plan = '[{"item":"fix"}]' WHERE id = 'c1'`);
  try {
    const of = async (health: unknown) => (await plansNext({ DB, COMPANY_DO: { idFromName: (id: string) => id, get: () => ({ setupFacts: async () => ({ privacy: false, installable: false, newsletter: null, health }) }) } as any }, [{ id: "c1", user_id: "u1" }], { object: true })).get("c1")!;
    assert.deepEqual(await of(null), { next: null, none: false, unknown: ["fix"] });
    assert.deepEqual(await of(undefined), { next: null, none: false, unknown: ["fix"] }, "an object of an older release");
    const bad = await of("errors");
    assert.deepEqual([bad.next?.item, bad.unknown], ["fix", []]);
    assert.deepEqual(await of("ok"), { next: null, none: false, unknown: [] });
    assert.deepEqual((await plansNext({ DB }, [{ id: "c1", user_id: "u1" }])).get("c1"), { next: null, none: false, unknown: ["fix"] }, "the object not asked");
  } finally {
    main.exec(`UPDATE "company" SET setup_plan = NULL WHERE id = 'c1'`);
  }
});

await test("setupFacts in the object: a privacy statement (a document or a live page), a live app's web manifest, a newsletter card; nothing of a preview or a turned-off app; funnelFacts as before", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...b: unknown[]) => ({ toArray: () => (db.prepare(q).all(...(b as any[])) as any[]).map((r) => ({ ...r })) }) };
  const facts = () => companySetupFacts(sql);
  assert.deepEqual(facts(), { privacy: false, installable: false, newsletter: null, health: null }, "no tables: none");
  db.exec(`CREATE TABLE app (name TEXT PRIMARY KEY, folder TEXT, kind TEXT, created_at TEXT, preview_version TEXT, production_version TEXT, disabled_at TEXT);
    CREATE TABLE app_version (id TEXT PRIMARY KEY, app TEXT, env TEXT, kind TEXT, hash TEXT, files TEXT, created_at TEXT);
    CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT, content TEXT, created_at TEXT);
    CREATE TABLE card (id TEXT PRIMARY KEY, kind TEXT, title TEXT, status TEXT, payload TEXT, created_at TEXT, decided_at TEXT)`);
  db.exec(`INSERT INTO app VALUES ('site', 'apps/site/', 'static', '', 'v1', NULL, NULL); INSERT INTO app_version VALUES ('v1', 'site', 'preview', 'static', 'h', '{"index.html":1,"privacy.html":2,"manifest.webmanifest":3}', '')`);
  assert.ok(!facts().privacy && !facts().installable, "a preview only");
  db.exec(`UPDATE app SET production_version = 'v2'; INSERT INTO app_version VALUES ('v2', 'site', 'production', 'static', 'h', '{"index.html":1,"manifest.webmanifest":3}', '')`);
  assert.deepEqual([facts().privacy, facts().installable], [false, true]);
  db.exec(`UPDATE app SET disabled_at = 'x'`);
  assert.equal(facts().installable, false, "an app turned off");
  db.exec(`UPDATE app SET disabled_at = NULL`);
  // A document's title is its path, slugged or in the founder's language
  for (const title of ["compliance/privacy-statement.md", "Privacyverklaring.md"]) {
    db.exec(`DELETE FROM document`);
    db.prepare(`INSERT INTO document VALUES ('d1', ?, 'x', '')`).run(title);
    assert.equal(facts().privacy, true, title);
  }
  // funnelFacts doesn't do these reads
  const funnel = companyFunnelFacts(sql);
  assert.ok(!("privacy" in funnel) && !("installable" in funnel) && !("newsletter" in funnel));
  db.exec(`INSERT INTO card VALUES ('k1', 'newsletter', 't', 'pending', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "made");
  db.exec(`INSERT INTO card VALUES ('k2', 'newsletter', 't', 'rejected', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "made");
  db.exec(`INSERT INTO card VALUES ('k3', 'newsletter', 't', 'approved', '{}', '', NULL)`);
  assert.equal(facts().newsletter, "sent");
});

await test("how the live apps do (fix): people's server errors and failed jobs, live apps only; a newer version is watched, no visitors proves nothing, a failed read is not known", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...b: unknown[]) => ({ toArray: () => (db.prepare(q).all(...(b as any[])) as any[]).map((r) => ({ ...r })) }) } as any;
  const now = Date.parse("2026-12-27T12:00:00Z");
  const health = () => companySetupFacts(sql, now).health;
  db.exec(`CREATE TABLE app (name TEXT PRIMARY KEY, production_version TEXT, disabled_at TEXT); CREATE TABLE app_version (id TEXT PRIMARY KEY, app TEXT, files TEXT, created_at TEXT)`);
  assert.equal(health(), null, "no app");
  db.exec(`INSERT INTO app VALUES ('site', 'v1', NULL), ('draft', NULL, NULL), ('off', 'v2', 'x'); INSERT INTO app_version VALUES ('v1', 'site', '{}', '2026-12-01T10:00:00Z'), ('v2', 'off', '{}', '2026-12-01T10:00:00Z')`);
  assert.equal(health(), "quiet", "no analytics table yet");
  // The real tables (analytics.ts, app-crons.ts)
  ensureAnalytics({ exec: (q: string, ...b: unknown[]) => { const rows = b.length || /^\s*(SELECT|PRAGMA)/i.test(q) ? db.prepare(q).all(...(b as any[])) : (db.exec(q), []); return Object.assign(rows, { toArray: () => rows }); } } as any);
  db.exec(APP_CRON_SQL);
  const day = (app: string, d: string, o: { views?: number; e4?: number; e5?: number; berr?: number; exc?: number; env?: string }) =>
    db.prepare(`INSERT INTO an_day (app, env, day, views, e4, e5, berr, exc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(app, o.env ?? "production", d, o.views ?? 0, o.e4 ?? 0, o.e5 ?? 0, o.berr ?? 0, o.exc ?? 0);
  day("site", "2026-12-20", { views: 50, e5: 9 });
  assert.equal(health(), "quiet", "8 days ago: past, and nobody since");
  day("site", "2026-12-26", { views: 5, e4: 3, berr: 4, exc: 2 });
  day("site", "2026-12-25", { env: "preview", e5: 4 });
  day("off", "2026-12-26", { e5: 4 });
  assert.equal(health(), "ok", "missing pages, bots' errors, a preview's and a turned-off app's don't count");
  day("site", "2026-12-21", { views: 3, e5: 1 });
  assert.equal(health(), "errors", "the 7th day back");
  db.exec(`UPDATE app_version SET created_at = '2026-12-21T09:00:00Z' WHERE id = 'v1'`);
  assert.equal(health(), "new", "a version put live that day or later");
  day("site", "2026-12-27", { views: 1, e5: 1 });
  assert.equal(health(), "errors", "an error since");
  db.exec(`DELETE FROM an_day WHERE e5 > 0`);
  assert.equal(health(), "ok");
  // Scheduled jobs: the last finished run of each that is still scheduled
  const ran = (id: string, name: string, at: number, ok: number | null, env = "production", app = "site") => db.prepare(`INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, ok) VALUES (?, ?, ?, ?, '* * * * *', ?, ?, ?)`).run(id, app, env, name, at, at, ok);
  db.exec(`INSERT INTO app_cron (app, name, schedule, next_at) VALUES ('site', 'daily', '0 6 * * *', 1), ('off', 'daily', '0 6 * * *', 1)`);
  ran("r0", "gone", 9, 0);
  ran("r1", "daily", 1, 0);
  ran("r2", "daily", 2, 1);
  ran("r3", "daily", 3, 0, "preview");
  ran("r4", "daily", 4, null);
  ran("r5", "daily", 5, 0, "production", "off");
  assert.equal(health(), "ok", "failed once, worked since; a job taken out, a preview's, one running and a turned-off app's don't count");
  ran("r6", "daily", 6, 0);
  assert.equal(health(), "jobs");
  // A read that fails: not known, never ok
  const broken = { exec: (q: string, ...b: unknown[]) => { if (/app_cron/.test(q)) throw new Error("disk I/O error"); return sql.exec(q, ...b); } } as any;
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal(companySetupFacts(broken, now).health, null);
  } finally {
    console.error = err;
  }
});

await test("a live payment kept: captured, in part refunded still counts; test mode, all refunded or lost doesn't", async () => {
  const sale = async (id: string) => (await readSetupFacts({ DB }, [{ id, user_id: "u1" }])).get(id)!.sale;
  const charge = (id: string, o: Record<string, unknown>) => put("stripe_charge", { charge_id: id, company_id: "c2", mode: "live", currency: "eur", captured: 1000, created_at: at(1), updated_at: at(1), ...o });
  assert.equal(await sale("c2"), null);
  charge("ch1", { mode: "test" });
  charge("ch2", { captured: 0 });
  assert.equal(await sale("c2"), null, "a test, and one not captured");
  charge("ch3", { refunded: 1000 });
  charge("ch4", { disputed_lost: 1000 });
  assert.equal(await sale("c2"), "returned");
  charge("ch5", { refunded: 400 });
  assert.equal(await sale("c2"), "kept");
  assert.equal(await sale("c1"), null, "another company's");
  main.exec(`DELETE FROM stripe_charge`);
});

await test("/admin/setup: companies used in the last 30 days with their type's default and its states, not ours; per item counts; escaped", async () => {
  put("eval_company", { id: "c2", tier: "x", created_at: at(5) });
  // An agent trial's placeholder owner (mcp-trial.ts): not a founder
  put("user", { id: "t1", name: "T", email: "trial-x@trial.invalid", createdAt: at(1), updatedAt: at(1) });
  put("company", { id: "c5", user_id: "t1", name: "Trial", method: "describe", slug: "trial", created_at: at(1), last_used_at: at(1) });
  const r = await setupReport({ DB }, { leaveOut: ["U2@example.com"], now: NOW });
  assert.deepEqual(r.companies.map((c) => c.id), ["c1"], "c2 an eval, c3 ours, c4 not used in 30 days, c5 a trial");
  assert.equal(r.companies[0].type, "salon");
  assert.equal(r.items.site.planned, 1);
  assert.equal(r.items.site.done, 1);
  assert.equal(r.items.booking.planned, 1);
  assert.equal(r.capped, false);
  assert.equal((await setupReport({ DB }, { now: NOW, limit: 1 })).capped, true);
  main.exec(`DELETE FROM eval_company`);
  const all = await setupReport({ DB }, { now: NOW });
  assert.deepEqual(all.companies.map((c) => [c.id, c.type]), [["c1", "salon"], ["c2", "other"], ["c3", "other"]]);
  assert.ok(all.companies[2].rows.some((r) => r.item === "orders") && !all.companies[2].rows.some((r) => r.item === "payments"), "Nigeria: orders without Stripe");
  main.exec(`UPDATE "company" SET name = '<b>x</b>' WHERE id = 'c1'`);
  const html = adminSetupHTML(await setupReport({ DB }, { now: NOW }));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;") && !html.includes("<b>x</b>"));
  assert.ok(html.includes("○ booking"));
  assert.match(adminSetupHTML(null), /Not available/);
});

// ---------- Stored (migration 0208) ----------

await test("planChange: 1 to 8 items of the menu, each once, an id or {item, why}; the why one line and cut; null is the default again", () => {
  assert.deepEqual(planChange(["site", { item: "booking", why: "  customers\nbook by phone " }, { item: "phone" }]), { items: [{ item: "site" }, { item: "booking", why: "customers book by phone" }, { item: "phone" }] });
  assert.deepEqual(planChange(null), { items: null });
  assert.deepEqual(planChange([]), { items: [] }, "no plan: a holding, an internal tool");
  assert.match((planChange("site") as any).error, /up to 8/);
  assert.match((planChange(SETUP_ITEM_IDS.slice(0, 9)) as any).error, /at most 8/);
  assert.match((planChange(["site", "tiktok-shop"]) as any).error, /"tiktok-shop" isn't on the menu\. The menu: site, form, /);
  assert.match((planChange([{ item: "__proto__" }]) as any).error, /isn't on the menu/);
  assert.match((planChange([{ why: "x" }]) as any).error, /null isn't on the menu/);
  assert.match((planChange(["site", { item: "site", why: "again" }]) as any).error, /site twice/);
  assert.match((planChange(["site", "payments", "orders"]) as any).error, /payments or orders, not both/);
  assert.equal(((planChange([{ item: "ads", why: "w".repeat(500) }]) as any).items[0].why as string).length, 120);
  assert.deepEqual(planChange([{ item: "ads", why: { a: 1 } }]), { items: [{ item: "ads" }] }, "a why that isn't text: none");
  assert.equal(Array.from((planChange([{ item: "ads", why: "😀".repeat(200) }]) as any).items[0].why as string).length, 120, "whole emoji");
  assert.ok((planChange([{ item: { deep: "x".repeat(10_000) } }]) as any).error.length < 600, "a huge item isn't echoed");
});

await test("savePlan, hideItem, readPlans, planOf: the AI's plan over the whole list, a click per item and its undo, the default otherwise; a company not found isn't there", async () => {
  main.exec(`UPDATE "company" SET name = 'Canal Cuts' WHERE id = 'c1'`);
  let plans = await readPlans(DB, ["c1", "c3", "nope"]);
  assert.deepEqual([...plans.keys()].sort(), ["c1", "c3"]);
  assert.deepEqual(plans.get("c1"), { items: defaultPlan("salon"), by: "default", source: null, at: null, hidden: {} });
  assert.ok(plans.get("c3")!.items.some((p) => p.item === "orders"), "the default where Stripe takes no businesses");
  assert.deepEqual(await savePlan(DB, "c1", [{ item: "booking", why: "customers book by phone" }, { item: "whatsapp" }], "routine", NOW), { ok: true });
  plans = await readPlans(DB, ["c1"]);
  assert.deepEqual(plans.get("c1"), { items: [{ item: "booking", why: "customers book by phone" }, { item: "whatsapp" }], by: "ai", source: "routine", at: new Date(NOW).toISOString(), hidden: {} });
  assert.deepEqual(await hideItem(DB, "c1", "whatsapp", true, NOW), { ok: true });
  assert.deepEqual(await hideItem(DB, "c1", "ads", true, NOW), { ok: true });
  assert.deepEqual((await readPlans(DB, ["c1"])).get("c1")!.hidden, { whatsapp: new Date(NOW).toISOString(), ads: new Date(NOW).toISOString() });
  assert.deepEqual(await hideItem(DB, "c1", "ads", false), { ok: true });
  assert.deepEqual(await hideItem(DB, "c1", "nope\"]", true), { error: "Not an item of the menu." });
  assert.match((await hideItem(DB, "nope", "ads", true) as any).error, /No such company/);
  assert.match((await savePlan(DB, "nope", ["site"], "founder") as any).error, /No such company/);
  assert.match((await savePlan(DB, "c1", ["site", "site"], "founder") as any).error, /site twice/, "savePlan checks again");
  const one = (await planOf({ DB }, { id: "c1", user_id: "u1" }))!;
  assert.equal(one.line, "○ booking: customers book by phone · – whatsapp: not for us");
  assert.deepEqual([one.by, one.source], ["ai", "routine"]);
  assert.equal(await planOf({ DB }, { id: "nope", user_id: "u1" }), null);
  // The type's default channels never touch an AI's plan: its socials without channels (stored before they were asked), or with its own
  for (const own of [[{ item: "socials" }], [{ item: "socials", why: "w", channels: [{ channel: "x", need: "personal" }] }]]) {
    main.prepare(`UPDATE "company" SET setup_plan = ? WHERE id = 'c1'`).run(JSON.stringify(own));
    assert.deepEqual((await readPlans(DB, ["c1"])).get("c1")!.items, own);
  }
  // The whole undone: back to the default, the clicks kept
  await hideItem(DB, "c1", "whatsapp", false);
  assert.equal(q1("SELECT setup_hidden AS h FROM company WHERE id = 'c1'").h, null, "nothing hidden: no JSON left");
  await savePlan(DB, "c1", null, "founder");
  assert.deepEqual(q1("SELECT setup_plan, setup_source, setup_at FROM company WHERE id = 'c1'"), { setup_plan: null, setup_source: null, setup_at: null });
  assert.equal((await readPlans(DB, ["c1"])).get("c1")!.by, "default");
  // A stored item the menu no longer has is left out; a broken row is the default
  main.exec(`UPDATE "company" SET setup_plan = '[{"item":"fax"},{"item":"phone","why":"x"}]', setup_hidden = '{"fax":"x","phone":1}' WHERE id = 'c1'`);
  assert.deepEqual((await readPlans(DB, ["c1"])).get("c1")!.items, [{ item: "phone", why: "x" }]);
  assert.deepEqual((await readPlans(DB, ["c1"])).get("c1")!.hidden, {});
  main.exec(`UPDATE "company" SET setup_plan = '{', setup_hidden = NULL WHERE id = 'c1'`);
  assert.equal((await readPlans(DB, ["c1"])).get("c1")!.by, "default");
  // A broken click list: read as none, and the next click starts it again
  for (const bad of ["{", "[1]"]) {
    main.prepare(`UPDATE "company" SET setup_hidden = ? WHERE id = 'c1'`).run(bad);
    assert.deepEqual(await hideItem(DB, "c1", "ads", true, NOW), { ok: true }, bad);
    assert.deepEqual((await readPlans(DB, ["c1"])).get("c1")!.hidden, { ads: new Date(NOW).toISOString() }, bad);
  }
  // No plan (a holding): its own, empty
  assert.deepEqual(await savePlan(DB, "c1", [], "founder", NOW), { ok: true });
  const none = (await planOf({ DB }, { id: "c1", user_id: "u1" }))!;
  assert.deepEqual([none.items, none.by, none.line], [[], "ai", ""]);
  main.exec(`UPDATE "company" SET setup_plan = NULL, setup_source = NULL, setup_at = NULL, setup_hidden = NULL WHERE id = 'c1'`);
});

await test("before migration 0208: every company its default, a write says it isn't on yet", async () => {
  const old = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && f < "0208").sort()) old.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  old.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u', 'U', 'u@example.com', 1, '', ''); INSERT INTO "company" (id, user_id, name, method, slug, created_at) VALUES ('c', 'u', 'C', 'describe', 'c', '')`);
  const OLD = { prepare: (q: string) => ({ bind: (...a: any[]) => ({ all: async () => ({ results: old.prepare(q).all(...a.map(conv)) }), run: async () => ({ meta: { changes: Number(old.prepare(q).run(...a.map(conv)).changes) } }) }) }) } as unknown as D1Database;
  assert.equal((await readPlans(OLD, ["c"])).get("c")!.by, "default");
  assert.match((await savePlan(OLD, "c", [{ item: "site" }], "founder") as any).error, /isn't on yet/);
  assert.deepEqual(await savePlan(OLD, "c", "nope", "founder"), planChange("nope"), "refused before it is tried");
  assert.match((await hideItem(OLD, "c", "site", true) as any).error, /isn't on yet/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
