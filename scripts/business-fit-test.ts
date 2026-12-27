// Checks for business fit (src/platform/business-fit.ts, the businessFit
// tool in src/mcp/tools/fit.ts): node scripts/check.mjs business-fit.
// D1 on Node's SQLite with migration 0071.
// - The map: 57 types in 11 categories, every gap, companion and covered id
//   they name exists, every companion an official hosted server with https
//   links (from Firmkit company files: research/business-types.md), every companion used.
// - The tool: without type (or with an unknown one) the type list and
//   nothing recorded (no guessing from words); with a type what is covered,
//   the gaps with their companions' links and how to add one in the
//   calling client, recorded per company (the latest call wins); "other";
//   hit with a gap id (other words: the list, nothing stored), at most 50 a company
//   a day; the brand's name in the text; a missing table never fails it.
// - Over MCP: in the tool list read-only, in an agent trial, the server
//   instructions and the start-my-business skill name it, the skill eval.
// - /admin/metrics "Gaps founders hit": counts per gap (hits by companies,
//   in fit), eval companies left out, free text escaped, missing table.
// - Deleting a company deletes its rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The worker first: its modules load in the order the worker needs
import "../src/worker";
import {
  BUSINESS_TYPES,
  COMPANIONS,
  COVERED,
  GAPS,
  HITS_PER_DAY,
  forgetBusinessFit,
  gapReport,
  gapsWithCompanions,
  typeById
} from "../src/platform/business-fit";
import { businessFitTool } from "../src/mcp/tools/fit";
import { gapSection } from "../src/platform/pages/admin-metrics";
import { MCP_TOOL_NAMES, toolNames } from "../src/mcp/tools";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { TRIAL_TOOLS } from "../src/mcp/trial-rules";
import { mcpInstructions } from "../src/mcp/mcp";
import { parseScenario } from "./evals/scenario.mjs";
import type { ToolContext } from "../src/mcp/tools/context";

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

// ---------- D1 on Node's SQLite ----------

function d1(db: DatabaseSync): D1Database {
  const conv = (a: unknown) => (a === undefined ? null : a);
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async () => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
main.exec(`CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);`);
main.exec(readFileSync(join(ROOT, "migrations/0071_business_fit.sql"), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
// A database without the tables (the migration not applied yet)
const EMPTY = d1(new DatabaseSync(":memory:"));

const ctxOf = (o: Partial<ToolContext> = {}): ToolContext =>
  ({ sql: { exec: () => [] }, db: DB, companyId: "c1", companySlug: "s", companyName: "Canal Cuts", resendApiKey: "", runBy: "mcp:claude-ai", mcp: { grantId: "g", origin: "https://openpolsia.com" }, ...o }) as ToolContext;
const run = (ctx: ToolContext, args: Record<string, unknown>) => (businessFitTool(ctx) as any).execute(args, { toolCallId: "t", messages: [] });

// ---------- The map ----------

await test("the map: 57 types in 11 categories; every gap, companion and covered id exists; ids unique", () => {
  assert.equal(BUSINESS_TYPES.length, 57);
  assert.equal(new Set(BUSINESS_TYPES.map((t) => t.category)).size, 11);
  assert.equal(new Set(BUSINESS_TYPES.map((t) => t.id)).size, 57);
  assert.ok(!typeById("other"), '"other" is not a type of its own');
  for (const t of BUSINESS_TYPES) {
    assert.ok(/^[a-z0-9-]+$/.test(t.id) && ["green", "yellow", "red"].includes(t.fit), t.id);
    for (const g of t.gaps) assert.ok(GAPS[g], `${t.id}: gap ${g}`);
    for (const c of t.covers) assert.ok(COVERED[c], `${t.id}: covered ${c}`);
    assert.equal(new Set(t.gaps).size, t.gaps.length, `${t.id}: no gap twice`);
  }
  for (const g of Object.values(GAPS)) {
    assert.ok(["platform", "recipe", "elsewhere"].includes(g.kind), g.id);
    for (const c of g.use) assert.ok(COMPANIONS[c], `${g.id}: companion ${c}`);
  }
  // A few from the research, as written there
  assert.deepEqual(typeById("salon")!.gaps, ["sms", "google-business", "social-networks", "staff-scheduling", "in-person-payments"]);
  assert.deepEqual(GAPS.sms.use, ["infobip", "bird"]);
  assert.deepEqual(GAPS.shipping.use, ["shippo", "sendcloud"]);
  assert.equal(GAPS["google-business"].use.length, 0, "Google Business: none official");
  assert.equal(GAPS["delivery-platforms"].use.length, 0, "restaurant delivery: none found");
  // Handover shipped (members transfer, #232): covered for agencies, with its recipe
  assert.ok(!GAPS.handover && /for-someone-else\.md/.test(COVERED.handover));
  for (const id of ["agency-web", "agency-ai"]) assert.ok(typeById(id)!.covers.includes("handover") && !typeById(id)!.gaps.includes("handover"), id);
  // The content calendar shipped (scheduled post cards, socialMedia posts): covered, no gap
  assert.ok(!GAPS["content-calendar"] && /scheduled \(a content calendar across networks\)/.test(COVERED.posting));
  assert.deepEqual(typeById("agency-social")!.gaps, ["social-networks", "media-generation"]);
  // Social: each network that waits for an approval, with its own status (TODO.md "Social")
  assert.deepEqual(GAPS["social-networks"].networks!.map((n) => n.name), ["Instagram", "Facebook Pages", "Threads", "TikTok", "YouTube", "Pinterest", "Reddit", "LinkedIn pages"]);
  assert.ok(GAPS["social-networks"].networks!.every((n) => n.status.length > 10 && !/OpenPolsia|Firmkit/.test(n.status)));
  assert.ok(!/Threads/.test(COVERED.posting), "Threads: test accounts only, so a gap");
});

await test("companions: official, hosted, https links, a note; every one used by a gap; beta where the vendor says so", () => {
  const used = new Set(Object.values(GAPS).flatMap((g) => g.use));
  for (const c of Object.values(COMPANIONS)) {
    assert.ok(c.official === true && c.where === "remote", c.id);
    assert.ok(c.url === null || /^https:\/\/[a-z0-9.-]+\.[a-z]+(\/\S*)?$/.test(c.url), `${c.id}: ${c.url}`);
    assert.ok(/^https:\/\//.test(c.docs) && c.note.length > 3 && c.name && c.vendor, c.id);
    assert.ok(used.has(c.id), `${c.id} is used`);
    assert.ok(!/OpenPolsia|Firmkit/.test(c.note), `${c.id}: notes don't name a brand (tool results aren't branded)`);
  }
  assert.deepEqual(Object.values(COMPANIONS).filter((c) => c.beta).map((c) => c.id).sort(), ["brevo", "givebutter", "square", "vimeo"]);
  assert.equal(COMPANIONS.woocommerce.url, null, "WooCommerce: one URL per store");
  assert.ok(gapsWithCompanions().every((g) => g.use.length > 0));
});

await test("companions: their Claude directory and Grok marketplace listings, where they have one; the paid SEO data comes after what's free", () => {
  for (const c of Object.values(COMPANIONS)) {
    assert.ok(!c.claude || /^https:\/\/claude\.ai\/(directory\/[0-9a-f-]{36}|plugins\/id\/plugin_[A-Za-z0-9]+)$/.test(c.claude), `${c.id}: ${c.claude}`);
    assert.ok(!c.grok || /^https:\/\/grok\.com\/marketplace\/(connector\/[a-z0-9-]+|plugins\/[a-z0-9-]+\/[a-z0-9-]+)$/.test(c.grok), `${c.id}: ${c.grok}`);
  }
  assert.equal(COMPANIONS.dataforseo.claude, "https://claude.ai/plugins/id/plugin_019o6oNAP3Z23dpb2nksezZo");
  assert.ok(COMPANIONS.semrush.claude && COMPANIONS.semrush.grok && COMPANIONS.hubspot.grok);
  assert.ok(!COMPANIONS.moneybird.claude && !COMPANIONS.moneybird.grok, "not listed: no link");
  const seo = GAPS["rank-tracking"];
  assert.match(seo.meanwhile!, /testApp's seo.*screenshotPage.*getAnalytics.*optional extra/);
  assert.ok(["dataforseo", "semrush"].every((id) => /^Paid/.test(COMPANIONS[id].note)));
});

// ---------- The tool ----------

await test("no type: the type list (and other), nothing recorded; an unknown type the same", async () => {
  const out = await run(ctxOf(), { business: "A hair salon in Amsterdam" });
  assert.equal(out.types.length, 58);
  assert.ok(out.types.includes("salon: Salon, barber (Local services)") && out.types.at(-1) === "other: none of these");
  assert.match(out.pick, /call again with type/);
  assert.ok(!out.gaps && !out.unknown);
  const bad = await run(ctxOf(), { type: "hairdresser" });
  assert.equal(bad.unknown, 'No type "hairdresser".');
  assert.equal(bad.types.length, 58);
  assert.equal(q("SELECT COUNT(*) AS n FROM business_fit")[0].n, 0, "nothing recorded");
});

await test("a type: covered, the gaps with companions' links, how to add one in Claude, the brand's name; recorded", async () => {
  const out = await run(ctxOf(), { type: "salon", business: "A hair salon in Amsterdam" });
  assert.equal(out.business, "Salon, barber");
  assert.match(out.fit, /^yellow: /);
  assert.ok(out.covered.includes(COVERED.booking) && out.covered.includes(COVERED.site));
  assert.deepEqual(out.gaps.map((g: any) => g.id), ["sms", "google-business", "social-networks", "staff-scheduling", "in-person-payments"]);
  const sms = out.gaps[0];
  assert.equal(sms.kind, "platform");
  assert.deepEqual(sms.use.map((u: any) => u.name), ["Infobip", "Bird"]);
  assert.equal(sms.use[0].url, "https://mcp.infobip.com/sms");
  assert.equal(out.gaps[4].use[0].beta, true, "Square is beta");
  assert.equal(out.gaps[4].meanwhile, "a QR code to a payment link");
  assert.equal(out.gaps[1].use.length, 0, "Google Business: no companion");
  assert.ok(out.gaps[2].networks.includes("TikTok: test accounts only until TikTok's app review; then private posts until its audit"), "social: each network's status");
  assert.equal(sms.use[0].claude, "https://claude.ai/directory/c6474f8f-481d-4258-b34b-fee34f346f8d");
  assert.equal(sms.use[1].grok, "https://grok.com/marketplace/plugins/bird/bird");
  assert.match(out.addAs, /^Give the founder the companion's link for the AI they use, one click: claude .*grok .*Only without one: the url as a custom connector \(Claude: Customize → Connectors → \+ Add → Add custom connector; Grok: grok\.com\/connectors/);
  assert.match(out.tell, /what OpenPolsia covers/);
  assert.match(out.tell, /Never say OpenPolsia covers a gap/);
  assert.deepEqual(q("SELECT company_id, type_id, gaps FROM business_fit"), [{ company_id: "c1", type_id: "salon", gaps: "sms,google-business,social-networks,staff-scheduling,in-person-payments" }]);
  // The latest call wins: one row per company
  const shop = await run(ctxOf(), { type: "shop" });
  assert.ok(shop.gaps.some((g: any) => g.id === "shipping" && g.use.some((u: any) => u.name === "Shippo")));
  assert.deepEqual(q("SELECT type_id FROM business_fit"), [{ type_id: "shop" }]);
});

await test("the calling client's way to add a server: ChatGPT, Claude Code; Firmkit's name over firmkit.cc", async () => {
  assert.match((await run(ctxOf({ companyId: "c2", mcp: { grantId: "g", origin: "https://openpolsia.com", chatgpt: true } }), { type: "coach" })).addAs, /^ChatGPT: chatgpt\.com\/plugins/);
  assert.match((await run(ctxOf({ companyId: "c2", runBy: "mcp:Claude Code" }), { type: "coach" })).addAs, /^Claude Code: claude mcp add --transport http/);
  const fk = await run(ctxOf({ companyId: "c2", mcp: { grantId: "g", origin: "https://firmkit.cc" } }), { type: "coach" });
  assert.match(fk.tell, /what Firmkit covers/);
  assert.ok(!JSON.stringify(fk).includes("OpenPolsia"));
});

await test('"other": the base covered, no gaps, recorded as other', async () => {
  const out = await run(ctxOf({ companyId: "c3" }), { type: "Other" });
  assert.equal(out.business, "Other");
  assert.deepEqual(out.gaps, []);
  assert.match(out.note, /call with hit/);
  assert.deepEqual(q("SELECT type_id, gaps FROM business_fit WHERE company_id = 'c3'"), [{ type_id: "other", gaps: "" }]);
});

await test("hit: a gap id gives its companions and is counted; other words give the gap list and are not stored", async () => {
  const out = await run(ctxOf(), { hit: "SMS" });
  assert.equal(out.recorded, true);
  assert.equal(out.gap.id, "sms");
  assert.deepEqual(out.gap.use.map((u: any) => u.name), ["Infobip", "Bird"]);
  assert.match(out.tell, /doesn't do this yet, and offer Infobip or Bird \(a sign-up at that vendor\) with its link as addAs says/);
  const seo = await run(ctxOf(), { hit: "rank-tracking" });
  assert.match(seo.tell, /first what works meanwhile.*offer DataForSEO or Semrush as an optional extra/);
  assert.equal(seo.gap.use[0].claude, "https://claude.ai/plugins/id/plugin_019o6oNAP3Z23dpb2nksezZo");
  const recipe = await run(ctxOf(), { hit: "time-tracking" });
  assert.match(recipe.tell, /but you can build it here/);
  const free = await run(ctxOf(), { hit: "Peppol e-invoices\nfor the Belgian government " + "x".repeat(300).slice(0, 200) });
  assert.equal(free.gap, null);
  assert.ok(free.gaps.includes("sms: SMS and WhatsApp messages and reminders (platform) → Infobip, Bird"));
  const rows = q("SELECT gap_id, note FROM business_gap_hit WHERE company_id = 'c1' ORDER BY id");
  assert.deepEqual(rows.slice(0, 3), [{ gap_id: "sms", note: null }, { gap_id: "rank-tracking", note: null }, { gap_id: "time-tracking", note: null }]);
  assert.equal(rows.length, 3, "what the founder asked for is never stored");
  assert.equal((await run(ctxOf(), { hit: "  " })).gap, null);
});

await test(`hit: at most ${HITS_PER_DAY} a company a day; the tool still answers`, async () => {
  for (let i = 0; i < HITS_PER_DAY + 5; i++) await run(ctxOf({ companyId: "spam" }), { hit: "sms" });
  assert.equal(q("SELECT COUNT(*) AS n FROM business_gap_hit WHERE company_id = 'spam'")[0].n, HITS_PER_DAY);
  const last = await run(ctxOf({ companyId: "spam" }), { hit: "sms" });
  assert.equal(last.recorded, false);
  assert.equal(last.gap.id, "sms");
});

await test("without the tables (migration not applied): the tool answers, nothing breaks", async () => {
  const out = await run(ctxOf({ db: EMPTY }), { type: "salon" });
  assert.equal(out.gaps.length, 5);
  assert.equal((await run(ctxOf({ db: EMPTY }), { hit: "sms" })).recorded, false);
  await forgetBusinessFit(EMPTY, "c1");
  await assert.rejects(gapReport(EMPTY));
  assert.match(gapSection(null), /Not available \(migration 0071 not applied/);
});

// ---------- Over MCP ----------

await test("over MCP: a company tool, read-only, in agent trials; the instructions and the skill say when to use it; the skill eval parses", () => {
  assert.ok(MCP_TOOL_NAMES.includes("businessFit" as any) && toolNames().includes("businessFit"));
  assert.equal(TOOL_META.businessFit.annotations.readOnlyHint, true);
  assert.equal(TOOL_META.businessFit.annotations.destructiveHint, false);
  assert.ok(TRIAL_TOOLS.includes("businessFit"));
  for (const chatgpt of [false, true]) {
    const text = mcpInstructions({ id: "c1", name: "Canal Cuts" }, null, { chatgpt });
    assert.match(text, /At the start of a business, businessFit/);
    // OpenAI: a plugin's instructions send the AI to no other connector
    if (chatgpt) assert.doesNotMatch(text, /companion|custom connector|MCP server/);
    else assert.match(text, /businessFit with hit \(the gap's id\) names the companion to offer\. To add one, give the founder its directory link for their AI \(claude or grok, one click\), its URL as a custom connector only when there is none/);
    assert.match(text, /Never say OpenPolsia covers a gap/);
  }
  const skill = readFileSync(join(ROOT, "skills/start-my-business/SKILL.md"), "utf8");
  assert.match(skill, /## What OpenPolsia covers\n\nOnce the page is live/);
  assert.match(skill, /`businessFit` with `hit`/);
  const s = parseScenario(JSON.parse(readFileSync(join(ROOT, "scripts/evals/skill-start-my-business-fit.json"), "utf8")), "skill-start-my-business-fit.json");
  assert.equal(s.skill, "start-my-business");
});

// ---------- The report ----------

await test("the report: per gap, companies that hit it and companies whose type has it; eval companies left out; free text escaped", async () => {
  main.exec("DELETE FROM business_fit; DELETE FROM business_gap_hit;");
  const now = Date.parse("2026-12-07T12:00:00Z");
  const at = (d: number) => new Date(now - d * 86400_000).toISOString();
  const fit = main.prepare("INSERT INTO business_fit (company_id, type_id, gaps, at) VALUES (?, ?, ?, ?)");
  fit.run("a", "salon", "sms,google-business", at(1));
  fit.run("b", "salon", "sms,google-business", at(2));
  fit.run("old", "salon", "sms", at(40));
  fit.run("ev", "salon", "sms", at(1));
  const hit = main.prepare("INSERT INTO business_gap_hit (company_id, gap_id, note, at) VALUES (?, ?, ?, ?)");
  hit.run("a", "sms", null, at(1));
  hit.run("a", "sms", null, at(1));
  hit.run("b", "vat", null, at(3));
  hit.run("b", "other", "<b>Peppol</b> invoices", at(1));
  hit.run("ev", "vat", null, at(1));
  main.prepare("INSERT INTO eval_company (id, tier, created_at) VALUES ('ev', 'paid', ?)").run(at(5));
  const r = await gapReport(DB, { now });
  const by = Object.fromEntries(r.rows.map((x) => [x.gap, x]));
  assert.deepEqual(by.sms, { gap: "sms", label: GAPS.sms.label, kind: "platform", inFit: 2, hits: 2, hitCompanies: 1 });
  assert.deepEqual([by.vat.hits, by.vat.hitCompanies, by.vat.inFit], [1, 1, 0]);
  assert.equal(by.other.kind, "other");
  assert.deepEqual(r.types, [{ type: "salon", companies: 2 }]);
  assert.deepEqual(r.other.map((o) => o.note), ["<b>Peppol</b> invoices"]);
  const html = gapSection(r);
  assert.ok(html.includes("<h2>Gaps founders hit</h2>") && html.includes("<tr><th colspan=\"3\">Platform</th></tr>") && html.includes("&lt;b&gt;Peppol&lt;/b&gt; invoices") && !html.includes("<b>Peppol"));
  assert.ok(html.includes(`<td>${GAPS.sms.label} <small>sms</small></td><td>1 <small>(2)</small></td><td>2</td>`), html);
  assert.match(gapSection({ days: 30, rows: [], types: [], other: [] }), /None in the last 30 days/);
});

await test("deleting a company deletes its rows", async () => {
  await forgetBusinessFit(DB, "a");
  assert.equal(q("SELECT COUNT(*) AS n FROM business_fit WHERE company_id = 'a'")[0].n, 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM business_gap_hit WHERE company_id = 'a'")[0].n, 0);
  assert.equal(q("SELECT COUNT(*) AS n FROM business_fit WHERE company_id = 'b'")[0].n, 1);
  assert.match(readFileSync(join(ROOT, "src/platform/companies.ts"), "utf8"), /await forgetBusinessFit\(env\.DB, companyId\)/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
