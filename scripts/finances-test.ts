// Tests for the founder's money on /billing (finances.ts, pages/billing.ts):
// every company the founder owns, or one (?company=), what recurs (domains
// at the price the renewal charges, numbers at their stored monthly price,
// the monthly top-up, the old plan), the total (fees a month and a year),
// payments (the wallet's, domains by card, the old plan),
// wallet use per month, the companies' live sales, money in for one
// company, the CSV, alerts, and never another founder's company or a
// payment someone else made. Fake data only.
// Node's SQLite stands in for D1 (every migration).
// Run: node scripts/check.mjs wallet
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleBillingPage } from "../src/mcp/mcp-account";
import { companyOverview } from "../src/platform/overview";
import { AGENTS_BUYING_PATH, grantMandate, mandateText } from "../src/capabilities/payments/agent-mandate";
import { handleAgentsBuying } from "../src/capabilities/payments/pages/agents-buying";
import { topUpSessionParams, walletStripe } from "../src/capabilities/payments/wallet-stripe";
import { monthlyCheckoutParams } from "../src/capabilities/payments/monthly-topup";
import { DEFAULT_BRAND } from "../src/platform/brand";
import { cardPageParams } from "../src/capabilities/payments/company-card";
import { companyStripe, ownCard, type CardSetup } from "../src/capabilities/payments/company-stripe";
import { setMainCard, topUpPage } from "../src/capabilities/payments/main-card";
import { handleWalletEvent, settlePayment } from "../src/capabilities/payments/wallet-stripe";
import { monthlyStripe, syncMonthly } from "../src/capabilities/payments/monthly-topup";
import { movedNotice } from "../src/platform/pages/account-pages";
import { financesCsv, financesOf, ownedCompanies, recurringTotals, type Recurring } from "../src/capabilities/payments/finances";
import { nextRenewalPriceCents, renewalChargeDay, usd } from "../src/capabilities/domains/domain-sales";
import { moneyLine, statementOf, walletSpendCents } from "../src/capabilities/payments/billing-cycle";
import { declinedStripe, whenText } from "../src/capabilities/payments/billing-cycle";
import { createHash } from "node:crypto";
import { CHART_SERIES, dailyChartsOf } from "../src/capabilities/payments/daily-costs";
import { DAILY_CHART_CSS, DAILY_CHART_SCRIPT, DAILY_CHART_SCRIPT_HASH, dailyChartsHTML, paidChartHTML, salesChartHTML } from "../src/capabilities/payments/pages/daily-chart";
import { COMPANY_PICK_SCRIPT, COMPANY_PICK_SCRIPT_HASH, LIMITS_SCRIPT, LIMITS_SCRIPT_HASH, PROMPT_MENU_SCRIPT_HASH, BILLING_CHART_HEADERS, billingCompanyHTML, billingV3HTML } from "../src/capabilities/payments/pages/billing";
import { accountPageHTML, companyPageHTML, dashboardHTML } from "../src/platform/pages/account-pages";
import { spendLimits } from "../src/capabilities/payments/agent-spend";
import { ROUTINES_SCRIPT } from "../src/platform/pages/routines-button";
import { setRatesForTests } from "../src/capabilities/ads/ads-fx";
import { accountNav } from "../src/platform/pages/account-nav";
import { brandOfHost } from "../src/platform/brand";
import { EU_MARK_TEXT } from "../src/platform/pages/eu-mark";

// The ECB's rates, fixed (ads-fx.ts): 1.04 US dollars to the euro, 0.80 pounds to the dollar's 1.04 (1.30 a pound)
setRatesForTests({ USD: 1.04, GBP: 0.8 });

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const MONTH = iso(NOW).slice(0, 7);
const thisMonth = (day: number) => `${MONTH}-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const lastMonthStart = new Date(Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth() - 1, 3)).toISOString();
const LAST = lastMonthStart.slice(0, 7);

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

// Ada (u1) owns Acme, "Bakery <b>" and "=Sum"; Bob (u2) owns Bobco; Cyd (u3) owns nothing.
function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = iso(NOW);
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@bobco.example', 1, '${now}', '${now}'), ('u3', 'Cyd', 'cyd@none.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, last_used_at) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1, '${iso(NOW - 1000)}'),
      ('c2', 'u1', 'Bakery <b>', 'bakery', 'manual', '${now}', 1, '${iso(NOW - 2000)}'),
      ('c4', 'u1', '=Sum', 'sum', 'manual', '${now}', 1, '${iso(NOW - 3000)}'),
      ('c3', 'u2', 'Bobco', 'bobco', 'manual', '${now}', 1, '${now}');
  `);
  const reg = (id: string, o: { domain: string; company: string; user: string; expires: string; auto: number; cost?: number; margin?: number | null; sandbox?: number; state?: string; handedOverAt?: string; failedFor?: string }) =>
    db
      .prepare(
        `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, expires_at, auto_renew, margin_bps, handed_over_at, renewal_failed_for, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, 1000, ?, 1100, '{}', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, o.domain, o.company, o.user, o.state ?? "registered", o.sandbox ?? 0, o.cost ?? 1000, now, o.expires, o.auto, o.margin === undefined ? 1000 : o.margin, o.handedOverAt ?? null, o.failedFor ?? null, now, now);
  // Acme: renews in ~90 days at Cloudflare's $10 + 10%; a legacy one (+$3 until Feb 2027, +10% after)
  reg("dr_1", { domain: "acme.test", company: "c1", user: "u1", expires: iso(NOW + 90 * DAY), auto: 1 });
  reg("dr_2", { domain: "acme-old.test", company: "c1", user: "u1", expires: iso(NOW + 200 * DAY), auto: 1, cost: 2000, margin: null, handedOverAt: iso(NOW - 40 * DAY) });
  // Bakery: auto-renew off, ends in 20 days (an alert, not in the total)
  reg("dr_3", { domain: "bakery.test", company: "c2", user: "u1", expires: iso(NOW + 20 * DAY), auto: 0 });
  // Not shown: the sandbox's, another founder's, a refunded one
  reg("dr_4", { domain: "sandbox.test", company: "c1", user: "u1", expires: iso(NOW + 90 * DAY), auto: 1, sandbox: 1 });
  reg("dr_5", { domain: "bobco.test", company: "c3", user: "u2", expires: iso(NOW + 30 * DAY), auto: 1 });
  reg("dr_6", { domain: "gone.test", company: "c1", user: "u1", expires: iso(NOW + 30 * DAY), auto: 1, state: "refunded" });
  // Domain payments: Ada's card purchase (shown), a wallet renewal (wallet use, not a payment), one before the handover to her (not hers), Bob's
  const pay = (id: string, reg: string, kind: string, cents: number, at: string, pi: string | null) =>
    db.prepare(`INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, payment_intent_id, created_at) VALUES (?, ?, ?, 'succeeded', ?, ?, ?)`).run(id, reg, kind, cents, pi, at);
  pay("dp_1", "dr_1", "purchase", 1100, thisMonth(2), "pi_acme");
  pay("dp_2", "dr_1", "renewal", 1100, thisMonth(3), "wallet:domain:renew:dr_1:x");
  pay("dp_3", "dr_2", "purchase", 2300, iso(NOW - 60 * DAY), "pi_before_handover");
  pay("dp_4", "dr_5", "purchase", 4400, thisMonth(2), "pi_bob");
  // The payer on the payment (migration domain_payment_payer): a renewal Bob paid on Acme's domain (before a handover: not Ada's);
  // a domain Ada paid for, then handed over with its company to Bob (hers, under Other; not Bob's)
  const payBy = (id: string, reg: string, kind: string, state: string, cents: number, at: string, pi: string, user: string | null) =>
    db.prepare(`INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, payment_intent_id, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, reg, kind, state, cents, pi, at, user);
  reg("dr_7", { domain: "sold.test", company: "c3", user: "u2", expires: iso(NOW + 300 * DAY), auto: 1 });
  payBy("dp_5", "dr_1", "renewal", "succeeded", 1100, iso(NOW - 70 * DAY), "pi_bob_paid", "u2");
  payBy("dp_6", "dr_7", "purchase", "succeeded", 1100, thisMonth(1), "pi_sold", "u1");
  // A renewal paid twice: refunded (both rows shown); a refund of a purchase refused before it counted (neither)
  payBy("dp_7", "dr_1", "renewal", "refunded", 1100, thisMonth(4), "pi_twice", "u1");
  payBy("dp_8", "dr_1", "refund", "succeeded", 1100, thisMonth(4), "pi_twice", "u1");
  payBy("dp_9", "dr_1", "refund", "succeeded", 1100, thisMonth(4), "pi_refused", "u1");
  // =Sum: a transfer out requested doesn't renew here (no next charge, not counted); one that stalled (over 30 days) renews;
  // a renewal whose charge day passed unpaid (an alert)
  reg("dr_8", { domain: "leaving.test", company: "c4", user: "u1", expires: iso(NOW + 100 * DAY), auto: 1 });
  db.prepare(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = ? WHERE id = 'dr_8'`).run(iso(NOW - 2 * DAY));
  reg("dr_10", { domain: "stalled.test", company: "c4", user: "u1", expires: iso(NOW + 100 * DAY), auto: 1 });
  db.prepare(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = ? WHERE id = 'dr_10'`).run(iso(NOW - 40 * DAY));
  reg("dr_9", { domain: "late.test", company: "c4", user: "u1", expires: iso(NOW + 25 * DAY), auto: 1 });
  // Stripe: Acme's live account paused after onboarding (an alert); Bakery's never finished (no alert)
  db.exec(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, disabled_reason, created_at, updated_at) VALUES
    ('c1', 'live', 'acct_acme', 1, 'requirements.past_due', '${now}', '${now}'), ('c2', 'live', 'acct_bakery', 0, 'requirements.past_due', '${now}', '${now}')`);
  // Phone: Acme's number ($1.15 at Twilio + 10% = $1.265), Bakery's on a paused account, a released one, Bob's
  db.exec(`
    INSERT INTO phone_account (company_id, user_id, status, created_at, updated_at) VALUES ('c1', 'u1', 'active', '${now}', '${now}'), ('c2', 'u1', 'suspended', '${now}', '${now}'), ('c3', 'u2', 'active', '${now}', '${now}');
    UPDATE phone_account SET suspend_reason = 'wallet' WHERE company_id = 'c2';
    INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, paid_until, released_at, created_at, updated_at) VALUES
      ('PN1', 'c1', '+15550100001', 'US', 'local', 1265000, '${iso(NOW + 10 * DAY)}', NULL, '${now}', '${now}'),
      ('PN2', 'c2', '+15550100002', 'US', 'local', 2200000, '${iso(NOW + 5 * DAY)}', NULL, '${now}', '${now}'),
      ('PN3', 'c1', '+15550100003', 'US', 'local', 1265000, '${iso(NOW + 5 * DAY)}', '${now}', '${now}', '${now}'),
      ('PN4', 'c3', '+15550100004', 'US', 'local', 9990000, '${iso(NOW + 5 * DAY)}', NULL, '${now}', '${now}');
    INSERT INTO monthly_topup (user_id, subscription_id, amount_cents, status, next_charge_at, created_at, updated_at) VALUES ('u1', 'sub_ada', 5000, 'active', '${iso(NOW + 12 * DAY)}', '${now}', '${now}');
  `);
  // The wallet: Ada's top-up, a recharge, use this month (Acme apps and phone), last month (Bakery), a former company's (Other), =Sum's; Bob's
  const led = (u: string, kind: string, usd: number, at: string, company: string | null = null) =>
    db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(u, kind, Math.round(usd * 1e6), company, `${kind}:${Math.random()}`, at);
  led("u1", "topup", 20, thisMonth(1));
  led("u1", "recharge", 20, thisMonth(2));
  led("u1", "card_bonus", 5, thisMonth(2));
  led("u1", "spend", -3.2, thisMonth(2), "c1");
  led("u1", "phone", -1.265, thisMonth(2), "c1");
  led("u1", "spend", -0.5, lastMonthStart, "c2");
  led("u1", "spend", -0.75, thisMonth(2), "c3");
  led("u1", "spend", -0.1, thisMonth(2), "c4");
  led("u2", "topup", 99, thisMonth(1));
  led("u2", "spend", -9, thisMonth(2), "c3");
  // Ads, paid from the wallet: one running for Acme ($20 set aside, $5 used), one closed, Bob's own (no payments)
  db.exec(`
    INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, funding, reserved_micros, charged_micros, created_at, updated_at) VALUES
      ('adc_1', 'c1', 'u1', 'google', 'a', 'active', '{}', 'h', 500, 2000, 1000, 'balance', 20000000, 5000000, 'x', 'x'),
      ('adc_2', 'c1', 'u1', 'google', 'b', 'closed', '{}', 'h', 500, 2000, 1000, 'balance', 20000000, 5000000, 'x', 'x'),
      ('adc_3', 'c3', 'u2', 'google', 'c', 'active', '{}', 'h', 500, 2000, 1000, 'balance', 70000000, 0, 'x', 'x');
    INSERT INTO revenue_event (id, created_at, user_id, amount_usd, kind) VALUES ('in_ada', '${lastMonthStart}', 'u1', 50, 'subscription'), ('in_bob', '${lastMonthStart}', 'u2', 50, 'subscription');
    INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES
      ('ch_1', 'c1', 'live', 'eur', 12000, 2000, 1000, '${thisMonth(2)}', '${now}'),
      ('ch_2', 'c1', 'live', 'eur', 5000, 0, 500, '${lastMonthStart}', '${now}'),
      ('ch_3', 'c1', 'test', 'eur', 99900, 0, 0, '${thisMonth(2)}', '${now}'),
      ('ch_4', 'c3', 'live', 'usd', 77700, 0, 0, '${thisMonth(2)}', '${now}');
  `);
  return { db, d1: fakeD1(db) };
}

const envOf = (d1: D1Database) => ({ DB: d1, RECONCILE_OK: "true", BETTER_AUTH_URL: "https://openpolsia.com", FEE_RETURNS_FROM: "2020-01-01T00:00:00Z" }) as any;
let callback = "";
const auth = (user: { id: string; email: string } | null) =>
  ({
    api: {
      getSession: async () => (user ? { user } : null),
      signInSocial: async (o: any) => {
        callback = o.body.callbackURL;
        return { headers: new Headers(), response: { url: "https://accounts.google.com/o/oauth2/auth?x=1" } };
      }
    }
  }) as any;
const ADA = { id: "u1", email: "ada@acme.example" };
const open = (env: any, path: string, user: { id: string; email: string } | null = ADA) => handleBillingPage(new Request("https://openpolsia.com" + path), env, new URL("https://openpolsia.com" + path), auth(user));
const text = async (r: Response) => {
  assert.equal(r.status, 200, `status ${r.status}`);
  return r.text();
};
/** A table row's cells, as text */
const rowOf = (html: string, first: RegExp) => {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) => c[1].replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim()));
  return rows.find((r) => first.test(r[0]));
};

const { db, d1 } = freshDb();
const env = envOf(d1);
const acme = (await import("../src/capabilities/domains/domain-sales")).getReg;
const priceOf = async (id: string) => usd(nextRenewalPriceCents((await acme(d1, id))!, NOW));

await test("the overview: a company picker (all, then Ada's companies by name), no table per company; the paid chart's month is this month's cost of the limit; never another founder's", async () => {
  const r = await open(env, "/billing");
  const csp = r.headers.get("content-security-policy")!;
  const html = await text(r);
  assert.ok(
    html.includes(
      `<form class="cos" method="get" action="/billing"><select name="company" aria-label="Company"><option value="" selected>All companies</option><option value="sum">=Sum</option><option value="acme">Acme</option><option value="bakery">Bakery &lt;b&gt;</option></select><noscript><button type="submit" class="sec sm">Go</button></noscript></form>`
    ),
    "sorted by name, escaped, a Go button without script"
  );
  assert.ok(html.includes(`<script>${COMPANY_PICK_SCRIPT}</script>`));
  assert.equal(COMPANY_PICK_SCRIPT_HASH, "sha256-" + createHash("sha256").update(COMPANY_PICK_SCRIPT, "utf8").digest("base64"));
  assert.ok(csp.includes(`'${COMPANY_PICK_SCRIPT_HASH}'`), csp);
  new Function(COMPANY_PICK_SCRIPT);
  for (const not of ['class="cos" aria-label="Companies"', "<h3>Companies", "<h3>Wallet use", "Bobco", "bobco.test", "+15550100004", "$99.00", "$9.00", "$70.00", "$44.00", "$777.00", "sandbox.test", "gone.test", "+15550100003"]) assert.ok(!html.includes(not), `not shown: ${not}`);
  // The month: Acme's apps and phone, =Sum's apps, a former company's (unnamed)
  assert.match(html, /<p class="dc-sum">This month: <b>\$5\.32<\/b> of \$100 <button type="button" class="link" popovertarget="limits">Change limit<\/button><\/p>/);
  assert.match(html, /<i style="background:var\(--s0\)"><\/i>Acme<b>\$4\.47<\/b>/);
  assert.match(html, /<\/i>Former companies<b>\$0\.75<\/b>/);
});

await test("the menu shows the founder's name and Google picture, and the page's CSP lets that picture load", async () => {
  const pic = "https://lh3.googleusercontent.com/a/ada=s96-c";
  const r = await open(env, "/billing", { ...ADA, name: "Ada Lovelace", image: pic } as any);
  const csp = r.headers.get("content-security-policy")!;
  const html = await text(r);
  assert.ok(html.includes(`src="${pic}"`), "the picture in the menu");
  assert.ok(html.includes("<span>Ada Lovelace</span>"), "the name in the menu");
  assert.match(csp, /img-src 'self' https:\/\/googleusercontent\.com https:\/\/\*\.googleusercontent\.com/);
  const co = await open(env, "/billing?company=acme", { ...ADA, name: "Ada Lovelace", image: pic } as any);
  assert.match(co.headers.get("content-security-policy")!, /\*\.googleusercontent\.com/);
  const coHtml = await text(co);
  assert.ok(coHtml.includes(`src="${pic}"`), "the company page's menu too");
  // The menu of /dashboard, a company's page and /account (move-test.ts checks theirs against the same accountNav)
  const want = accountNav({ email: ADA.email, me: { name: "Ada Lovelace", image: pic }, brand: brandOfHost("openpolsia.com"), approvals: 0 });
  const menuOf = (h: string) => h.slice(h.indexOf('<header class="opn">'), h.indexOf("</header>") + 9).replace(/ aria-current="page"/g, "");
  assert.equal(menuOf(html), want, "/billing");
  assert.equal(menuOf(coHtml), want, "a company's billing");
});

await test("the menu: the same markup on /dashboard, a company's page, /billing, a company's billing and /account for the same founder (picture, name, email, items, bell; only the page marked differs)", () => {
  const email = "ada<b>@acme.example";
  const me = { name: "Ada <b>", image: "https://lh3.googleusercontent.com/a/fake-ada=s96-c" };
  const brand = brandOfHost("openpolsia.com");
  const company = { id: "c1", slug: "acme", name: "Acme <b>", role: "owner", domains: [], parked: [], apps: [], repos: [], people: [] } as any;
  const fin = { companies: [{ id: "c1", slug: "acme", name: "Acme <b>" }], company: { id: "c1", slug: "acme", name: "Acme <b>" }, recurring: [], payments: [], uses: [], sales: [], alerts: [] };
  const billing = { email, me, approvals: 2, card: null, autoOn: false, belowUsd: 5, amountUsd: 20, balanceUsd: 0, reservedUsd: 0, availableUsd: 0, allowance: { usd: 2, usedUsd: 0 }, purchaseLimitUsd: 50, monthlyLimitUsd: 100, spentUsd: 0, maxLimitUsd: 1000, failed: null, paused: null, companies: [], statement: null };
  const pages: [string, string][] = [
    ["/dashboard", dashboardHTML({ email, me, brand, companies: [company], approvals: 2 })],
    ["/dashboard/<company>", companyPageHTML({ email, me, brand, company, approvals: 2 })],
    ["/billing", billingV3HTML({ ...billing, fin: { ...fin, company: null } }, brand)],
    ["/billing?company=", billingCompanyHTML({ email, me, approvals: 2, fin }, brand)],
    ["/account", accountPageHTML({ email, me, brand, approvals: 2 })]
  ];
  const menuOf = (h: string) => h.slice(h.indexOf('<header class="opn">'), h.indexOf("</header>") + 9).replace(/ aria-current="page"/g, "");
  const want = accountNav({ email, me, brand, approvals: 2 });
  assert.ok(want.includes('<img class="av" src="https://lh3.googleusercontent.com/a/fake-ada=s96-c"') && want.includes("<span>Ada &lt;b&gt;</span></summary>") && want.includes('aria-label="Approvals, 2 waiting"'), want);
  for (const [path, html] of pages) assert.equal(menuOf(html), want, path);
});

await test("recurring: domains at the renewal's own price (nextRenewalPriceCents) on the charge day; numbers at their stored price; auto-renew off not in the total; the monthly top-up apart", async () => {
  const html = await text(await open(env, "/billing"));
  const r1 = (await acme(d1, "dr_1"))!;
  assert.deepEqual(rowOf(html, /^acme\.test/), ["acme.test", "Acme", `${await priceOf("dr_1")}/yr`, renewalChargeDay(r1.expires_at!)]);
  assert.equal(await priceOf("dr_1"), "$11.00", "Cloudflare's $10 + 10%");
  // The legacy margin: what the code charges on the charge day, whichever rule applies then
  assert.deepEqual(rowOf(html, /^acme-old\.test/)?.slice(2), [`${await priceOf("dr_2")}/yr`, renewalChargeDay((await acme(d1, "dr_2"))!.expires_at!)]);
  assert.deepEqual(rowOf(html, /^bakery\.test/), ["bakery.test off ends " + iso(NOW + 20 * DAY).slice(0, 10), "Bakery <b>", "$11.00/yr", "—"]);
  assert.deepEqual(rowOf(html, /^\+15550100001/), ["+15550100001", "Acme", "$1.27/mo", iso(NOW + 10 * DAY).slice(0, 10)]);
  assert.deepEqual(rowOf(html, /^\+15550100002/), ["+15550100002 paused wallet empty", "Bakery <b>", "$2.20/mo", iso(NOW + 5 * DAY).slice(0, 10)]);
  assert.deepEqual(rowOf(html, /^Monthly top-up/), ["Monthly top-up into the wallet", "", "$50.00/mo", iso(NOW + 12 * DAY).slice(0, 10)]);
  // A transfer out requested still renews (the crons charge it)
  assert.deepEqual(rowOf(html, /^leaving\.test/), ["leaving.test transfer out requested", "=Sum", "$11.00/yr", "—"], "no next charge");
  assert.deepEqual(rowOf(html, /^stalled\.test/), ["stalled.test", "=Sum", "$11.00/yr", renewalChargeDay((await acme(d1, "dr_10"))!.expires_at!)]);
  // Fees: the numbers a month ($1.265 + $2.20), the renewing domains a year; never /12
  const year = (Number((await priceOf("dr_1")).slice(1)) + Number((await priceOf("dr_2")).slice(1)) + 22).toFixed(2);
  assert.deepEqual(rowOf(html, /^Fees$/), ["Fees", "", `$3.47/mo · $${year}/yr`, ""]);
  // Alerts: at the top only what isn't a recurring item's (Stripe paused after onboarding, not before);
  // the domain about to end, the renewal not paid on its day and the paused phone inside Recurring, folded, its line counting them
  const day = (n: number) => iso(NOW + n * DAY).slice(0, 10);
  assert.ok(html.includes(`<div class="msg warn"><ul><li><b>Acme</b> Stripe paused live payments</li></ul></div>`), html.slice(html.indexOf("msg warn"), html.indexOf("msg warn") + 300));
  assert.ok(html.indexOf("msg warn") < html.indexOf('class="card dc avail"'), "alerts before the summary");
  assert.ok(!html.slice(0, html.indexOf('class="card dc avail"')).includes("auto-renew off"), "no domain at the top");
  assert.ok(
    html.includes(
      `<section class="card rec"><details class="pays"><summary>Recurring · $3.47/mo · $${year}/yr <span class="pill bad">3 warnings</span></summary><div class="msg warn"><ul><li><b>Bakery &lt;b&gt;</b> bakery.test ends ${day(20)}: auto-renew off</li><li><b>=Sum</b> late.test: renewal not paid yet, ends ${day(25)}</li><li><b>Bakery &lt;b&gt;</b> Phone paused: wallet empty</li></ul></div><div class="tw"><table`
    ),
    html.slice(html.indexOf('class="card rec"'), html.indexOf('class="card rec"') + 700)
  );
  assert.ok(!/<details class="pays" open/.test(html), "folded");
  assert.ok(html.indexOf("Cost per day") < html.indexOf("Monthly top-up") && html.indexOf("Cost per day") > html.indexOf('class="card dc avail"'), "the charts under the summary");
});

await test("Recurring's Edit with AI: the dashboard's Delete menu (Open in Claude, Open in Grok Bot, Copy prompt) asking to change what is listed, by company name and slug; its script by its hash", async () => {
  const r = await open(env, "/billing");
  const csp = r.headers.get("content-security-policy")!;
  const html = await text(r);
  const rec = html.slice(html.indexOf('<section class="card rec">'), html.indexOf("</section>", html.indexOf('<section class="card rec">')));
  // (in the table's order)
  const ask = "Change my recurring costs: bakery.test (Bakery <b>, bakery), late.test (=Sum, sum), acme.test (Acme, acme), leaving.test (=Sum, sum), stalled.test (=Sum, sum), acme-old.test (Acme, acme), +15550100002 (Bakery <b>, bakery), +15550100001 (Acme, acme), the monthly top-up.";
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  assert.ok(
    rec.includes(
      `</details><details class="rt ai"><summary title="Edit with AI" aria-label="Edit with AI">Edit with AI<svg`
    ) &&
      rec.includes(`<a class="it" href="${esc(`https://claude.ai/new?q=${encodeURIComponent(ask)}`)}" target="_blank" rel="noopener">Open in Claude</a>`) &&
      rec.includes(`<a class="it" href="${esc(`https://cursor.com/grok-bot/link/v1/prompt?text=${encodeURIComponent(ask)}`)}" target="_blank" rel="noopener">Open in Grok Bot</a>`) &&
      rec.includes(`<button type="button" class="it" data-copy="${esc(ask)}" data-ai="your AI">Copy prompt</button></div></details><div class="notice copied" id="copied" role="status" hidden></div>`),
    rec
  );
  assert.ok(html.includes(`<script>${ROUTINES_SCRIPT}</script>`));
  assert.equal(PROMPT_MENU_SCRIPT_HASH, "sha256-" + createHash("sha256").update(ROUTINES_SCRIPT, "utf8").digest("base64"), "the hash in the CSP is the script's");
  assert.ok(csp.includes(`'${PROMPT_MENU_SCRIPT_HASH}'`), csp);
  // One company's page: its own items, the company named once
  const acme = await text(await open(env, "/billing?company=acme"));
  assert.ok(acme.includes(`data-copy="Change the recurring costs of my company Acme (acme): acme.test, acme-old.test, +15550100001."`), acme.slice(acme.indexOf('class="card rec"'), acme.indexOf('class="card rec"') + 1500));
  assert.ok(acme.includes(`<summary>Recurring · $1.27/mo · $`) && !acme.includes("warnings</span>") && !acme.includes("1 warning"), "no warning of Acme's");
});

await test("the page's order: menu, head (no email: the menu has it), Available to spend, Cards, Cost per day, Sales per day, Monthly top-up next to Top up, Card payments, Recurring (both folded), last month", async () => {
  const html = await text(await open(env, "/billing"));
  assert.ok(html.includes(`<div class="head"><h1>Billing</h1></div>`), "no email in the head");
  assert.ok(!html.slice(html.indexOf("</header>")).includes("ada@acme.example"), "the email only in the menu");
  const at = ['<header class="opn">', '<div class="head">', 'class="card dc avail"', 'id="cards"', "<h3>Cost per day", "<h3>Sales per day", '<div class="grid"><section class="card feat">', 'id="add-card"', "<summary>Card payments", "<summary>Recurring", "<h3>Last month"].map((x) => [x, html.indexOf(x)] as const);
  for (const [x, i] of at) assert.ok(i >= 0, `on the page: ${x}`);
  for (let i = 1; i < at.length; i++) assert.ok(at[i - 1][1] < at[i][1], `${at[i - 1][0]} before ${at[i][0]}`);
  const acme = await text(await open(env, "/billing?company=acme"));
  assert.ok(acme.indexOf("<summary>Card payments") < acme.indexOf("<summary>Recurring"), "the same on a company's page");
});

await test("Free this month: only for a founder who never topped up (a top-up, auto-recharge or monthly top-up in the ledger)", async () => {
  const ada = await text(await open(env, "/billing"));
  assert.ok(!ada.includes("Free this month") && ada.includes('id="avail" role="tooltip"'), "Ada topped up");
  const cyd = await text(await open(env, "/billing", { id: "u3", email: "cyd@none.example" }));
  assert.match(cyd, /<div class="dc-tip" id="avail" role="tooltip" hidden><ul><li><span>Balance<\/span><span>\$0\.00<\/span><\/li><li><span>Reserved<\/span><span>\$0\.00<\/span><\/li><li><span>Free this month<\/span><span>\$[\d.]+ of \$[\d.]+<\/span><\/li><\/ul>/);
  for (const kind of ["recharge", "monthly"]) {
    const { db: dk, d1: dk1 } = freshDb();
    dk.exec(`DELETE FROM wallet_ledger WHERE user_id = 'u1'`);
    assert.ok((await text(await open(envOf(dk1), "/billing"))).includes("Free this month"), "none: shown");
    dk.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', ?, 1000000, ?, ?)`).run(kind, `${kind}:x`, thisMonth(1));
    assert.ok(!(await text(await open(envOf(dk1), "/billing"))).includes("Free this month"), kind);
  }
});

await test("a failed domain renewal: 'failed' with its end date and a Retry button (the domain page's renew path); none once paid, ended or transferring out", async () => {
  const { db: db2, d1: d2 } = freshDb();
  const add = (id: string, domain: string, expires: number, extra = "") => {
    const exp = iso(expires);
    db2.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, expires_at, auto_renew, margin_bps, renewal_failed_for, created_at, updated_at)
      VALUES (?, ?, 'c1', 'u1', 1, 'registered', 0, 1000, 1000, 1100, '{}', ?, ?, 0, 1000, ?, ?, ?)`).run(id, domain, iso(NOW), exp, exp, iso(NOW), iso(NOW));
    if (extra) db2.prepare(`UPDATE domain_registration SET ${extra} WHERE id = ?`).run(id);
  };
  add("dr_f1", "forgithub.test", NOW + 29 * DAY);
  add("dr_f2", "paidnow.test", NOW + 29 * DAY, "renewal_paid_for = expires_at, auto_renew = 1");
  add("dr_f3", "ended.test", NOW - DAY);
  add("dr_f4", "moving.test", NOW + 29 * DAY, `transfer_state = 'requested', transfer_requested_at = '${iso(NOW - DAY)}'`);
  add("dr_f5", "letgo.test", NOW + 29 * DAY, `auto_renew_off_at = '${iso(NOW)}'`);
  const html = await text(await open(envOf(d2), "/billing"));
  const form = (d: string) =>
    `<form method="post" action="/api/company/c1/registrations/${d}/renew" class="inl"><button type="submit" class="sec sm">Retry</button></form> <form method="post" action="/api/company/c1/registrations/${d}/auto-renew" class="inl"><input type="hidden" name="on" value="0"><button type="submit" class="link">Let it end</button></form>`;
  assert.ok(html.includes(form("forgithub.test")), "Retry and Let it end");
  assert.deepEqual(rowOf(html, /^forgithub\.test/)?.slice(0, 2), [`forgithub.test failed ends ${iso(NOW + 29 * DAY).slice(0, 10)} Retry Let it end`, "Acme"]);
  for (const d of ["paidnow.test", "ended.test", "moving.test", "letgo.test"]) assert.ok(!html.includes(`registrations/${d}/renew`), `no Retry: ${d}`);
  // Let it end chosen: off, not failed
  assert.deepEqual(rowOf(html, /^letgo\.test/)?.[0], `letgo.test off ends ${iso(NOW + 29 * DAY).slice(0, 10)}`);
  assert.match(rowOf(html, /^paidnow\.test/)![0], /paid/);
  // One company's page too
  assert.ok((await text(await open(envOf(d2), "/billing?company=acme"))).includes(form("forgithub.test")));
});

await test("payments: the wallet's top-ups, domains by card, the old plan; not a wallet renewal, a bonus, ads, a payment before the handover or another founder's", async () => {
  const html = await text(await open(env, "/billing"));
  const paysAt = html.indexOf('<details class="pays"><summary>Card payments');
  const pays = html.slice(paysAt, html.indexOf("</details>", paysAt));
  // One line, its rows inside: this month's count and sum
  assert.match(pays, /<summary>Card payments · \d+ this month · \$\d+\.\d\d<\/summary>/);
  const lines = [...pays.matchAll(/<tr><td>(\d{4}-\d{2}-\d{2}) ([^<]+?)(?: <small>([^<]+)<\/small>)?<\/td><td>([^<]+)<\/td><\/tr>/g)].map((m) => [m[2], m[3] || "", m[4]]);
  assert.deepEqual(
    lines.map((l) => l.join(" | ")).sort(),
    [
      "Auto-recharge |  | $20.00",
      "Company plan |  | $50.00",
      "Wallet top-up |  | $20.00",
      "acme.test (1 year) | Acme | $11.00",
      // paid twice: the charge and its refund
      "acme.test renewal | Acme | $11.00",
      "acme.test refund | Acme | -$11.00",
      // Ada paid it before she handed the company over: hers, its company no longer named
      "sold.test (1 year) | Other | $11.00"
    ].sort()
  );
  // Bob: his own renewal on what is Ada's domain now (Other), never Ada's payments
  const bob = await text(await open(env, "/billing", { id: "u2", email: "bob@bobco.example" }));
  const bobAt = bob.indexOf('<details class="pays"><summary>Card payments');
  const bobPays = bob.slice(bobAt, bob.indexOf("</details>", bobAt));
  assert.match(bobPays, /acme\.test renewal <small>Other<\/small><\/td><td>\$11\.00/);
  for (const not of ["sold.test", "acme.test (1 year)", "Acme", "Ada", "$20.00"]) assert.ok(!bobPays.includes(not), `Bob doesn't see: ${not}`);
  assert.match(pays, /href="\/billing\?csv=1">CSV<\/a>/);
});

await test("ads in the wallet use, the CSV and the statement: what was set aside, less what came back (below zero in a month with only money back); not in the monthly limit", async () => {
  const { db: d3, d1: one } = freshDb();
  const limitBefore = await walletSpendCents(one, "u1");
  const add = (usd: number, at: string) => d3.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u1', 'ads_balance', ?, 'c1', ?, ?)`).run(usd * 1e6, `ads:${Math.random()}`, at);
  add(-110, lastMonthStart);
  add(99, thisMonth(2));
  const csv = await (await open(envOf(one), "/billing?company=acme&csv=1")).text();
  assert.match(csv, /,Acme,wallet use,Ads,110\.0000,USD/);
  assert.match(csv, /,Acme,wallet use,Ads,-99\.0000,USD/);
  const html = await text(await open(envOf(one), "/billing?company=acme"));
  assert.ok(!/Ads -?\$(110|99)\.00/.test(html), "ads are not in Cost per day (as not in the limit)");
  const s = await statementOf(one, "u1", lastMonthStart.slice(0, 7));
  assert.deepEqual(s.companies.find((c) => /Acme, ads/.test(c.name))?.usd, 110);
  assert.equal(await walletSpendCents(one, "u1"), limitBefore, "the limit doesn't count ads");
});

await test("one company (?company=acme, or its id): its own items, payments and money in (live only, our fee, net); no account-wide rows; the wallet's controls stay on /billing", async () => {
  for (const key of ["acme", "c1"]) {
    const html = await text(await open(env, `/billing?company=${key}`));
    assert.match(html, /<h1>Acme<\/h1><p class="muted"><a href="\/billing">All companies<\/a><\/p>/);
    assert.match(html, /<div class="cos"><span class="co"><span>Acme<\/span><a href="\/billing" aria-label="All companies" title="All companies">×<\/a><\/span><\/div>/, "its name as a pill, × back to all");
    assert.ok(!html.includes("<select"), "no picker on a company's page");
    for (const not of ["bakery.test", "+15550100002", "Wallet top-up", "Company plan", "Monthly top-up", "Bobco", "$999.00", "Save limits", "Add card"]) assert.ok(!html.includes(not), `not shown: ${not}`);
    assert.match(html, /<span class="k">Used this month<\/span><b class="big">\$4\.47<\/b>/);
    assert.match(html, /<dt>Sales this month<\/dt><dd class="lines">€120\.00<\/dd>/);
    assert.match(html, /<dt>Fees<\/dt><dd class="lines">\$1\.27\/mo<br>\$\d+\.\d\d\/yr<\/dd>/, "fees a month and a year on two lines, nothing cut off");
    assert.match(html, /<dt>Set aside for ads<\/dt><dd>\$15\.00<\/dd>/);
    assert.deepEqual(rowOf(html, /^Sales$/), ["Sales", "€120.00", "€170.00"]);
    assert.deepEqual(rowOf(html, /^Refunds$/), ["Refunds", "-€20.00", "-€20.00"]);
    assert.deepEqual(rowOf(html, /^Our fee$/), ["Our fee", "-€10.00", "-€15.00"]);
    assert.deepEqual(rowOf(html, /^Net$/), ["Net", "€90.00", "€135.00"]);
    assert.deepEqual(rowOf(html, /^acme\.test/)?.length, 3, "no company column");
    assert.match(html, /href="\/billing\?company=acme&amp;csv=1">CSV<\/a>/);
  }
});

await test("another founder's company, or one that doesn't exist: not found, nothing of it shown", async () => {
  for (const key of ["bobco", "c3", "nope", "<x>"]) {
    const r = await open(env, `/billing?company=${encodeURIComponent(key)}`);
    assert.equal(r.status, 404, key);
    const html = await r.text();
    assert.ok(!html.includes("Bobco") && !html.includes("bobco.test"), key);
  }
  // Bob sees his own and none of Ada's
  const bob = await text(await open(env, "/billing?company=bobco", { id: "u2", email: "bob@bobco.example" }));
  assert.match(bob, /<h1>Bobco<\/h1>/);
  assert.ok(!bob.includes("Acme") && !bob.includes("acme.test"));
  // sold.test is his now (it recurs for him), but Ada paid for it: not his payment
  assert.ok(rowOf(bob, /^sold\.test$/), "his domain now");
  assert.ok(!bob.includes("sold.test (1 year)"), "nor what Ada paid on his company before the handover");
  assert.equal((await open(env, "/billing?company=acme", { id: "u2", email: "bob@bobco.example" })).status, 404);
});

await test("a founder with none: the page as before, no companies, recurring or history", async () => {
  const html = await text(await open(env, "/billing", { id: "u3", email: "cyd@none.example" }));
  assert.match(html, /<h1>Billing<\/h1>/);
  assert.match(html, /<h2>Monthly top-up<\/h2>/);
  for (const not of ['class="cos"', "<h3>Companies", "<h3>Recurring", "<summary>Recurring", "Edit with AI", "<h3>Payments", "<h3>Wallet use", "msg warn", "Acme", "Bobco"]) assert.ok(!html.includes(not), not);
  const csv = await open(env, "/billing?csv=1", { id: "u3", email: "cyd@none.example" });
  assert.equal(await csv.text(), "date,company,type,item,amount,currency\r\n");
});

await test("the CSV: payments and wallet use, a file; one company's alone; a cell that starts with = made text", async () => {
  const r = await open(env, "/billing?csv=1");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.match(r.headers.get("content-disposition")!, /^attachment; filename="billing-all-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const lines = (await r.text()).trim().split("\r\n");
  assert.equal(lines[0], "date,company,type,item,amount,currency");
  assert.ok(lines.includes(`${thisMonth(2).slice(0, 10)},Acme,payment,acme.test (1 year),11.00,USD`));
  assert.ok(lines.includes(`${thisMonth(1).slice(0, 10)},,payment,Wallet top-up,20.00,USD`));
  assert.ok(lines.includes(`${MONTH},Acme,wallet use,Phone and WhatsApp,1.2650,USD`));
  assert.ok(lines.includes(`${MONTH},'=Sum,wallet use,Apps and AI,0.1000,USD`));
  assert.ok(lines.includes(`${MONTH},Other,wallet use,Apps and AI,0.7500,USD`));
  assert.ok(!lines.some((l) => /Bob|99\.00|44\.00|70\.00/.test(l)));
  const one = (await (await open(env, "/billing?company=bakery&csv=1")).text()).trim().split("\r\n");
  assert.deepEqual(one, ["date,company,type,item,amount,currency", `${LAST},Bakery <b>,wallet use,Apps and AI,0.5000,USD`]);
});

await test("signed out: the sign-in page, back to the same company", async () => {
  const nextOf = (r: Response) => {
    const to = new URL(r.headers.get("location")!);
    assert.equal(to.pathname, "/sign-in");
    return to.searchParams.get("next");
  };
  const r = await open(env, "/billing?company=acme", null);
  assert.equal(r.status, 302);
  assert.equal(nextOf(r), "/billing?company=acme");
  assert.equal(nextOf(await open(env, "/billing?monthly=50&company=acme", null)), "/billing?monthly=50&company=acme");
  assert.equal(nextOf(await open(env, "/billing?company=%3Cx%3E", null)), "/billing");
  assert.equal(nextOf(await open(env, "/billing?limits=1", null)), "/billing?limits=1", "an email's link to the limits");
  assert.ok((await text(await open(env, "/billing?limits=1"))).includes(`<script>${LIMITS_SCRIPT}</script>`));
});

await test("migration domain_payment_payer: the payer of each domain payment from before (the owner before a handover for what was paid before it; a refund its charge's payer)", () => {
  const m = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files.filter((f) => !f.endsWith("_domain_payment_payer.sql"))) m.exec(readFileSync(join(dir, f), "utf8"));
  m.exec(`
    INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, handed_over_from, handed_over_at, created_at, updated_at)
      VALUES ('r1', 'x.test', 'c', 'new', 1, 'registered', 1, 1, 1, '{}', 'x', 'old', '2026-06-01T00:00:00.000Z', 'x', 'x'), ('r2', 'y.test', 'c', 'solo', 1, 'registered', 1, 1, 1, '{}', 'x', NULL, NULL, 'x', 'x');
    INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, payment_intent_id, created_at) VALUES
      ('p1', 'r1', 'purchase', 'succeeded', 1, 'pi_1', '2026-01-01T00:00:00.000Z'),
      ('p2', 'r1', 'renewal', 'succeeded', 1, 'pi_2', '2026-07-01T00:00:00.000Z'),
      ('p3', 'r1', 'refund', 'succeeded', 1, 'pi_1', '2026-08-01T00:00:00.000Z'),
      ('p4', 'r2', 'purchase', 'succeeded', 1, 'pi_4', '2026-01-01T00:00:00.000Z');
  `);
  for (const f of files.filter((f) => f.endsWith("_domain_payment_payer.sql"))) m.exec(readFileSync(join(dir, f), "utf8"));
  const by = Object.fromEntries((m.prepare(`SELECT id, user_id FROM domain_payment`).all() as any[]).map((r) => [r.id, r.user_id]));
  assert.deepEqual(by, { p1: "old", p2: "new", p3: "old", p4: "solo" });
});

await test("the totals: fees a month and a year apart, unknown prices counted apart, the top-up and the old plan not fees", () => {
  const r = (o: Partial<Recurring>): Recurring => ({ companyId: "c", kind: "domain", what: "x", usdMicros: 0, per: "month", next: null, state: "on", counted: true, ...o });
  assert.deepEqual(
    recurringTotals([r({ usdMicros: 1_265_000 }), r({ usdMicros: 11_000_000, per: "year" }), r({ usdMicros: 50_000_000, kind: "monthly", counted: false }), r({ usdMicros: null, kind: "plan", counted: false }), r({ usdMicros: null })]),
    { monthMicros: 1_265_000, yearMicros: 11_000_000, unknown: 1 }
  );
});

await test("financesOf reads D1 only: a few statements per view, the same for 1 or 3 companies", async () => {
  let n = 0;
  const counting = { prepare: (sql: string) => (n++, d1.prepare(sql)), batch: d1.batch } as unknown as D1Database;
  const companies = await ownedCompanies(d1, "u1");
  await financesOf(counting, "u1", { companies });
  const all = n;
  n = 0;
  await financesOf(counting, "u1", { companies: companies.slice(0, 1) });
  assert.equal(n, all, "no statement per company");
  assert.ok(all <= 15, `${all} statements`);
  assert.ok(financesCsv({ companies, payments: [], uses: [] }).startsWith("date,"));
});

// ---------- The charts (daily-costs.ts, pages/daily-chart.ts) ----------

const TODAY = iso(NOW).slice(0, 10);
const D = (n: number) => `${MONTH}-${String(n).padStart(2, "0")}`;
/** A fresh account: only these rows in the wallet (Ada's top-up and use go) */
function chartDb() {
  const { db: dbc, d1: d1c } = freshDb();
  dbc.exec(`DELETE FROM wallet_ledger; DELETE FROM stripe_charge`);
  const led = (o: { kind: string; usd: number; company?: string | null; day?: string | null; ref: string; note?: string; at: string; user?: string }) =>
    dbc
      .prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, day, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(o.user ?? "u1", o.kind, Math.round(o.usd * 1e6), o.company === undefined ? "c1" : o.company, o.day ?? null, o.ref, o.note ?? null, o.at);
  const bought = (o: { kind: string; cents: number; company: string | null; what: string; status: string; paidWith: string | null; at: string; ref: string }) =>
    dbc
      .prepare(`INSERT INTO agent_purchase (id, user_id, company_id, kind, ref, what, cents, status, paid_with, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`ap_${o.ref}`, o.company, o.kind, o.ref, o.what, o.cents, o.status, o.paidWith, o.at, o.at);
  const used = (company: string, day: string, items: Record<string, number>) =>
    dbc.prepare(`INSERT INTO company_usage_day (company_id, day, cost_usd, items, updated_at) VALUES (?, ?, ?, ?, 'x')`).run(company, day, Object.values(items).reduce((a, b) => a + b, 0), JSON.stringify(items));
  return { dbc, d1c, led, bought, used };
}
/** A tooltip's text, its lines (nested ones indented) */
const tipOf = (html: string, id: string) => {
  const t = html.match(new RegExp(`<template id="${id}">([\\s\\S]*?)</template>`))?.[1];
  assert.ok(t, `tooltip ${id}`);
  return t!;
};

await test("Cost per day: the month's total is what the monthly limit counts, to the cent (app usage, a domain from the wallet and by card, a phone number, calls, a refund, last month's usage booked on the 1st); ads, top-ups, Bob's and a wallet-paid purchase not counted", async () => {
  const { dbc, d1c, led, bought, used } = chartDb();
  // Acme's apps: booked for the 1st and the 2nd (the reconcile books through yesterday); what they used each day
  led({ kind: "spend", usd: -1.234567, day: D(1), ref: "spend:c1:m:0", note: "apps", at: thisMonth(2) });
  led({ kind: "spend", usd: -0.5, day: D(2), ref: "spend:c1:m:1", note: "apps", at: thisMonth(3) });
  used("c1", D(1), { requests: 0.42, rows_written: 1.1 });
  used("c1", D(2), { requests: 0.08, ai_neurons: 0.03 });
  // A domain from the wallet, one by card (the agent), one by card under way
  led({ kind: "domain", usd: -78.9, company: "c2", ref: "domain:renew:dr_3:x", note: "renewal of bakery.test (1 year)", at: thisMonth(1) });
  bought({ kind: "domain", cents: 3054, company: "c1", what: "acme-new.test (1 year)", status: "charged", paidWith: "card", at: thisMonth(1), ref: "domain:dr_n" });
  bought({ kind: "domain", cents: 1200, company: "c4", what: "sum-shop.test (1 year)", status: "pending", paidWith: null, at: thisMonth(1), ref: "domain:dr_p" });
  // Not counted (as the limit doesn't): a purchase paid from the wallet (its ledger row counts), one that fell back
  bought({ kind: "domain", cents: 9999, company: "c1", what: "x.test (1 year)", status: "charged", paidWith: "wallet", at: thisMonth(1), ref: "domain:dr_w" });
  bought({ kind: "domain", cents: 8888, company: "c1", what: "y.test (1 year)", status: "fallback", paidWith: null, at: thisMonth(1), ref: "domain:dr_f" });
  // A phone number and its calls; a renewal charged and given back (nets out)
  led({ kind: "phone", usd: -4.97, ref: "phone:buy:b1", note: "phone number +15550109999, first month", at: thisMonth(1) });
  led({ kind: "phone", usd: -0.33, day: D(1), ref: "phone:usage:c1:AC1:d:0", note: "phone calls, texts and WhatsApp", at: thisMonth(2) });
  led({ kind: "domain", usd: -11, company: "c4", ref: "domain:renew:dr_9:y", note: "renewal of late.test (1 year)", at: thisMonth(1) });
  led({ kind: "domain", usd: 11, company: "c4", ref: "domain:renew:dr_9:y:back", note: "renewal of late.test (1 year): paid already, given back", at: thisMonth(1) });
  // Given back for last month's social account: its own part, below zero
  led({ kind: "social", usd: 3, ref: "unipile:old:back", note: "LinkedIn account through Unipile not connected: given back", at: thisMonth(1) });
  // Last month's usage, booked on the 1st (for its last day): this month's spend, on the 1st
  led({ kind: "spend", usd: -0.7, company: "c2", day: `${LAST}-28`, ref: "spend:c2:last:0", note: "apps", at: thisMonth(1) });
  // A row of the account (no company)
  led({ kind: "app_domain", usd: -0.2, company: null, ref: "app_domains:x", note: "App users' domains", at: thisMonth(1) });
  // X reads (x-engagement.ts): who liked and reposted a post, its own line
  led({ kind: "x_reads", usd: -0.0088, day: D(1), ref: `x_reads:42:1869:${D(1)}:1:2:1`, note: `X posts and reads: who liked and reposted a post (3 profiles and the post), ${D(1)}`, at: thisMonth(1) });
  // Never: ads, a top-up, Bob's, last month's
  led({ kind: "ads_balance", usd: -55.55, ref: "ads:1", at: thisMonth(1) });
  led({ kind: "ads", usd: -7, ref: "ads:2", at: thisMonth(1) });
  led({ kind: "topup", usd: 100, company: null, ref: "pi:1", at: thisMonth(1) });
  led({ kind: "spend", usd: -9.99, company: "c3", ref: "spend:c3:m:0", at: thisMonth(1), user: "u2" });
  led({ kind: "spend", usd: -6, ref: "spend:c1:last:0", at: lastMonthStart });
  const spent = (await spendLimits(d1c, "u1", NOW)).spentCents;
  const c = await dailyChartsOf(d1c, "u1", { now: NOW });
  assert.equal(Math.round(c.paid!.total * 100), spent, "the chart's month is SPENT");
  assert.equal(spent, Math.ceil((1.234567 + 0.5 + 78.9 + 4.97 + 0.33 - 3 + 0.7 + 0.2 + 0.0088) * 100) + 3054 + 1200);
  const html = await text(await open(envOf(d1c), "/billing"));
  const money = `\\$${(spent / 100).toFixed(2)}`;
  assert.match(html, new RegExp(`<p class="dc-sum">This month: <b>${money}</b> of \\$100 <button [^>]*>Change limit</button></p><span class="bar`));
  assert.match(html, new RegExp(`<section class="card dc"><h3>Cost per day<small>(<a href="/billing\\?month=${LAST}">‹ \\w{3} \\d{4}</a> · )?\\w+ \\d{4} · <a href="/billing\\?csv=1">CSV</a></small></h3>`));
  assert.match(html, /<\/form><\/div><p class="dc-note">Today's app usage is charged tomorrow\.<\/p>/);
  const charts = html.slice(html.indexOf('<section class="card dc">'), html.indexOf(`<script>${DAILY_CHART_SCRIPT}`));
  for (const not of ["at cost", "10%", "free $2", "$55.55", "$7.00", "$9.99", "$99.99", "$88.88", "$6.00", "Bobco", "dr_", "ap_", "spend:", "pi:"]) assert.ok(!charts.includes(not), `not in the chart: ${not}`);
  assert.ok(!html.includes("Bobco") && !html.includes("$55.55"), "nor on the page");
  // Acme on the 1st: App usage as booked, its parts as measured; the phone number and the calls
  const acme = c.paid!.series.findIndex((x) => x.name === "Acme");
  const day1 = tipOf(html, `dcp-0-${acme}`);
  assert.ok(day1.startsWith(`<b>Acme</b><span>1 ${new Date(NOW).toUTCString().slice(8, 11)}`), day1);
  assert.ok(
    day1.includes(`<li><span>App usage</span><span>$1.23</span><ul class="sub"><li class="m">measured</li><li><span>Database rows written</span><span>$1.10</span></li><li><span>Visits to your apps</span><span>$0.42</span></li></ul></li>`),
    day1
  );
  assert.ok(day1.includes(`<li><span>Domains</span><span>$30.54</span><ul class="sub"><li><span>acme-new.test</span><span>$30.54</span></li></ul></li>`), "by card, its name");
  assert.ok(day1.includes(`<li><span>Phone numbers</span><span>$4.97</span><ul class="sub"><li><span>+15550109999</span><span>$4.97</span></li></ul></li>`));
  assert.ok(day1.includes(`<li><span>Calls and texts</span><span>$0.33</span></li>`));
  assert.ok(day1.includes(`<li><span>X posts and reads</span><span>$0.01</span></li>`), "X reads: their own line");
  assert.ok(day1.includes(`<li><span>Social accounts</span><span>-$3.00</span><ul class="sub"><li><span>LinkedIn, given back</span><span>-$3.00</span></li></ul></li>`), "an older charge given back: its own part");
  // Bakery: its domain from the wallet, and last month's usage booked on the 1st (no measured parts: not this month's day)
  const bakery = tipOf(html, `dcp-0-${c.paid!.series.findIndex((x) => x.name === "Bakery <b>")}`);
  assert.ok(bakery.startsWith("<b>Bakery &lt;b&gt;</b>"), "escaped");
  assert.ok(bakery.includes(`<li><span>Domains</span><span>$78.90</span><ul class="sub"><li><span>bakery.test</span><span>$78.90</span></li></ul></li><li><span>App usage</span><span>$0.70</span></li>`), bakery);
  // =Sum: the renewal given back is gone, the pending one counts
  const sum = tipOf(html, `dcp-0-${c.paid!.series.findIndex((x) => x.name === "=Sum")}`);
  assert.ok(sum.includes("sum-shop.test") && !sum.includes("late.test"), sum);
  assert.ok(c.paid!.series.some((x) => x.name === "Account" && Math.abs(x.amount - 0.2) < 1e-9), "rows without a company: Account");
  // The legend: Acme's whole month, its apps' parts summed over its days
  const month = tipOf(html, `dcp-l${acme}`);
  assert.ok(
    month.includes(
      `<li><span>App usage</span><span>$1.73</span><ul class="sub"><li class="m">measured</li><li><span>Database rows written</span><span>$1.10</span></li><li><span>Visits to your apps</span><span>$0.50</span></li><li><span>AI (Workers AI neurons)</span><span>$0.03</span></li></ul></li>`
    ),
    month
  );
  assert.match(html, new RegExp(`<li tabindex="0" data-tip="dcp-l${acme}"><i style="background:var\\(--s${acme}\\)"></i>Acme<b>`));
  // The one script, by its hash; the day's hit target lists its companies
  assert.ok(html.includes(`<script>${DAILY_CHART_SCRIPT}</script>`));
  assert.equal(DAILY_CHART_SCRIPT_HASH, "sha256-" + createHash("sha256").update(DAILY_CHART_SCRIPT, "utf8").digest("base64"), "the hash in the CSP is the script's");
  new Function(DAILY_CHART_SCRIPT);
  assert.match(tipOf(html, "dcp-0"), /^<b>1 \w{3}(?: \(today, so far\))?: \$\d+\.\d\d<\/b><ul><li><span>Bakery &lt;b&gt;<\/span>/);
  void dbc;
});

await test("Sales per day: live sales per day and company in USD (euros at the ECB's rate), the count and refunds in the tooltip; a company has the same color in both charts; one chart for every currency", async () => {
  const { dbc, d1c, led } = chartDb();
  led({ kind: "spend", usd: -1, company: "c2", day: D(1), ref: "s:1", at: thisMonth(2) });
  led({ kind: "spend", usd: -0.5, company: "c1", day: D(1), ref: "s:2", at: thisMonth(2) });
  const charge = (id: string, company: string, cur: string, captured: number, refunded: number, at: string, mode = "live") =>
    dbc.prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'x')`).run(id, company, mode, cur, captured, refunded, at);
  charge("ch_a", "c1", "eur", 12000, 2000, thisMonth(1));
  charge("ch_b", "c1", "eur", 3000, 0, thisMonth(1));
  charge("ch_c", "c4", "eur", 500, 0, thisMonth(1));
  charge("ch_t", "c1", "eur", 99900, 0, thisMonth(1), "test");
  charge("ch_bob", "c3", "eur", 77700, 0, thisMonth(1));
  const c = await dailyChartsOf(d1c, "u1", { now: NOW });
  const sales = c.sales!;
  assert.equal(sales.currency, null, "in USD");
  assert.equal(Math.round(sales.total * 100), 16120, "€155.00 at $1.04: not the test mode sale, nor Bob's");
  assert.deepEqual(c.rates, [{ currency: "eur", usdPer: 1.04 }]);
  assert.deepEqual(c.unconverted, []);
  const colorOf = (d: typeof sales, name: string) => d.series.find((x) => x.name === name)?.color;
  assert.equal(colorOf(sales, "Acme"), colorOf(c.paid!, "Acme"), "Acme: one color");
  assert.ok(colorOf(sales, "=Sum") !== undefined && ![colorOf(c.paid!, "Acme"), colorOf(c.paid!, "Bakery <b>")].includes(colorOf(sales, "=Sum")), "only in sales: a color of its own");
  const html = await text(await open(envOf(d1c), "/billing"));
  assert.ok(html.indexOf("Cost per day") < html.indexOf("<h3>Sales per day<small>"), "under Cost per day");
  const acme = tipOf(html, `dcs-0-${sales.series.findIndex((x) => x.name === "Acme")}`);
  assert.ok(acme.includes(`<li><span>2 sales</span><span>$156.00</span><ul class="sub"><li><span>Refunds</span><span>-$20.80</span></li></ul></li>`), acme);
  assert.ok(html.includes(`<p class="dc-sum"><b>$161.20</b> this month</p><p class="dc-note">In USD at today's ECB rate: EUR $1.04.</p>`), "the total in USD, the rate named");
  assert.ok(!html.slice(html.indexOf("<h3>Sales per day")).split("</section>")[0].includes("€"), "no euros in the chart");
  // Dollars, euros, pounds and yen (no decimals): one chart, all in USD
  charge("ch_usd", "c2", "usd", 100, 0, thisMonth(1));
  charge("ch_gbp", "c2", "gbp", 1000, 0, thisMonth(1));
  const two = await text(await open(envOf(d1c), "/billing"));
  assert.equal((two.match(/<h3>Sales per day/g) || []).length, 1, "one chart");
  assert.ok(two.includes(`<p class="dc-sum"><b>$175.20</b> this month</p><p class="dc-note">In USD at today's ECB rates: EUR $1.04, GBP $1.3.</p>`), two.slice(two.indexOf("<h3>Sales per day"), two.indexOf("<h3>Sales per day") + 3000));
  const yen = await dailyChartsOf(d1c, "u1", { now: NOW, usdPer: async (cur) => ({ EUR: 1.04, GBP: 1.3, JPY: 0.0065 })[cur]! });
  charge("ch_jpy", "c2", "jpy", 2000, 0, thisMonth(1));
  const withYen = await dailyChartsOf(d1c, "u1", { now: NOW, usdPer: async (cur) => ({ EUR: 1.04, GBP: 1.3, JPY: 0.0065 })[cur]! });
  assert.equal(Math.round((withYen.sales!.total - yen.sales!.total) * 100), 1300, "¥2,000 at $0.0065: $13.00 (no cents in yen)");
  // A currency without a rate now: left out, and said so
  const none = await dailyChartsOf(d1c, "u1", { now: NOW, usdPer: async (cur) => (cur === "EUR" ? 1.04 : Promise.reject(new Error("no rate"))) });
  assert.deepEqual(none.unconverted, ["gbp", "jpy"]);
  assert.equal(Math.round(none.sales!.total * 100), 16120 + 100);
  const out = salesChartHTML(none, { month: () => "" });
  assert.ok(out.includes(`<p class="dc-note">In USD at today's ECB rate: EUR $1.04. Not in it: sales in GBP, JPY (no exchange rate right now).</p>`), out);
  // Only sales without a rate: the card says so
  const only = salesChartHTML({ ...none, sales: null, rates: [], unconverted: ["gbp"] }, { month: () => "" });
  assert.ok(only.includes(`<p class="dc-note">Not in it: sales in GBP (no exchange rate right now).</p>`), only);
});

await test("Sales per day's colors: the 8 companies that sold most a color each; one also in Cost per day keeps its color there; one only in sales a color no company in Cost per day has, else one of a company not in Sales per day", async () => {
  const { dbc, d1c, led } = chartDb();
  const charge = (id: string, company: string, cents: number) =>
    dbc.prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, created_at, updated_at) VALUES (?, ?, 'live', 'usd', ?, 0, ?, 'x')`).run(id, company, cents, thisMonth(1));
  for (let i = 0; i < 12; i++) dbc.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, 'u1', ?, ?, 'manual', 'x', 1)`).run(`k${i}`, `Co ${i}`, `co-${i}`);
  // Two companies in Cost per day; sales of ten, k0 (cost) the 5th largest, k11 (no cost) the smallest
  led({ kind: "spend", usd: -5, company: "k0", day: D(1), ref: "c0", at: thisMonth(2) });
  led({ kind: "spend", usd: -4, company: "k1", day: D(1), ref: "c1", at: thisMonth(2) });
  for (const [i, cents] of [[2, 9000], [3, 8000], [4, 7000], [5, 6000], [0, 5500], [6, 5000], [7, 4000], [8, 3000], [9, 2000], [11, 1000]] as const) charge(`ch_k${i}`, `k${i}`, cents);
  const few = await dailyChartsOf(d1c, "u1", { now: NOW });
  const costColor = new Map(few.paid!.series.map((x) => [x.name, x.color]));
  const s = few.sales!.series;
  assert.deepEqual(s.map((x) => x.name), ["Co 2", "Co 3", "Co 4", "Co 5", "Co 0", "Co 6", "Co 7", "Co 8", "Other"], "the 8 that sold most, the rest Other");
  assert.equal(s.find((x) => x.name === "Co 0")!.color, costColor.get("Co 0"), "in both: one color");
  assert.deepEqual([costColor.get("Co 0"), costColor.get("Co 1")], [0, 1]);
  // Co 0 keeps 0; the others take 2 to 7 (no company in Cost per day has them), then Co 1's (not in Sales per day)
  assert.deepEqual(s.map((x) => x.color), [2, 3, 4, 5, 0, 6, 7, 1, null]);
  assert.equal(s.at(-1)!.count, 2);
  // Ten companies in Cost per day (all 8 colors used): one only in sales takes the color of one not in Sales per day
  for (let i = 2; i < 10; i++) led({ kind: "spend", usd: -(1 - i / 100), company: `k${i}`, day: D(1), ref: `c${i}`, at: thisMonth(2) });
  led({ kind: "spend", usd: -0.5, company: "k10", day: D(1), ref: "c10", at: thisMonth(2) });
  dbc.prepare(`DELETE FROM stripe_charge WHERE company_id IN ('k2', 'k3')`).run();
  dbc.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('k12', 'u1', 'Co 12', 'co-12', 'manual', 'x', 1)`).run();
  charge("ch_k12", "k12", 99999);
  const full = await dailyChartsOf(d1c, "u1", { now: NOW });
  const cost = new Map(full.paid!.series.filter((x) => x.id !== null).map((x) => [x.name, x.color]));
  assert.equal(new Set([...cost.values()].filter((c) => c !== null)).size, 8, "Cost per day uses all 8");
  const fs = full.sales!.series;
  for (const x of fs) if (x.id !== null && cost.get(x.name) !== undefined && cost.get(x.name) !== null) assert.equal(x.color, cost.get(x.name), `${x.name}: its Cost per day color`);
  const ownFull = fs.filter((x) => x.id !== null);
  assert.equal(ownFull.length, 8);
  assert.equal(new Set(ownFull.map((x) => x.color)).size, 8, "none twice");
  const inSales = new Set(ownFull.map((x) => x.name));
  const co12 = fs.find((x) => x.name === "Co 12")!;
  assert.ok(co12.color !== null && [...cost].some(([name, c]) => c === co12.color && !inSales.has(name)), "a color of a company not in Sales per day");
});

await test("the charts step by month (?month=, with ?company=): back as far as the ledger goes, never past this month; an empty month says so; one company's page shows its own", async () => {
  const { d1c, led } = chartDb();
  led({ kind: "spend", usd: -2, ref: "a", at: lastMonthStart });
  led({ kind: "spend", usd: -1, company: "c2", ref: "b", at: thisMonth(1) });
  const now = await text(await open(envOf(d1c), "/billing"));
  assert.match(now, new RegExp(`<a href="/billing\\?month=${LAST}">‹ \\w{3} \\d{4}</a> · \\w+ \\d{4} · <a href="/billing\\?csv=1">CSV</a>`));
  assert.ok(!now.includes("›</a>"), "nothing after this month");
  const last = await text(await open(envOf(d1c), `/billing?month=${LAST}`));
  const LAST_WORDS = `${new Date(lastMonthStart).toLocaleString("en", { month: "long", timeZone: "UTC" })} ${LAST.slice(0, 4)}`;
  assert.ok(last.includes(`<p class="dc-sum"><b>$2.00</b> in ${LAST_WORDS}</p>`), "a past month: in that month");
  assert.ok(!last.includes("Change limit") && !last.includes('id="limits"'), "the limit is this month's: not next to another month's cost");
  const lastChart = last.slice(last.indexOf('<section class="card dc">'), last.indexOf("</section>", last.indexOf('<section class="card dc">')));
  assert.ok(!lastChart.includes("charged tomorrow") && !lastChart.includes("today"), "a past month: no today");
  assert.ok(last.includes(`<a href="/billing?month=${MONTH}">`) && !last.includes("‹"), "on to this month; nothing before the ledger");
  // Past this month, or nonsense: this month
  assert.ok((await text(await open(envOf(d1c), "/billing?month=2999-01"))).includes("This month: <b>$1.00</b> of $100 "));
  // One company: its own, the links keep it; a month it paid nothing in
  const r = await open(envOf(d1c), `/billing?company=acme&month=${MONTH}`);
  const acme = await text(r);
  assert.ok(acme.includes(`<a href="/billing?company=acme&amp;month=${LAST}">`), "the company kept");
  assert.match(acme, /<section class="card dc"><h3>Cost per day<small>.*<\/small><\/h3><p class="dc-note">Nothing paid\.<\/p><\/section>/);
  assert.ok(!acme.includes("Bakery"), "only Acme's");
  assert.ok(r.headers.get("content-security-policy")!.includes(`'${DAILY_CHART_SCRIPT_HASH}'`));
  const acmeLast = await text(await open(envOf(d1c), `/billing?company=acme&month=${LAST}`));
  assert.ok(acmeLast.includes(`<b>$2.00</b> in ${LAST_WORDS}`));
  // A month with only money given back: its total, below zero (not "Nothing paid.")
  led({ kind: "social", usd: 3, company: "c2", ref: "old:back", note: "LinkedIn account through Unipile not connected: given back", at: lastMonthStart });
  const bakeryLast = await text(await open(envOf(d1c), `/billing?company=bakery&month=${LAST}`));
  // (rounded as SPENT rounds the wallet: up, toward zero below it)
  assert.ok(bakeryLast.includes(`<p class="dc-sum"><b>-$2.99</b> in ${LAST_WORDS}</p>`) && !bakeryLast.includes("Nothing paid."), "credits only");
});

await test("App usage's measured parts: only the days this user was booked for (a company that changed hands: never the other owner's days), for the day and the month", async () => {
  const { d1c, led, used } = chartDb();
  // Ada paid Bakery's 1st; the 2nd and 3rd were someone else's (it moved): mirrored, not booked to her
  led({ kind: "spend", usd: -1, company: "c2", day: D(1), ref: "m:1", at: thisMonth(2) });
  used("c2", D(1), { requests: 0.4 });
  used("c2", D(2), { rows_written: 7.77 });
  used("c2", D(3), { ai_neurons: 8.88 });
  const html = await text(await open(envOf(d1c), "/billing"));
  const c = await dailyChartsOf(d1c, "u1", { now: NOW });
  const s = c.paid!.series.findIndex((x) => x.name === "Bakery <b>");
  for (const id of [`dcp-0-${s}`, `dcp-l${s}`]) {
    const t = tipOf(html, id);
    assert.ok(t.includes(`<li><span>App usage</span><span>$1.00</span><ul class="sub"><li class="m">measured</li><li><span>Visits to your apps</span><span>$0.40</span></li></ul></li>`), t);
    assert.ok(!t.includes("$7.77") && !t.includes("$8.88"), `${id}: not the other owner's days`);
  }
});

await test("the charts: nothing without spend or sales, or for a founder with none (the page still opens); no day table: the paid lines alone", async () => {
  const { d1c, led } = chartDb();
  const none = await text(await open(envOf(d1c), "/billing"));
  assert.ok(!none.includes('class="dc-plot"') && none.includes(`This month: <b>$0.00</b> of $100 <button`) && none.includes(DAILY_CHART_SCRIPT), "nothing paid, ever: no chart, the limit and the tooltip there");
  const cyd = await text(await open(env, "/billing", { id: "u3", email: "cyd@none.example" }));
  assert.ok(!cyd.includes('class="dc-plot"') && !cyd.includes("Sales per day") && cyd.includes("Change limit"), "Cyd: no charts, a limit to change");
  const { dbc: d0, d1c: d1n, led: led0 } = chartDb();
  led0({ kind: "spend", usd: -1, day: D(1), ref: "x", at: thisMonth(2) });
  d0.exec("DROP TABLE company_usage_day");
  const html = await text(await open(envOf(d1n), "/billing"));
  assert.match(html, /<li><span>App usage<\/span><span>\$1\.00<\/span><\/li>/);
  assert.equal(dailyChartsHTML(null, { month: () => "" }), "");
  assert.ok(dailyChartsHTML(null, { month: () => "" }, "<p>limit</p>").includes("Reload in a minute.</p><p>limit</p></section><script>"), "the charts couldn't be read: the limit still there");
  assert.equal(paidChartHTML({ month: MONTH, prev: null, next: null, companyId: null, paid: null, sales: null, rates: [], unconverted: [] }, { month: () => "" }), "");
  void led;
});

await test("the charts: past 8 colors the rest are one \"Other\" in its neutral color", async () => {
  const { dbc, d1c, led } = chartDb();
  for (let i = 0; i < 10; i++) {
    dbc.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, 'u1', ?, ?, 'manual', 'x', 1)`).run(`k${i}`, `Co ${i}`, `co-${i}`);
    led({ kind: "spend", usd: -(10 - i), company: `k${i}`, day: D(1), ref: `k${i}`, at: thisMonth(2) });
  }
  const c = await dailyChartsOf(d1c, "u1", { now: NOW });
  assert.equal(CHART_SERIES, 8);
  assert.deepEqual(c.paid!.series.map((s) => s.name), ["Co 0", "Co 1", "Co 2", "Co 3", "Co 4", "Co 5", "Co 6", "Co 7", "Other"]);
  assert.deepEqual(c.paid!.series.map((s) => s.color), [0, 1, 2, 3, 4, 5, 6, 7, null]);
  assert.equal(c.paid!.series[8].count, 2);
  const html = await text(await open(envOf(d1c), "/billing"));
  assert.match(html, /fill="var\(--so\)" data-s="8"/);
  assert.ok(tipOf(html, "dcp-0-8").startsWith("<b>Other (2 companies)</b>"));
  assert.ok(!html.includes("var(--s8)"), "8 hues, never a 9th");
  void TODAY;
});

await test("the EU mark (eu-mark.ts): \" · EU\" in the picker's option of a company stored in the EU, not the others'; the mark on its own page's header, to /security#eu", async () => {
  db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c2'`);
  try {
    const html = await text(await open(env, "/billing"));
    assert.ok(
      html.includes(`<option value="sum">=Sum</option><option value="acme">Acme</option><option value="bakery">Bakery &lt;b&gt; · EU</option></select>`),
      html.slice(html.indexOf('<form class="cos"'), html.indexOf('<form class="cos"') + 400)
    );
    assert.equal(html.split(" · EU").length - 1, 1, "only Bakery's option");
    assert.ok(!html.includes('class="eu"'), "no flag on /billing itself");
    const bakery = await text(await open(env, "/billing?company=bakery"));
    assert.ok(bakery.includes(`<h1>Bakery &lt;b&gt;<a class="eu" title="${EU_MARK_TEXT}" aria-label="Stored in the EU" href="/security#eu"><svg `), "its own page's header: the mark, a link there");
    assert.equal(bakery.split('class="eu"').length - 1, 1, "one mark");
    assert.ok(bakery.includes(".eu svg{display:block;width:14px;height:14px"), "its CSS");
    assert.ok(!(await text(await open(env, "/billing?company=acme"))).includes('class="eu"'), "another company's page: none");
  } finally {
    db.exec(`UPDATE "company" SET region = NULL WHERE id = 'c2'`);
  }
  const after = await text(await open(env, "/billing"));
  assert.ok(!after.includes('class="eu"') && !after.includes(" · EU"), "none in the EU: no mark");
});

await test("Agents buying: an unticked box at the card moment (top-up, monthly top-up); ticked, the Checkout carries what it said; the company page has no switch", async () => {
  const { db: adb, d1: ad1 } = freshDb();
  const aenv = { ...envOf(ad1), STRIPE_SECRET_KEY: "sk_test_fake" };
  const page = await text(await open(aenv, "/billing"));
  const box = `<label class="check agents"><input type="checkbox" name="agents" value="1" autocomplete="off"> ${mandateText(brandOfHost("openpolsia.com"), 2000).replace(/'/g, "&#39;")}</label>`;
  assert.equal(page.split(box).length - 1, 1, "in the top-up's form (Ada's monthly top-up runs: no start form)");
  adb.exec(`DELETE FROM monthly_topup`);
  assert.equal((await text(await open(aenv, "/billing"))).split(box).length - 1, 2, "and in the monthly top-up's start form");
  assert.doesNotMatch(page, /name="agents"[^>]*checked/, "never ticked by default");
  assert.match(mandateText(brandOfHost("openpolsia.com"), 2000), /^Let the AI of every company I pay for buy from other apps on OpenPolsia with my saved card, up to €20 a month in all\. Receipts by email; off anytime on my account page\.$/);
  // The top-up's POST: the box's words go to Stripe only when ticked
  const real = { ...walletStripe };
  const asked: any[] = [];
  walletStripe.customer = async () => "cus_ada";
  walletStripe.topUpSession = async (_env: any, o: any) => {
    asked.push(o);
    return "https://checkout.stripe.com/c/pay/x";
  };
  try {
    const post = (fields: Record<string, string>) => {
      const req = new Request("https://openpolsia.com/billing", { method: "POST", body: new URLSearchParams({ op: "topup", amount: "20", ...fields }), headers: { "content-type": "application/x-www-form-urlencoded" } });
      return handleBillingPage(req, aenv, new URL(req.url), auth(ADA));
    };
    assert.equal((await post({})).status, 303);
    assert.equal(asked[0].mandate, null, "unticked: no mandate");
    assert.equal((await post({ agents: "1" })).status, 303);
    assert.equal(asked[1].mandate.cents, 2000);
    assert.equal(asked[1].mandate.page, "billing");
    assert.equal(asked[1].mandate.text, mandateText(brandOfHost("openpolsia.com"), 2000), "the text the box showed");
  } finally {
    Object.assign(walletStripe, real);
  }
  // In the Checkout's metadata (session, its PaymentIntent and its invoice), only for a top-up that saves the card
  const ask = { cents: 2000, text: "t", page: "billing" as const, at: 1 };
  const params = topUpSessionParams({} as any, { customer: "cus", cents: 2000, userId: "u1", saveCard: true, returnUrl: "https://x/billing", brand: DEFAULT_BRAND, mandate: ask });
  for (const m of [params.metadata, params.payment_intent_data.metadata] as any[]) assert.deepEqual([m.agents_mandate, m.agents_mandate_page, m.agents_mandate_at, m.agents_mandate_text], ["2000", "billing", "1", "t"]);
  assert.equal((topUpSessionParams({} as any, { customer: "cus", cents: 2000, userId: "u1", saveCard: false, returnUrl: "https://x/billing", brand: DEFAULT_BRAND, mandate: ask }).metadata as any).agents_mandate, undefined, "no card saved: no mandate");
  assert.equal((topUpSessionParams({} as any, { customer: "cus", cents: 2000, userId: "u1", saveCard: true, returnUrl: "https://x/billing", brand: DEFAULT_BRAND }).metadata as any).agents_mandate, undefined);
  const monthly = monthlyCheckoutParams({} as any, { customer: "cus", cents: 5000, userId: "u1", product: "p", trialEnd: null, returnUrl: "https://x/billing", brand: DEFAULT_BRAND, mandate: { ...ask, page: "monthly" } });
  assert.equal((monthly.subscription_data.metadata as any).agents_mandate_page, "monthly");
  // /billing?company=acme: one line to the account page; the company page: no switch, no card
  const bill = await text(await open(aenv, "/billing?company=acme"));
  assert.ok(bill.includes('<p class="muted">Agents buying: <a href="/account#agents-buying">on your account page</a></p>'));
  // Back from a monthly Checkout whose new card the box couldn't cover: said, with the page that allows it
  const back = await text(await open(aenv, "/billing?monthly=started&agents=card"));
  assert.match(back, /Monthly top-up on: Stripe confirms it in a moment\. Agents buying is not on: it uses your saved card \([^)]*\), not the one you just gave Stripe\. Allow it for that card on your account page: https:\/\/openpolsia\.com\/account#agents-buying/);
  assert.doesNotMatch(await text(await open(aenv, "/billing?monthly=started")), /Agents buying is not on/);
  const company = (await companyOverview(ad1, "u1", "c1"))!;
  const cp = companyPageHTML({ email: "x@example.com", company, approvals: 0 });
  assert.ok(!cp.includes('id="money"') && !cp.includes("agentpay"), "no Money card");
  assert.equal(movedNotice(new URLSearchParams("agentpay=on")), null, "its old line is gone");
  void adb;
});

await test("Agents buying on /account: the old address goes there; the line as shown is stored, with the card; the slider changes only what is on for that card; off at once; the states", async () => {
  const { db: adb, d1: ad1 } = freshDb();
  const aenv = envOf(ad1);
  const { agentsBuyingView } = await import("../src/capabilities/payments/agent-payer");
  const go = (method: string, path: string, fields?: Record<string, string>, user: { id: string; email: string } | null = ADA, json = false) => {
    const req = new Request("https://openpolsia.com" + path, { method, headers: { ...(json ? { accept: "application/json" } : {}), ...(fields ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(fields ? { body: new URLSearchParams(fields) } : {}) });
    return handleAgentsBuying(req, aenv, new URL(req.url), auth(user));
  };
  const to = async (r: Promise<Response>) => [(await r).status, (await r).headers.get("location")];
  const later = () => new Promise((r) => setTimeout(r, 2));
  const row = () => adb.prepare("SELECT * FROM agent_mandate WHERE user_id = 'u1'").get() as any;
  const card = async (more: object = {}) => {
    const html = accountPageHTML({ email: "ada@acme.example", approvals: 0, agentsBuying: { ...(await agentsBuyingView(ad1, "u1")), ...more } });
    return html.slice(html.indexOf('id="agents-buying"'), html.indexOf("/approvals/passkeys"));
  };
  /** The line as a person reads it, and what its form posts */
  const lineOf = (h: string) => h.match(/<p id="ab-text">([\s\S]*?)<\/p>/)![1].replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const posts = (h: string) => Object.fromEntries([...h.slice(0, h.indexOf("</form>")).matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  // Signed out: to sign in, then back to the same address, which goes on to the card
  const out = await go("GET", AGENTS_BUYING_PATH + "?via=app", undefined, null);
  assert.equal(out.status, 302);
  assert.match(decodeURIComponent(out.headers.get("location")!), /\/account\/agents-buying\?via=app/);
  assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "on", eur: "20" }, null, true)).status, 401);
  assert.deepEqual(await to(go("GET", AGENTS_BUYING_PATH + "?via=app")), [303, "/account?via=app#agents-buying"]);
  assert.deepEqual(await to(go("GET", AGENTS_BUYING_PATH)), [303, "/account#agents-buying"]);
  // No saved card: no button to press, a POST refused
  assert.match(await card(), /<button type="submit" disabled>Allow<\/button>.*Add a card on Billing/);
  assert.deepEqual(await to(go("POST", AGENTS_BUYING_PATH, { op: "on", eur: "20", via: "app" })), [303, "/account?agents=card&via=app#agents-buying"]);
  assert.equal(row(), undefined);
  adb.exec(`INSERT INTO wallet (user_id, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 'pm_saved', 'Visa •••• 4242', '${iso(NOW)}', '${iso(NOW)}')`);
  adb.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada')`);
  // Off: the slider only shows (no change handler): Allow gives it, for the amount the line says
  const shown = await card({ viaApp: true });
  assert.equal(lineOf(shown), mandateText(brandOfHost("openpolsia.com"), 2000));
  assert.deepEqual(posts(shown), { op: "on", via: "app", eur: "20" });
  assert.match(shown, /<input type="range" min="20" max="1000" step="5" value="20"[^>]*aria-label="Most a month, in euros"[^>]*oninput="abShow\(this\)">/);
  assert.doesNotMatch(shown, /onchange|Turn off/);
  assert.match(shown, /<button type="submit">Allow<\/button>.*Off · Visa •••• 4242/);
  // The slider before Allow: nothing to change, nothing given
  assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "change", eur: "500" }, ADA, true)).status, 409);
  assert.equal(row(), undefined);
  assert.deepEqual(await to(go("POST", AGENTS_BUYING_PATH, posts(shown))), [303, "/account?agents=on&via=app#agents-buying"]);
  assert.deepEqual([row().month_max_cents, row().consent_text, row().consent_page, row().payment_method_id, row().stripe_customer_id, row().card_label, row().revoked_at], [2000, lineOf(shown), "link", "pm_saved", "cus_ada", "Visa •••• 4242", null]);
  assert.match(await card({ viaApp: true, said: "on" }), /role="status">On\. Your AI can try again\.</);
  // On: letting go saves, the text as shown then
  await later();
  const saved = await go("POST", AGENTS_BUYING_PATH, { op: "change", eur: "35" }, ADA, true);
  assert.deepEqual([saved.status, await saved.json()], [200, { ok: true }]);
  const on = await card();
  assert.deepEqual([row().month_max_cents, row().consent_page, row().consent_text], [3500, "account", lineOf(on)]);
  assert.match(on, /onchange="abSave\(this\)"/);
  assert.match(on, /<button type="submit">Turn off<\/button><\/form><span class="hint">On · Visa •••• 4242/);
  assert.doesNotMatch(on, />Allow</);
  for (const eur of ["0", "19", "1001", "20.5", "x", ""]) assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "change", eur }, ADA, true)).status, 400, eur);
  for (const eur of ["1000", "20", "35"]) {
    await later();
    assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "change", eur }, ADA, true)).status, 200, eur);
  }
  assert.equal(row().month_max_cents, 3500);
  // Someone else signed in: their own record, never this one
  assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "off" }, { id: "u2", email: "bob@bobco.example" })).status, 303);
  assert.equal(row().revoked_at, null);
  // This month per company that bought; an order (fkor_) isn't the mandate's
  adb.exec(`INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at) VALUES
    ('a', 'c1', 'u1', 'c3', 'api', 'o1', 500, 'eur', 500, 'succeeded', '${iso(NOW)}'), ('b', 'c2', 'u1', 'c3', 'api', 'o2', 500, 'eur', 500, 'succeeded', '${iso(NOW)}'),
    ('c', 'c2', 'u1', 'c3', 'api', 'o2', 500, 'eur', 500, 'failed', '${iso(NOW)}'), ('d', 'c1', 'u1', 'c3', 'api', 'o1', 500, 'eur', 500, 'succeeded', '2000-01-01T00:00:00.000Z'),
    ('fkor_1', 'c1', 'u1', 'c3', 'api', 'o1', 2495, 'eur', 2495, 'succeeded', '${iso(NOW)}')`);
  const v = await agentsBuyingView(ad1, "u1");
  assert.deepEqual(v, { monthMaxCents: 3500, card: "Visa •••• 4242", covered: true, spent: [{ name: "Acme", eurCents: 500 }, { name: "Bakery <b>", eurCents: 500 }] }, "a refusal that never reached Stripe and last month's: not counted");
  assert.match(await card(), /This month: Acme €5 · Bakery &lt;b&gt; €5/);
  // A card saved since: it says so, no "on" from a link, the slider can't extend it to that card; Allow does
  adb.exec(`UPDATE wallet SET payment_method_id = 'pm_new', card_label = 'Mastercard •••• 5555' WHERE user_id = 'u1'`);
  const moved = await card({ said: "on" });
  assert.match(moved, /Your saved card changed \(Mastercard •••• 5555\), so nothing is bought\. Allow it again for this card\./);
  assert.match(moved, />Allow<.*>Turn off</);
  assert.doesNotMatch(moved, /onchange|Saved\./);
  const refused = await go("POST", AGENTS_BUYING_PATH, { op: "change", eur: "1000" }, ADA, true);
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as any).error, /your saved card changed/);
  assert.deepEqual([row().month_max_cents, row().payment_method_id], [3500, "pm_saved"]);
  await later();
  assert.equal((await go("POST", AGENTS_BUYING_PATH, posts(moved))).status, 303);
  assert.deepEqual([row().month_max_cents, row().payment_method_id, row().card_label], [3500, "pm_new", "Mastercard •••• 5555"]);
  // Off: at once, the record kept; no "Saved" from an old link; the slider can't turn it on
  assert.deepEqual(await to(go("POST", AGENTS_BUYING_PATH, { op: "off" })), [303, "/account?agents=off#agents-buying"]);
  assert.ok(row().revoked_at);
  assert.match(row().consent_text, /€35/);
  assert.equal((await go("POST", AGENTS_BUYING_PATH, { op: "change", eur: "20" }, ADA, true)).status, 409);
  assert.ok(row().revoked_at);
  assert.doesNotMatch(await card({ said: "on" }), /Saved\.|Turn off/);
  assert.doesNotMatch(await card({ said: "<b>nonsense" }), /nonsense/);
  // An old most under the least of now: shown as it is while it pays
  adb.exec(`UPDATE agent_mandate SET revoked_at = NULL, month_max_cents = 500`);
  assert.match(lineOf(await card()), /up to €5 a month/);
  // Before migration 0203: a clear answer, not an error
  adb.exec(`DROP TABLE agent_mandate`);
  for (const op of ["on", "change", "off"]) {
    const r = await go("POST", AGENTS_BUYING_PATH, { op, eur: "20" }, ADA, true);
    if (op === "change") assert.equal(r.status, 409);
    else assert.deepEqual([r.status, await r.json()], [503, { error: "Agents buying isn't available yet. Nothing changed." }], op);
  }
});

await test("the main card declined: Change card charges the new one at once and all goes on; that fails too: the same days of grace, not new ones; a top-up's card becomes the main one, said before paying; else never", async () => {
  const real = { ...walletStripe };
  const realMonthly = { ...monthlyStripe };
  const failedAt = iso(NOW - 3 * DAY);
  const world = () => {
    const { db: wdb, d1: wd1 } = freshDb();
    const wenv = { ...envOf(wd1), STRIPE_SECRET_KEY: "sk_test_x", PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) } } as any;
    wdb.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada'); DELETE FROM wallet_ledger; DELETE FROM monthly_topup;
      INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'spend', -3000000, 's', '${iso(NOW)}');
      INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, recharge_failed_at, created_at, updated_at) VALUES ('u1', 1, 'pm_dead', 'Visa •••• 1111', '${failedAt}', 'x', 'x')`);
    return { wdb, wenv, w: () => wdb.prepare("SELECT payment_method_id AS pm, recharge_failed_at AS failed FROM wallet").get() as any };
  };
  const pi = (id: string, pm: string, kind: string, save = false) => ({ id, status: "succeeded", currency: "usd", amount_received: 2000, customer: "cus_ada", metadata: { op_kind: kind, user_id: "u1", credit_cents: "2000" }, setup_future_usage: save ? "off_session" : null, payment_method: { id: pm, type: "card", card: { brand: "visa", last4: "9999" } } }) as any;
  const tried: string[] = [];
  try {
    walletStripe.recharge = async (_e, o) => (tried.push(o.paymentMethod), pi("pi_r", o.paymentMethod, "wallet_recharge"));
    declinedStripe.failedRecharge = async () => null;
    const a = world();
    assert.match(await text(await open(a.wenv, "/billing")), /<h2>Your card was declined <span class="pill bad">Payment failed<\/span><\/h2>[\s\S]*Pay now/);
    await setMainCard(a.wenv, "u1", { id: "pm_new", label: "Visa •••• 9999" });
    assert.deepEqual([tried, { ...a.w() }], [["pm_new"], { pm: "pm_new", failed: null }]);
    assert.equal(a.wdb.prepare("SELECT 1 AS x FROM wallet_ledger WHERE kind = 'recharge'").all().length, 1);
    // Declined as well
    walletStripe.recharge = async () => Promise.reject(Object.assign(new Error("no"), { type: "StripeCardError", code: "card_declined" }));
    const b = world();
    await setMainCard(b.wenv, "u1", { id: "pm_bad", label: null });
    assert.deepEqual({ ...b.w() }, { pm: "pm_bad", failed: failedAt });
    // Auto-recharge off: nothing tried, still to be paid
    const c = world();
    c.wdb.exec("UPDATE wallet SET auto_on = 0");
    await setMainCard(c.wenv, "u1", { id: "pm_off", label: null });
    assert.deepEqual({ ...c.w() }, { pm: "pm_off", failed: failedAt });
    // A top-up with another card
    const d = world();
    let ask: any;
    walletStripe.topUpSession = async (_e, o) => ((ask = o), "https://checkout.stripe.com/x");
    const page = () => topUpPage(d.wenv, { customer: "cus_ada", cents: 2000, userId: "u1", saveCard: false, returnUrl: "x", brand: DEFAULT_BRAND });
    await page();
    assert.equal(ask.saveCard, true);
    assert.match(topUpSessionParams(d.wenv, ask).custom_text.submit.message, /^This card becomes your main card/);
    assert.match(await text(await open(d.wenv, "/billing")), /The card you pay with becomes your main card\./);
    await settlePayment(d.wenv, "pi_t", pi("pi_t", "pm_paid", "wallet_topup", true));
    assert.deepEqual({ ...d.w() }, { pm: "pm_paid", failed: null });
    // The same event later, another card since and declined: the old one doesn't come back
    d.wdb.exec(`UPDATE wallet SET payment_method_id = 'pm_later', recharge_failed_at = '${failedAt}'`);
    await settlePayment(d.wenv, "pi_t", pi("pi_t", "pm_paid", "wallet_topup", true));
    assert.equal(d.w().pm, "pm_later");
    // Not declined: another card pays once
    await page();
    assert.equal(ask.saveCard, false);
    assert.doesNotMatch(topUpSessionParams(d.wenv, ask).custom_text.submit.message, /main card/);
  } finally {
    Object.assign(walletStripe, real);
    Object.assign(monthlyStripe, realMonthly);
  }
});

/** Available to spend's tooltip */
const tipIn = (html: string) => html.slice(html.indexOf('<div class="dc-tip" id="avail"'), html.indexOf("</section>", html.indexOf('id="avail"')));

await test("the tooltips' script: each tap opens or closes it, a tap elsewhere closes it, a mouse hovers, Enter and Space open it, Escape closes it; a long name wraps", () => {
  // Just enough of a page: one card, two things with a tooltip
  const on: Record<string, ((e: any) => void)[]> = {};
  const listen = (where: string) => (type: string, f: (e: any) => void) => (on[`${where} ${type}`] ??= []).push(f);
  const rect = () => ({ left: 0, top: 0, bottom: 20, width: 300 });
  const tip: any = { hidden: true, offsetWidth: 100, offsetHeight: 50, style: {}, replaceChildren() {} };
  const thing = (id: string) => {
    const el: any = { focused: false, closest: () => el, contains: (x: any) => x === el, getAttribute: () => id, hasAttribute: () => true, matches: () => el.focused, getBoundingClientRect: rect };
    return el;
  };
  const a = thing("a"), b = thing("b"), plain: any = { closest: () => null, matches: () => false, hasAttribute: () => false }, outside: any = {};
  const card = { querySelector: () => tip, getBoundingClientRect: rect, contains: (x: any) => x !== outside, addEventListener: listen("card") };
  const doc = { querySelectorAll: () => [card], getElementById: (id: string) => (id === "a" ? tip : { content: { cloneNode() {} } }), addEventListener: listen("doc") };
  new Function("document", DAILY_CHART_SCRIPT)(doc);
  const fire = (where: string, type: string, target: any, more: object = {}) => on[`${where} ${type}`]?.forEach((f) => f({ target, preventDefault() {}, ...more }));
  const tap = (x: any) => {
    const touch = { pointerType: "touch" };
    for (const [w, t] of [["doc", "pointerdown"], ["card", "pointerleave"], ["card", "focusin"], ["card", "click"]]) if (w === "doc" || x !== outside) fire(w, t, x, t === "click" || t === "focusin" ? {} : touch);
    return !tip.hidden;
  };
  assert.deepEqual([tap(a), tap(a), tap(a), tap(a)], [true, false, true, false]);
  assert.deepEqual([tap(a), tap(b), tap(b), tap(a), tap(outside)], [true, true, false, true, false], "another one: its own; outside the card: closed");
  assert.deepEqual([tap(a), tap(plain)], [true, false], "elsewhere in the card");
  const mouse = { pointerType: "mouse" };
  fire("card", "pointermove", a, mouse);
  fire("doc", "pointerdown", a, mouse);
  fire("card", "click", a);
  assert.ok(!tip.hidden, "a mouse's click leaves it open");
  fire("card", "pointerleave", card, mouse);
  assert.ok(tip.hidden);
  a.focused = true;
  fire("card", "focusin", a);
  assert.ok(!tip.hidden, "keyboard focus");
  for (const key of ["Enter", " "]) {
    fire("card", "keydown", a, { key: "Escape" });
    assert.ok(tip.hidden);
    fire("card", "keydown", a, { key });
    assert.ok(!tip.hidden, `"${key}" opens it`);
  }
  assert.match(DAILY_CHART_CSS, /\.dc-tip\{[^}]*max-width:min\(300px,100%\);[^}]*overflow-wrap:anywhere\}/);
  assert.match(DAILY_CHART_CSS, /\.dc-tip li\{display:grid;grid-template-columns:minmax\(0,1fr\) auto/);
});

await test("the cards: Available to spend is one number (balance, reserved, per company and why only in its tooltip), the limits in a window behind Change limit, no Limits card", () => {
  const base = { email: "a@acme.example", approvals: 0, toppedUp: true, card: "Visa •••• 4242", autoOn: true, belowUsd: 5, amountUsd: 20, balanceUsd: 80, reservedUsd: 30, availableUsd: 50, reserved: [{ name: "Acme <b>", usd: 30 }], allowance: { usd: 2, usedUsd: 0 }, purchaseLimitUsd: 50, monthlyLimitUsd: 300, spentUsd: 230.14, maxLimitUsd: 1000, failed: null, paused: null, companies: [], statement: null };
  const page = (o: object = {}) => billingV3HTML({ ...base, ...o } as any);
  const first = (html: string) => html.slice(html.indexOf('<section class="card dc avail">'), html.indexOf("</section>", html.indexOf('<section class="card dc avail">')));
  const html = page();
  const seen = first(html).replace(tipIn(html), "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(seen, "Available to spend $50.00", "nothing else in the card");
  for (const x of ["$80.00", "$30.00", "Acme &lt;b&gt;", "comes back"]) assert.ok(tipIn(html).includes(x), `in the tooltip: ${x}`);
  assert.equal(html.match(/Balance|Reserved<|comes back/g)?.length, 3, "said once");
  // Nothing reserved; below zero; what needs the founder stays on the card
  assert.ok(!tipIn(page({ reservedUsd: 0, availableUsd: 80, reserved: [] })).includes('class="sub"'));
  const below = page({ balanceUsd: -3, reservedUsd: 0, availableUsd: -3, reserved: [], autoOn: false });
  assert.ok(first(below).includes(`<b class="big low">-$3.00</b>`) && first(below).replace(tipIn(below), "").includes("You have no credit left to spend: your balance is -$3.00."));
  const soon = page({ expiring: { usd: 5, firstOn: "2027-01-09" } });
  assert.ok(first(soon).replace(tipIn(soon), "").includes("<small>$5.00 expires 2027-01-09</small>"));
  // The limit: near, past it and none left
  const month = (o: object = {}) => page(o).match(/<p class="dc-sum">(This month.*?)<\/p>(<span class="bar.*?<\/i><\/span>)/)!.slice(1);
  assert.equal(month()[0].replace(/<[^>]+>/g, ""), "This month: $230.14 of $300 Change limit");
  assert.ok(month()[1].includes('class="bar"') && month({ spentUsd: 320 })[1].includes('class="bar hi"><i style="width:100%"') && month({ monthlyLimitUsd: 0 })[0].includes("of $0 "));
  // The window: both limits, as the card had them; closed by its button, open at once with ?limits=1
  assert.ok(!html.includes("<h3>Limits"), "no Limits card");
  const win = html.slice(html.indexOf('<div popover class="sop" id="limits"'), html.indexOf("</section>", html.indexOf('id="limits"')));
  assert.ok(!html.includes(LIMITS_SCRIPT) && page({ openLimits: true }).includes(`</form></div>\n<script>${LIMITS_SCRIPT}</script>`));
  for (const x of ['role="dialog" aria-labelledby="limits-h"', 'popovertargetaction="hide">Close', '<form method="post" action="/billing"><input type="hidden" name="op" value="limits">', 'name="monthly" type="number" min="0" max="1000" value="300"', 'name="purchase" type="number" min="0" max="1000" value="50"', "Save limits"]) assert.ok(win.includes(x), `in the window: ${x}`);
  assert.equal(html.match(/value="limits"/g)?.length, 1, "one form");
  assert.equal(LIMITS_SCRIPT_HASH, "sha256-" + createHash("sha256").update(LIMITS_SCRIPT, "utf8").digest("base64"), "the hash in the CSP is the script's");
  new Function(LIMITS_SCRIPT);
  assert.ok(BILLING_CHART_HEADERS["Content-Security-Policy"].includes(`'${LIMITS_SCRIPT_HASH}'`));
});

await test("the limits window's form saves both limits; the page then says the new one", async () => {
  const { d1: ld1 } = freshDb();
  const url = "https://openpolsia.com/billing";
  const post = (monthly: string, purchase: string) => handleBillingPage(new Request(url, { method: "POST", body: new URLSearchParams({ op: "limits", monthly, purchase }), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://openpolsia.com" } }), envOf(ld1), new URL(url), auth(ADA));
  const html = await text(await post("250", "40"));
  assert.ok(html.includes(`<p class="msg">Limits saved.</p>`) && html.includes("</b> of $250 <button"), html.slice(html.indexOf("dc-sum\">"), html.indexOf("dc-sum\">") + 200));
  const l = await spendLimits(ld1, "u1", NOW);
  assert.deepEqual([l.monthCents, l.purchaseCents], [25000, 4000]);
  assert.equal((await post("-1", "40")).status, 400);
});

await test("a declined auto-recharge on /billing: at the top what failed (VAT included, when, the card), what it means now, one Pay now (the top-up's Stripe page for the declined credit, more after the grace's overdraft); gone once paid. Balance, reserved and available apart, what each company reserves (largest first, the rest in one line), no credit left said in words; the dashboard's line the same", async () => {
  const real = { ...walletStripe };
  const failedAt = iso(NOW - DAY);
  const { db: xdb, d1: xd1 } = freshDb();
  const xenv = { ...envOf(xd1), STRIPE_SECRET_KEY: "sk_test_x", STRIPE_TAX: "1", PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) } } as any;
  // $26.40 in the wallet ($5 spent last month: the grace's overdraft), all of it held: Acme $16.00 (of $20 held, $4 booked), =Sum $10.20, Bakery $0.20
  xdb.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada'); DELETE FROM wallet_ledger; DELETE FROM monthly_topup; DELETE FROM wallet_month;
    INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 31400000, 'pi:pi_old', '${lastMonthStart}'), ('u1', 'spend', -5000000, 'spend:last', '${lastMonthStart}');
    INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, recharge_failed_at, created_at, updated_at) VALUES ('u1', 1, 'pm_dead', 'Visa •••• 1111', '${failedAt}', 'x', 'x');
    INSERT INTO wallet_month (company_id, month, user_id, held_micros, booked_micros, closed, updated_at) VALUES ('c1', '${MONTH}', 'u1', 20000000, 4000000, 0, 'x'), ('c4', '${MONTH}', 'u1', 10200000, 0, 0, 'x'), ('c2', '${MONTH}', 'u1', 200000, 0, 0, 'x'), ('c3', '${MONTH}', 'u2', 5000000, 0, 0, 'x')`);
  const asked: any[] = [];
  try {
    declinedStripe.failedRecharge = async (_e, customer, since) => (asked.push([customer, since]), { cents: 2420, creditCents: 2000, taxCents: 420, card: "Visa •••• 1111", reason: "card_declined" });
    let html = await text(await open(xenv, "/billing"));
    assert.deepEqual(asked, [["cus_ada", failedAt]]);
    assert.ok(html.indexOf('<section class="card alert" id="pay">') > 0 && html.indexOf('<section class="card alert" id="pay">') < html.indexOf('class="card dc avail"'), "the box above the balance");
    assert.ok(html.includes(`<p>On ${whenText(failedAt)} we tried to charge $24.20 ($20.00 credit + $4.20 VAT) to Visa •••• 1111 for your usage wallet, and your bank declined it. No credit was added.</p>`), html.slice(html.indexOf('id="pay"'), html.indexOf('id="pay"') + 700));
    const graceEnd = whenText(iso(Date.parse(failedAt) + 7 * DAY));
    const means = `Ads are stopped. Until ${graceEnd} your companies may go up to $5.00 below zero (last month's use, at most $50.00), so the rest keeps running; after that AI, outgoing calls and texts and bulk email pause until you pay. Nothing is deleted.`;
    assert.ok(html.includes(`<p>${means}</p>`), html.slice(html.indexOf('id="pay"'), html.indexOf('id="pay"') + 1200));
    assert.ok(html.includes(`<form method="post" action="/billing" class="row"><input type="hidden" name="op" value="topup"><input type="hidden" name="amount" value="20"><button type="submit">Pay now</button><span class="muted">$20.00 + VAT, on Stripe's page</span></form>`));
    assert.equal(html.match(/>Pay now</g)?.length, 1, "one Pay now");
    assert.ok(html.includes(`aria-label="Available to spend: $0.00" aria-describedby="avail" data-tip="avail"><span class="k">Available to spend<svg`) && html.includes(`<b class="big low">$0.00</b>`));
    assert.ok(html.includes(`<p class="msg warn">You have no credit left to spend: all $26.40 of your balance is reserved by your companies. Your card was declined, so it wasn't recharged: Pay now, above.</p>`));
    assert.ok(html.includes("<span>Reserved: set aside for your companies' use, not booked yet. What they don't use comes back.</span>"));
    // Largest first, escaped; Bob's company not
    assert.ok(html.includes(`<ul><li><span>Balance</span><span>$26.40</span></li><li><span>Reserved</span><span>$26.40</span><ul class="sub"><li><span>Acme</span><span>$16.00</span></li><li><span>=Sum</span><span>$10.20</span></li><li><span>Bakery &lt;b&gt;</span><span>$0.20</span></li></ul></li></ul>`), html.slice(html.indexOf('id="avail"'), html.indexOf('id="avail"') + 700));
    assert.ok(!html.includes("Bobco"));
    // The dashboard: one line, the same words, to the box
    const line = await moneyLine(xenv, "u1");
    assert.deepEqual(line, { text: `Your card was declined. ${means}`, href: "/billing#pay", label: "Pay now" });
    // Back from Stripe's page: no second Pay now while its webhook is on the way
    const back = await text(await open(xenv, "/billing?wallet=topped-up"));
    assert.ok(back.includes("Paid: Stripe confirms it in a moment") && back.includes("We're waiting for Stripe to confirm your payment") && !back.includes(">Pay now<"));
    const dash = dashboardHTML({ email: ADA.email, companies: [{ id: "c1", slug: "acme", name: "Acme", role: "owner", domains: [], parked: [], apps: [], repos: [], people: [] } as any], approvals: 0, money: line });
    assert.ok(dash.includes(`<p class="notice warn">Your card was declined. Ads are stopped.`) && dash.includes(`<a href="/billing#pay">Pay now</a></p>`));
    // Stripe can't be read: the page still says it, without the VAT's amount
    declinedStripe.failedRecharge = async () => Promise.reject(new Error("down"));
    html = await text(await open(xenv, "/billing"));
    assert.ok(html.includes("we tried to charge $20.00 plus VAT to Visa •••• 1111 for your usage wallet"));
    // The grace's overdraft let them hold $30 more: Pay now covers that and the declined $20 (no second charge right after)
    xdb.exec(`UPDATE wallet_month SET held_micros = 50000000 WHERE company_id = 'c1'`);
    html = await text(await open(xenv, "/billing"));
    assert.ok(html.includes(`name="amount" value="50"`) && html.includes("your companies reserved $56.40, $30.00 more than your balance of $26.40."), html.slice(html.indexOf("msg warn"), html.indexOf("msg warn") + 300));
    // Past the monthly limit + 10% in the grace: paused, and said so
    xdb.exec(`UPDATE wallet SET month_limit_cents = 1000; INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'spend', -12000000, 'spend:now', '${iso(NOW)}'), ('u1', 'topup', 12000000, 'pi:pi_x', '${iso(NOW)}')`);
    html = await text(await open(xenv, "/billing"));
    assert.ok(html.includes(`<span class="pill bad">Paused</span>`) && html.includes(`<p>Ads are stopped, and AI, outgoing calls and texts and bulk email are paused: your monthly spending limit ($10.00) was passed by 10%. Raise it on the billing page, and pay before ${graceEnd}. Nothing is deleted.</p>`));
    xdb.exec(`UPDATE wallet SET month_limit_cents = NULL`);
    // No use last month: no overdraft, and the box doesn't promise it
    xdb.exec(`UPDATE wallet_ledger SET created_at = '${iso(NOW)}' WHERE ref = 'spend:last'`);
    assert.ok((await text(await open(xenv, "/billing"))).includes(`<p>Ads are stopped. Your companies' apps stop once they've used what they reserved; from ${graceEnd} AI, outgoing calls and texts and bulk email pause too, until you pay. Nothing is deleted.</p>`));
    // After the grace
    xdb.exec(`UPDATE wallet SET recharge_failed_at = '${iso(NOW - 8 * DAY)}'`);
    html = await text(await open(xenv, "/billing"));
    assert.ok(html.includes(`<span class="pill bad">Paused</span>`) && html.includes(`The 7 days of grace ended on ${whenText(iso(NOW - DAY))}: AI, outgoing calls and texts and bulk email are paused`));
    // Many companies: five named, the rest in one line
    for (let i = 0; i < 6; i++) xdb.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('x${i}', 'u1', 'Idle ${i}', 'idle-${i}', 'manual', 'x'); INSERT INTO wallet_month (company_id, month, user_id, held_micros, booked_micros, closed, updated_at) VALUES ('x${i}', '${MONTH}', 'u1', 200000, 0, 0, 'x')`);
    html = await text(await open(xenv, "/billing"));
    const res = tipIn(html).match(/<ul class="sub">(.*?)<\/ul>/)![1];
    assert.equal(res.match(/<li>/g)?.length, 6, res);
    assert.ok(res.includes("<li><span>4 other companies</span><span>$0.80</span></li>"), "Bakery and three idle ones folded");
    // Paid: the box and the line go; with auto-recharge on, no warning line on the dashboard
    await settlePayment(xenv, "pi_t", { id: "pi_t", status: "succeeded", currency: "usd", amount_received: 2420, customer: "cus_ada", metadata: { op_kind: "wallet_topup", user_id: "u1", credit_cents: "2000" }, setup_future_usage: null, payment_method: null } as any);
    html = await text(await open(xenv, "/billing"));
    assert.ok(!html.includes('id="pay"') && !html.includes("Your card was declined"));
    assert.equal(await moneyLine(xenv, "u1"), null);
    // Auto-recharge off and nothing left: the line says so
    xdb.exec(`UPDATE wallet SET auto_on = 0; UPDATE wallet_month SET held_micros = 40000000 WHERE company_id = 'c1'`);
    assert.deepEqual(await moneyLine(xenv, "u1"), { text: "You have no credit left to spend: your companies' apps stop once they've used what they reserved.", href: "/billing#add-card", label: "Top up" });
    assert.ok((await text(await open(xenv, "/billing"))).includes("Top up below; until then your companies' apps stop once they've used what they reserved."));
    // A founder who never had anything: no line, no warning
    assert.equal(await moneyLine(xenv, "u3"), null);
    assert.ok(!(await text(await open(xenv, "/billing", { id: "u3", email: "cyd@none.example" }))).includes("no credit left"));
  } finally {
    Object.assign(walletStripe, real);
  }
});

// ---------- Cards and billing details: one main card, a company's own ----------

await test("/billing's cards: Change card moves the main card everywhere (wallet and monthly top-up), nothing paid; a company's own card is that company's only, changed and removed there; never another founder's company", async () => {
  const { db: cdb, d1: cd1 } = freshDb();
  const cenv = { ...envOf(cd1), STRIPE_SECRET_KEY: "sk_test_x", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) } } as any;
  cdb.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
    INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 1, 'pm_main', 'Visa •••• 1111', 'x', 'x')`);
  const real = { ...companyStripe };
  const realMonthly = { ...monthlyStripe };
  const sent: any[] = [];
  const setups = new Map<string, CardSetup>();
  const detached: string[] = [];
  let monthlyCard = { id: "pm_monthly", label: "Mastercard •••• 2222" as string | null, fingerprint: null };
  companyStripe.create = async (_e, o) => `cus_${o.companyId}`;
  companyStripe.cardPage = async (_e, p) => (sent.push(p), "https://checkout.stripe.com/c/setup/1");
  companyStripe.setup = async (_e, id) => setups.get(id)!;
  companyStripe.setupDone = async (_e, x) => void (x.metadata.done = "1");
  companyStripe.newerSetup = async (_e, x) => [...setups.values()].some((y) => y.created > x.created && y.metadata.company_id === x.metadata.company_id);
  companyStripe.alive = async () => true;
  companyStripe.detach = async (_e, pm) => void detached.push(pm);
  const sub = () => ({ id: "sub_ada", customer: "cus_ada", status: "active", paused: false, userId: "u1", itemId: "si_1", cents: 5000, product: "p", next: null, card: monthlyCard });
  monthlyStripe.retrieve = async () => sub();
  monthlyStripe.update = async (_e, _id, p: any) => ((monthlyCard = { id: p.default_payment_method, label: "Visa •••• 3333", fingerprint: null }), sub());
  const post = (f: Record<string, string>, user = ADA) =>
    handleBillingPage(new Request("https://openpolsia.com/billing", { method: "POST", body: new URLSearchParams(f), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://openpolsia.com" } }), cenv, new URL("https://openpolsia.com/billing"), auth(user));
  const given = async (id: string, customer: string, pm: string, label: string) => {
    const metadata = { ...sent.at(-1).metadata };
    if (!setups.has(id)) setups.set(id, { id, created: setups.size + 1, status: "succeeded", customer, card: { id: pm, label }, metadata: { ...metadata } });
    await handleWalletEvent(cenv, { type: "checkout.session.completed", data: { object: { mode: "setup", status: "complete", setup_intent: id, metadata } } });
  };
  const main = () => (cdb.prepare("SELECT payment_method_id AS pm FROM wallet WHERE user_id = 'u1'").get() as any).pm;
  const cards = (html: string) => html.slice(html.indexOf('id="cards"'), html.indexOf("</section>", html.indexOf('id="cards"')));
  try {
    const before = cards(await text(await open(cenv, "/billing")));
    assert.match(before, /<b>Main card<\/b> Visa •••• 1111/);
    assert.match(before, /Your monthly top-up is still on Mastercard •••• 2222: Change card moves it too\./);
    // The main card, on Stripe's own page, nothing paid
    assert.equal((await post({ op: "card" })).status, 303);
    assert.deepEqual([sent[0].mode, sent[0].customer, sent[0].metadata.company_id], ["setup", "cus_ada", undefined]);
    assert.match(sent[0].custom_text.submit.message, /^Nothing is charged now\./);
    await given("seti_1", "cus_ada", "pm_new", "Visa •••• 3333");
    assert.deepEqual([main(), monthlyCard.id], ["pm_new", "pm_new"]);
    assert.doesNotMatch(cards(await text(await open(cenv, "/billing"))), /monthly top-up is still on/);
    // Two pages open, the older one's event last: the newer card stays
    setups.set("seti_old", { ...setups.get("seti_1")!, id: "seti_old", created: 0, card: { id: "pm_old", label: "Old" }, metadata: { op_kind: "card", user_id: "u1" } });
    await given("seti_old", "cus_ada", "pm_old", "Old");
    assert.equal(main(), "pm_new");
    // "Allow again" only for who had allowed it
    assert.doesNotMatch(cards(await text(await open(cenv, "/billing"))), /Agents buying/);
    await grantMandate(cd1, { userId: "u1", cents: 2000, text: "x", page: "link", at: Date.now(), customer: "cus_ada", paymentMethod: "pm_new" });
    assert.match(cards(await text(await open(cenv, "/billing"))), /After Change card, allow .*Agents buying/);
    // Acme's own, on Acme's own customer: the main one stays
    assert.equal((await post({ op: "card", company: "c1" })).status, 303);
    assert.deepEqual([sent[1].customer, sent[1].metadata.company_id], ["cus_c1", "c1"]);
    await given("seti_2", "cus_c1", "pm_acme", "Visa •••• 4444");
    assert.equal(main(), "pm_new");
    assert.equal((await ownCard(cenv, "u1", "c1"))!.paymentMethod, "pm_acme");
    assert.equal(await ownCard(cenv, "u1", "c2"), null, "no other company's");
    assert.match(cards(await text(await open(cenv, "/billing"))), /<b>Acme<\/b> Visa •••• 4444[\s\S]*Its domains, renewals and orders\./);
    // Another founder's company: nothing
    assert.equal((await post({ op: "card", company: "c3" })).status, 404);
    assert.equal((await post({ op: "card-remove", company: "c3" })).status, 404);
    assert.equal((await post({ op: "portal", company: "c3" })).status, 404);
    // Removed: the main card pays; Stripe's old event again brings nothing back
    assert.match(await text(await post({ op: "card-remove", company: "c1" })), /Acme has no card of its own now: your main card pays for it\./);
    assert.deepEqual(detached, ["pm_acme"]);
    await given("seti_2", "cus_c1", "pm_acme", "Visa •••• 4444");
    assert.equal(await ownCard(cenv, "u1", "c1"), null);
    // Handed over with a page still open: the card isn't saved for the new owner
    await post({ op: "card", company: "c1" });
    cdb.exec("UPDATE company SET user_id = 'u2' WHERE id = 'c1'");
    await given("seti_3", "cus_c1", "pm_late", "Visa •••• 5555");
    assert.equal(await ownCard(cenv, "u2", "c1"), null);
    assert.equal(cdb.prepare("SELECT payment_method_id AS pm FROM company_card WHERE company_id = 'c1'").get()!.pm, null);
    // No card yet: the first comes with a first payment
    assert.equal((await post({ op: "card" }, { id: "u3", email: "cyd@none.example" })).status, 400);
    // Before migrations 0205 and 0206: the page as before, no page for a company's card
    cdb.exec("DROP TABLE company_card; ALTER TABLE monthly_topup DROP COLUMN payment_method_id; ALTER TABLE monthly_topup DROP COLUMN card_label");
    assert.equal((await open(cenv, "/billing")).status, 200);
    assert.equal((await post({ op: "card", company: "c2" })).status, 503);
    await syncMonthly(cenv, "sub_ada");
  } finally {
    Object.assign(companyStripe, real);
    Object.assign(monthlyStripe, realMonthly);
  }
});

await test("a monthly top-up whose card was deleted at Stripe: paused with an email, no other card charged; Resume puts it on the main card", async () => {
  const { db: mdb, d1: md1 } = freshDb();
  const menv = { ...envOf(md1), STRIPE_SECRET_KEY: "sk_test_x", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) } } as any;
  mdb.exec(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
    INSERT INTO wallet (user_id, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 'pm_main', 'Visa •••• 1111', 'x', 'x');
    UPDATE monthly_topup SET payment_method_id = 'pm_deleted', card_label = 'Visa •••• 9999' WHERE user_id = 'u1'`);
  const real = { ...monthlyStripe };
  const updates: any[] = [];
  const s = { id: "sub_ada", customer: "cus_ada", status: "active", paused: false, userId: "u1", itemId: "si_1", cents: 5000, product: "p", next: null, card: null as any };
  monthlyStripe.product = async () => "p";
  monthlyStripe.retrieve = async () => ({ ...s });
  monthlyStripe.update = async (_e, _id, p: any) => {
    updates.push(p);
    if (p.pause_collection !== undefined) s.paused = p.pause_collection !== "";
    if (p.default_payment_method) s.card = { id: p.default_payment_method, label: "Visa •••• 1111", fingerprint: null };
    return { ...s };
  };
  try {
    assert.equal((await syncMonthly(menv, "sub_ada"))!.status, "paused");
    assert.deepEqual(updates, [{ pause_collection: { behavior: "void" } }]);
    await syncMonthly(menv, "sub_ada");
    assert.equal(updates.length, 1, "once");
    const res = await handleBillingPage(new Request("https://openpolsia.com/billing", { method: "POST", body: new URLSearchParams({ op: "monthly", act: "set", amount: "50" }), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://openpolsia.com" } }), menv, new URL("https://openpolsia.com/billing"), auth(ADA));
    assert.equal(res.status, 200);
    assert.deepEqual(updates[1], { proration_behavior: "none", pause_collection: "", default_payment_method: "pm_main" });
  } finally {
    Object.assign(monthlyStripe, real);
  }
});

await test("Stripe's card page says which it becomes, and for a company names only that one", () => {
  const p = cardPageParams({ customer: "c", userId: "u1", company: { id: "c1", name: "Acme" }, returnUrl: "https://x/billing", brand: { name: "Firmkit" } });
  assert.match(p.custom_text.submit.message, /only for Acme/);
  assert.match(cardPageParams({ customer: "c", userId: "u1", returnUrl: "https://x/billing", brand: { name: "Firmkit" } }).custom_text.submit.message, /your main card/);
});

await test("every top-up page goes through topUpPage: a card paid with there never replaces the main one", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? (f.name === "vendor" ? [] : files(join(dir, f.name))) : f.name.endsWith(".ts") ? [join(dir, f.name)] : []));
  const users = files(join(ROOT, "src")).filter((f) => readFileSync(f, "utf8").includes("walletStripe.topUpSession("));
  assert.deepEqual(users.map((f) => f.slice(ROOT.length + 1)), ["src/capabilities/payments/main-card.ts"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
