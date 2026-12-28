// The domain page, the ads confirm page and the DPA card say, ask and post
// what they did before they got the form look (form-page.ts): for every state
// of each page, its words in order, and each form's address, fields, boxes
// and buttons, against form-look.json, recorded from the pages as they were.
// No page needs a script to post what it posts (the DPA card always did: its
// script is the same). Words or a field changed on purpose:
// OP_RECORD=1 node scripts/check.mjs form-look, and read the diff.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { APPROVAL_CSS } from "../src/platform/pages/approval-look";
import { adsApprovalPageHTML, type AdsApprovalView } from "../src/capabilities/ads/ads-approval";
import { priceFor, type Quote } from "../src/capabilities/domains/domain-sales";
import { SALES_PAGE_HEADERS, domainSalesPageHTML, type BuyView, type RegItem, type SalesPageInput } from "../src/capabilities/domains/pages/domain-sales-page";
import { CONSENT_HEADERS, consentPage } from "../src/mcp/pages/mcp-consent";
import { companyPageHTML } from "../src/platform/pages/account-pages";

let passed = 0;
const test = (name: string, run: () => void) => {
  run();
  passed++;
  console.log(`ok   ${name}`);
};

// ---------- Every state, with made-up data ----------

const company = { id: "c1", name: "Harbor <Bikes>", slug: "harbor-bikes" };
const quote = (domain: string, years = 1): Quote => ({ ok: true, available: true, domain, years, regCostCents: 1000, costCents: 1000 * years, renewalCostCents: 1000, renewalPriceCents: priceFor(1000, 1000, 1).priceCents, priceCents: priceFor(1000, 1000, years).priceCents });
const saved = { name: "Robin Sample", organization: "Harbor Lane Repairs", email: "robin@harborbikes.example", phone: "+15035550123", street: "12 Example Street", city: "Portland", postalCode: "97201", state: "Oregon", country: "US", legalForm: "company", registrationNumber: "12-3456789", role: "Owner", tradeName: "Harbor Bikes" };
const typed = { name: "Robin \"R\" Sample", organization: "Harbor", email: "robin@harborbikes.example", phone: "+1503", street: "12 Example Street", city: "Portland", postal_code: "97201", state: "Oregon", country: "US", registrant: "self" };
const buy = (o: Partial<BuyView> = {}, domain = "harborbikes.com", years = 1): Partial<SalesPageInput> => ({ buy: { domain, years, quote: quote(domain, years), refusal: null, sandbox: false, form: { email: "robin@harborbikes.example", registrant: "self" }, purchaseId: "dr_00000000-0000-4000-8000-000000000000", ...o } });
const reg = (o: Record<string, unknown> = {}, item: Partial<RegItem> = {}): RegItem =>
  ({ view: { domain: "harborbikes.com", state: "registered", years: 1, paidUsd: 11, renewalPerYearUsd: 11, registeredAt: "2026-06-01", expiresAt: "2027-06-01", autoRenew: true, renewal: "$11.00 charged on 2027-05-02", connected: true, ...o }, dns: null, ...item }) as unknown as RegItem;
const records = [
  { id: "r1", type: "TXT", name: "harborbikes.com", content: "v=spf1 -all" },
  { id: "r2", type: "MX", name: "harborbikes.com", content: "mail.example", priority: 10 },
  { id: "r3", type: "A", name: "www.harborbikes.com", content: "192.0.2.1", neededFor: "the website" }
] as any;
const moving = { endings: ".nl, .be", view: null, open: [] };

const sales = (o: Partial<SalesPageInput>) => domainSalesPageHTML({ company, regs: [], approvals: 0, email: "robin@harborbikes.example", ...o });
const ads = (o: Partial<AdsApprovalView> = {}) =>
  adsApprovalPageHTML(consentPage, { companyName: company.name, title: "Ad campaign: Spring check on Google Ads", rows: [["Network", "Google Ads"], ["Budget", "$10 a day, at most $110.00"], ["Landing page", "https://harborbikes.example/check?a=1&b=2"], ["Texts", "Bike check in a day · Book online"]], network: "Google Ads", advertiser: "Harbor Lane Repairs", capUsd: "$110.00", consumer: false, country: "US", registration: "12-3456789", refused: null, ...o }, "/mcp/approve/abc");
const last = { legalName: "Harbor Lane Repairs", regNo: "12-3456789", address: "12 Example Street, Portland", contactEmail: "privacy@harborbikes.example", version: "2026-12-15", hash: "0".repeat(64), acceptedBy: "robin@harborbikes.example", acceptedAt: "2026-12-16T10:00:00Z" };
const card = (role: string, dpa: Record<string, unknown>) => {
  const page = companyPageHTML({ email: "robin@harborbikes.example", approvals: 0, ownerEmail: role === "owner" ? "robin@harborbikes.example" : null, dpa, company: { ...company, role, appsHost: "harbor.example", address: "hi@harbor.example", domains: [], parked: [], repos: [], apps: [], site: null, people: [] } } as any);
  return page.slice(Math.max(0, page.indexOf('<div class="card" id="dpa"')), page.indexOf("</main>"));
};

const STATES: Record<string, () => string> = {
  "domains: none yet": () => sales({}),
  "domains: a yes": () => sales({ notice: { ok: true, text: "DNS record saved." } }),
  "domains: a no, try again": () => sales({ notice: { ok: false, text: "Nothing was paid <now>.", again: "/dashboard/harbor-bikes/domains?buy=a.com&years=1" } }),
  "buy: no answer": () => sales(buy({ quote: { ok: false, error: "Limit: name checks for today are used up." } })),
  "buy: taken": () => sales(buy({ quote: { ok: true, available: false, domain: "harborbikes.com", reason: "taken" } })),
  "buy: this company can't": () => sales(buy({ refusal: "Not on this plan." })),
  "buy: nothing saved": () => sales(buy()),
  "buy: a failed submit": () => sales({ ...buy({ form: { ...typed, save: "0" }, edit: true }, "harborbikes.com", 3), notice: { ok: false, text: "Enter a phone number." } }),
  "buy: a failed submit, save ticked": () => sales(buy({ form: { ...typed, save: "1" }, edit: true })),
  "buy: for a client": () => sales(buy({ form: { ...typed, registrant: "client" } })),
  "buy: sandbox": () => sales(buy({ sandbox: true })),
  "buy: with VAT": () => sales(buy({ tax: true })),
  "buy: an organization needed, at least 2 years": () => sales(buy({ needsOrganization: true, minYears: 2 }, "harborbikes.com", 2)),
  "buy: a country's ending": () => sales(buy({}, "harborbikes.nl")),
  "buy: companies only, both numbers": () => sales(buy({ form: { ...typed, vat_number: "RO123" } }, "harborbikes.ro")),
  "buy: saved details": () => sales(buy({ saved })),
  "buy: saved, email not confirmed, for a client": () => sales(buy({ saved, unconfirmed: true, form: { registrant: "client" } }, "harborbikes.com", 2)),
  "buy: saved, the company's own card": () => sales(buy({ saved, card: { label: "Visa •••• 4242", own: true } })),
  "buy: saved, the account's card": () => sales(buy({ saved, card: { label: "Visa •••• 4242", own: false } })),
  "buy: saved, sandbox": () => sales(buy({ saved, sandbox: true })),
  "buy: saved, a registration number asked": () => sales(buy({ saved }, "harborbikes.fi")),
  "buy: saved, changing": () => sales(buy({ saved, edit: true, form: typed })),
  renew: () => sales({ renew: { domain: "harborbikes.com", cents: 1100, expiresAt: "2027-06-01T00:00:00Z" } }),
  "renew: with VAT": () => sales({ renew: { domain: "harborbikes.com", cents: 1100, expiresAt: null, tax: true } }),
  "move in: offered": () => sales({ moveIn: moving }),
  "move in: not possible": () => sales({ moveIn: { ...moving, view: { domain: "harbor.com", problem: "Only .nl, .be domains can move in here for now." } } }),
  "move in: DNS first": () => sales({ moveIn: { ...moving, view: { domain: "harbor.nl", problem: "Its DNS isn't here yet.", needsDns: true } } }),
  "move in: the form": () => sales({ moveIn: { ...moving, view: { domain: "harbor.nl", problem: null, renewalCents: 700, costCents: 600 } } }),
  "move in: one running, one failed": () => sales({ moveIn: { ...moving, open: [{ domain: "a.nl", state: "requested", error: null }, { domain: "b.nl", state: "failed", error: "Wrong code." }] as any } }),
  "bought: with DNS": () => sales({ regs: [reg({}, { dns: { records } })] }),
  "bought: a failed renewal": () => sales({ regs: [reg({ autoRenew: false, renewal: "the charge failed" }, { retry: true, dns: { error: "no answer" } })] }),
  "bought: not registered": () => sales({ regs: [reg({ state: "failed", problem: "The phone number is invalid", autoRenew: null, renewal: undefined, expiresAt: null, connected: undefined })] }),
  "details: none": () => sales({ identity: { values: {}, saved: false } }),
  "details: saved": () => sales({ identity: { values: saved, saved: true } }),
  "details: another company's": () => sales({ identity: { values: saved, saved: false, sameAs: "Harbor Boats" } }),
  "details: a failed save": () => sales({ identity: { values: { ...saved, country: "Oregon" }, saved: true, open: true }, notice: { ok: false, text: "Country: 2 letters." } }),
  "ads: a business": () => ads(),
  "ads: a consumer": () => ads({ consumer: true, registration: null, country: "NL" }),
  "ads: refused": () => ads({ refused: "Ads are for businesses only <there>." }),
  "dpa: not accepted, the owner": () => card("owner", { last: null, changed: false }),
  "dpa: not accepted, an admin": () => card("admin", { last: null, changed: false }),
  "dpa: accepted": () => card("owner", { last, changed: false }),
  "dpa: a new version": () => card("admin", { last, changed: true }),
  "dpa: a member": () => card("member", { last, changed: true }),
  "dpa: a member, not accepted": () => card("member", { last: null, changed: false })
};

// ---------- What a page says and posts ----------

const plain = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const words = (h: string) => plain(h.replace(/<(style|script)\b[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").replace(/ (?=[.,:;)])/g, "").trim();
/** How a tag looks, not what it does */
const LOOK = new Set(["class", "style", "id", "tabindex"]);
const bare = (tag: string) => tag.replace(/\s([a-z-]+)(?:="[^"]*")?(?=[\s>])/g, (m, k) => (LOOK.has(k) ? "" : m));
/** A form's own tag, then its fields, a select's options, and its buttons with their words */
const formsOf = (h: string) =>
  [...h.matchAll(/<form\b[^>]*>[^]*?<\/form>/g)].map(([f]) =>
    [...f.matchAll(/<(form|input|select|textarea|option|button)\b[^>]*>(?:(?<=<(?:option|button)\b[^>]*>)[^]*?(?=<\/))?/g)].map(([m]) => bare(m.match(/^<[^>]*>/)![0]) + words(m))
  );
const mainOf = (h: string) => h.match(/<main[^>]*>([^]*)<\/main>/)?.[1] ?? h;
const seen = (h: string) => ({ says: words(mainOf(h)), links: [...mainOf(h).matchAll(/<a\b[^>]*>/g)].map(([a]) => bare(a)), forms: formsOf(mainOf(h)) });

const FILE = "scripts/form-look.json";
const now = Object.fromEntries(Object.entries(STATES).map(([k, draw]) => [k, seen(draw())]));
if (process.env.OP_RECORD === "1" || !existsSync(FILE)) writeFileSync(FILE, JSON.stringify(now, null, 1) + "\n");
const before = JSON.parse(readFileSync(FILE, "utf8")) as typeof now;

test(`the same words, links, fields, boxes and buttons as before the look, in ${Object.keys(STATES).length} states`, () => {
  assert.deepEqual(Object.keys(now), Object.keys(before));
  for (const k of Object.keys(now)) assert.deepEqual(now[k], before[k], k);
});

test("no box starts ticked but one the founder ticked themselves (\"save these details\", after a failed submit); every yes is asked by the browser too (required)", () => {
  for (const [k, draw] of Object.entries(STATES))
    for (const [box] of (k.endsWith("save ticked") ? draw().replace(/(name="save" value="1") checked/, "$1") : draw()).matchAll(/<input\b[^>]*type="checkbox"[^>]*>/g)) {
      assert.ok(!/ checked/.test(box), `${k}: ${box}`);
      if (/ name="(agree|declare|start_now|accept|confirm)"/.test(box)) assert.ok(/ required/.test(box), `${k}: ${box}`);
    }
});

test("the ads page: Reject right after Confirm, as big, and it works with nothing ticked", () => {
  for (const consumer of [true, false]) {
    const html = ads({ consumer });
    assert.match(html, /<div class="acts"><button type="submit" name="decision" value="approve" class="primary">Confirm and pay up to \$110\.00<\/button><button type="submit" class="quiet" name="decision" value="reject" formnovalidate>Reject<\/button><\/div>/);
    const css = html.match(/<style>[^]*?<\/style>/g)!.join("").match(/\.quiet\{[^}]*\}/g)!.join("");
    assert.ok(!/size|padding|height|display|opacity/.test(css), "quiet changes only its colors");
  }
});

test("the seller's name (it ends in a full stop) ends a sentence with one", () => {
  for (const [k, draw] of Object.entries(STATES)) assert.ok(!/[a-z]\.\.(?!\.)/i.test(words(draw())), k);
});

test("the ads page as it is served, under the approvals' own style: only Confirm is the main button there (a button without that class gets Reject's background, and Confirm's words would be white on it)", () => {
  assert.match(APPROVAL_CSS, /\.ap main:not\(\.deck\) button:not\(\.primary\)\{background/);
  for (const consumer of [true, false]) {
    const buttons = [...ads({ consumer }).matchAll(/<button\b[^>]*>/g)].map(([b]) => b);
    assert.deepEqual(buttons.map((b) => / class="primary"/.test(b)), [true, false]);
  }
});

test("the domain and ads pages have no script and may not run one", () => {
  for (const [k, draw] of Object.entries(STATES)) if (!k.startsWith("dpa")) assert.ok(!/<script|\son[a-z]+="/.test(draw()), k);
  for (const h of [SALES_PAGE_HEADERS, CONSENT_HEADERS]) {
    assert.match(h["Content-Security-Policy"], /default-src 'none'/);
    assert.ok(!h["Content-Security-Policy"].includes("script-src"));
  }
});

test("the DPA card: saved details fill in an unaccepted form only, the tick stays theirs; what was accepted before goes first", () => {
  const own = { legalName: "Harbor <Lane>", regNo: "99", address: "12 Example Street", contactEmail: null };
  const fresh = card("owner", { last: null, changed: false, saved: own });
  assert.match(fresh, /name="legalName" value="Harbor &lt;Lane&gt;"/);
  assert.match(fresh, /name="regNo" value="99"/);
  assert.match(fresh, /<span id="dpa-name">Harbor &lt;Lane&gt;<\/span>/, "the tick names whom it is for");
  assert.match(fresh, /<input type="checkbox" name="accept" required>/);
  assert.equal(card("owner", { last, changed: true, saved: own }), card("owner", { last, changed: true }));
  assert.equal(card("member", { last: null, changed: false, saved: own }), card("member", { last: null, changed: false }));
});

console.log(`\n${passed} passed, 0 failed`);
