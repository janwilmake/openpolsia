// get-paid.ts and stripe-countries.ts: the dashboard's Get paid (the
// company, the country said before Stripe's form, back into an unfinished
// one, then something to buy in their AI), and its one button on the
// dashboard. D1 on Node's SQLite with the real migrations.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { formIsForAll, getPaid } from "../src/platform/get-paid";
import { STRIPE_COUNTRIES, stripeCountryRefusal, stripeTakes } from "../src/capabilities/payments/stripe-countries";
import { noStripeIn } from "../src/capabilities/payments/no-stripe";
import { dashboardHTML, signedInPage } from "../src/platform/pages/account-pages";
import { BRANDS } from "../src/platform/brand";
import { accountSecretsFor } from "../src/platform/secrets";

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
// The company's own object answers onlyItsOwner by the account secrets' rule (D1's part; a previous owner: by hand)
const previousOwner = new Set<string>();
const COMPANY_DO = { idFromName: (id: string) => id, get: (id: string) => ({ onlyItsOwner: async () => !previousOwner.has(id) && (await accountSecretsFor(DB, undefined, id)).ownerId !== null && !(await accountSecretsFor(DB, undefined, id)).shared }) };
const env = { DB, COMPANY_DO, FEE_FLAT_FROM: "2026-01-01T00:00:00Z" } as any;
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
  assert.equal(stripeCountryRefusal("PR"), "For Puerto Rico, choose United States: Stripe takes businesses there as US ones.");
});

await test("no company of their own: make one first, in their AI", async () => {
  user("ann");
  assert.match(await body("ann"), /Tell your AI what you want to make\./);
});

await test("one company, nothing set up: a country of theirs we keep: straight on to Stripe's form; a guess (this visit's, or NL): the same line, waiting for their click", async () => {
  user("bo", "NL"), company("c-bo", "bo", "Bo's <Bakery>");
  const html = await body("bo");
  assert.ok(html.includes("Bo&#39;s &lt;Bakery&gt;") || html.includes("Bo's &lt;Bakery&gt;"), "escaped");
  assert.match(html, /about 5 minutes/);
  assert.match(html, /10% of each payment/);
  assert.match(html, /data-to="\/api\/company\/c-bo\/stripe\/onboard" data-go="1"><input type="hidden" name="country" id="gpc" value="NL"><span class="gpc">Stripe account in Netherlands · <a href="\/get-paid\?company=c-bo&amp;pick=1">change<\/a><\/span>/);
  assert.doesNotMatch(html, /<select/);
  // "change": the list, theirs chosen, in Stripe's own terms
  const pick = await body("bo", "?company=c-bo&pick=1");
  assert.match(pick, /Where you live, or where your business is registered<select[\s\S]*<option value="NL" selected>Netherlands<\/option>[\s\S]*<\/select><small>Payouts go to a bank account in that country\.<\/small>/);
  assert.doesNotMatch(pick, /data-go/);
  assert.match(pick, /<option value="other" data-no="Stripe takes businesses only in the countries in this list/);
  shots("get-paid-form.html", pick);
  // None kept: this visit's country, said, and the form waits for the click
  user("dee"), company("c-dee", "dee", "Dee");
  const de = await getPaid({ ...env, SHARED_STRIPE: "on" }, { userId: "dee", url: new URL("https://firmkit.ai/get-paid"), brand, routines: claude, requestCountry: "DE" });
  assert.ok("body" in de);
  if ("body" in de) {
    assert.match(de.body, /data-to="\/api\/company\/c-dee\/stripe\/onboard"><input type="hidden" name="country" id="gpc" value="DE"><span class="gpc">Stripe account in Germany · <a href="\/get-paid\?company=c-dee&amp;pick=1">change<\/a><\/span>/);
    assert.match(de.body, /<button class="cta" type="submit" id="gpb">Open Stripe(&#39;|')s form<\/button>/);
    assert.doesNotMatch(de.body, /data-go/);
    // Alone, no account for all yet: which form this is, above the country line
    assert.match(de.body, /<p class="gpw"><b>This is your Stripe for all companies you run alone\.<\/b><\/p>\n<form[^>]*><input type="hidden" name="country" id="gpc" value="DE"><span class="gpc">Stripe account in Germany/);
    shots("get-paid-guess.html", de.body);
  }
  // Nothing at all: the Netherlands, also waiting
  const nl = await body("dee");
  assert.match(nl, /data-to="\/api\/company\/c-dee\/stripe\/onboard"><input type="hidden" name="country" id="gpc" value="NL">/);
  assert.doesNotMatch(nl, /data-go/);
});

await test("a guess Stripe doesn't take (Ghana): never refused; the list with nothing chosen, the button waiting; refused once they pick it", async () => {
  user("cy", "GH"), company("c-cy", "cy", "Cy Shop");
  const html = await body("cy");
  assert.doesNotMatch(html, /data-go/);
  assert.match(html, /<option value="" selected data-no=" ">Choose…<\/option><option value="GH" data-no="Stripe doesn(&#39;|')t take businesses in Ghana yet[^"]*Paystack[^"]*">Ghana<\/option>/);
  assert.match(html, /<p class="no" id="gpn" hidden><\/p><button class="cta" type="submit" id="gpb" disabled/);
  assert.match(html, /<option value="FR">France<\/option>/);
  // The other way to take orders, under the list; not where Stripe works, or where only the form asks for another pick (Puerto Rico)
  assert.match(html, /Stripe isn(&#39;|')t in your country yet: take orders another way\./);
  assert.match(html, /local-orders\.md/);
  assert.doesNotMatch(await body("dee"), /another way|local-orders/);
  assert.deepEqual(["GH", "zw", "PR", "XX", "NL", "", null].map(noStripeIn), [true, true, false, false, false, false, false]);
  shots("get-paid-cameroon.html", html);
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

await test("Stripe once per founder, on for everyone: alone and no account for all yet: that form; alone with one: nothing to set up; with others: the company's own; an own account stays", async () => {
  const on = { ...env, SHARED_STRIPE: "on" };
  const at = (u: string, q = "") => getPaid(on, { userId: u, name: "Gus Founder", url: new URL(`https://firmkit.ai/get-paid${q}`), brand, routines: claude }).then((r) => ("body" in r ? r.body : JSON.stringify(r)));
  // 1. Alone, no account for all yet: the form, said to be theirs for every company they run alone
  user("gus", "NL"), company("c-gus", "gus", "Gus");
  assert.match(await at("gus"), /<b>This is your Stripe for all companies you run alone\.<\/b>[\s\S]*data-go="1"/);
  // ... verified: offered as the account for all (their passkey; makeOwnerAccount)
  account("c-gus", { details_submitted: 1, charges_enabled: 1 });
  const offer = await at("gus");
  assert.match(offer, /Use this Stripe account for all companies you run alone\?[\s\S]*value="Gus Founder"[\s\S]*Use it for all my companies/);
  shots("get-paid-owner.html", offer);
  // 2. Alone, with a verified account for all (made from c-gus): a new company needs no form
  main.prepare(`INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, details_submitted, created_at, updated_at) VALUES ('acct_c-gus', 'gus', 'Gus Ltd', 'c-gus', 1, 1, '2026-12-10', '2026-12-10')`).run();
  main.exec(`DELETE FROM stripe_account WHERE company_id = 'c-gus'`);
  company("c-gus2", "gus", "Gus Two");
  const shared = await at("gus", "?company=c-gus2");
  assert.ok(/Gus Two<\/b> takes payments through your own Stripe account \(sold by Gus Ltd\), with nothing to set up\./.test(shared) && !/Open Stripe|Opening Stripe/.test(shared) && /make%20something%20people%20can%20buy/.test(shared), shared);
  shots("get-paid-shared.html", shared);
  // Off for it: as before, its own form
  assert.match(await body("gus", "?company=c-gus2"), /Opening Stripe(&#39;|')s form/);
  // 3. More people in it: its own form, said so
  company("c-gus3", "gus", "Gus Three");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c-gus3', 'bo', 'member', '2026-12-10')`).run();
  const team = await at("gus", "?company=c-gus3");
  assert.match(team, /<b>This form is for Gus Three only \(more people work in it\)\.<\/b>/);
  shots("get-paid-team.html", team);
  // The MCP's rule (onlyItsOwner): a previous owner counts as someone else, and so does an open invite
  company("c-gus5", "gus", "Gus Five"), previousOwner.add("c-gus5");
  assert.match(await at("gus", "?company=c-gus5"), /This form is for Gus Five only/);
  company("c-gus6", "gus", "Gus Six");
  main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv6', 'h6', 'c-gus6', 'x@example.org', 'member', 'gus', '2026-12-10', ?)`).run(Date.now() + 86400_000);
  assert.match(await at("gus", "?company=c-gus6"), /This form is for Gus Six only/);
  // An account of its own stays its own: back into its form, or taking payments, never offered as the one for all
  company("c-gus4", "gus", "Gus Four"), account("c-gus4");
  assert.deepEqual(await getPaid(on, { userId: "gus", url: new URL("https://firmkit.ai/get-paid?company=c-gus4"), brand, routines: claude }), { redirect: "/api/company/c-gus4/stripe/onboard" });
  main.exec(`UPDATE stripe_account SET details_submitted = 1, charges_enabled = 1 WHERE company_id = 'c-gus4'`);
  const own = await at("gus", "?company=c-gus4");
  assert.ok(/Gus Four<\/b> can take payments\./.test(own) && !/Use this Stripe account for all/.test(own));
  // Already sharing: never the form, and a paused account says so
  main.prepare(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c-gus2', 'acct_c-gus', 'gus', '2026-12-10')`).run();
  main.exec(`UPDATE stripe_owner_account SET charges_enabled = 0`);
  assert.match(await body("gus", "?company=c-gus2"), /takes payments through your own Stripe account[\s\S]*Stripe paused it/);
});

await test("the dashboard knows when the form is for all companies they run alone: shared on, no account for all, nobody else in theirs", async () => {
  const on = { ...env, SHARED_STRIPE: "on" };
  user("hal"), company("c-hal", "hal", "Hal");
  assert.equal(await formIsForAll(on, "hal", ["c-hal"]), true);
  assert.equal(await formIsForAll(env, "hal", ["c-hal"]), false, "shared off");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c-hal', 'bo', 'member', '2026-12-10')`).run();
  assert.equal(await formIsForAll(on, "hal", ["c-hal"]), false, "someone else in one");
  main.exec(`DELETE FROM company_member WHERE company_id = 'c-hal'`);
  main.prepare(`INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, created_at, updated_at) VALUES ('acct_hal', 'hal', 'Hal', 'c-hal', 1, '2026-12-10', '2026-12-10')`).run();
  assert.equal(await formIsForAll(on, "hal", ["c-hal"]), false, "an account for all already");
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

await test("the dashboard: one Get paid; on the Next line when that is the step, else in the head, in one row with the other buttons; its lines \"Stripe account in … · change\" under the row", () => {
  const co = { id: "c1", name: "Rose", slug: "rose", role: "owner", appsHost: "rose.firmkit.app", address: "rose@firmkit.ai", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
  const dash = (step: any, getPaid?: any) => dashboardHTML({ email: "a@example.com", companies: [co], approvals: 0, step, getPaid, brand, routines: claude });
  const count = (h: string) => (h.match(/href="\/get-paid"/g) || []).length;
  const nl = { country: "NL", taken: true };
  const head = dash("form", { country: nl, head: true });
  // The form would be their Stripe for every company they run alone: said above the country line
  assert.match(dash("form", { country: nl, head: true, forAll: true }), /<\/div><div class="gpn"><span class="gpc">This is your Stripe for all companies you run alone\.<\/span><br><span class="gpc">Stripe account in Netherlands/);
  assert.match(dash("pay", { country: nl, head: false, forAll: true }), /<div class="gpn"><span class="gpc">This is your Stripe for all companies you run alone\.<\/span><br><span class="gpc">Stripe account in Netherlands/);
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "dash-get-paid-for-all.html"), dash("form", { country: nl, head: true, forAll: true }));
  assert.equal(count(head), 1);
  assert.match(head, /<div class="acts"><a class="cta sec" href="\/get-paid">Get paid<\/a>[\s\S]*?<\/div><div class="gpn"><span class="gpc">Stripe account in Netherlands · <a href="\/get-paid\?pick=1">change<\/a><\/span><\/div><\/div>/);
  for (const s of ["pay", "payForm"]) {
    const h = dash(s, { country: nl, head: false });
    assert.equal(count(h), 1, s);
    assert.match(h, /<div class="gpn"><span class="gpc">Stripe account in Netherlands · <a href="\/get-paid\?pick=1">change<\/a><\/span><\/div><div class="next">[\s\S]*href="\/get-paid">(Get paid|Finish it)<\/a>/);
  }
  // Where they signed up from isn't in Stripe's list: no "Stripe account in Ghana" (there is none), and the way on for a business elsewhere
  const gh = dash("form", { country: { country: "GH", taken: false }, head: true });
  assert.match(gh, /Stripe isn't in Ghana yet · <a href="\/get-paid\?pick=1">business in another country\?<\/a>/);
  assert.doesNotMatch(gh, /Stripe account in/);
  assert.doesNotMatch(head, /isn(&#39;|')t in/);
  // Puerto Rico: Stripe takes it as United States. The form begun for another country: no line about theirs
  assert.match(dash("pay", { country: { country: "PR", taken: false }, head: false }), /Stripe account in Puerto Rico/);
  const begun = dash("payForm", { country: null, head: false });
  assert.ok(/Finish it<\/a>/.test(begun) && !/Stripe isn(&#39;|')t in|Stripe account in/.test(begun));
  assert.equal(count(dash("form")), 0, "not an owner, or something to buy already");
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "dash-get-paid.html"), head);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
