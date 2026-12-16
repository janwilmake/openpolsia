// get-paid.ts and stripe-countries.ts: the dashboard's Get paid (the
// company, the country said before Stripe's form, back into an unfinished
// one, then something to buy in their AI), and its one button on the
// dashboard. D1 on Node's SQLite with the real migrations.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getPaid } from "../src/platform/get-paid";
import { STRIPE_COUNTRIES, stripeCountryRefusal, stripeTakes } from "../src/capabilities/payments/stripe-countries";
import { dashboardHTML, signedInPage } from "../src/platform/pages/account-pages";
import { BRANDS } from "../src/platform/brand";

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
const env = { DB, FEE_FLAT_FROM: "2026-01-01T00:00:00Z" } as any;
const brand = BRANDS.firmkit;
const claude = { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } as any;
const user = (id: string, country: string | null = null) => main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, country) VALUES (?, ?, ?, 1, '2026-12-01', '2026-12-01', ?)`).run(id, id, `${id}@example.com`, country);
const company = (id: string, u: string, name: string) => main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'describe', ?)`).run(id, u, name, id, `2026-12-0${id.length}`);
const account = (c: string, o: Record<string, unknown> = {}) => {
  const row = { company_id: c, mode: "live", account_id: `acct_${c}`, created_at: "2026-12-10", updated_at: "2026-12-10", ...o };
  main.prepare(`INSERT INTO stripe_account (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...(Object.values(row) as any[]));
};
const page = (u: string, q = "") => getPaid(env, { userId: u, url: new URL(`https://firmkit.ai/get-paid${q}`), brand, routines: claude });
const body = async (u: string, q = "") => {
  const r = await page(u, q);
  assert.ok("body" in r, JSON.stringify(r));
  return r.body;
};
const shots = (name: string, html: string) => process.env.OP_SHOTS && writeFileSync(join(process.env.OP_SHOTS, name), signedInPage({ title: "Get paid", brand, email: "kim@example.com", body: html, scripts: [], approvals: 0 }));

await test("the countries: Stripe's own 44, with its source; India, Indonesia and Paystack's apart; said in one sentence", () => {
  assert.equal(STRIPE_COUNTRIES.length, 44);
  assert.ok(stripeTakes("nl") && stripeTakes("US") && !stripeTakes("CM") && !stripeTakes("IN") && !stripeTakes(""));
  assert.equal(stripeCountryRefusal("NL"), null);
  assert.equal(stripeCountryRefusal("nonsense"), null, "not a code: the two-letter check says so");
  assert.match(stripeCountryRefusal("CM")!, /^Stripe doesn't take businesses in Cameroon yet \(stripe\.com\/global, 16 Dec 2026\)/);
  assert.doesNotMatch(stripeCountryRefusal("CM")!, /Paystack/);
  assert.match(stripeCountryRefusal("gh")!, /In Ghana, Stripe works through Paystack/);
});

await test("no company of their own: make one first, in their AI", async () => {
  user("ann");
  assert.match(await body("ann"), /Tell your AI what you want to make\./);
});

await test("one company, nothing set up: what Stripe asks, the fee, their country chosen; Stripe's form by one click", async () => {
  user("bo", "NL"), company("c-bo", "bo", "Bo's <Bakery>");
  const html = await body("bo");
  assert.ok(html.includes("Bo&#39;s &lt;Bakery&gt;") || html.includes("Bo's &lt;Bakery&gt;"), "escaped");
  assert.match(html, /about 5 minutes/);
  assert.match(html, /10% of each payment/);
  assert.match(html, /<option value="NL" selected>Netherlands<\/option>/);
  assert.match(html, /data-to="\/api\/company\/c-bo\/stripe\/onboard"/);
  assert.match(html, /id="gpn" hidden/);
  assert.doesNotMatch(html, /id="gpb" disabled/);
  assert.match(html, /<option value="other" data-no="Stripe takes businesses only in the countries in this list/);
  shots("get-paid-form.html", html);
});

await test("a country Stripe doesn't take: said before the form, the button off; another country can still be chosen", async () => {
  user("cy", "CM"), company("c-cy", "cy", "Cy Shop");
  const html = await body("cy");
  assert.match(html, /<option value="CM" selected data-no="Stripe doesn&#39;t take businesses in Cameroon yet|<option value="CM" selected data-no="Stripe doesn't take businesses in Cameroon yet/);
  assert.match(html, /<p class="no" id="gpn">Stripe doesn(&#39;|')t take businesses in Cameroon yet/);
  assert.match(html, /id="gpb" disabled/);
  assert.match(html, /<option value="FR">France<\/option>/);
  shots("get-paid-cameroon.html", html);
  // Their country not known: they choose; the button waits for it
  user("dee"), company("c-dee", "dee", "Dee");
  assert.match(await body("dee"), /<option value="" selected data-no=" ">Choose…<\/option>[\s\S]*id="gpb" disabled/);
});

await test("Stripe's form started: straight back into it; just failed to open: try again", async () => {
  account("c-bo");
  assert.deepEqual(await page("bo"), { redirect: "/api/company/c-bo/stripe/onboard" });
  assert.match(await body("bo", "?company=c-bo&payments=error"), /didn't open just now[\s\S]*href="\/api\/company\/c-bo\/stripe\/onboard">Try again/);
});

await test("Stripe has the details, or takes payments: make something to buy, in their AI", async () => {
  main.exec(`UPDATE stripe_account SET details_submitted = 1 WHERE company_id = 'c-bo'`);
  assert.match(await body("bo"), /Stripe has your details and checks them/);
  main.exec(`UPDATE stripe_account SET charges_enabled = 1 WHERE company_id = 'c-bo'`);
  const html = await body("bo");
  assert.match(html, /can take payments\./);
  assert.ok(html.includes("https://claude.ai/new?q=Use%20Firmkit%3A%20make%20something%20people%20can%20buy"), html);
  shots("get-paid-done.html", html);
});

await test("in a client's name: theirs to finish, no form for the founder", async () => {
  user("eve", "BE"), company("c-eve", "eve", "Eve"), account("c-eve", { onboarding_for_email: "client@example.com" });
  const html = await body("eve");
  assert.match(html, /in your client(&#39;|')s name \(client@example\.com\)/);
  assert.doesNotMatch(html, /Open Stripe/);
});

await test("several companies: which one (the unfinished one if only one is); another's company isn't theirs", async () => {
  company("c-bo2", "bo", "Bo Two");
  const html = await body("bo");
  assert.match(html, /Which company\?/);
  assert.match(html, /href="\/get-paid\?company=c-bo2">Bo Two<\/a><span class="end"><\/span>/);
  assert.match(html, /takes payments/);
  account("c-bo2");
  assert.deepEqual(await page("bo"), { redirect: "/api/company/c-bo2/stripe/onboard" });
  assert.deepEqual(await page("bo", "?company=c-eve"), { redirect: "/get-paid" });
});

await test("the dashboard: one Get paid; on the Next line when that is the step, else in the head; the country on it", () => {
  const co = { id: "c1", name: "Rose", slug: "rose", role: "owner", appsHost: "rose.firmkit.app", address: "rose@firmkit.ai", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
  const dash = (step: any, getPaid?: any) => dashboardHTML({ email: "a@example.com", companies: [co], approvals: 0, step, getPaid, brand, routines: claude });
  const count = (h: string) => (h.match(/href="\/get-paid"/g) || []).length;
  const head = dash("form", { country: "NL", head: true });
  assert.equal(count(head), 1);
  assert.match(head, /<a class="cta sec gp" href="\/get-paid">Get paid<\/a>/);
  for (const s of ["pay", "payForm"]) {
    const h = dash(s, { country: "NL", head: false });
    assert.equal(count(h), 1, s);
    assert.match(h, /<div class="next">[\s\S]*href="\/get-paid">(Get paid|Finish it)<\/a>/);
  }
  assert.match(dash("form", { country: "CM", head: true }), /Get paid<small>Stripe isn(&#39;|')t in Cameroon yet<\/small>/);
  assert.match(dash("pay", { country: "CM", head: false }), /Ready to get paid\? Stripe isn(&#39;|')t in Cameroon yet\./);
  assert.equal(count(dash("form")), 0, "not an owner, or something to buy already");
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "dash-get-paid.html"), dash("form", { country: "NL", head: true }));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
