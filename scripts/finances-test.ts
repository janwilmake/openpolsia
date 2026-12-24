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
import { financesCsv, financesOf, ownedCompanies, recurringTotals, type Recurring } from "../src/capabilities/payments/finances";
import { nextRenewalPriceCents, renewalChargeDay, usd } from "../src/capabilities/domains/domain-sales";
import { statementOf, walletSpendCents } from "../src/capabilities/payments/billing-cycle";
import { createHash } from "node:crypto";
import { CHART_SERIES, dailyCostsOf } from "../src/capabilities/payments/daily-costs";
import { DAILY_CHART_SCRIPT, DAILY_CHART_SCRIPT_HASH, dailyChartHTML } from "../src/capabilities/payments/pages/daily-chart";
import { EU_MARK_TEXT } from "../src/platform/pages/eu-mark";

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

await test("the overview: Ada's companies only, each with this month's use, sales, fees and the next charge; a former company's use as Other; a total", async () => {
  const html = await text(await open(env, "/billing"));
  assert.match(html, /<nav class="cos" aria-label="Companies"><a href="\/billing" aria-current="page">All<\/a><a href="\/billing\?company=acme">Acme<\/a><a href="\/billing\?company=bakery">Bakery &lt;b&gt;<\/a><a href="\/billing\?company=sum">=Sum<\/a><\/nav>/);
  for (const not of ["Bobco", "bobco.test", "+15550100004", "$99.00", "$9.00", "$70.00", "$44.00", "$777.00", "sandbox.test", "gone.test", "+15550100003"]) assert.ok(!html.includes(not), `not shown: ${not}`);
  assert.deepEqual(rowOf(html, /^Acme$/), ["Acme", "$4.47", "€120.00", `$1.27/mo · $${((Number((await priceOf("dr_1")).slice(1)) + Number((await priceOf("dr_2")).slice(1))).toFixed(2))}/yr`, iso(NOW + 10 * DAY).slice(0, 10)]);
  assert.deepEqual(rowOf(html, /^Bakery/), ["Bakery <b>", "$0.00", "—", "$2.20/mo", iso(NOW + 5 * DAY).slice(0, 10)]);
  assert.deepEqual(rowOf(html, /^=Sum$/), ["=Sum", "$0.10", "—", "$22.00/yr", renewalChargeDay((await acme(d1, "dr_9"))!.expires_at!)]);
  assert.deepEqual(rowOf(html, /^Other$/), ["Other", "$0.75", "", "", ""]);
  assert.deepEqual(rowOf(html, /^Total$/)?.slice(0, 3), ["Total", "$5.32", "€120.00"]);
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
  // Alerts first: the domain about to end, the renewal not paid on its day, the paused phone, Stripe paused after onboarding (not before)
  const day = (n: number) => iso(NOW + n * DAY).slice(0, 10);
  assert.ok(
    html.includes(
      `<div class="msg warn"><ul><li><b>Bakery &lt;b&gt;</b> bakery.test ends ${day(20)}: auto-renew off</li><li><b>=Sum</b> late.test: renewal not paid yet, ends ${day(25)}</li><li><b>Bakery &lt;b&gt;</b> Phone paused: wallet empty</li><li><b>Acme</b> Stripe paused live payments</li></ul></div>`
    ),
    html.slice(html.indexOf("msg warn"), html.indexOf("msg warn") + 600)
  );
  assert.ok(html.indexOf("msg warn") < html.indexOf("<h3>Companies"), "alerts before the overview");
  assert.ok(html.indexOf("<h3>Companies") < html.indexOf("Monthly top-up:") || !html.includes("Monthly top-up:"), "the overview leads");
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
  const pays = html.slice(html.indexOf("<h3>Payments"), html.indexOf("<h3>Wallet use"));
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
  const bobPays = bob.slice(bob.indexOf("<h3>Payments"), bob.indexOf("<h3>Wallet use"));
  assert.match(bobPays, /acme\.test renewal <small>Other<\/small><\/td><td>\$11\.00/);
  for (const not of ["sold.test", "acme.test (1 year)", "Acme", "Ada", "$20.00"]) assert.ok(!bobPays.includes(not), `Bob doesn't see: ${not}`);
  assert.match(pays, /href="\/billing\?csv=1">CSV<\/a>/);
});

await test("wallet use per month and company: this month and last, kinds in small, a former company as Other", async () => {
  const html = await text(await open(env, "/billing"));
  const uses = html.slice(html.indexOf("<h3>Wallet use"));
  assert.deepEqual(rowOf(uses, new RegExp(`^${MONTH} Acme`)), [`${MONTH} Acme Apps and AI $3.20, Phone and WhatsApp $1.27`, "$4.47"]);
  assert.deepEqual(rowOf(uses, new RegExp(`^${LAST} Bakery`)), [`${LAST} Bakery <b> Apps and AI $0.50`, "$0.50"]);
  assert.deepEqual(rowOf(uses, new RegExp(`^${MONTH} Other`)), [`${MONTH} Other Apps and AI $0.75`, "$0.75"]);
});

await test("ads in the wallet use, the CSV and the statement: what was set aside, less what came back (below zero in a month with only money back); not in the monthly limit", async () => {
  const { db: d3, d1: one } = freshDb();
  const limitBefore = await walletSpendCents(one, "u1");
  const add = (usd: number, at: string) => d3.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u1', 'ads_balance', ?, 'c1', ?, ?)`).run(usd * 1e6, `ads:${Math.random()}`, at);
  add(-110, lastMonthStart);
  add(99, thisMonth(2));
  const html = await text(await open(envOf(one), "/billing?company=acme"));
  assert.match(html, /Ads \$110\.00/);
  assert.match(html, /Ads -\$99\.00/);
  const s = await statementOf(one, "u1", lastMonthStart.slice(0, 7));
  assert.deepEqual(s.companies.find((c) => /Acme, ads/.test(c.name))?.usd, 110);
  assert.equal(await walletSpendCents(one, "u1"), limitBefore, "the limit doesn't count ads");
});

await test("one company (?company=acme, or its id): its own items, payments and money in (live only, our fee, net); no account-wide rows; the wallet's controls stay on /billing", async () => {
  for (const key of ["acme", "c1"]) {
    const html = await text(await open(env, `/billing?company=${key}`));
    assert.match(html, /<h1>Acme<\/h1><p class="muted"><a href="\/billing">All companies<\/a><\/p>/);
    assert.match(html, /<a href="\/billing\?company=acme" aria-current="page">Acme<\/a>/);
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
  for (const not of ['class="cos"', "<h3>Companies", "<h3>Recurring", "<h3>Payments", "<h3>Wallet use", "msg warn", "Acme", "Bobco"]) assert.ok(!html.includes(not), not);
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

// ---------- The daily chart (daily-costs.ts, pages/daily-chart.ts) ----------

const TODAY = iso(NOW).slice(0, 10);
const dayRow = (d: DatabaseSync, company: string, day: string, usd: number, items: Record<string, number>) =>
  d.prepare(`INSERT INTO company_usage_day (company_id, day, cost_usd, items, updated_at) VALUES (?, ?, ?, ?, 'x')`).run(company, day, usd, JSON.stringify(items));

await test("the daily chart: a bar per day stacked by Ada's companies, each part's company, cost and items on hover, today not complete, where the free $2 ran out, the month and the mark-up; Bob's not in it", async () => {
  const { db: dbc, d1: d1c } = freshDb();
  dayRow(dbc, "c1", `${MONTH}-01`, 0.8, { rows_written: 0.72, requests: 0.08 });
  dayRow(dbc, "c2", `${MONTH}-01`, 1.5, { storage_byte_ms: 1.5 });
  dayRow(dbc, "c4", TODAY, 0.1, { emails: 0.1 });
  dayRow(dbc, "c3", `${MONTH}-01`, 9.99, { rows_written: 9.99 }); // Bob's
  dbc.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c1', ?, '', 'markup_usd', 0.03), ('c3', ?, '', 'markup_usd', 0.9)`).run(MONTH, MONTH);
  const r = await open(envOf(d1c), "/billing");
  const csp = r.headers.get("content-security-policy")!;
  const html = await text(r);
  assert.match(html, /<section class="card dc"><h3>Daily cost<small>\w+, at cost<\/small><\/h3>/);
  const day1 = html.match(new RegExp(`<g data-day="${MONTH}-01"[^>]*>([\\s\\S]*?)</g>`))![1];
  assert.equal([...day1.matchAll(/<rect class="seg"/g)].length, 2, "two companies that day");
  assert.match(day1, /data-s="0" data-tip="Bakery &lt;b&gt;&#10;1 \w{3}: \$1\.50&#10;Database storage \$1\.50"/, "the dearest company first, escaped");
  assert.match(day1, /data-s="1" data-tip="Acme&#10;1 \w{3}: \$0\.80&#10;Database rows written \$0\.72 · Visits to your apps \$0\.08"/, "its items, dearest first");
  assert.match(day1, /<rect class="hit"[^>]*tabindex="0" data-tip="1 \w{3}(?: \(today, so far\))?: \$2\.30&#10;Bakery &lt;b&gt; \$1\.50 · Acme \$0\.80"/, "the whole day for a finger");
  assert.match(html, new RegExp(`<g data-day="${TODAY}" class="today" data-partial="1">`), "today: not complete");
  assert.match(html, /\(today, so far\)/);
  assert.match(html, /<line class="free" x1="[\d.]+"/);
  assert.match(html, /free \$2\.00 used/);
  assert.match(html, /<p class="dc-sum"><b>\$2\.40<\/b> this month \+ \$0\.03 \(10% above the free \$2\.00\)<\/p>/, "the bars' month, our 10% apart");
  assert.match(html, /<li><i style="background:var\(--s0\)"><\/i>Bakery &lt;b&gt;<b>\$1\.50<\/b><\/li><li><i style="background:var\(--s1\)"><\/i>Acme<b>\$0\.80<\/b><\/li><li><i style="background:var\(--s2\)"><\/i>=Sum<b>\$0\.10<\/b><\/li>/, "the legend: each company's month");
  for (const not of ["$9.99", "Bobco", "$0.90"]) assert.ok(!html.includes(not), `not shown: ${not}`);
  // The tooltip's one script, allowed by its hash only
  assert.ok(html.includes(`<script>${DAILY_CHART_SCRIPT}</script>`));
  assert.equal(DAILY_CHART_SCRIPT_HASH, "sha256-" + createHash("sha256").update(DAILY_CHART_SCRIPT, "utf8").digest("base64"), "the hash in the CSP is the script's");
  assert.ok(csp.split(";").map((d) => d.trim()).includes(`script-src '${DAILY_CHART_SCRIPT_HASH}'`), csp);
  new Function(DAILY_CHART_SCRIPT);
  const one = await open(envOf(d1c), "/billing?company=acme");
  assert.ok(!(one.headers.get("content-security-policy") || "").includes("script-src"), "one company's page runs no script");
});

await test("the daily chart: past 8 companies the cheapest are one \"Other\" (its items summed), in its neutral color; the hues follow the ranking", async () => {
  const { db: dbc, d1: d1c } = freshDb();
  const companies = Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, name: `Co ${i}` }));
  companies.forEach((c, i) => dayRow(dbc, c.id, `${MONTH}-01`, (10 - i) / 10, { rows_written: (10 - i) / 20, requests: (10 - i) / 20 }));
  dayRow(dbc, "k9", TODAY === `${MONTH}-01` ? `${MONTH}-02` : TODAY, 0.05, { emails: 0.05 });
  const d = (await dailyCostsOf(d1c, companies, NOW))!;
  assert.equal(CHART_SERIES, 8);
  assert.deepEqual(d.series.map((s) => s.name), ["Co 0", "Co 1", "Co 2", "Co 3", "Co 4", "Co 5", "Co 6", "Co 7", "Other"]);
  assert.equal(d.series[8].id, null);
  assert.equal(d.series[8].count, 2);
  assert.ok(Math.abs(d.series[8].usd - (0.2 + 0.1 + 0.05)) < 1e-9);
  const other = d.cells[`${MONTH}-01`].find((c) => c.s === 8)!;
  assert.ok(Math.abs(other.usd - 0.3) < 1e-9 && Math.abs(other.items[0].usd - 0.15) < 1e-9, "Other's items summed");
  assert.equal(d.days.length, new Date(Date.UTC(Number(MONTH.slice(0, 4)), Number(MONTH.slice(5)), 0)).getUTCDate(), "every day of the month");
  const html = dailyChartHTML(d);
  assert.match(html, /fill="var\(--so\)" data-s="8" data-tip="Other \(2 companies\)&#10;/);
  assert.ok(html.includes("<i style=\"background:var(--s7)\"></i>Co 7") && !html.includes("var(--s8)"), "8 hues, never a 9th");
});

await test("the daily chart: nothing when there is no usage, no company, or no day table yet (the page still opens)", async () => {
  const none = await text(await open(env, "/billing"));
  assert.ok(!none.includes('class="card dc"') && !none.includes("<script>"), "Ada: no days mirrored yet");
  const cyd = await text(await open(env, "/billing", { id: "u3", email: "cyd@none.example" }));
  assert.ok(!cyd.includes('class="card dc"'), "Cyd: no company");
  const { db: dbc, d1: d1c } = freshDb();
  dbc.exec("DROP TABLE company_usage_day");
  const err = console.error;
  console.error = () => {};
  try {
    assert.ok(!(await text(await open(envOf(d1c), "/billing"))).includes('class="card dc"'), "no table: no chart, no error page");
  } finally {
    console.error = err;
  }
  assert.equal(dailyChartHTML(null), "");
});

await test("the EU mark (eu-mark.ts): on the chip of a company stored in the EU, inside its link, not on the others; on its own page's header, to /security#eu", async () => {
  db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c2'`);
  try {
    const mark = `<span class="eu" title="${EU_MARK_TEXT}" aria-label="Stored in the EU" role="img"><svg `;
    for (const path of ["/billing", "/billing?company=acme"]) {
      const html = await text(await open(env, path));
      const chip = (slug: string) => html.match(new RegExp(`<a href="/billing\\?company=${slug}"[^>]*>[\\s\\S]*?</a>`))?.[0] || "";
      assert.ok(chip("bakery").startsWith(`<a href="/billing?company=bakery">Bakery &lt;b&gt;${mark}`), `${path}: ${chip("bakery").slice(0, 120)}`);
      for (const slug of ["acme", "sum"]) assert.ok(chip(slug) && !chip(slug).includes('class="eu"'), `${path}: ${slug} has none`);
      assert.equal(html.split('class="eu"').length - 1, 1, `${path}: one mark`);
      assert.ok(html.includes(".eu svg{display:block;width:14px;height:14px"), "its CSS");
    }
    const bakery = await text(await open(env, "/billing?company=bakery"));
    assert.ok(bakery.includes(`<h1>Bakery &lt;b&gt;<a class="eu" title="${EU_MARK_TEXT}" aria-label="Stored in the EU" href="/security#eu"><svg `), "its own page's header: the mark, a link there");
  } finally {
    db.exec(`UPDATE "company" SET region = NULL WHERE id = 'c2'`);
  }
  assert.ok(!(await text(await open(env, "/billing"))).includes('class="eu"'), "none in the EU: no mark");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
