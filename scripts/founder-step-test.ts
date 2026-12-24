// founder-step.ts: the milestones from what other tables hold, the one next
// step, the hourly run, /admin/stuck and the dashboard's "Next" line. D1 on
// Node's SQLite with the real migrations.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { aiStepOf, alive, dashboardPlace, dmLinks, DMS_AGAIN_DAYS, DMS_DAYS, DMS_FROM, messagesMade, messagesOut, withMessages, dashboardStep, firstPostOut, firstPostWaits, founderStepTick, localOrdersRead, founders, placeNow, placeOf, stepPastPosts, refreshOwner, refreshStep, setupOf, setupOpen, SETUP_WORDS, stepLater, stepOfId, stuckReport, STEPS, type Milestones, type Now } from "../src/platform/founder-step";
import { connectPage, connectPost } from "../src/platform/connect-setup";
import { mcpInstructions, NEXT_STEP_LINE, SKILLS_FIRST_LINE, setupLine } from "../src/mcp/mcp";
import { connectBody, CONNECT_CSS } from "../src/platform/pages/connect-rows";
import { signedInPage } from "../src/platform/pages/account-pages";
import { BRANDS, brandText } from "../src/platform/brand";
import { recordFunnel } from "../src/platform/paywall";
import { adminStuckHTML } from "../src/platform/pages/admin-stuck";
import { companyPageHTML, dashboardHTML } from "../src/platform/pages/account-pages";
import { companyFunnelFacts } from "../src/platform/source-funnel";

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
let asked = 0;
const conv = (a: unknown) => (a === undefined ? null : a);
const stmt = (q: string, args: any[] = []): any => ({
  bind: (...a: unknown[]) => stmt(q, a.map(conv)),
  first: async () => ((r) => (r ? { ...r } : null))((main.prepare(q).all(...args) as any[])[0]),
  all: async () => (asked++, { results: (main.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
  run: async () => ({ success: true, results: [], meta: { changes: Number(main.prepare(q).run(...args).changes) } })
});
const DB = { prepare: (q: string) => stmt(q), batch: async (s: any[]) => Promise.all(s.map((x) => x.all())) } as unknown as D1Database;
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
const facts: Record<string, object> = {};
const env = { DB, COMPANY_DO: { idFromName: (id: string) => id, get: (id: string) => ({ funnelFacts: async () => facts[id] ?? { live: false, signup: false } }) } } as any;

const NOW = Date.parse("2026-12-20T12:00:00Z");
const D = 86400_000;
const at = (days: number) => new Date(NOW - days * D).toISOString();
/** A row with what it needs: NOT NULL columns not given get "" or 0 */
function put(table: string, row: Record<string, unknown>) {
  const cols = main.prepare(`PRAGMA table_info("${table}")`).all() as any[];
  const all: Record<string, unknown> = {};
  for (const c of cols) if (c.name in row) all[c.name] = row[c.name];
    else if (c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type))) all[c.name] = /INT|REAL/i.test(c.type) ? 0 : "";
  for (const k of Object.keys(row)) assert.ok(k in all, `${table}.${k}`);
  main.prepare(`INSERT INTO "${table}" (${Object.keys(all).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`).run(...(Object.values(all) as any[]));
}
const user = (id: string, days: number) => put("user", { id, name: id.toUpperCase(), email: `${id}@example.com`, createdAt: at(days), updatedAt: at(days) });
const grant = (u: string, days: number, o: object = {}) => put("mcp_grant", { id: `g-${u}`, user_id: u, preset: "full", client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata", client_name: "Claude", created_at: at(days), ...o });
let calls = 0;
const call = (u: string, tool: string, days: number, o: object = {}) => put("mcp_call", { id: ++calls, at: at(days), company_id: `c-${u}`, grant_id: `g-${u}`, client_name: "Claude", tool, ok: 1, ms: 5, ...o });
const company = (u: string, days: number) => put("company", { id: `c-${u}`, user_id: u, name: `${u} co`, method: "describe", slug: u, created_at: at(days) });
const live = (u: string, days: number) => (put("funnel_event", { user_id: u, kind: "site_live", feature: "site", first_at: at(days), last_at: at(days), hits: 1 }), put("company_app", { company_id: `c-${u}`, name: "site", live: 1 }));
const step = async (u: string) => (await founders(env, { user: u, now: NOW })).get(u)!;

const none: Now = { connected: true, company: true, live: true, listed: false, member: false, paying: false, card: false, visitors: 5, ideasStopped: false };
// (past the messages to people they know: 10 visitors or a sign-up; their own test below)
const all: Milestones = { signedUp: at(20), connected: at(19), used: at(19), company: at(19), live: at(18), form: at(17), firstTen: at(17) };

await test("the one step: online first, then get seen (the accounts, the first posts), the form, what they began, daily ideas, payments", () => {
  const go = (m: Milestones, n: Partial<Now> = {}) => placeOf({ ...all, ...m }, { ...none, ...n }, { now: NOW, waitlist: true }).step;
  assert.equal(go({}, { connected: false }), "connect");
  assert.equal(go({}, { connected: false, company: false, live: false }), "wait");
  assert.equal(placeOf(all, { ...none, connected: false, company: false }, { now: NOW, waitlist: false }).step, "connect");
  assert.equal(go({ used: undefined }), "ask");
  assert.equal(go({}, { company: false, live: false }), "company");
  assert.equal(go({}, { company: false, live: false, member: true }), null);
  assert.equal(go({}, { live: false }), "live");
  // Live: the social accounts first (Jan, 16 Dec 2026), before the form and payments
  assert.equal(go({ form: undefined }), "social");
  assert.equal(go({}), "social");
  assert.equal(go({ socialAsked: at(5) }), "social");
  // Halfway through Stripe's form: that first
  assert.equal(go({}, { paying: true }), "payForm");
  assert.equal(go({ payForm: at(5) }), "payForm");
  assert.equal(go({ payForm: at(5), payDone: at(4) }), "social");
  // Connected: the first posts, for a week at most; the rest never waits for one
  assert.equal(go({ socialAsked: at(5), social: at(4) }), "post");
  assert.equal(go({ social: at(4), postProposed: at(4) }), "post");
  assert.equal(go({ social: at(8), form: undefined }), "form");
  assert.equal(go({ social: at(8) }), "ideas");
  assert.equal(go({ social: at(8), ideasOn: at(1) }), "pay");
  const seen: Milestones = { social: at(16), posted: at(15) };
  assert.equal(go({ ...seen, form: undefined }), "form");
  assert.equal(go(seen), "ideas");
  assert.equal(go(seen, { paying: true }), "payForm");
  assert.equal(go({ ...seen, payForm: at(5) }), "payForm");
  // Stripe is checking: nothing for them to do there
  assert.equal(go({ ...seen, payForm: at(5), payDone: at(4) }), "ideas");
  assert.equal(go({ ...seen, payForm: at(5), payDone: at(4), payReady: at(4) }), "offer");
  assert.equal(go({ ...seen, payForm: at(5), payDone: at(4), payReady: at(4), offer: at(3) }), "ideas");
  assert.equal(go({ ...seen, ideasOn: at(1) }), "pay");
  assert.equal(go(seen, { ideasStopped: true }), "pay");
  assert.equal(go({ ...seen, ideasOn: at(2), payForm: at(2), payDone: at(2), payReady: at(2), offer: at(1) }), null);
  // Asking what payments are isn't starting them
  assert.equal(go({ ...seen, payAsked: at(5) }), "ideas");
  assert.equal(go({}, { paywall: at(2) }), "card");
  assert.equal(go({}, { paywall: at(2), card: true }), "social");
  assert.equal(go({ payForm: at(5) }, { paywall: at(2) }), "card", "the card gate before Stripe's form");
  assert.equal(go({}, { paywall: at(40) }), "social");
  // An open invite and nothing of their own: accept it first
  assert.equal(go({}, { connected: false, company: false, live: false, invited: at(1) }), "invite");
  assert.equal(go({}, { invited: at(1) }), "social");
});

await test("the first post on the first day (Jan, 19 Dec 2026): before the page for a business they had already, an hour after the company for an idea; once; then the old order", () => {
  const H = 1 / 24;
  // A company made and an AI connected today
  const go = (m: Milestones, n: Partial<Now> = {}) => placeOf({ signedUp: at(0.3), connected: at(0.25), used: at(0.2), company: at(0.2), ...m }, { ...none, live: false, since: at(0.25), called: at(0.01), ...n }, { now: NOW, waitlist: true }).step;
  assert.equal(go({}), "social", "an idea whose page isn't up after an hour");
  assert.equal(go({ company: at(0.5 * H) }), "live", "an idea in its first hour: the page first");
  assert.equal(go({ company: at(0.5 * H) }, { existing: true }), "social", "a business they had already: at once");
  assert.equal(go({ company: at(0.5 * H), live: at(0.1 * H) }, { live: true }), "social", "the page is up: before daily ideas");
  // Connected: the post itself; out: the old order
  assert.equal(go({ social: at(0.1) }), "post");
  assert.equal(go({ social: at(0.1), posted: at(0.05) }), "live");
  // (live: the messages to people they know first, as for any page under 10 visitors and no sign-up)
  assert.equal(go({ live: at(0.1), social: at(0.1), posted: at(0.05) }, { live: true }), "dms");
  // Asked, not connected: it never holds up the rest
  assert.equal(go({ socialAsked: at(0.1) }), "live");
  assert.equal(go({ live: at(0.1), socialAsked: at(0.1) }, { live: true }), "dms");
  // A day on, the old order; an AI connected today to an older company: its first day
  assert.equal(go({ company: at(2), connected: at(1.5) }), "live");
  // The AI connected again (or another one): not a new first day
  assert.equal(go({ company: at(200), connected: at(199) }, { since: at(0.1) }), "live");
  assert.equal(go({ company: at(200), connected: at(199), live: at(190), form: at(180), social: at(150), firstTen: at(170), payReady: at(2) }, { since: at(0.1), live: true }), "offer");
  // "Later" on the dashboard: the step after it, until the later is over
  const later = (step: string, until = at(-20)) => ({ later: { step, until } });
  assert.equal(go({}, later("social")), "live");
  assert.equal(go({ live: at(0.1) }, { live: true, ...later("social") }), "dms");
  assert.equal(go({ social: at(0.1) }, later("social")), "post", "connected after all: the post");
  assert.equal(go({ social: at(0.1) }, later("post")), "live");
  assert.equal(go({}, later("social", at(0.01))), "social");
  // Then "later" to the step after it, the same day: the post doesn't come back (only the last "later" is kept)
  assert.equal(go({}, later("live", at(-20.95))), "live");
  assert.equal(go({ social: at(0.1) }, later("live", at(-20.95))), "live");
  // An idea's page is asked before the post, in the first hour: "later" to it then, and the post still comes; a business they had already was past the post
  const early = { company: at(2 * H), used: at(2 * H) };
  assert.equal(go(early, { ...later("live", at(-21 + 1.5 * H)), since: at(2 * H) }), "social");
  assert.equal(go(early, { ...later("live", at(-21 + 1.5 * H)), since: at(2 * H), existing: true }), "live");
  // A page built and still a preview (19 Dec: page and form tested, Stripe done, then sent to a post without it): live first, then the post with its link
  for (const existing of [true, false]) {
    assert.equal(go({ form: at(0.1) }, { existing, preview: true }), "live");
    assert.equal(go({ social: at(0.1) }, { existing, preview: true }), "live", "connected already: still the page first");
    assert.equal(go({ live: at(0.05) }, { existing, live: true }), "social", "live: the post");
    assert.equal(go({}, { existing, preview: true, live: true }), "social", "live, with a newer preview");
    assert.equal(go({ live: at(0) }, { existing, preview: true }), "social", "put live just now, its row not written yet");
    assert.equal(go({}, { existing, preview: true, ...later("live", at(-20.95)) }), "live", "later to the page: past the post (the dashboard shows nothing)");
    assert.equal(go({}, { existing, preview: true, ...later("live", at(0.01)) }), "live", "the later is over");
    assert.equal(go({}, { existing, preview: true, ...later("social") }), "live");
  }
  // One said before the first day, or to the card before it: the post is still there
  assert.equal(go({}, later("live", at(-5))), "social");
  assert.equal(go({}, later("card", at(-20.95))), "social");
  // A client's company: never a post from the maker's own accounts first
  assert.equal(go({}, { client: true }), "live");
  assert.equal(go({ company: at(200) }), "social");
  // Not before a card they need or Stripe's form half done
  assert.equal(go({ live: at(0.1) }, { live: true, paywall: at(0.1) }), "card");
  assert.equal(go({ live: at(0.1), payForm: at(0.1) }, { live: true }), "payForm");
  assert.equal(go({}, { company: false }), "company");
  // Their AI shows the post and asks; the dashboard has its own short line
  const ai = aiStepOf("social", { origin: "https://openpolsia.com" })!;
  assert.match(ai.next, /the finished post itself.*"Shall we put this on your LinkedIn\?".*It goes out once they approve it, or under a posting rule they turned on/);
  assert.doesNotMatch(ai.next, /\b(write it|show it|then ask|always|must)\b/i, "what helps, not an order");
  assert.match(ai.yes!, /^connect that one account, then make this post a card/);
  assert.equal(stepOfId("social")!.next, "Put out your first post.");
});

await test("daily ideas early (Jan, 18 Dec 2026): for 3 days once the page is live (or first offered), before the accounts; never once tried, on or said no; nothing half done waits for it", () => {
  // A page live a day ago (its form tested since), their AI at work today
  const go = (m: Milestones, n: Partial<Now> = {}) => placeOf({ ...all, live: at(1), form: at(0.5), ...m }, { ...none, called: at(0.1), ...n }, { now: NOW, waitlist: true }).step;
  assert.equal(go({}), "ideas");
  assert.equal(go({ form: undefined }), "ideas");
  assert.equal(go({ live: at(4), form: undefined }), "social", "past the 3 days: the old order");
  assert.equal(go({ live: at(4) }), "social", "from the first sign of the page");
  assert.equal(go({}, { called: at(4) }), "social", "their AI not at work: not now");
  assert.equal(go({}, { called: undefined }), "social");
  assert.equal(go({ live: at(0), form: at(5) }), "social", "a page live from before it was recorded: its form says when");
  assert.equal(go({ ideasOffered: at(5) }), "social", "offered before, days ago");
  assert.equal(go({ live: at(1), ideasTried: at(0.5) }), "social");
  assert.equal(go({ live: at(1), ideasOn: at(0.5) }), "social");
  assert.equal(go({ live: at(1) }, { ideasStopped: true }), "social");
  // Not before what is more urgent
  assert.equal(go({ live: at(1) }, { live: false }), "live");
  assert.equal(go({ live: at(1) }, { company: false, live: false }), "company");
  assert.equal(go({ live: at(1), used: undefined }), "ask");
  assert.equal(go({ live: at(1) }, { paywall: at(0.5) }), "card");
  assert.equal(go({ live: at(1), payForm: at(0.5) }), "payForm");
  // Its own line for the founder's AI; the dashboard keeps its own button (no Next line)
  assert.deepEqual(aiStepOf("ideas", { origin: "https://openpolsia.com" }), { id: "ideas", next: "Every morning, your next step by email.", yes: "turn on my daily ideas." });
});

await test("messages to people they know (Jan, 24 Dec 2026): once the page is live, until 10 visitors or a sign-up; once more two days on, for a week; payments wait for it, what they began doesn't", () => {
  const under: Milestones = { ...all, firstTen: undefined };
  const go = (m: Milestones, n: Partial<Now> = {}, posts?: boolean) => placeOf({ ...under, ...m }, { ...none, ...n }, { now: NOW, waitlist: true, posts }).step;
  assert.equal(go({}), "dms");
  assert.equal(go({ form: undefined }), "dms");
  assert.equal(go({}, { live: false }), "live");
  // What is half done, or needed first, still comes first
  assert.equal(go({}, { paywall: at(1) }), "card");
  assert.equal(go({}, { paying: true }), "payForm", "they asked for payments");
  // Written: the old order, then once more two days on (a new message or an ad ends it), for a week
  assert.equal(go({ dms: at(0.5) }), "social");
  assert.equal(go({ dms: at(DMS_AGAIN_DAYS + 0.1) }), "dmsAgain");
  assert.equal(go({ dms: at(DMS_AGAIN_DAYS + 0.1), dmsAgain: at(0.1) }), "social");
  assert.equal(go({ dms: at(DMS_AGAIN_DAYS + 7.1) }), "social");
  // Done: 10 visitors or a sign-up (or a payment); a client's company and an edition without share links never
  for (const m of [{ firstTen: at(1) }, { paid: at(1) }]) assert.equal(go(m), "social", JSON.stringify(m));
  assert.equal(go({}, { client: true }), "social");
  assert.equal(go({}, {}, false), "ideas");
  assert.equal(go({ dms: at(DMS_AGAIN_DAYS + 0.1) }, {}, false), "ideas");
  // Payments wait for it: no offer, no Get paid; then as before
  const done: Milestones = { social: at(16), posted: at(15), ideasOn: at(1), dms: at(12) };
  assert.equal(go(done), null);
  assert.equal(go(done, { noStripe: true }), null);
  assert.equal(go({ ...done, firstTen: at(1) }), "pay");
  assert.equal(go({ ...done, firstTen: at(1), payForm: at(5), payDone: at(4), payReady: at(4) }), "offer");
  // Stripe ready already (they began payments): the messages first, then the offer at once, never nothing (review of #943)
  const ready: Milestones = { payForm: at(5), payDone: at(4), payReady: at(4) };
  assert.equal(go(ready), "dms");
  assert.equal(go({ ...ready, dms: at(0.5) }), "offer", "right after the messages, before the rest");
  assert.equal(go({ ...ready, dms: at(DMS_AGAIN_DAYS + 0.1) }), "dmsAgain");
  assert.equal(go({ ...ready, dms: at(DMS_AGAIN_DAYS + 0.1), dmsAgain: at(0.1) }), "offer");
  assert.equal(go({ ...done, ...ready }), "offer");
  assert.equal(go({ ...done, ...ready, offer: at(1) }), null);
  // Without share links (Claude's directory): no messages and nothing held back: Get paid and the offer as before (review of #943)
  assert.equal(go(done, {}, false), "pay");
  assert.equal(go(done, { noStripe: true }, false), "order");
  assert.equal(go({ ...done, ...ready }, {}, false), "offer");
  // For DMS_DAYS: from the first sign of the page live, or from when the step came (DMS_FROM); then the rest, so a no never holds back the form test
  const from = Date.parse(DMS_FROM);
  const iso = (t: number) => new Date(t).toISOString();
  const later = (m: Milestones, t: number) => placeOf({ ...under, ...m }, none, { now: t, waitlist: true }).step;
  const seen = { social: at(9), posted: at(8), form: undefined };
  assert.equal(later(seen, from + (DMS_DAYS - 0.1) * D), "dms", "live before the step came: from DMS_FROM");
  assert.equal(later(seen, from + (DMS_DAYS + 0.1) * D), "form");
  const lv = from + 20 * D;
  const fresh = { ...seen, live: iso(lv), visitor: undefined };
  assert.equal(later(fresh, lv + (DMS_DAYS - 0.1) * D), "dms");
  assert.equal(later(fresh, lv + (DMS_DAYS + 0.1) * D), "form", "not written in a week: the form test comes");
  assert.equal(later({ ...fresh, ideasOn: iso(lv), social: iso(lv), posted: iso(lv), form: iso(lv) }, lv + (DMS_DAYS + 0.1) * D), null, "and payments still wait for the goal");
  // Nobody has seen the page: said so
  assert.match(placeOf(under, { ...none, visitors: 0 }, { now: NOW }).reason!, /nobody has seen/);
  // Their AI: the three messages, each with its own link, sent by the founder; the dashboard's line short
  const ai = aiStepOf("dms", { origin: "https://openpolsia.com" })!;
  assert.equal(ai.next, "Write 3 short messages for people you know, each with its own link.");
  assert.match(ai.yes!, /friends and family.*niche.*group or community.*socialMedia shareLinks, channels dm-friends, dm-niche, dm-group.*from my own phone\. Never send them for me\.$/);
  assert.match(aiStepOf("dmsAgain", { origin: "https://openpolsia.com" })!.yes!, /what my messages brought.*one new, different message.*dm-2.*run-ads skill; nothing starts without my yes/);
  // The call that makes the links
  assert.ok(dmLinks("shareLinks", { channels: ["dm-friends", "dm-niche"] }) && dmLinks("shareLinks", { channels: [" DM-2"] }));
  for (const [tool, args] of [["shareLinks", { channels: ["x"] }], ["shareLinks", {}], ["shareLinks", null], ["writeFile", { channels: ["dm-friends"] }]] as const) assert.ok(!dmLinks(tool, args), `${tool} ${JSON.stringify(args)}`);
});

await test("messages from the tables: links made (shareLinks, a dm-* channel), once more a day or more on (or an ad), 10 visitors or a form sent; what they brought in their AI's step and the daily ideas", async () => {
  user("dee", 10), grant("dee", 9), company("dee", 9), live("dee", 8), call("dee", "testAppWrite", 8);
  // (the call's own channels, kept by mcp.ts: messagesMade; its logged arguments don't count, they may be cut)
  call("dee", "shareLinks", 6, { args: '{"channels":["dm-friends","dm-niche"]}' });
  assert.equal((await step("dee")).companies.get("c-dee")!.place.step, "dms");
  await messagesMade(DB, "dee", "c-dee", at(5));
  await messagesMade(DB, "dee", "c-dee", at(4.5));
  let d = (await step("dee")).companies.get("c-dee")!;
  assert.deepEqual([d.milestones.dms, d.milestones.dmsAgain, d.place.step], [at(5), undefined, "dmsAgain"], "the same day: not once more");
  // Only an ad that started counts: an ad campaign call, a draft or a discarded one don't (review of #943)
  call("dee", "adCampaign", 3.5);
  const ad = (id: string, o: object) => put("ad_campaign", { id, company_id: "c-dee", network: "google", name: id, status: "draft", spec: "{}", spec_hash: "h", daily_budget_cents: 500, total_cap_cents: 5000, fee_bps: 1000, created_at: at(4), updated_at: at(4), ...o });
  ad("ad-draft", {});
  ad("ad-closed", { status: "closed", closed_at: at(3.5) });
  ad("ad-early", { status: "active", launched_at: at(4.9) });
  assert.equal((await step("dee")).companies.get("c-dee")!.place.step, "dmsAgain", "a call, a draft, a discarded one, or one that started the same day: not");
  ad("ad-live", { status: "active", launched_at: at(3) });
  d = (await step("dee")).companies.get("c-dee")!;
  assert.deepEqual([d.milestones.dmsAgain, d.place.step], [at(3), "social"]);
  await messagesMade(DB, "dee", "c-dee", at(2));
  assert.equal((await step("dee")).companies.get("c-dee")!.milestones.dmsAgain, at(3), "the first");
  // 10 visitors, the days added up; or a form a person sent
  const day = (n: number) => at(n).slice(0, 10);
  put("company_traffic_day", { company_id: "c-dee", day: day(4), visitors: 4, signups: 0, updated_at: at(4) });
  put("company_traffic_day", { company_id: "c-dee", day: day(3), visitors: 5, signups: 0, updated_at: at(3) });
  assert.equal((await step("dee")).companies.get("c-dee")!.milestones.firstTen, undefined);
  put("company_traffic_day", { company_id: "c-dee", day: day(2), visitors: 1, signups: 0, updated_at: at(2) });
  assert.equal((await step("dee")).companies.get("c-dee")!.milestones.firstTen, day(2) + "T00:00:00.000Z");
  user("fay", 10), grant("fay", 9), company("fay", 9), live("fay", 8);
  put("company_traffic_day", { company_id: "c-fay", day: day(6), visitors: 1, signups: 1, updated_at: at(6) });
  assert.equal((await step("fay")).companies.get("c-fay")!.milestones.firstTen, day(6) + "T00:00:00.000Z");
  // A page live long ago: a day with visitors or a form before what company_traffic_day keeps is past the goal (review of #943)
  user("gus", 90), grant("gus", 89), company("gus", 89), live("gus", 88), call("gus", "whoami", 1);
  const keep = (m: Milestones) => (main.exec(`DELETE FROM founder_step WHERE user_id = 'gus'`), put("founder_step", { user_id: "gus", step: "dms", milestones: "{}", companies: JSON.stringify({ "c-gus": { step: "dms", m } }), updated_at: at(1) }));
  keep({ visitor: at(60) });
  let g = (await step("gus")).companies.get("c-gus")!;
  assert.deepEqual([g.milestones.firstTen, g.place.step === "dms"], [at(60), false]);
  keep({ form: at(55) });
  assert.equal((await step("gus")).companies.get("c-gus")!.milestones.firstTen, at(55));
  keep({ visitor: at(10) });
  g = (await step("gus")).companies.get("c-gus")!;
  assert.deepEqual([g.milestones.firstTen, g.place.step], [undefined, "dms"], "still kept: counted, not assumed");
  main.exec(`DELETE FROM founder_step WHERE user_id = 'gus'; DELETE FROM company_app WHERE company_id = 'c-gus'; DELETE FROM mcp_call WHERE grant_id = 'g-gus'; DELETE FROM mcp_grant WHERE user_id = 'gus'; DELETE FROM "company" WHERE user_id = 'gus'; DELETE FROM "user" WHERE id = 'gus'`);

  // What they brought: in the step for their AI while they are out and under the goal, for as long as visits are counted
  const counts = { "dm-friends": { clicks: 4, signups: 1 }, "dm-niche": { clicks: 0, signups: 0 }, "dm-group": { clicks: 0, signups: 0 } };
  const asked: string[] = [];
  const e = { DB, COMPANY_DO: { idFromName: (id: string) => id, get: (id: string) => ({ funnelFacts: async () => (asked.push(id), { live: true, signup: false, messages: counts }) }) } } as any;
  const s = aiStepOf("social", { origin: "https://openpolsia.com" })!;
  const w = await withMessages(e, s, { dms: at(2) }, "c-dee", NOW);
  assert.deepEqual(w.messages, { since: day(2), links: { "dm-friends": { visits: 4, signups: 1 }, "dm-niche": { visits: 0, signups: 0 }, "dm-group": { visits: 0, signups: 0 } }, goal: "ten visitors or a first sign-up", say: w.messages!.say });
  assert.match(w.messages!.say, /^Once in this chat, before the question/);
  assert.deepEqual(asked, ["c-dee"]);
  for (const m of [{}, { dms: at(2), firstTen: at(1) }, { dms: at(2), paid: at(1) }, { dms: at(15) }]) assert.equal(await withMessages(e, s, m, "c-dee", NOW), s, JSON.stringify(m));
  const slow = { DB, COMPANY_DO: { idFromName: (id: string) => id, get: () => ({ funnelFacts: () => new Promise(() => {}) }) } } as any;
  assert.equal(await withMessages(slow, s, { dms: at(2) }, "c-dee", NOW), s, "not read in time: as it was");
  // The daily ideas: the companies whose messages are out, from the hourly row
  await founderStepTick(env, NOW);
  assert.deepEqual([...(await messagesOut(DB, "dee", NOW))], [], "dee has 10 visitors");
  main.exec(`UPDATE founder_step SET companies = '{"c-dee":{"step":"social","m":{"dms":"${at(2)}"}},"c-x":{"step":"social","m":{"dms":"${at(20)}"}}}' WHERE user_id = 'dee'`);
  assert.deepEqual([...(await messagesOut(DB, "dee", NOW))], [["c-dee", at(2)]]);
  assert.deepEqual([...(await messagesOut(DB, "nobody", NOW))], []);
  main.exec(`DELETE FROM founder_step WHERE user_id IN ('dee', 'fay'); DELETE FROM company_traffic_day WHERE company_id IN ('c-dee', 'c-fay'); DELETE FROM funnel_event WHERE user_id IN ('dee', 'fay'); DELETE FROM ad_campaign WHERE company_id = 'c-dee'; DELETE FROM company_app WHERE company_id IN ('c-dee', 'c-fay'); DELETE FROM mcp_call WHERE grant_id IN ('g-dee', 'g-fay'); DELETE FROM mcp_grant WHERE user_id IN ('dee', 'fay'); DELETE FROM "company" WHERE user_id IN ('dee', 'fay'); DELETE FROM "user" WHERE id IN ('dee', 'fay')`);
});

await test("without posts (Claude's directory, mcp/editions.ts): the step that comes after them, never none because of them; the dashboard keeps its own", async () => {
  const go = (m: Milestones, n: Partial<Now> = {}) => [true, false].map((posts) => placeOf({ ...all, ...m }, { ...none, ...n }, { now: NOW, waitlist: true, posts }).step);
  assert.deepEqual(go({ form: undefined }), ["social", "form"]);
  assert.deepEqual(go({}), ["social", "ideas"]);
  assert.deepEqual(go({ ideasOn: at(1) }), ["social", "pay"]);
  assert.deepEqual(go({ ideasOn: at(1) }, { noStripe: true }), ["social", "order"]);
  assert.deepEqual(go({ form: undefined, social: at(2) }), ["post", "form"], "connected on the website");
  assert.deepEqual(go({ company: at(0.5), connected: at(0.6), live: at(0.4), form: undefined }), ["social", "form"], "the first day");
  assert.deepEqual(go({ form: undefined, social: at(9), posted: at(8) }), ["form", "form"]);
  assert.deepEqual(go({ live: undefined }, { live: false }), ["live", "live"]);
});

await test("voice: after a tested form, for a week, in Claude or Grok Bot; at once when they said it asks every time; done with both halves", () => {
  const go = (m: Milestones, n: Partial<Now> = {}) => placeOf({ ...all, social: at(19), posted: at(18), ...m }, { ...none, ai: "Claude", ...n }, { now: NOW, waitlist: true }).step;
  assert.equal(go({ form: at(2) }), "voice");
  assert.equal(go({ form: at(9) }), "ideas", "a week on: the next one");
  assert.equal(go({ form: at(2) }, { ai: "ChatGPT" }), "ideas");
  assert.equal(go({ form: at(2) }, { ai: "Claude Code" }), "ideas");
  assert.equal(go({ form: at(2), voice: at(1) }), "ideas");
  // Said (or seen), Confirm in the chat off: the other half, without asking again
  assert.equal(go({ form: at(2), allowSaid: at(1) }), "voiceConfirm");
  assert.equal(go({ form: at(2), allowSeen: at(1) }, { ai: "Grok Bot" }), "voiceConfirm");
  assert.equal(go({ form: at(2) }, { ai: "Grok" }), "ideas", "Grok (not Bot): no voice step");
  assert.equal(go({ form: at(2) }, { paying: true }), "payForm", "never in the middle of Stripe's form");
  assert.equal(go({ form: undefined }), "form");
  // "It asks me every time": straight after the first tool, before the company
  assert.equal(go({}, { company: false, live: false, help: { what: "asks:claude", at: at(1) } }), "voice");
  assert.equal(go({ allowSaid: at(1) }, { company: false, live: false, help: { what: "asks:claude", at: at(1) } }), "company");
});

await test("stuck: longer on it than it should take, and nothing done in three days; why", () => {
  // Connected, no post yet (post), or the first post out (form): since then
  const p = (m: Milestones, n: Partial<Now> = {}) => placeOf({ ...all, social: at(5), form: undefined, ...m }, { ...none, ...n }, { now: NOW });
  assert.deepEqual([p({ posted: at(2) }).step, p({ posted: at(2) }).stuck, p({ posted: at(2) }).since], ["form", false, at(2)]);
  assert.equal(p({ posted: at(9) }).stuck, true);
  assert.equal(p({ posted: at(9) }, { did: at(1) }).stuck, false);
  // Any tool call ends it, and "since" is the later of the step before and the last call or connection
  assert.deepEqual([p({ posted: at(9) }, { called: at(1) }).stuck, p({ posted: at(9) }, { called: at(5) }).since], [false, at(5)]);
  assert.equal(p({ posted: at(9) }, { called: at(5) }).stuck, true);
  assert.equal(p({ posted: at(9) }, { since: at(4) }).since, at(4));
  assert.deepEqual([p({}, { visitors: 0 }).step, p({}, { visitors: 0 }).stuck], ["post", true]);
  assert.match(p({}, { visitors: 0 }).reason!, /nobody has seen/);
  assert.equal(p({ posted: at(9) }, { visitors: 0 }).reason, null);
  const ask = (n: Partial<Now>) => p({ used: undefined }, { since: at(2), ...n }).reason!;
  assert.match(ask({}), /never came back/);
  assert.match(ask({ seen: at(1) }), /came back, no tool used/);
  assert.match(p({ posted: at(9) }, { help: { what: "asks:claude", at: at(1) } }).reason!, /they said: it asks every time/);
  assert.match(p({ posted: at(9) }, { error: "deployApp" }).reason!, /same error again and again: deployApp/);
});

await test("from the tables: each milestone on the day it first happened, the company's on its owner", async () => {
  user("ann", 10), grant("ann", 9, { seen_at: at(1) });
  call("ann", "whoami", 9), call("ann", "whoami", 3), company("ann", 8), live("ann", 7);
  put("company_traffic_day", { company_id: "c-ann", day: at(6).slice(0, 10), visitors: 1, signups: 0, updated_at: at(6) });
  put("company_traffic_day", { company_id: "c-ann", day: at(5).slice(0, 10), visitors: 4, signups: 1, updated_at: at(5) });
  call("ann", "stripeStatus", 6), call("ann", "setupPayments", 5);
  put("stripe_account", { company_id: "c-ann", mode: "live", account_id: "acct_1", created_at: at(4.5), updated_at: at(4) });
  put("stripe_account", { company_id: "c-ann", mode: "test", account_id: "acct_2", details_submitted: 1, charges_enabled: 1, created_at: at(4.5), updated_at: at(4) });
  for (const [mode, path, status, d] of [["test", "/v1/products", 200, 4], ["live", "/v1/payment_links", 400, 3], ["live", "/v1/customers", 200, 3]] as const) put("stripe_api_log", { company_id: "c-ann", mode, holder: "app", method: "POST", path, status, ms: 1, at: at(d) });
  // Someone in her team connects and calls too: only her own AI's calls are hers (so a builder's before a handover isn't)
  user("ben", 4), grant("ben", 3), put("company_member", { company_id: "c-ann", user_id: "ben", role: "member", created_at: at(3) });
  put("mcp_call", { id: ++calls, at: at(2), company_id: "c-ann", grant_id: "g-ben", client_name: "Claude", tool: "connectSocial", ok: 1, ms: 5 });
  const a = await step("ann");
  const day = (d: number) => at(d).slice(0, 10) + "T00:00:00.000Z";
  assert.deepEqual(a.milestones, { signedUp: at(10), connected: at(9), used: at(9), company: at(8), live: at(7), form: day(5), visitor: day(5), firstTen: day(5), payAsked: at(6), payForm: at(4.5), offerTest: at(4) });
  // Her last call was 3 days ago: since then, and not stuck yet
  // Halfway through Stripe's form: that before the social accounts
  assert.deepEqual([a.place.step, a.place.since, a.place.stuck], ["payForm", at(3), false]);
  assert.deepEqual([a.now.ai, a.now.seen, a.now.visitors, a.now.paying], ["Claude", at(1), 5, true]);
  const b = await step("ben");
  assert.deepEqual([b.place.step, b.milestones.company, b.milestones.socialAsked], [null, undefined, undefined]);
  // Verified, with both kinds of account
  main.exec(`UPDATE stripe_account SET details_submitted = 1, charges_enabled = 1 WHERE account_id = 'acct_1'`);
  put("stripe_shared_link", { ref: "r", company_id: "c-ann", account_id: "acct_9", url: "https://buy.stripe.com/x", name: "Tea", amount: 500, max_sales: 1, params: "{}", state: "on", created_at: at(1) });
  put("stripe_charge", { charge_id: "ch_1", company_id: "c-ann", mode: "live", currency: "eur", captured: 500, created_at: at(0.5), updated_at: at(0.5) });
  const c = (await step("ann")).milestones;
  assert.deepEqual([c.payDone, c.payReady, c.offer, c.paid], [at(0), at(0), at(1), at(0.5)]);
});

await test("the hourly run keeps what the tables forget, writes only what changed, skips evals and trials", async () => {
  put("social_account", { company_id: "c-ann", network: "x", account_id: "1", token_enc: "x", connected_at: at(1.5), updated_at: at(1) });
  facts["c-ann"] = { live: true, signup: true, postAt: at(1.4), postedAt: null };
  user("eva", 2), main.exec(`UPDATE "user" SET email = 'trial-1@trial.invalid' WHERE id = 'eva'`);
  user("wim", 3), put("waitlist_contact", { user_id: "wim" }), user("old", 90);
  const r = await founderStepTick(env, NOW);
  assert.deepEqual([r.people, r.written], [4, 4]);
  assert.equal((await founderStepTick(env, NOW)).written, 0);
  main.exec(`DELETE FROM mcp_call; DELETE FROM stripe_api_log`);
  const m = (await step("ann")).milestones;
  assert.deepEqual([m.used, m.offerTest, m.payDone, m.postProposed, m.socialAsked], [at(9), at(4), at(0), at(1.4), at(1.5)]);
  assert.equal((await step("wim")).place.step, "wait");
  assert.equal((await step("wim")).place.reason, null);
  assert.match((await step("old")).place.reason!, /never saw the waiting list/);
});

await test("a live redirect is live; a year without a sign of life isn't kept (unless live or connected)", async () => {
  user("rex", 400), company("rex", 399), put("company_app", { company_id: "c-rex", name: "site", live: 2 });
  const r = await step("rex");
  assert.equal(r.now.live, true);
  assert.equal(alive(r, NOW), true);
  assert.equal(alive({ milestones: { signedUp: at(400), company: at(399) }, now: { ...r.now, live: false, connected: false } }, NOW), false);
  assert.equal(alive({ milestones: { signedUp: at(400) }, now: { ...r.now, live: false, connected: false, called: at(3) } }, NOW), true);
  main.exec(`DELETE FROM company_app WHERE company_id = 'c-rex'`);
  main.exec(`INSERT INTO founder_step (user_id, step, milestones, updated_at) VALUES ('rex', 'live', '{"signedUp":"${at(400)}"}', '${at(300)}')`);
  const t = await founderStepTick(env, NOW + 120_000);
  assert.equal(t.dropped, 1);
  assert.equal(main.prepare(`SELECT COUNT(*) AS n FROM founder_step WHERE user_id = 'rex'`).get()!.n, 0);
});

await test("the dashboard reads the kept step (worked out now for who has none); later hides it three weeks", async () => {
  main.exec(`UPDATE founder_step SET step = 'form' WHERE user_id = 'ann'`);
  assert.equal(await dashboardStep(env, "ann", NOW), "form");
  assert.equal(await dashboardStep(env, "nobody", NOW), null);
  user("kim", 1);
  assert.equal(await dashboardStep(env, "kim", NOW), (await step("kim")).place.step);
  assert.equal(await stepLater(DB, "ann", "nonsense", NOW), false);
  assert.equal(await stepLater(DB, "ann", "form", NOW), true);
  assert.equal(await dashboardStep(env, "ann", NOW + 86400_000), null);
  assert.equal(await dashboardStep(env, "ann", NOW + 22 * 86400_000), "form");
  // Another step comes: shown at once
  main.exec(`UPDATE founder_step SET step = 'choose' WHERE user_id = 'ann'`);
  assert.equal(await dashboardStep(env, "ann", NOW + 86400_000), "choose");
  // The hourly run keeps the "later"
  await founderStepTick(env, NOW + 180_000);
  assert.equal(main.prepare(`SELECT later_step FROM founder_step WHERE user_id = 'ann'`).get()!.later_step, "form");
  main.exec(`DELETE FROM founder_step WHERE user_id = 'kim'; DELETE FROM "user" WHERE id = 'kim'`);
});

await test("an open invite to their verified address: accept it; an expired or other one doesn't count", async () => {
  user("ivy", 1), main.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = 'ivy'`);
  const inv = (id: string, email: string, expires: number) => put("company_invite", { id, token_hash: id, company_id: "c-ann", email, role: "member", invited_by: "ann", created_at: at(0.5), expires_at: expires });
  inv("i1", "other@example.com", NOW + 86400_000), inv("i2", "ivy@example.com", NOW - 1000);
  assert.notEqual((await step("ivy")).place.step, "invite");
  inv("i3", "ivy@example.com", NOW + 86400_000);
  assert.deepEqual([(await step("ivy")).place.step, (await step("ivy")).now.invited], ["invite", at(0.5)]);
  main.exec(`DELETE FROM company_invite; DELETE FROM "user" WHERE id = 'ivy'`);
});

await test("\"Always allow is on\" moves the dashboard on: what the route does (the answer kept, the step made again) shows the other half at once", async () => {
  user("ivo", 10), grant("ivo", 9), call("ivo", "whoami", 1), company("ivo", 8), live("ivo", 7);
  put("company_traffic_day", { company_id: "c-ivo", day: at(3).slice(0, 10), visitors: 2, signups: 1, updated_at: at(3) });
  // Seen already (kept milestones): an account connected, a first post out
  main.prepare(`INSERT INTO founder_step (user_id, step, milestones, updated_at) VALUES ('ivo', 'voice', ?, ?)`).run(JSON.stringify({ social: at(6), posted: at(5) }), at(0.1));
  assert.equal(await dashboardStep(env, "ivo", NOW), "voice");
  // POST /api/step/said {what: allow} (worker.ts): recordFunnel, then refreshStep
  await recordFunnel(DB, "ivo", "voice", { feature: "allow", at: at(0.05) });
  await refreshStep(env, "ivo", NOW);
  assert.equal(await dashboardStep(env, "ivo", NOW), "voiceConfirm");
  const html = dashboardHTML({ email: "a@example.com", companies: [{ id: "c-ivo", name: "Ivo", slug: "ivo", role: "owner", appsHost: "ivo.openpolsia.app", address: "x", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any], approvals: 0, step: await dashboardStep(env, "ivo", NOW), routines: { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } as any });
  assert.ok(html.includes("Now turn on Confirm in the chat.") && !html.includes("Always allow is on</button>"));
  main.exec(`DELETE FROM founder_step WHERE user_id = 'ivo'; DELETE FROM funnel_event WHERE user_id = 'ivo'; DELETE FROM company_traffic_day WHERE company_id = 'c-ivo'; DELETE FROM company_app WHERE company_id = 'c-ivo'; DELETE FROM mcp_call WHERE grant_id = 'g-ivo'; DELETE FROM mcp_grant WHERE user_id = 'ivo'; DELETE FROM "company" WHERE id = 'c-ivo'; DELETE FROM "user" WHERE id = 'ivo'`);
});

await test("voice from the tables: Always allow said or seen (3 calls in 10 s, said which), Confirm in the chat; ready while it is on", async () => {
  user("vic", 5), grant("vic", 4), company("vic", 4);
  // Three reads close together prove nothing (reads may run unasked); with a change among them, they do
  for (const s of [0, 4, 9]) put("mcp_call", { id: ++calls, at: new Date(NOW - 3 * D + s * 1000).toISOString(), company_id: "c-vic", grant_id: "g-vic", client_name: "Claude", tool: ["readSkill", "stripeStatus", "whoami"][s % 3], ok: 1, ms: 5 });
  assert.equal((await step("vic")).milestones.allowSeen, undefined);
  for (const [s, tool] of [[0, "whoami"], [4, "deployApp"], [9, "whoami"]] as const) put("mcp_call", { id: ++calls, at: new Date(NOW - 2 * D + s * 1000).toISOString(), company_id: "c-vic", grant_id: "g-vic", client_name: "Claude", tool, ok: 1, ms: 5 });
  put("mcp_call", { id: ++calls, at: at(3), company_id: "c-vic", grant_id: "g-vic", client_name: "Claude", tool: "whoami", ok: 1, ms: 5 });
  let v = await step("vic");
  assert.equal(v.milestones.allowSeen, new Date(NOW - 2 * D + 9000).toISOString());
  assert.equal(v.milestones.voice, undefined);
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at, off_at) VALUES ('vic', 'x', ?, ?)`).run(at(1.5), at(1.2));
  v = await step("vic");
  assert.deepEqual([v.milestones.confirmOn, v.milestones.voice, v.now.confirmOn], [at(1.5), undefined, undefined], "off again: not ready");
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('vic', 'x', ?)`).run(at(1));
  v = await step("vic");
  assert.deepEqual([v.milestones.confirmOn, v.milestones.voice], [at(1.5), at(1.5)]);
  // A connection that only calls itself Claude proves nothing
  user("zed", 5), grant("zed", 4, { client_id: "https://evil.example/claude.json" });
  for (const [s, tool] of [[0, "whoami"], [4, "deployApp"], [9, "whoami"]] as const) put("mcp_call", { id: ++calls, at: new Date(NOW - 2 * D + s * 1000).toISOString(), company_id: "c-zed", grant_id: "g-zed", client_name: "Claude", tool, ok: 1, ms: 5 });
  assert.equal((await step("zed")).milestones.allowSeen, undefined);
  // Too slow for no question in between: not seen; said on the dashboard instead
  user("wes", 5), grant("wes", 4);
  for (const s of [0, 30, 60]) put("mcp_call", { id: ++calls, at: new Date(NOW - 2 * D + s * 1000).toISOString(), company_id: "c-wes", grant_id: "g-wes", client_name: "Claude", tool: "whoami", ok: 1, ms: 5 });
  assert.equal((await step("wes")).milestones.allowSeen, undefined);
  put("funnel_event", { user_id: "wes", kind: "voice", feature: "allow", first_at: at(1), last_at: at(1), hits: 1 });
  assert.equal((await step("wes")).milestones.allowSaid, at(1));
  main.exec(`DELETE FROM mcp_call WHERE grant_id IN ('g-vic', 'g-wes', 'g-zed'); DELETE FROM mcp_grant WHERE user_id IN ('vic', 'wes', 'zed'); DELETE FROM confirm_in_chat; DELETE FROM funnel_event WHERE kind = 'voice'; DELETE FROM "company" WHERE id = 'c-vic'; DELETE FROM "user" WHERE id IN ('vic', 'wes', 'zed')`);
});

await test("a table that isn't there is left out; the rest still counts", async () => {
  main.exec(`ALTER TABLE social_connect_link RENAME TO gone`);
  assert.equal((await step("ann")).milestones.company, at(8));
  main.exec(`ALTER TABLE gone RENAME TO social_connect_link`);
  assert.equal((await placeNow(env, "nobody")), null);
});

await test("/admin/stuck: totals per milestone, the last 30 days apart, stuck first; text escaped", async () => {
  main.exec(`UPDATE "user" SET name = '<b>Wim' WHERE id = 'wim'`);
  put("start_count", { day: at(1).slice(0, 10), step: "stuck", detail: "asks:claude", brand: "firmkit", n: 3 });
  const r = await stuckReport(DB, ["ben@example.com"], NOW);
  assert.deepEqual([r.people, r.totals.signedUp, r.totals.live, r.totals.paid], [{ all: 3, recent: 2 }, { all: 3, recent: 2 }, { all: 1, recent: 1 }, { all: 1, recent: 1 }]);
  assert.deepEqual(r.rows.map((x) => x.id), ["wim", "ann"]);
  assert.deepEqual(r.help, [{ what: "asks:claude", n: 3 }]);
  const html = adminStuckHTML(r, NOW);
  assert.ok(html.includes("&lt;b&gt;Wim") && !html.includes("<b>Wim") && html.includes("Waiting for Jan") && html.includes("asks:claude") && html.includes("First real payment: 2026-12-20") && html.includes("<th>Voice</th>") && html.includes("Ready for voice"));
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "admin.html"), html);
  assert.ok(adminStuckHTML(null).includes("0164"));
});

await test("steps per company: a second company starts at its own first step; nothing of it in the first; the founder's is the company used last", async () => {
  // Max: company A live, its form tested, a month ago; today company B, nothing live yet
  user("max", 30), grant("max", 29), company("max", 28), live("max", 27), call("max", "testAppWrite", 26);
  put("company", { id: "c-max2", user_id: "max", name: "Grokmake", method: "describe", slug: "grokmake", created_at: at(1), last_used_at: at(0.5) });
  main.exec(`UPDATE "company" SET last_used_at = '${at(2)}' WHERE id = 'c-max'`);
  put("company_app", { company_id: "c-max2", name: "site", live: 0 });
  put("social_account", { company_id: "c-max2", network: "x", account_id: "2", token_enc: "x", connected_at: at(0.8), updated_at: at(0.8) });
  let f = await step("max");
  const [a, b] = [f.companies.get("c-max")!, f.companies.get("c-max2")!];
  assert.deepEqual([a.place.step, b.place.step], ["dms", "live"]);
  // A's live is "now" (from before it was recorded): its messages step counts from the form test, so it is stuck
  assert.deepEqual([a.milestones.live, a.place.since, a.place.stuck], [at(0), at(26), true]);
  // The founder's own milestones in both; a company's only in its own
  assert.deepEqual([a.milestones.connected, b.milestones.connected], [at(29), at(29)]);
  assert.deepEqual([a.milestones.form, b.milestones.form, b.milestones.live, a.milestones.social, b.milestones.social], [at(26), undefined, undefined, undefined, at(0.8)]);
  assert.deepEqual([a.now.live, b.now.live, a.now.company, b.now.company], [true, false, true, true]);
  // The founder's step: the company used last (B); the milestones of all together
  assert.deepEqual([f.company, f.place.step, f.milestones.form, f.milestones.social], ["c-max2", "live", at(26), at(0.8)]);
  // The dashboard and their AI: each company its own; another's company none
  assert.deepEqual([await dashboardStep(env, "max", NOW, "c-max"), await dashboardStep(env, "max", NOW, "c-max2"), await dashboardStep(env, "max", NOW, "c-ann")], ["dms", "live", null]);
  assert.equal((await dashboardPlace(env, "max", NOW))?.company, "c-max2");
  // Kept per company: the form test forgotten by the tables, A is still past it
  await founderStepTick(env, NOW);
  main.exec(`DELETE FROM mcp_call WHERE grant_id = 'g-max'`);
  f = await step("max");
  assert.deepEqual([f.companies.get("c-max")!.place.step, f.companies.get("c-max2")!.place.step], ["dms", "live"]);
  assert.deepEqual([await dashboardStep(env, "max", NOW, "c-max"), await dashboardStep(env, "max", NOW, "c-max2"), await dashboardStep(env, "max", NOW)], ["dms", "live", "live"]);
  // B goes live: B's step moves on (the messages first; its X is connected, then the first posts), A's stays
  main.exec(`UPDATE company_app SET live = 1 WHERE company_id = 'c-max2'`);
  await refreshStep(env, "max", NOW);
  assert.deepEqual([await dashboardStep(env, "max", NOW, "c-max"), await dashboardStep(env, "max", NOW, "c-max2")], ["dms", "dms"]);
  assert.equal((await step("max")).companies.get("c-max2")!.place.since, at(0), "since it went live");
  put("company_traffic_day", { company_id: "c-max2", day: at(0).slice(0, 10), visitors: 10, signups: 0, updated_at: at(0) });
  assert.deepEqual([(await step("max")).companies.get("c-max2")!.place.step, (await step("max")).companies.get("c-max2")!.place.since], ["post", at(0.8)], "10 visitors: the first posts, since its account was connected");
  // A row from before 0170: what was kept goes to their first company, not to a newer one
  main.exec(`UPDATE founder_step SET companies = NULL WHERE user_id = 'max'`);
  f = await step("max");
  assert.deepEqual([f.companies.get("c-max")!.milestones.form, f.companies.get("c-max2")!.milestones.form], [at(26), undefined]);
  // The pages: the list names the company (also to their AI) when they have more than one; its own page has its step
  const co = (id: string, name: string) => ({ id, name, slug: id, role: "owner", appsHost: `${id}.openpolsia.app`, address: "x", apps: [], domains: [], parked: [], repos: [], people: [], site: null }) as any;
  const routines = { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } as any;
  const list = dashboardHTML({ email: "max@example.com", companies: [co("c-max", "Max co"), co("c-max2", "Grokmake")], approvals: 0, step: "live", stepCompany: "c-max2", routines });
  assert.ok(list.includes("<b>Next:</b> Grokmake: Your website") && list.includes("Use%20OpenPolsia%3A%20for%20Grokmake%2C%20show%20me%20my%20website"), list);
  const alone = dashboardHTML({ email: "max@example.com", companies: [co("c-max2", "Grokmake")], approvals: 0, step: "live", stepCompany: "c-max2", routines });
  assert.ok(alone.includes("<b>Next:</b> Your website") && alone.includes("Use%20OpenPolsia%3A%20show%20me"));
  const page = companyPageHTML({ email: "max@example.com", company: co("c-max2", "Grokmake"), approvals: 0, step: "live", routines });
  assert.ok(page.includes("<b>Next:</b> Your website") && page.includes("for%20Grokmake%2C%20show%20me") && page.includes('id="copied"'));
  assert.ok(!companyPageHTML({ email: "max@example.com", company: co("c-max2", "Grokmake"), approvals: 0, step: null, routines }).includes('class="next"'));
  main.exec(`DELETE FROM founder_step WHERE user_id = 'max'; DELETE FROM social_account WHERE company_id = 'c-max2'; DELETE FROM company_traffic_day WHERE company_id = 'c-max2'; DELETE FROM funnel_event WHERE user_id = 'max'; DELETE FROM company_app WHERE company_id IN ('c-max', 'c-max2'); DELETE FROM mcp_grant WHERE user_id = 'max'; DELETE FROM "company" WHERE user_id = 'max'; DELETE FROM "user" WHERE id = 'max'`);
});

await test("the first day, kept rows: a post that went out moves the step at once (firstPostOut), later too; a client's company; what waits for the post (firstPostWaits); posts read of the companies used last", async () => {
  user("rob", 1), grant("rob", 0.3), company("rob", 0.2), call("rob", "whoami", 0.25);
  main.exec(`UPDATE "company" SET method = 'existing' WHERE id = 'c-rob'`);
  await founderStepTick(env, NOW);
  const on = () => dashboardStep(env, "rob", NOW, "c-rob");
  assert.equal(await on(), "social");
  assert.equal(await firstPostWaits(env, "rob", "c-rob", NOW), true);
  assert.equal(await firstPostWaits(env, "rob", null, NOW), true, "no company named: the one used last");
  // Its website built, a preview (as indexed): live first; another app's preview says nothing
  put("company_app", { company_id: "c-rob", name: "shop", live: 0 }), await refreshStep(env, "rob", NOW);
  assert.equal(await on(), "social");
  put("company_app", { company_id: "c-rob", name: "site", live: 0 }), await refreshStep(env, "rob", NOW);
  assert.equal(await on(), "live");
  // "Later" to whatever it shows, again and again: it ends, whichever came first, and daily ideas wait no more
  for (const first of ["live", "social"] as const) {
    const shown: (string | null)[] = [];
    main.exec(`UPDATE founder_step SET later_step = NULL, later_until = NULL WHERE user_id = 'rob'`);
    if (first === "social") await stepLater(DB, "rob", "social", NOW);
    await refreshStep(env, "rob", NOW);
    for (let i = 1; i <= 4; i++) {
      const s = await dashboardStep(env, "rob", NOW + i * 60_000, "c-rob");
      shown.push(s);
      if (s) await stepLater(DB, "rob", s, NOW + i * 60_000), await refreshStep(env, "rob", NOW + i * 60_000);
    }
    assert.deepEqual(shown, ["live", null, null, null], first);
    assert.equal(await firstPostWaits(env, "rob", "c-rob", NOW + 5 * 60_000), false);
  }
  main.exec(`UPDATE founder_step SET later_step = NULL, later_until = NULL WHERE user_id = 'rob'`);
  main.exec(`DELETE FROM company_app WHERE company_id = 'c-rob'`), await refreshStep(env, "rob", NOW);
  // Later: the step after it, not nothing; the offer of daily ideas waits no more
  await stepLater(DB, "rob", "social", NOW), await refreshStep(env, "rob", NOW);
  assert.equal(await on(), "live");
  assert.equal(await firstPostWaits(env, "rob", "c-rob", NOW), false);
  main.exec(`UPDATE founder_step SET later_step = NULL, later_until = NULL WHERE user_id = 'rob'`);
  // Connected, then out: known at once, not at the hourly run, also when that run didn't ask this company
  put("social_account", { company_id: "c-rob", network: "linkedin", account_id: "r1", token_enc: "x", connected_at: at(0.1), updated_at: at(0.1) });
  await refreshStep(env, "rob", NOW);
  assert.equal(await on(), "post");
  // An admin who connected it: the owner's step, whoever else is asked for; an unknown company: nothing, no error
  main.exec(`UPDATE founder_step SET companies = '{"c-rob":{"step":"social","m":{}}}' WHERE user_id = 'rob'`);
  const real = Date.now;
  Date.now = () => NOW;
  try { await refreshOwner(env, "c-rob", "nobody"), await refreshOwner(env, "no-such-company"), await refreshOwner(env, null); } finally { Date.now = real; }
  assert.equal(await on(), "post");
  await firstPostOut(env, "c-rob", NOW);
  assert.equal(await on(), "live");
  assert.equal((await step("rob")).companies.get("c-rob")!.milestones.posted, at(0));
  await firstPostOut(env, "c-rob", NOW + D);
  assert.equal((main.prepare(`SELECT hits FROM funnel_event WHERE user_id = 'rob' AND kind = 'first_post'`).get() as any).hits, 1, "the first one only");
  assert.equal((await step("rob")).companies.get("c-rob")!.milestones.posted, at(0));
  await firstPostOut(env, "no-such-company", NOW);
  // Under an agency of theirs: a client's
  put("company", { id: "c-rob2", user_id: "rob", name: "Client", method: "existing", slug: "client", created_at: at(0.1) });
  assert.equal((await step("rob")).companies.get("c-rob2")!.place.step, "social");
  put("company_parent", { user_id: "rob", company_id: "c-rob2", parent_id: "c-rob", updated_at: at(0.1) });
  assert.equal((await step("rob")).companies.get("c-rob2")!.place.step, "live");
  assert.equal(await firstPostWaits(env, "rob", "c-rob2", NOW), false);
  // Past the first day: one small query, nothing waits
  assert.equal(await firstPostWaits(env, "ann", "c-ann", NOW), false);
  // More than a run asks (50): the ones used last are asked
  const asked: string[] = [];
  const many = { ...env, COMPANY_DO: { idFromName: (id: string) => id, get: (id: string) => ({ funnelFacts: async () => (asked.push(id), { live: false, signup: false }) }) } };
  for (let i = 0; i < 60; i++) put("company", { id: `c-m${i}`, user_id: "rob", name: `M${i}`, method: "describe", slug: `m${i}`, created_at: at(100), last_used_at: at(60 - i) }), put("social_account", { company_id: `c-m${i}`, network: "x", account_id: `m${i}`, token_enc: "x", connected_at: at(90), updated_at: at(90) });
  await founderStepTick(many, NOW);
  assert.ok(asked.length === 50 && asked.includes("c-m59") && !asked.includes("c-m0"), asked.join());
  main.exec(`DELETE FROM social_account WHERE company_id LIKE 'c-m%' OR company_id = 'c-rob'; DELETE FROM company_parent WHERE user_id = 'rob'; DELETE FROM funnel_event WHERE user_id = 'rob'; DELETE FROM mcp_call WHERE grant_id = 'g-rob'; DELETE FROM mcp_grant WHERE user_id = 'rob'; DELETE FROM founder_step WHERE user_id = 'rob'; DELETE FROM "company" WHERE user_id = 'rob'; DELETE FROM "user" WHERE id = 'rob'`);
});

await test("their own social accounts (social/personal.ts) count in every company of theirs, also a new one, from the day it was made; a member's too, not after they left", async () => {
  user("pia", 9), company("pia", 8), live("pia", 7);
  put("social_account", { company_id: "user:pia", network: "x", account_id: "p1", token_enc: "x", connected_at: at(6), updated_at: at(6), account_key: "kp1", owner_kind: "user" });
  put("company", { id: "c-pia2", user_id: "pia", name: "Second", method: "describe", slug: "second", created_at: at(2) });
  const f = await step("pia");
  assert.deepEqual([f.companies.get("c-pia")!.milestones.social, f.companies.get("c-pia2")!.milestones.social], [at(6), at(2)]);
  user("quy", 9), company("quy", 8), live("quy", 7);
  assert.equal((await step("quy")).milestones.social, undefined);
  put("company_member", { company_id: "c-quy", user_id: "pia", role: "member", created_at: at(3) });
  assert.equal((await step("quy")).milestones.social, at(3));
  main.exec(`DELETE FROM company_member WHERE user_id = 'pia'`);
  assert.equal((await step("quy")).milestones.social, undefined);
  main.exec(`DELETE FROM social_account WHERE company_id = 'user:pia'; DELETE FROM funnel_event WHERE user_id IN ('pia', 'quy'); DELETE FROM company_app WHERE company_id IN ('c-pia', 'c-quy'); DELETE FROM founder_step WHERE user_id IN ('pia', 'quy'); DELETE FROM "company" WHERE user_id IN ('pia', 'quy'); DELETE FROM "user" WHERE id IN ('pia', 'quy')`);
});

await test("the founder's own milestones reach every company, also the kept ones the tables forgot: voice set up once, a first message sent once", async () => {
  // Kim set up voice 50 days ago in A (Always allow seen: 3 calls in 10 s; Confirm in the chat on); kept by the hourly run
  user("kim", 60), grant("kim", 59), company("kim", 58), live("kim", 57), call("kim", "testAppWrite", 56);
  for (let i = 0; i < 3; i++) call("kim", "deployApp", 0, { at: new Date(Date.parse(at(50)) + i * 3000).toISOString() });
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('kim', 'x', ?)`).run(at(50));
  await founderStepTick(env, NOW - 31 * D);
  // Their calls forgotten (30 days); today company B, live, a sign-up on its form: not asked about voice again
  main.exec(`DELETE FROM mcp_call WHERE grant_id = 'g-kim'`);
  put("company", { id: "c-kim2", user_id: "kim", name: "B", method: "describe", slug: "kim2", created_at: at(2), last_used_at: at(0.1) });
  put("company_app", { company_id: "c-kim2", name: "site", live: 1 });
  put("company_traffic_day", { company_id: "c-kim2", day: at(1).slice(0, 10), visitors: 3, signups: 1, updated_at: at(1) });
  const k = await step("kim");
  const b = k.companies.get("c-kim2")!;
  assert.deepEqual([b.milestones.allowSeen, b.milestones.voice, b.place.step, k.place.step], [k.milestones.allowSeen, k.milestones.voice, "social", "social"]);
  // B was live before it was recorded (live "now"): the social step counts from its first sign-up
  assert.deepEqual([b.milestones.live, b.place.since], [at(0), at(1).slice(0, 10) + "T00:00:00.000Z"]);
  assert.ok(b.milestones.voice);
  // Kept once: a company's entry has only its own milestones
  await founderStepTick(env, NOW);
  const kept = JSON.parse(main.prepare(`SELECT companies FROM founder_step WHERE user_id = 'kim'`).get()!.companies as string);
  assert.deepEqual([kept["c-kim2"].m.allowSeen, kept["c-kim2"].m.signedUp, kept["c-kim2"].m.form], [undefined, undefined, at(1).slice(0, 10) + "T00:00:00.000Z"]);
  // Dot: a row from before 0170, no call in 30+ days, the second company used last: not "send your first message"
  user("dot", 120), grant("dot", 119, { last_used_at: at(40) }), company("dot", 118), live("dot", 117);
  put("company", { id: "c-dot2", user_id: "dot", name: "Dot two", method: "describe", slug: "dot2", created_at: at(100), last_used_at: at(40) });
  put("company_app", { company_id: "c-dot2", name: "site", live: 1 });
  main.prepare(`INSERT INTO founder_step (user_id, step, milestones, updated_at) VALUES ('dot', 'choose', ?, ?)`).run(JSON.stringify({ signedUp: at(120), connected: at(119), used: at(118), company: at(118), live: at(117), form: at(116) }), at(1));
  const d = await step("dot");
  assert.deepEqual([d.company, d.companies.get("c-dot2")!.milestones.used, d.place.step, d.companies.get("c-dot")!.place.step], ["c-dot2", at(118), "dms", "social"], "the first's form was before what company_traffic_day keeps: past the messages");
  main.exec(`DELETE FROM founder_step WHERE user_id IN ('kim', 'dot'); DELETE FROM confirm_in_chat WHERE user_id = 'kim'; DELETE FROM company_traffic_day WHERE company_id = 'c-kim2'; DELETE FROM funnel_event WHERE user_id IN ('kim', 'dot'); DELETE FROM company_app WHERE company_id IN ('c-kim', 'c-kim2', 'c-dot', 'c-dot2'); DELETE FROM mcp_call WHERE grant_id IN ('g-kim', 'g-dot'); DELETE FROM mcp_grant WHERE user_id IN ('kim', 'dot'); DELETE FROM "company" WHERE user_id IN ('kim', 'dot'); DELETE FROM "user" WHERE id IN ('kim', 'dot')`);
});

await test("posts: from the company's own cards; only one that went out counts as out", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE card (id TEXT, kind TEXT, payload TEXT, created_at TEXT, decided_at TEXT)`);
  const sql = { exec: (q: string, ...b: any[]) => ({ toArray: () => db.prepare(q).all(...b) as any[] }) };
  assert.equal(companyFunnelFacts(sql).postAt, undefined);
  db.exec(`INSERT INTO card VALUES ('1', 'email_reply', '{}', '2026-12-01', NULL), ('2', 'post', '{"_posted":{}}', '2026-12-02', '2026-12-03'), ('3', 'post', '{"_posted":{"x":"https://x.com/1"}}', '2026-12-04', '2026-12-05'), ('4', 'post', 'no json', '2026-12-06', NULL)`);
  const f = companyFunnelFacts(sql);
  assert.deepEqual([f.postAt, f.postedAt], ["2026-12-02", "2026-12-05"]);
  // What the messages to people they know brought: the three links always, any other dm-* one seen, live visits and forms, two weeks
  assert.deepEqual(f.messages, { "dm-friends": { clicks: 0, signups: 0 }, "dm-niche": { clicks: 0, signups: 0 }, "dm-group": { clicks: 0, signups: 0 } }, "no analytics yet");
  db.exec(`CREATE TABLE an_dim_all (app TEXT, env TEXT, day TEXT, kind TEXT, key TEXT, n INTEGER)`);
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO an_dim_all VALUES ('site', 'production', ?, 'src', 'dm-friends', 3), ('site', 'production', ?, 'src', 'dm-friends', 1), ('site', 'production', ?, 'fsrc', 'dm-friends', 1), ('site', 'production', ?, 'src', 'dm-2', 2), ('site', 'preview', ?, 'src', 'dm-niche', 9), ('site', 'production', '2020-01-01', 'src', 'dm-group', 9), ('site', 'production', ?, 'src', 'x', 5)`).run(today, today, today, today, today, today);
  assert.deepEqual(companyFunnelFacts(sql).messages, { "dm-friends": { clicks: 4, signups: 1 }, "dm-niche": { clicks: 0, signups: 0 }, "dm-group": { clicks: 0, signups: 0 }, "dm-2": { clicks: 2, signups: 0 } });
});

await test("the dashboard says the one next step, with a button; none when there is nothing to do or daily ideas has its own", () => {
  const co = { id: "c1", name: "Rose Bakery", slug: "rose", role: "owner", appsHost: "rose.openpolsia.app", address: "rose@openpolsia.app", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
  const dash = (step: any, clients: any[] = [{ ref: "claude", name: "Claude", host: "" }]) => dashboardHTML({ email: "a@example.com", companies: [co], approvals: 0, step, routines: { clients, lang: "en", phone: false } });
  assert.match(dash("live"), /<b>Next:<\/b> Your website isn&#39;t live yet\.|<b>Next:<\/b> Your website isn't live yet\./);
  assert.ok(dash("live").includes("https://claude.ai/new?q=Use%20OpenPolsia%3A%20show%20me%20my%20website"));
  assert.ok(dash("connect", []).includes('<a class="cta" href="/start/ai">Connect</a>'));
  assert.ok(dash("live").includes('action="/api/step/later"') && dash("live").includes('name="step" value="live"'));
  // Voice: their AI's help, and "Always allow is on", which only they can tell us
  assert.ok(dash("voice").includes('href="/help?ai=claude#voice">Show me</a>') && dash("voice").includes('action="/api/step/said"') && dash("voice").includes(">Always allow is on</button>"));
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "dash-voice.html"), dash("voice"));
  // After "Always allow is on": the other half, and no second ask
  assert.ok(dash("voiceConfirm").includes("Now turn on Confirm in the chat.") && dash("voiceConfirm").includes('href="/account">Turn it on</a>') && !dash("voiceConfirm").includes("/api/step/said"));
  assert.ok(dash("live", [{ ref: null, name: "Grok", host: "" }]).includes('data-copy="Use OpenPolsia: show me my website'));
  for (const s of [null, "ideas", "wait", "nonsense"]) assert.ok(!dash(s).includes('<div class="next">'), String(s));
  // An AI connected, no company yet: the step instead of Get started
  const empty = (step: any) => dashboardHTML({ email: "a@example.com", companies: [], approvals: 0, step, routines: { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } });
  assert.ok(empty("company").includes("Tell your AI what you want to make.") && !empty("company").includes('href="/start"') && empty(null).includes('href="/start">Get started'));
  // (pictures: OP_SHOTS=<folder>)
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "dash.html"), dash("live"));
  // (short: one line on a computer; Jan's own words for voice, 16 Dec, are the longest)
  for (const [id, s] of Object.entries(STEPS)) assert.ok(!("next" in s) || s.next.length <= 70, id);
});

await test("the founder's own AI gets the same step: the line, the yes in their words or the page; none for a wait or (ChatGPT) money; daily ideas its own line", async () => {
  const o = { origin: "https://openpolsia.com" };
  assert.deepEqual(aiStepOf("form", o), { id: "form", next: STEPS.form.next, yes: "test the form on my website, fix it if it doesn't save, and show me my sign-ups. No form yet? Add one." });
  assert.deepEqual(aiStepOf("payForm", o), { id: "payForm", next: STEPS.payForm.next, link: "https://openpolsia.com/get-paid" });
  assert.equal(aiStepOf("voice", o)?.link, "https://openpolsia.com/help#voice");
  for (const id of ["wait", "invite"] as const) assert.equal(aiStepOf(id, o), null, id);
  assert.equal(aiStepOf("ideas", o)?.yes, "turn on my daily ideas.");
  for (const id of ["card", "pay", "payForm", "offer"] as const) assert.equal(aiStepOf(id, { ...o, chatgpt: true }), null, id);
  assert.equal(aiStepOf("form", { ...o, chatgpt: true })?.id, "form");
  // How to offer it: the server instructions, not in an agent trial's or a colleague's by their Claude organisation
  assert.ok(mcpInstructions({ id: "c1", name: "Co" }).includes(NEXT_STEP_LINE));
  assert.ok(mcpInstructions({ id: "c1", name: "Co" }, null, { chatgpt: true }).includes(NEXT_STEP_LINE));
  assert.ok(!mcpInstructions({ id: "c1", name: "Co" }, null, { trial: { claimUrl: "https://x.example", expiresAt: "2026-12-30" } }).includes(NEXT_STEP_LINE));
  assert.ok(!mcpInstructions({ id: "c1", name: "Co" }, null, { auto: true }).includes(NEXT_STEP_LINE));
});

await test("setup: what a company still needs (payments, a social, daily ideas, voice), each until done; voice only where it applies, payments not on ChatGPT", () => {
  const f = (m: Milestones, o: Partial<{ confirmOn: boolean; ideasStopped: boolean }> = {}) => ({ m, confirmOn: false, ideasStopped: false, ...o });
  const both = { voice: true, pay: true };
  assert.deepEqual(setupOpen(f({}), both), ["pay", "social", "ideas", "voice"]);
  // Payments: until Stripe takes them (the form finished isn't enough); socials: one connected
  assert.deepEqual(setupOpen(f({ payForm: at(3), payDone: at(2) }), both), ["pay", "social", "ideas", "voice"]);
  assert.deepEqual(setupOpen(f({ payReady: at(2), social: at(1) }), both), ["ideas", "voice"]);
  // Daily ideas: on (the second day by itself), or they turned it off
  assert.deepEqual(setupOpen(f({ ideasTried: at(1) }), both), ["pay", "social", "ideas", "voice"]);
  assert.deepEqual(setupOpen(f({ ideasOn: at(1) }), both), ["pay", "social", "voice"]);
  assert.deepEqual(setupOpen(f({}, { ideasStopped: true }), both), ["pay", "social", "voice"]);
  // Voice: Always allow seen (their word for it doesn't count) and Confirm in the chat on now
  assert.deepEqual(setupOpen(f({ allowSaid: at(1) }, { confirmOn: true }), both).includes("voice"), true);
  assert.deepEqual(setupOpen(f({ allowSeen: at(1) }), both).includes("voice"), true, "the switch off");
  assert.deepEqual(setupOpen(f({ allowSeen: at(1), confirmOn: at(1) }, { confirmOn: false }), both).includes("voice"), true, "turned off again");
  assert.deepEqual(setupOpen(f({ allowSeen: at(1) }, { confirmOn: true }), both).includes("voice"), false);
  assert.deepEqual(setupOpen(f({}), { voice: false, pay: false }), ["social", "ideas"]);
  assert.deepEqual(setupOpen(f({ payReady: at(1), social: at(1), ideasOn: at(1), allowSeen: at(1) }, { confirmOn: true }), both), []);
});

await test("setup in the instructions: one short line, early, with the company's /connect link; none when nothing is open, in a trial or for a colleague by their Claude organisation; the same words as whoami", () => {
  const setup = { company: { id: "c1", slug: "acme-bakery", name: "Acme <Bakery>" }, open: ["pay", "social"] as const, link: "https://openpolsia.com/connect?company=acme-bakery" };
  const t = mcpInstructions({ id: "c1", name: "Acme" }, null, { setup: { ...setup, open: [...setup.open] } });
  const line = setupLine({ ...setup, open: [...setup.open] });
  assert.ok(t.includes(line));
  assert.equal(line, "Setup still open in acme-bakery: taking payments (Stripe), a social account. After you've answered the founder's first message in this chat, say once, in one line, what's still open, with this link: https://openpolsia.com/connect?company=acme-bakery. Never instead of the answer, never twice in a chat, not in a scheduled run. It is no question: it goes before nextStep's question and leaves out what that offers. whoami setup has the newest list (none: say nothing).");
  assert.ok(line.length < 600, String(line.length));
  // Early: right after the first paragraph, before the skills, access and money; the skills rule still in the first 350 characters
  assert.ok(t.indexOf(line) < t.indexOf("Skills: ") && t.indexOf(line) < t.indexOf("Access: full"));
  assert.ok(t.indexOf(SKILLS_FIRST_LINE) + SKILLS_FIRST_LINE.length <= 350);
  // Several companies: the one used last, said so
  assert.match(mcpInstructions({ id: "c1", name: "Acme" }, null, { choose: true, sessionless: true, setup: { ...setup, open: ["ideas"] } }), /Setup still open in acme-bakery \(the company used last\): daily ideas\./);
  // Nothing open, a trial, a colleague's: nothing
  for (const o of [{ setup: { ...setup, open: [] } }, { setup: null }, { setup: { ...setup, open: ["pay"] as any }, trial: { claimUrl: "https://x.example", expiresAt: "2026-12-30" } }, { setup: { ...setup, open: ["pay"] as any }, auto: true }]) {
    assert.ok(!mcpInstructions({ id: "c1", name: "Acme" }, null, o as any).includes("Setup still open"), JSON.stringify(o));
  }
  // The name is never in it (the slug is), and on Firmkit the link and the words are Firmkit's
  assert.doesNotMatch(t, /Acme <Bakery>/);
  const fk = brandText(mcpInstructions({ id: "c1", name: "Acme" }, null, { setup: { ...setup, link: "https://firmkit.ai/connect?company=acme-bakery", open: ["voice"] } }), BRANDS.firmkit);
  assert.match(fk, /Setup still open in acme-bakery: voice from the phone \(Always allow, Confirm in the chat\)\. .*https:\/\/firmkit\.ai\/connect\?company=acme-bakery/);
  for (const k of Object.keys(SETUP_WORDS)) assert.ok(SETUP_WORDS[k as keyof typeof SETUP_WORDS].length <= 60, k);
});

await test("setup of a company: the hourly row (the founder's own milestones and the company's), worked out now without one; only their own company; the switch and a stop read now", async () => {
  user("sx", 10), grant("sx", 9), company("sx", 9), call("sx", "whoami", 8);
  main.prepare(`DELETE FROM founder_step WHERE user_id = 'sx'`).run();
  const o = { origin: "https://openpolsia.com", voice: true, pay: true };
  // No row yet: worked out now
  const first = await setupOf(env, "sx", { ...o, company: "c-sx" });
  assert.deepEqual(first, { company: { id: "c-sx", slug: "sx", name: "sx co" }, open: ["pay", "social", "ideas", "voice"], link: "https://openpolsia.com/connect?company=sx" });
  // The hourly row: the founder's own (daily ideas, voice) and this company's (payments, socials)
  main.prepare(`INSERT INTO founder_step (user_id, step, milestones, company_id, companies, updated_at) VALUES ('sx', 'social', ?, 'c-sx', ?, ?)`).run(
    JSON.stringify({ ideasOn: at(1), allowSeen: at(1), social: at(1) }), JSON.stringify({ "c-sx": { step: "social", m: { payReady: at(2) } } }), at(0));
  assert.deepEqual((await setupOf(env, "sx", o))?.open, ["social", "voice"], "the company's own social, not another's; the switch is off");
  put("confirm_in_chat", { user_id: "sx", agreed: "yes", on_at: at(1) });
  assert.deepEqual((await setupOf(env, "sx", o))?.open, ["social"]);
  assert.deepEqual((await setupOf(env, "sx", { ...o, voice: false, pay: false }))?.open, ["social"]);
  // Not theirs: none
  user("sy", 10), company("sy", 9);
  assert.equal(await setupOf(env, "sx", { ...o, company: "c-sy" }), null);
  assert.equal(await setupOf(env, "nobody", o), null);
  // A refresh keeps the founder's own milestones too (not only the hourly run)
  await refreshStep(env, "sx", NOW);
  assert.ok(JSON.parse((main.prepare(`SELECT milestones FROM founder_step WHERE user_id = 'sx'`).get() as any).milestones).used);
});

await test("/connect's rows: a check for what is done, one button for what isn't; the company's name escaped; both brands; few words", () => {
  const view = (o: object = {}) => ({
    company: { id: "c<1>", slug: "acme", name: `Acme "<script>alert(1)</script>` },
    others: [{ id: "c2", slug: "two", name: "Two & <b>" }],
    open: ["pay", "social", "ideas", "voice"] as any[],
    allowSeen: false,
    confirmOn: true,
    voice: true,
    networks: [{ id: "bluesky", label: "Bluesky" }, { id: "linkedin", label: "LinkedIn" }],
    connected: [{ id: "x", label: "X" }],
    routines: { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } as any,
    ...o
  });
  const html = connectBody(view(), BRANDS.openpolsia);
  assert.ok(!html.includes("<script>") && html.includes("&lt;script&gt;") && html.includes("Two &amp; &lt;b&gt;"));
  assert.match(html, /<h1 class="su-h">Set up Acme &quot;&lt;script&gt;/);
  assert.ok(html.includes('href="/get-paid?company=c%3C1%3E">Get paid</a>'));
  // The networks in their order, the connected one a check; the form posts here with the company
  assert.ok(html.indexOf(">LinkedIn<") < html.indexOf(">X<") && html.indexOf(">X<") < html.indexOf(">Bluesky<"));
  assert.ok(html.includes('<form method="post" action="/connect" class="chips"><input type="hidden" name="company" value="c&lt;1&gt;">'));
  assert.ok(html.includes('name="network" value="bluesky">Bluesky</button>') && !html.includes('value="x"'));
  assert.ok(html.includes('href="https://claude.ai/new?q='), "daily ideas: their AI opened with the message");
  assert.ok(html.includes('href="/help?ai=claude#voice">Always allow</a>') && !html.includes('href="/account">') && html.includes("Confirm in the chat</span>"));
  assert.ok(html.includes('href="/connect?company=two"'));
  // All done: four checks, no buttons
  const done = connectBody(view({ open: [], allowSeen: true, connected: [{ id: "bluesky", label: "Bluesky" }], networks: [] }), BRANDS.openpolsia);
  assert.equal((done.match(/class="done"/g) || []).length, 4);
  assert.ok(!done.includes("<button") && !done.includes("Get paid") && !done.includes('class="cta'));
  // No Claude: no voice row
  assert.ok(!connectBody(view({ voice: false }), BRANDS.openpolsia).includes("Voice"));
  // On a phone: the title wraps, the card fits, a row's buttons go under its label
  assert.match(CONNECT_CSS, /h1\.su-h\{overflow-wrap:anywhere/);
  assert.match(CONNECT_CSS, /\.su-card\{[^}]*max-width:100%[^}]*min-width:0/);
  assert.match(CONNECT_CSS, /\.rows\.su li>\*\{min-width:0\}/);
  assert.match(CONNECT_CSS, /@media \(max-width:640px\)\{\.su \.end\{flex:1 1 100%/);
  // No paragraphs of explanation
  assert.ok(!/<p>(?!<)/.test(html));
  // Both brands: the page in each one's words and footer
  for (const b of [BRANDS.openpolsia, BRANDS.firmkit]) {
    const page = signedInPage({ title: "Set up", brand: b, email: "a@example.com", body: connectBody(view(), b), scripts: [], approvals: 0 });
    assert.match(page, b.id === "firmkit" ? /<title>Set up — Firmkit<\/title>/ : /<title>Set up — Open ?Polsia<\/title>/, b.id);
    assert.ok(page.includes("<footer"), b.id);
    if (b.id === "firmkit") assert.doesNotMatch(page, /OpenPolsia|Open Polsia/);
    if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, `connect-${b.id}.html`), page);
    // (a long name without a space, for the phone picture)
    if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, `connect-${b.id}-long.html`), signedInPage({ title: "Set up", brand: b, email: "a@example.com", body: connectBody(view({ company: { id: "c1", slug: "x", name: "Supercalifragilisticexpialidociouspotterystudio" + "x".repeat(30) } }), b), scripts: [], approvals: 0 }));
  }
});

await test("/connect with Claude as the connection used last: no Bluesky button, a POST for it refused; with another AI it is there", async () => {
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('ubs', 'ubs', 'bsky@example.com', 1, ?, ?)`).run(at(9), at(9));
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, source_input, created_at) VALUES ('cbs', 'ubs', 'Bsky Co', 'bsky-co', 'agent', '', ?)`).run(at(9));
  const grant = (id: string, client: string, used: string) =>
    main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at, last_used_at) VALUES (?, 'ubs', 'full', ?, ?, ?, ?)`).run(id, client, "AI", at(9), used);
  grant("g-other", "dcr_other", at(5));
  const e = { ...env, BETTER_AUTH_SECRET: "x".repeat(40) } as any;
  const page = async () => {
    const r = await connectPage(e, { userId: "ubs", url: new URL("https://firmkit.ai/connect?company=bsky-co"), brand: BRANDS.firmkit, routines: { clients: [] } as any });
    assert.ok("body" in r);
    return r.body;
  };
  const post = (network: string) => connectPost(e, { userId: "ubs", fields: new URLSearchParams({ company: "cbs", network }), origin: "https://firmkit.ai" });
  assert.match(await page(), /bluesky/i);
  assert.match(JSON.stringify(await post("bluesky")), /"to":"\/connect\/bluesky\//);
  grant("g-claude", "https://claude.ai/oauth/mcp-oauth-client-metadata", at(1));
  assert.doesNotMatch(await page(), /bluesky/i);
  assert.match(JSON.stringify(await post("bluesky")), /can't be connected through Claude for now/);
  assert.match(JSON.stringify(await post("mastodon")), /"to":"\/connect\/mastodon\//, "the others stay");
});

await test("where Stripe takes no businesses: orders another way instead of Get paid, until that is live; payments aren't open setup there", async () => {
  const go = (m: Milestones, n: Partial<Now> = {}) => placeOf({ ...all, social: at(16), posted: at(15), ideasOn: at(1), ...m }, { ...none, ...n }, { now: NOW, waitlist: true }).step;
  assert.equal(go({}), "pay");
  assert.equal(go({}, { noStripe: true }), "order");
  assert.equal(go({ order: at(0.5) }, { noStripe: true }), null);
  // A business registered elsewhere: Stripe's form as for anyone
  assert.equal(go({ payForm: at(1) }, { noStripe: true }), "payForm");
  assert.equal(go({ payForm: at(1), payDone: at(1), payReady: at(1) }, { noStripe: true }), "offer");
  const ai = aiStepOf("order", { origin: "https://openpolsia.com", chatgpt: true })!;
  assert.match(ai.yes!, /without Stripe.*local-orders\.md/);
  assert.ok(!ai.link, "never Stripe's form");

  // A client's company may be in another country than the founder
  assert.equal(go({}, { noStripe: true, client: true }), "pay");

  // From the tables: the country they signed up from, and the recipe read before a page was put live
  for (const [id, country] of [["zim", "ZW"], ["ned", "NL"], ["nix", null]] as const) {
    user(id, 30), company(id, 29), live(id, 28);
    grant(id, 29, { last_used_at: at(0.1) });
    main.prepare(`UPDATE "user" SET country = ? WHERE id = ?`).run(country, id);
    call(id, "testAppWrite", 20);
    put("social_account", { company_id: `c-${id}`, network: "x", connected_at: at(15) });
    // (past the messages to people they know: a sign-up)
    put("company_traffic_day", { company_id: `c-${id}`, day: at(19).slice(0, 10), visitors: 2, signups: 1, updated_at: at(19) });
    put("ideas_run", { user_id: id, at: at(5), day: at(5).slice(0, 10), asked: 0 });
    put("ideas_run", { user_id: id, at: at(4), day: at(4).slice(0, 10), asked: 0 });
  }
  const stepNow = async (id: string) => (await step(id)).companies.get(`c-${id}`)!.place.step;
  assert.deepEqual([await stepNow("zim"), await stepNow("ned"), await stepNow("nix")], ["order", "pay", "pay"], "no country known: as before");
  const o = { origin: "https://openpolsia.com", voice: false, pay: true };
  assert.deepEqual([(await setupOf(env, "zim", { ...o, company: "c-zim" }))?.open, (await setupOf(env, "ned", { ...o, company: "c-ned" }))?.open], [[], ["pay"]]);
  // Payments begun with a country they named, its card still waiting: open setup, as the step says
  call("zim", "setupPayments", 2);
  assert.equal(await stepNow("zim"), "payForm");
  assert.deepEqual((await setupOf(env, "zim", { ...o, company: "c-zim" }))?.open, ["pay"]);
  main.exec(`DELETE FROM mcp_call WHERE grant_id = 'g-zim' AND tool = 'setupPayments'`);
  // A page put live before the recipe was read, a preview, another company's page: still open
  call("zim", "promoteApp", 3, { args: '{"app":"site"}' });
  await recordFunnel(DB, "zim", "orders_read", { feature: "c-zim", companyId: "c-zim", at: at(2.5) });
  call("zim", "deployApp", 1.4, { args: '{"name":"site"}' });
  put("company", { id: "c-zim2", user_id: "zim", name: "Zim 2", method: "describe", slug: "zim2", created_at: at(28) });
  call("zim", "promoteApp", 1.35, { company_id: "c-zim2", args: '{"app":"site"}' });
  assert.equal(await stepNow("zim"), "order");
  assert.equal((await step("zim")).companies.get("c-zim2")!.milestones.order, undefined, "read for the first one");
  call("zim", "deployApp", 1.3, { args: '{"name":"site","goLive":true}' });
  assert.equal(await stepNow("zim"), null);
  // What counts as reading it: asked for by name, any way to write the file; the file loaded by itself only on the step
  const reads = (u: string) => (main.prepare(`SELECT feature FROM funnel_event WHERE user_id = ? AND kind = 'orders_read' ORDER BY feature`).all(u) as any[]).map((r) => r.feature);
  await localOrdersRead(DB, "ned", { file: "payments.md", asked: true });
  await localOrdersRead(DB, "ned", { file: undefined, asked: true });
  await localOrdersRead(DB, "ned", { file: "skill://launch/local-orders.md", asked: false });
  assert.deepEqual(reads("ned"), []);
  await localOrdersRead(DB, "ned", { file: "launch/local-orders.md", companyId: "c-ned", asked: true });
  assert.deepEqual(reads("ned"), ["c-ned"]);
  put("founder_step", { user_id: "nix", step: "live", milestones: "{}", companies: '{"c-nix":{"step":"order","m":{}}}', updated_at: at(0) });
  await localOrdersRead(DB, "nix", { file: "skill://launch/local-orders.md", asked: false });
  assert.deepEqual(reads("nix"), [""]);
  // Kept when the calls are forgotten
  await founderStepTick(env, NOW);
  main.exec(`DELETE FROM mcp_call WHERE grant_id = 'g-zim'`);
  assert.equal((await step("zim")).companies.get("c-zim")!.milestones.order, at(1.3));
});

await test("without posts: worked out for one company, after \"later\" too", async () => {
  user("few", 20);
  grant("few", 19, { last_used_at: at(0.1) });
  company("few", 19);
  live("few", 18);
  call("few", "whoami", 5);
  // (the messages to people they know are made with share links: not there either)
  assert.equal((await step("few")).companies.get("c-few")!.place.step, "dms");
  assert.equal(await stepPastPosts(env, "few", "c-few", NOW), "form");
  assert.equal(await stepPastPosts(env, "few", "c-nobody", NOW), null);
  put("founder_step", { user_id: "few", step: "form", milestones: "{}", later_step: "form", later_until: at(-5), updated_at: at(0) });
  assert.equal(await stepPastPosts(env, "few", "c-few", NOW), null, "later said to it");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
