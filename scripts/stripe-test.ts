// Tests for payments through Stripe Connect (src/stripe-connect.ts,
// src/stripe-proxy.ts, src/stripe-apps.ts and their wiring in apps.ts and
// stripe-tools.ts): key -> company, mode and account; modes kept apart; a key
// never reaches another company's account (a client's Stripe-Account is
// ignored); the allowlist; fee parameters stripped and routing parameters
// refused; Bearer and Basic auth; the real stripe SDK against the API;
// webhook signatures both ways with the real stripe package; routing of
// events to the right company and app (preview for test, production for
// live), replays, retries; the marker key before onboarding; the reserved "stripe" label;
// the AI's keys (stripeRead and stripeWrite over MCP, and the old
// stripeRequest's routing); OpenPolsia's fee returned on refunds (through the
// API, the webhook, charges read from Stripe, the admin route for past ones);
// the fee by monthly revenue (the brackets, the monthly refund: idempotent,
// safe to stop half way, never more than was kept, per currency); the
// digital downloads recipe of skills/launch/downloads.md, its code as the
// skill gives it, end to end in a preview (with env.FILES); live payments in
// a client's name (setupPayments for: the emailed link, our setup page,
// onboarded_by_email from account.updated, the maker kept out of the form).
// Stripe is faked (no network); Node's SQLite stands in for D1 and the
// company DO; app code really runs (scripts/app-fakes.ts).
// Run: npm run check:stripe (scripts/check.mjs bundles it).
import { sellsOnly } from "../src/capabilities/payments/stripe-sell";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Stripe from "stripe";
import { sqlShim, fakeLoader, fakeFacets, edgeControlOf, fakeAppHosts } from "./app-fakes";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { CompanyApps, ensureAppTables, parseAppSettings, parseAppHost, AppGateway } from "../src/capabilities/hosting/apps";
import { CARD_TABLE_SQL, CARD_REJECTED, createCard, decideCard } from "../src/platform/cards";
import { SECRET_TABLE_SQL, saveSecret, seal } from "../src/platform/secrets";
import { ScopedFiles } from "../src/capabilities/files/files";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { isReservedSlug } from "../src/platform/slugs";
import { maskObviousSecrets } from "../src/capabilities/hosting/app-logs";
import { NET_LOG_TABLE_SQL, DOC_REV_SQL } from "../src/platform/doc-store";
import {
  STRIPE_API_HOST,
  STRIPE_API_VERSION,
  LIVE_OFF_KEY,
  KEY_PATTERN,
  MAX_DELIVERY_ATTEMPTS,
  ensureConnectWebhook,
  handleConnectWebhook,
  retryStripeDeliveries,
  listDeliveries,
  registerKey,
  revokeKeys,
  resolveKey,
  stripeSignatureHeader,
  verifyStripeSignature,
  startLiveOnboarding,
  removeCompanyStripe,
  newApiKey,
  createDeliveries,
  ensureTestAccount,
  setAccountRetryMs,
  forgetChargeReads,
  connectWebhookHealth,
  syncRecentCharges,
  checkConnectWebhooks,
  WEBHOOK_CHECK_EVERY_MS
} from "../src/capabilities/payments/stripe-connect";
import { sha256Hex } from "../src/platform/encode";
import { handleStripeApi, checkParams, isStripeApiUrl, stripeError, STRIPE_PROXY_LIMITS } from "../src/capabilities/payments/stripe-proxy";
import { AI_HOLDER, appHolder, parseStripeSettings } from "../src/capabilities/payments/stripe-apps";
import { approvalView } from "../src/capabilities/payments/stripe-approval-link";
import { handlePaymentsSetupLink } from "../src/capabilities/payments/stripe-client-setup";
import { mailboxKey, sameMailbox } from "../src/platform/client-email";
import { stripeTools, stripeCardActions, describeHeld, STRIPE_LIVE_REQUEST_ACTION, STRIPE_ONBOARD_ACTION, STRIPE_BRANDING_ACTION, STRIPE_APP_RULE_ACTION } from "../src/capabilities/payments/stripe-tools";
import { liveApprovalNeeded, liveApprovalReasons, approvalKind, appSignupReasons, LIVE_REFUND_CAP } from "../src/capabilities/payments/stripe-proxy";
import { ensureLiveAccount, paymentsSummary, refreshStaleAccounts, revokeAppRules, allowAppKind, refuseAppKind, allowRefusedAppKind } from "../src/capabilities/payments/stripe-connect";
import { feeShare, planFeeReturns, returnPastFees, returnRefundedFees, feeReturnsFrom, forgetFeeReturnsFrom, disputeFeeReturnsFrom, forgetDisputeFeeStart, updateBusinessUrls } from "../src/capabilities/payments/stripe-connect";
import { feeReturnWarningsHTML, feeRebateWarningsHTML } from "../src/platform/pages/admin-metrics";
import { askApproval, liveModeText, monthText, pastMonthText, stripeReadTool, stripeWriteTool, stripeRequestAlias } from "../src/capabilities/payments/stripe-tools";
import { bracketFee, bracketMonths, bracketNote, checkedMonth, checkedMonthOver, inBrackets, markFeeMonthDue, tierView, monthOf, monthRange, previousMonth, settledMonth, withFeeDates } from "../src/capabilities/payments/fee-tiers";
import { FEE_BPS, FEE_TEXT, feeFlatFrom, feeFlatFromProblem, feeOverRate, companyFeeBps, feeText, validFeeBps, paymentFee, feeMinOf } from "../src/capabilities/payments/fee";
import { monthTarget, planMonth, rebateMonth, runFeeRebates, feeRebateProblems, adminRebateMonth, checkMonth, REBATE_LIMITS, ADMIN_MAX_CALLS, RebateBudgetError } from "../src/capabilities/payments/stripe-fee-rebates";
import { requestLocalMethods, forgetLocalMethodReads, localMethodsNote, LOCAL_METHODS } from "../src/capabilities/payments/stripe-local-methods";
import { webhookWarningsHTML } from "../src/platform/pages/admin-metrics";
import { forgetPaidAccounts, isPaidCompany } from "../src/platform/paid-limits";
import { fileObjects } from "./file-index-fakes";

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
const AUTH = "test-auth-secret";

// ---------- D1 on Node's SQLite ----------

function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) } as unknown as D1Database;
}

const d1db = new DatabaseSync(":memory:");
d1db.exec(`
  CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, description TEXT, active INTEGER, created_at TEXT);
  CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
  INSERT INTO "user" (id, email, name) VALUES ('u1', 'founder@acme.example', 'Ada Founder');
  CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
  CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, app_name TEXT, env TEXT NOT NULL DEFAULT 'production', status TEXT, ssl_status TEXT, active_at TEXT, verified_at TEXT, cf_id TEXT, created_at TEXT, is_primary INTEGER, added_by TEXT);
`);
d1db.exec(readFileSync(join(ROOT, "migrations/0027_stripe_connect.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0010_alert_log.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0028_stripe_revenue.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0029_stripe_app_rules.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0032_stripe_webhook_problem.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0035_stripe_fee_refunded.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0043_stripe_fee_tiers.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0062_stripe_dispute_lost.sql"), "utf8"));
d1db.exec("CREATE TABLE IF NOT EXISTS user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER DEFAULT 0)");
d1db.exec(readFileSync(join(ROOT, "migrations/0069_fee_flat.sql"), "utf8"));
// Live payments in a client's name (0073 also adds to 0065's domains)
d1db.exec(readFileSync(join(ROOT, "migrations/0065_domain_sales.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0073_client_name.sql"), "utf8"));
// The founder's own account, and what was sold there following a move
d1db.exec(readFileSync(join(ROOT, "migrations/0115_stripe_owner_account.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0213_stripe_shared_moved.sql"), "utf8"));
// (0044 adds a column to the secret links of 0041)
d1db.exec(readFileSync(join(ROOT, "migrations/0041_mcp_secret_link.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0044_routine_triggers.sql"), "utf8"));
d1db.exec(readFileSync(join(ROOT, "migrations/0123_stripe_local_method.sql"), "utf8"));
d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme Shop', 'acme', '2026-01-01')").run();
d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c2', 'u2', 'Beta Co', 'beta', '2026-01-01')").run();
const DB = fakeD1(d1db);

// ---------- A fake Stripe ----------

interface StripeCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: URLSearchParams;
  headers: Record<string, string>;
}
const calls: StripeCall[] = [];
const accounts = new Map<string, any>();
const idem = new Map<string, any>();
const endpoints: { id: string; url: string; mode: string; secret: string; params: URLSearchParams; metadata: Record<string, string | undefined>; status?: string }[] = [];
/** Checkout Sessions made (the fake keeps them for its list) */
const checkoutSessions: { account: string | undefined; session: any }[] = [];
/** Emails sent through Resend (to founders) */
const emails: any[] = [];
/** Files uploaded to files.stripe.com (branding) */
const uploads: { purpose: string; account: string | null; auth: string | null; name?: string; size?: number; type?: string }[] = [];
/** The next account listing comes back empty (Stripe has the account, the lookup misses it) */
let hideAccountsOnce = false;
/** The next account creation answers 409 (the same creation still running) */
let conflictOnce = false;
/** Making a webhook endpoint answers this Stripe error while set */
let endpointError: string | null = null;
/** What the charge list of an account answers instead (an error) */
const chargeListError = new Map<string, { status: number; error: any }>();
/** Charges on connected accounts the charge list gives too (after ch_latest) */
const listedCharges: { account: string; mode: string; charge: any }[] = [];
let nAcct = 0;
let nEp = 0;
const PLATFORM_SECRETS: Record<string, string> = { sk_test_platform: "test", sk_live_platform: "live" };

function fakeStripe(c: StripeCall): Response {
  const mode = PLATFORM_SECRETS[(c.headers.authorization || "").replace(/^Bearer /, "")];
  if (!mode) return Response.json({ error: { type: "invalid_request_error", message: "Invalid API Key provided" } }, { status: 401 });
  const seg = c.path.split("/").slice(2);
  if (c.method === "GET" && c.path === "/v1/accounts") {
    if (hideAccountsOnce) {
      hideAccountsOnce = false;
      return Response.json({ object: "list", data: [], has_more: false });
    }
    const all = [...accounts.values()].filter((a) => a._mode === mode).reverse();
    const after = c.query.get("starting_after");
    const from = after ? all.findIndex((a) => a.id === after) + 1 : 0;
    const limit = Number(c.query.get("limit") || 10);
    return Response.json({ object: "list", data: all.slice(from, from + limit), has_more: from + limit < all.length });
  }
  if (c.method === "POST" && c.path === "/v1/accounts") {
    if (conflictOnce) {
      conflictOnce = false;
      return Response.json({ error: { type: "idempotency_error", message: "There is currently another in-progress request using this Idempotent Key." } }, { status: 409 });
    }
    // Stripe's rule: the same key with other parameters is an error
    const k = c.headers["idempotency-key"];
    const sent = c.body.toString();
    if (k && idem.has(k)) {
      const first = idem.get(k);
      if (first.params !== sent) {
        return Response.json(
          { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } },
          { status: 400 }
        );
      }
      return Response.json(first.account);
    }
    const a = {
      id: `acct_${mode}${++nAcct}`,
      object: "account",
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      requirements: { currently_due: mode === "test" ? ["individual.id_number", "individual.verification.document"] : ["individual.dob.day"] },
      metadata: { openpolsia_company: c.body.get("metadata[openpolsia_company]"), openpolsia_mode: c.body.get("metadata[openpolsia_mode]"), ...(c.body.get("metadata[openpolsia_for]") ? { openpolsia_for: c.body.get("metadata[openpolsia_for]") } : {}) },
      business_profile: { url: c.body.get("business_profile[url]") || null },
      _mode: mode
    };
    accounts.set(a.id, a);
    if (k) idem.set(k, { params: sent, account: a });
    return Response.json(a);
  }
  if (seg[0] === "accounts" && seg.length === 2) {
    const a = accounts.get(seg[1]);
    if (!a) return Response.json({ error: { type: "invalid_request_error", message: "No such account" } }, { status: 404 });
    if (c.method === "DELETE") {
      accounts.delete(seg[1]);
      return Response.json({ id: a.id, deleted: true });
    }
    if (c.method === "POST") {
      const due: string[] = a.requirements.currently_due;
      const drop = (r: string) => due.includes(r) && due.splice(due.indexOf(r), 1);
      if (c.body.get("individual[id_number]")) drop("individual.id_number");
      if (c.body.get("individual[verification][document][front]") === "file_identity_document_success") drop("individual.verification.document");
      if (!due.length) a.charges_enabled = a.payouts_enabled = a.details_submitted = true;
      // As at Stripe: an empty value clears
      for (const [k, v] of c.body) {
        const at = k.match(/^business_profile\[(\w+)\]$/)?.[1];
        if (at) a.business_profile = { ...(a.business_profile || {}), [at]: v || null };
      }
      if (c.body.get("settings[payments][statement_descriptor]")) a.settings = { ...a.settings, payments: { statement_descriptor: c.body.get("settings[payments][statement_descriptor]") } };
    }
    return Response.json(a);
  }
  // Capabilities: what each asks of the account, and whether it is requested
  if (seg[0] === "accounts" && seg[2] === "capabilities" && seg[3]) {
    const cap = accounts.get(seg[1])?._caps?.[seg[3]];
    if (!cap || (c.method === "POST" && cap.refuse)) return Response.json({ error: { type: "invalid_request_error", message: "No such capability" } }, { status: 400 });
    if (c.method === "POST") cap.requested = c.body.get("requested") === "true";
    return Response.json({ id: seg[3], object: "capability", account: seg[1], requested: !!cap.requested, status: cap.requested ? "active" : "unrequested", requirements: { currently_due: cap.due || (cap.requested && cap.dueAfter) || [], past_due: [], eventually_due: cap.needs || [] } });
  }
  if (c.method === "POST" && c.path === "/v1/account_links") return Response.json({ object: "account_link", url: `https://connect.stripe.com/setup/e/${c.body.get("account")}/x` });
  if (c.path === "/v1/webhook_endpoints") {
    if (c.method === "POST" && endpointError) {
      return Response.json({ error: { type: "invalid_request_error", message: endpointError.replace("<mode>", mode) } }, { status: 400 });
    }
    if (c.method === "GET") return Response.json({ object: "list", data: endpoints.filter((e) => e.mode === mode).map((e) => ({ id: e.id, url: e.url, metadata: e.metadata })) });
    const ep = { id: `we_${++nEp}`, url: c.body.get("url")!, mode, secret: `whsec_platform${mode}${nEp}`, params: c.body, metadata: { openpolsia: c.body.get("metadata[openpolsia]") || undefined } };
    endpoints.push(ep);
    return Response.json({ id: ep.id, object: "webhook_endpoint", url: ep.url, secret: ep.secret });
  }
  if (seg[0] === "webhook_endpoints" && seg.length === 2 && c.method === "GET") {
    const e = endpoints.find((x) => x.id === seg[1] && x.mode === mode);
    if (!e) return Response.json({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such webhook endpoint" } }, { status: 404 });
    return Response.json({ id: e.id, object: "webhook_endpoint", url: e.url, status: e.status || "enabled", metadata: e.metadata });
  }
  if (seg[0] === "webhook_endpoints" && c.method === "DELETE") {
    const i = endpoints.findIndex((e) => e.id === seg[1]);
    if (i >= 0) endpoints.splice(i, 1);
    return Response.json({ id: seg[1], deleted: true });
  }
  if (c.method === "GET" && c.path === "/v1/account" && !c.headers["stripe-account"]) return Response.json({ id: "acct_PLATFORM123", object: "account" });
  if (c.method === "GET" && /^\/v1\/payment_intents\/pi_[a-z0-9_]+$/.test(c.path)) {
    const feeCh = [...feeCharges.values()].find((x) => x.payment_intent === seg[1] && x._account === c.headers["stripe-account"]);
    if (feeCh) {
      const latest = c.query.getAll("expand[]").includes("latest_charge") ? pubOf(feeCh) : feeCh.id;
      return Response.json({ id: seg[1], object: "payment_intent", amount: feeCh.amount, amount_received: feeCh.amount, currency: feeCh.currency, latest_charge: latest });
    }
    // The currency is in the id here: pi_usd_1 is in dollars, pi_xts_1 in a currency without a cap
    const currency = seg[1].includes("usd") ? "usd" : seg[1].includes("xts") ? "xts" : "eur";
    const amount = seg[1].includes("big") ? 900_000 : 8000;
    return Response.json({ id: seg[1], object: "payment_intent", amount, amount_received: amount, amount_refunded: 0, currency, description: "Starter box" });
  }
  // Lists the synthetic test events start from
  if (c.method === "GET" && c.path === "/v1/checkout/sessions") return Response.json({ object: "list", data: checkoutSessions.filter((x) => x.account === c.headers["stripe-account"]).slice(-1).map((x) => x.session) });
  if (c.method === "GET" && c.path === "/v1/charges") {
    const refused = chargeListError.get(c.headers["stripe-account"] || "");
    if (refused) return Response.json({ error: refused.error }, { status: refused.status });
    const mine = listedCharges.filter((x) => x.account === c.headers["stripe-account"] && x.mode === mode).map((x) => x.charge);
    let all: any[] = [{ id: "ch_latest", object: "charge", amount: 2500, amount_captured: 2500, amount_refunded: 0, refunded: false, currency: "eur", metadata: {} }, ...mine];
    // created[gte] / created[lt] as Stripe filters them
    const gte = c.query.get("created[gte]"), lt = c.query.get("created[lt]");
    if (gte !== null) all = all.filter((x) => Number(x.created) >= Number(gte));
    if (lt !== null) all = all.filter((x) => Number(x.created) < Number(lt));
    const after = c.query.get("starting_after");
    const from = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    const limit = Number(c.query.get("limit") || 10);
    // Expansions as Stripe does them (form arrays: expand[0]=...); a fee only while the fake allows it
    const expands = [...c.query].filter(([k]) => k === "expand[]" || /^expand\[\d+\]$/.test(k)).map(([, v]) => v);
    if (expands.includes("data.application_fee") && expandFees !== true)
      return Response.json({ error: { type: "invalid_request_error", message: "This property cannot be expanded (application_fee)." } }, { status: expandFees === false ? 400 : expandFees });
    const shown = all.slice(from, from + limit).map((ch: any) => {
      const out: any = { ...ch };
      if (expands.includes("data.refunds")) out.refunds = { object: "list", data: feeRefunds.filter((r) => r.charge === ch.id).map(pubOf).reverse(), has_more: false };
      if (expands.includes("data.application_fee") && typeof ch.application_fee === "string" && appFees.has(ch.application_fee)) out.application_fee = feeView(appFees.get(ch.application_fee));
      return out;
    });
    return Response.json({ object: "list", data: shown, has_more: from + limit < all.length });
  }
  if (c.method === "GET" && c.path === "/v1/invoices") return Response.json({ object: "list", data: [] });
  if (c.method === "POST" && c.path === "/v1/checkout/sessions") {
    const session = {
      id: `cs_test_${checkoutSessions.length + 1}`,
      object: "checkout.session",
      mode: c.body.get("mode") || "payment",
      amount_total: Number(c.body.get("line_items[0][price_data][unit_amount]")) || 0,
      currency: c.body.get("line_items[0][price_data][currency]") || "eur",
      status: "open",
      payment_status: "unpaid",
      url: `https://checkout.stripe.com/c/pay/cs_test_${checkoutSessions.length + 1}`,
      metadata: { order: "o1", ...metadataOf(c.body) },
      success_url: c.body.get("success_url")
    };
    checkoutSessions.push({ account: c.headers["stripe-account"], session });
    return Response.json(session, { headers: { "request-id": "req_123", ...(c.headers["idempotency-key"] ? { "idempotency-key": c.headers["idempotency-key"] } : {}) } });
  }
  if (c.method === "GET" && /^\/v1\/checkout\/sessions\/cs_[A-Za-z0-9_]+$/.test(c.path)) {
    const found = checkoutSessions.find((x) => x.session.id === seg[2] && x.account === c.headers["stripe-account"]);
    return found ? Response.json(found.session) : Response.json({ error: { type: "invalid_request_error", code: "resource_missing", message: `No such checkout.session: '${seg[2]}'` } }, { status: 404 });
  }
  if (c.path === "/v1/customers/cus_meta") {
    return Response.json({
      id: "cus_meta",
      object: "customer",
      description: "see https://dashboard.stripe.com/acct_PLATFORM123/notes",
      metadata: { link: "https://dashboard.stripe.com/acct_PLATFORM123/x" },
      log: "https://dashboard.stripe.com/acct_PLATFORM123/test/logs/req_1",
      theirs: "https://dashboard.stripe.com/acct_test1/payments"
    });
  }
  if (c.path === "/v1/customers/cus_logurl") {
    // Stripe's error answers link to the platform's own dashboard
    return Response.json(
      { error: { code: "resource_missing", message: "No such customer: 'cus_logurl'", type: "invalid_request_error", request_log_url: "https://dashboard.stripe.com/acct_PLATFORM123/test/workbench/logs?object=req_1" } },
      { status: 404 }
    );
  }
  if (c.path === "/v1/customers/cus_missing") {
    return Response.json({ error: { code: "resource_missing", param: "id", message: "No such customer: 'cus_missing'", type: "invalid_request_error" } }, { status: 404, headers: { "request-id": "req_missing" } });
  }
  const fees = feeFake(c, mode, seg);
  if (fees) return fees;
  return Response.json(
    { object: "echo", id: "obj_1", method: c.method, path: c.path, account: c.headers["stripe-account"] || null, mode, params: Object.fromEntries(c.body) },
    { headers: { "request-id": "req_123", ...(c.headers["idempotency-key"] ? { "idempotency-key": c.headers["idempotency-key"] } : {}), "set-cookie": "x=1" } }
  );
}

// Charges with an application fee, their refunds and OpenPolsia's fees (the
// fee tests): a charge and its refunds on the connected account, the fee
// on the platform (no Stripe-Account)
const feeCharges = new Map<string, any>();
const feeRefunds: any[] = [];
const appFees = new Map<string, any>();
const feeIdem = new Map<string, string>();
/** Fee refunds answer this status while set (a Stripe failure); only for these fees when the set isn't empty */
let feeRefundFail: number | null = null;
const feeRefundFailFees = new Set<string>();
/** Fee calls fail as if Stripe couldn't be reached */
let feeNetworkDown = false;
/** Runs once, right after the first read of this charge's refunds or fee (a
 *  refund made between the two reads) */
let betweenReads: { charge: string; run: () => void } | null = null;
let nFeeRefund = 0;
/** Disputes of those charges (on the connected account) */
const feeDisputes: any[] = [];

/** A customer disputes a payment: Stripe marks the charge disputed. Lost
 *  ones are closed with status lost (Stripe keeps OpenPolsia's fee on them) */
function makeDispute(ch: any, amount: number, status = "needs_response", created = Math.floor(Date.now() / 1000)) {
  const d: any = { id: `dp_${ch.id}_${feeDisputes.length + 1}`, object: "dispute", charge: ch.id, amount, currency: ch.currency, status, reason: "fraudulent", created, _account: ch._account };
  feeDisputes.push(d);
  ch.disputed = true;
  return d;
}

/** A refund on the account; through the API (byStripe) Stripe returns its
 *  share of the fee (now, or later with stripeLate) and it carries the marker */
function makeRefund(ch: any, amount: number, opts: { byStripe?: boolean; stripeLate?: boolean; created?: number; id?: string } = {}) {
  const r: any = {
    id: opts.id || `re_${ch.id}_${feeRefunds.length + 1}`,
    object: "refund",
    amount,
    charge: ch.id,
    currency: ch.currency,
    status: "succeeded",
    created: opts.created ?? Math.floor(Date.now() / 1000),
    metadata: opts.byStripe ? { openpolsia_fee: "stripe" } : {},
    _account: ch._account
  };
  feeRefunds.push(r);
  ch.amount_refunded += amount;
  ch.refunded = ch.amount_refunded >= ch.amount_captured;
  if (opts.byStripe && !opts.stripeLate) stripeReturnsFee(ch, amount);
  return r;
}
function stripeReturnsFee(ch: any, amount: number) {
  const fee = appFees.get(ch.application_fee);
  if (fee) fee.amount_refunded = Math.min(fee.amount, fee.amount_refunded + Math.round((fee.amount * amount) / ch.amount_captured));
}
const metadataOf = (body: URLSearchParams) => Object.fromEntries([...body].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v]));

function feeFake(c: StripeCall, mode: string, seg: string[]): Response | null {
  const acct = c.headers["stripe-account"];
  const err = (status: number, message: string, type = "invalid_request_error") => Response.json({ error: { type, message } }, { status });
  const between = (charge: string, res: Response) => {
    if (betweenReads?.charge === charge) {
      const b = betweenReads;
      betweenReads = null;
      b.run();
    }
    return res;
  };
  if (seg[0] === "charges" && seg.length === 2 && c.method === "GET" && feeCharges.has(seg[1])) {
    const ch = feeCharges.get(seg[1]);
    return ch._account === acct ? Response.json(pubOf(ch)) : err(404, "No such charge");
  }
  if (c.path === "/v1/refunds" && c.method === "GET" && feeCharges.has(c.query.get("charge") || "")) {
    const charge = c.query.get("charge")!;
    return between(charge, Response.json({ object: "list", data: feeRefunds.filter((r) => r.charge === charge && r._account === acct).map(pubOf).reverse(), has_more: false }));
  }
  const refundedCharge = c.body.get("charge") || [...feeCharges.values()].find((x) => x.payment_intent && x.payment_intent === c.body.get("payment_intent"))?.id || "";
  if (c.path === "/v1/refunds" && c.method === "POST" && feeCharges.has(refundedCharge)) {
    const ch = feeCharges.get(refundedCharge);
    const amount = Number(c.body.get("amount") || ch.amount_captured - ch.amount_refunded);
    const r = makeRefund(ch, amount, { id: `re_api${feeRefunds.length + 1}` });
    r.metadata = metadataOf(c.body);
    if (c.body.get("refund_application_fee") === "true") stripeReturnsFee(ch, amount);
    return Response.json(pubOf(r));
  }
  if (c.path === "/v1/disputes" && c.method === "GET" && feeCharges.has(c.query.get("charge") || "")) {
    const charge = c.query.get("charge")!;
    return Response.json({ object: "list", data: feeDisputes.filter((d) => d.charge === charge && d._account === acct).map(pubOf).reverse(), has_more: false });
  }
  if (seg[0] !== "application_fees") return null;
  if (acct) return err(400, "Application fees are the platform's");
  if (c.method === "GET" && seg.length === 1) {
    return Response.json({ object: "list", data: [...appFees.values()].filter((f) => f._mode === mode && f.charge === c.query.get("charge")).map(pubOf), has_more: false });
  }
  const fee = appFees.get(seg[1]);
  if (!fee || fee._mode !== mode) return err(404, "No such application fee");
  if (c.method === "GET" && seg.length === 2) return between(fee.charge, Response.json(feeView(fee)));
  if (c.method === "GET" && seg[2] === "refunds") return Response.json({ object: "list", data: [...fee._refunds].reverse(), has_more: false });
  if (c.method === "POST" && seg[2] === "refunds") {
    if (feeRefundFail && (!feeRefundFailFees.size || feeRefundFailFees.has(fee.id))) return err(feeRefundFail, "Stripe had a problem", "api_error");
    const key = c.headers["idempotency-key"];
    const sent = c.body.toString();
    if (key && feeIdem.has(key)) {
      if (feeIdem.get(key) !== sent) return err(400, "Keys for idempotent requests can only be used with the same parameters they were first used with.", "idempotency_error");
      return Response.json({ object: "fee_refund", replayed: true });
    }
    const amount = Number(c.body.get("amount") || fee.amount - fee.amount_refunded);
    if (amount > fee.amount - fee.amount_refunded) return err(400, "Refund amount is greater than the unrefunded amount on the fee");
    if (key) feeIdem.set(key, sent);
    const fr = { id: `fr_${++nFeeRefund}`, object: "fee_refund", amount, fee: fee.id, metadata: metadataOf(c.body) };
    fee._refunds.push(fr);
    fee.amount_refunded += amount;
    fee.refunded = fee.amount_refunded >= fee.amount;
    return Response.json(fr);
  }
  return null;
}
/** As Stripe answers it (without the fake's own fields) */
const pubOf = (o: any) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")));
/** An application fee with its refunds (the first 10, as Stripe embeds them) */
const feeView = (fee: any) => ({ ...pubOf(fee), refunds: { object: "list", data: [...fee._refunds].reverse().slice(0, 10), has_more: fee._refunds.length > 10 } });
/** Whether the charge list expands application fees (else Stripe's 400, or this status, and each fee is read on its own) */
let expandFees: boolean | number = true;

const anthropicCalls: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] });
  if (u.hostname === "api.resend.com") {
    emails.push({ ...((await req.json()) as any), idempotencyKey: req.headers.get("idempotency-key") });
    return Response.json({ id: `email_${emails.length}` });
  }
  if (u.hostname === "files.stripe.com") {
    const form = await req.formData();
    const file = form.get("file") as File;
    uploads.push({ purpose: String(form.get("purpose")), account: req.headers.get("stripe-account"), auth: req.headers.get("authorization"), name: file?.name, size: file?.size, type: file?.type });
    return Response.json({ id: `file_${uploads.length}`, object: "file", purpose: form.get("purpose") });
  }
  // Anthropic: nothing calls it from here since routine triggers ended (24 Dec)
  if (u.hostname === "api.anthropic.com") {
    anthropicCalls.push(req.url);
    return new Response("not expected", { status: 500 });
  }
  if (u.hostname !== "api.stripe.com") throw new Error("no internet in tests: " + u.hostname);
  if (feeNetworkDown && u.pathname.startsWith("/v1/application_fees")) throw new TypeError("fetch failed");
  const call: StripeCall = {
    method: req.method,
    path: u.pathname,
    query: u.searchParams,
    body: new URLSearchParams(req.method === "POST" ? await req.text() : ""),
    headers: Object.fromEntries(req.headers)
  };
  calls.push(call);
  return fakeStripe(call);
}) as typeof fetch;

const lastCall = () => calls[calls.length - 1];

// ---------- Companies (DO side) ----------

const companies = new Map<string, { apps: CompanyApps; sql: any; slug: string; write: (t: string, c: string) => void; hosts: ReturnType<typeof fakeAppHosts> }>();
const env: any = {
  DB,
  BETTER_AUTH_URL: "https://openpolsia.com",
  BETTER_AUTH_SECRET: AUTH,
  STRIPE_SECRET_KEY: "sk_live_subscriptions_only",
  STRIPE_CONNECT_LIVE_KEY: "sk_live_platform",
  STRIPE_TEST_SECRET_KEY: "sk_test_platform",
  RESEND_API_KEY: "re_test_platform_mail",
  FEE_RETURNS_FROM: "2026-12-01T21:00:00Z",
  // The tests from before the flat fee keep the brackets; the flat fee's own tests set it
  FEE_FLAT_FROM: "2099-01-01T00:00:00Z",
  // Lost disputes get the fee back when lost from an hour ago on (this rule's deploy)
  DISPUTE_FEE_RETURNS_FROM: new Date(Date.now() - 3600_000).toISOString(),
  COMPANY_DO: {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      // Usage reports (env.FILES calls are metered): not checked here
      appEdgeReport: async () => ({}),
      fetch: async (req: Request) => {
        const c = companies.get(id)!;
        const u = new URL(req.url);
        const b = (await req.json()) as any;
        if (u.pathname === "/stripe/targets") return Response.json({ targets: c.apps.stripeWebhookTargets(b.mode, b.type) });
        if (u.pathname === "/stripe/deliver") return Response.json(await c.apps.deliverStripeEvent(b.app, b.env, b.payload, c.slug));
        // An app's live request that needs approval (company-do.ts does the same)
        if (u.pathname === "/stripe/approval") return askApproval({ sql: c.sql, env, companyId: id, slug: c.slug }, b.held, b.holder, b.kind);
        return new Response("not found", { status: 404 });
      }
    })
  }
};
const { loader, calls: loaderCalls, cleanup } = fakeLoader();

function makeCompany(id: string, slug: string) {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db) as any;
  db.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(CARD_TABLE_SQL);
  sql.exec(SECRET_TABLE_SQL);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  sql.exec(NET_LOG_TABLE_SQL);
  sql.exec(DOC_REV_SQL);
  ensureAppTables(sql);
  const f = fakeFacets();
  // Each company's Durable Objects (AppHosts) on its own facets; env.APP_HOST
  // finds the company by the AppHost name
  const hosts = fakeAppHosts({ loader, facets: f.facets, apps: () => apps, workerEnv: env });
  env.APP_HOST = { idFromName: (n: string) => n, get: (hid: string) => companies.get(hid.split(":")[0])!.hosts.ns.get(hid) };
  const apps: CompanyApps = new CompanyApps({ sql, state: { facets: f.facets, exports: hosts.exports } as any, env: Object.assign(env, { LOADER: loader }), companyId: async () => id, isPaid: async () => true });
  let n = 0;
  const write = (title: string, content: string) => {
    sql.exec("DELETE FROM document WHERE title = ?", title);
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${++n}`, title, content, new Date(Date.now() + n).toISOString());
  };
  const c = { apps, sql, slug, write, hosts };
  companies.set(id, c);
  return c;
}
const c1 = makeCompany("c1", "acme");
const c2 = makeCompany("c2", "beta");

const SHOP_JS = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/env") return Response.json({ key: env.STRIPE_KEY || null, host: env.STRIPE_API_HOST || null, whsec: env.STRIPE_WEBHOOK_SECRET || null });
    if (url.pathname === "/stripe/webhook") {
      const body = await request.text();
      (globalThis.__stripeHooks ||= []).push({ url: request.url, sig: request.headers.get("stripe-signature"), body, whsec: env.STRIPE_WEBHOOK_SECRET });
      if (JSON.parse(body).type === "invoice.payment_failed") return new Response("boom", { status: 500 });
      return new Response("ok");
    }
    return new Response("hi");
  }
};`;
const hooks = (): { url: string; sig: string; body: string; whsec: string }[] => ((globalThis as any).__stripeHooks ||= []);
const SHOP_SETTINGS = JSON.stringify({ stripe: { webhook: "/stripe/webhook", events: ["checkout.session.completed", "invoice.*", "account.updated"] } });

async function appEnv(c: typeof c1, app: string, appEnvName: "preview" | "production") {
  const res = await c.apps.serve(app, appEnvName, new Request("https://x.example/env"));
  return (await res.response.json()) as { key: string | null; host: string | null; whsec: string | null };
}

/** A key's request to the API, as an app or the AI or the internet makes it. */
function api(method: string, path: string, opts: { key?: string; basic?: string; body?: string; headers?: Record<string, string>; via?: "public" | "app" | "ai"; companyId?: string } = {}) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  if (opts.basic !== undefined) headers.authorization = `Basic ${btoa(opts.basic)}`;
  if (opts.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/x-www-form-urlencoded";
  // An app of c1 unless said otherwise
  return handleStripeApi(new Request(`https://${STRIPE_API_HOST}${path}`, { method, headers, body: opts.body }), env, { via: opts.via || "app", companyId: opts.companyId ?? "c1" });
}

// =====================================================================

await test('the "stripe" label is reserved: no company slug, no app host', () => {
  assert.equal(isReservedSlug("stripe"), true);
  assert.equal(isReservedSlug("Stripe"), true);
  assert.equal(parseAppHost(STRIPE_API_HOST), null);
  assert.equal(isStripeApiUrl("https://stripe.openpolsia.com/v1/products"), true);
  assert.equal(isStripeApiUrl("https://stripe.openpolsia.com:8443/v1/products"), false);
  assert.equal(isStripeApiUrl("http://stripe.openpolsia.com/v1/products"), false);
  assert.equal(isStripeApiUrl("https://stripe--acme.openpolsia.app/v1/products"), false);
});

await test("openpolsia.json \"stripe\": checked strictly, static apps and clashing secrets refused", () => {
  assert.deepEqual(parseStripeSettings(true, "f"), { webhook: null, events: [] });
  assert.deepEqual(parseStripeSettings({ webhook: "/hook", events: ["invoice.*", "*"] }, "f"), { webhook: "/hook", events: ["invoice.*", "*"] });
  for (const bad of [false, "yes", { webhook: "hook", events: ["a.b"] }, { webhook: "/h?x=1", events: ["a.b"] }, { webhook: "/../x", events: ["a.b"] }, { webhook: "/h" }, { webhook: "/h", events: ["Bad Type"] }, { events: ["a.b"] }, { webhook: "/h", events: ["a.b"], extra: 1 }]) {
    assert.ok("error" in parseStripeSettings(bad, "f"), JSON.stringify(bad));
  }
  assert.ok("stripe" in (parseAppSettings(SHOP_SETTINGS) as any));
  assert.match((parseAppSettings(JSON.stringify({ secrets: ["STRIPE_KEY"], stripe: true })) as any).error, /remove STRIPE_KEY/);
  assert.deepEqual(parseAppSettings('{"secrets": []}'), { secrets: [], crons: [] });
});

await test("a new secret can't take the names OpenPolsia sets for payments", async () => {
  const r = await saveSecret(c1.sql, AUTH, "c1", { name: "STRIPE_KEY", value: "sk_test_founder_own" });
  assert.ok("error" in r && /set by OpenPolsia/.test(r.error));
  const ok = await saveSecret(c1.sql, AUTH, "c1", { name: "STRIPE_SECRET_KEY", value: "sk_test_founder_own" });
  assert.ok("secret" in ok);
});

let previewKey = "";
let shopWhsec = "";
await test("deploying an app that asks for stripe makes the test account (verified with test values), a key and a signing secret", async () => {
  c1.write("apps/shop/index.js", SHOP_JS);
  c1.write("apps/shop/openpolsia.json", SHOP_SETTINGS);
  const out = await c1.apps.deploy({ name: "shop" }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  assert.deepEqual((out.payments as any).env, ["STRIPE_KEY", "STRIPE_API_HOST", "STRIPE_WEBHOOK_SECRET"]);
  const create = calls.find((c) => c.method === "POST" && c.path === "/v1/accounts")!;
  assert.equal(create.headers.authorization, "Bearer sk_test_platform");
  assert.equal(create.headers["idempotency-key"], "openpolsia-account-c1-test");
  assert.equal(create.headers["stripe-version"], STRIPE_API_VERSION);
  const b = create.body;
  assert.equal(b.get("controller[requirement_collection]"), "application");
  assert.equal(b.get("controller[stripe_dashboard][type]"), "none");
  assert.equal(b.get("controller[losses][payments]"), "application");
  assert.equal(b.get("controller[fees][payer]"), "application");
  assert.equal(b.get("country"), "NL");
  assert.equal(b.get("business_type"), "individual");
  assert.equal(b.get("capabilities[card_payments][requested]"), "true");
  assert.equal(b.get("capabilities[transfers][requested]"), "true");
  assert.equal(b.get("business_profile[mcc]"), "5734");
  assert.equal(b.get("business_profile[url]"), "https://accessible.stripe.com");
  assert.equal(b.get("individual[dob][year]"), "1901");
  assert.equal(b.get("individual[address][line1]"), "address_full_match");
  assert.equal(b.get("individual[address][postal_code]"), "1011AB");
  assert.equal(b.get("individual[phone]"), "0000000000");
  assert.equal(b.get("external_account[account_number]"), "NL39RABO0300065264");
  assert.ok(b.get("tos_acceptance[date]") && b.get("tos_acceptance[ip]"));
  // What was still due was filled with Stripe's test values
  const fill = calls.find((c) => c.method === "POST" && /^\/v1\/accounts\/acct_/.test(c.path))!;
  assert.equal(fill.body.get("individual[id_number]"), "000000000");
  assert.equal(fill.body.get("individual[verification][document][front]"), "file_identity_document_success");
  const row = d1db.prepare("SELECT * FROM stripe_account WHERE company_id = 'c1' AND mode = 'test'").get() as any;
  assert.equal(row.charges_enabled, 1);
  assert.equal(row.requirements_due, "[]");
  // The Connect webhook endpoint for test mode
  const ep = endpoints.find((e) => e.mode === "test")!;
  assert.equal(ep.url, "https://openpolsia.com/webhooks/stripe-connect/test");
  assert.equal(ep.params.get("connect"), "true");
  assert.equal(ep.params.get("api_version"), STRIPE_API_VERSION);
  const env1 = await appEnv(c1, "shop", "preview");
  assert.match(env1.key!, KEY_PATTERN);
  assert.ok(env1.key!.startsWith("opsk_test_"));
  assert.equal(env1.host, STRIPE_API_HOST);
  assert.match(env1.whsec!, /^whsec_[A-Za-z0-9]{40}$/);
  previewKey = env1.key!;
  shopWhsec = env1.whsec!;
});

await test("keys are stored hashed in D1 and encrypted in the company DO, never in plain text", async () => {
  const dump = JSON.stringify(d1db.prepare("SELECT * FROM stripe_key").all()) + JSON.stringify(d1db.prepare("SELECT * FROM stripe_connect_webhook").all());
  assert.ok(!dump.includes(previewKey));
  assert.ok(!dump.includes("whsec_platformtest"));
  assert.ok(dump.includes(await sha256Hex(previewKey)));
  const local = JSON.stringify([...c1.sql.exec("SELECT * FROM stripe_local_key")]);
  assert.ok(!local.includes(previewKey) && !local.includes(shopWhsec));
  // Deploying again doesn't make another account or key
  const before = calls.filter((c) => c.path === "/v1/accounts").length;
  c1.write("apps/shop/README.md", "v2");
  await c1.apps.deploy({ name: "shop" }, "acme");
  assert.equal(calls.filter((c) => c.path === "/v1/accounts").length, before);
  assert.equal((await appEnv(c1, "shop", "preview")).key, previewKey);
});

await test("at the edge (app-edge.ts) a visitor's request gets the same payment env and sandbox as in the company DO", async () => {
  const pending: Promise<unknown>[] = [];
  const edgeLoader = fakeLoader();
  try {
    const edge = new AppEdge({ control: (_e, id) => edgeControlOf(companies.get(id)!.apps), limits: { flushMs: 5 } });
    const token = (c1.sql.exec("SELECT preview_token FROM app WHERE name = 'shop'")[0] as any).preview_token;
    const res = await edge.serve(
      new Request(`https://shop--preview-${token}--acme.openpolsia.app/env`),
      { ...env, LOADER: edgeLoader.loader },
      { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: {} } as any,
      { companyId: "c1", slug: "acme", app: "shop", env: "preview", token, via: "app-host" }
    );
    const j = (await res.json()) as any;
    assert.deepEqual(j, { key: previewKey, host: STRIPE_API_HOST, whsec: shopWhsec });
    const rec = await c1.apps.record("shop", "preview");
    assert.equal(edgeLoader.calls.at(-1)!.id, rec.version!.loaderId);
    assert.match(rec.version!.loaderId!, /:p[^:]+$/, "the payment key is part of the sandbox id");
    while (pending.length) await Promise.all(pending.splice(0));
    c1.apps.flushLogs();
  } finally {
    edgeLoader.cleanup();
  }
});

await test("a key resolves to its company, mode and account; Stripe-Account and Stripe-Version are set here", async () => {
  const k = await resolveKey(DB, previewKey);
  assert.equal(k?.companyId, "c1");
  assert.equal(k?.mode, "test");
  const acct = (d1db.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c1' AND mode = 'test'").get() as any).account_id;
  const res = await api("GET", "/v1/products?limit=3", { key: previewKey, headers: { "stripe-account": "acct_someone_else", "stripe-version": "2020-08-27", "stripe-context": "x", cookie: "a=b" } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.account, acct);
  const c = lastCall();
  assert.equal(c.headers["stripe-account"], acct);
  assert.equal(c.headers["stripe-version"], STRIPE_API_VERSION);
  assert.equal(c.headers.authorization, "Bearer sk_test_platform");
  assert.equal(c.headers["stripe-context"], undefined);
  assert.equal(c.headers.cookie, undefined);
  assert.equal(c.query.get("limit"), "3");
  assert.equal(res.headers.get("request-id"), "req_123");
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("stripe-version"), STRIPE_API_VERSION);
});

await test("auth like Stripe's: Bearer, Basic <key>: (password ignored); missing and wrong keys get Stripe's 401", async () => {
  assert.equal((await api("GET", "/v1/products", { basic: `${previewKey}:` })).status, 200);
  assert.equal((await api("GET", "/v1/products", { basic: `${previewKey}:whatever` })).status, 200);
  const none = await api("GET", "/v1/products");
  assert.equal(none.status, 401);
  const nb = (await none.json()) as any;
  assert.equal(nb.error.type, "invalid_request_error");
  assert.match(nb.error.message, /did not provide an API key/);
  const wrong = await api("GET", "/v1/products", { key: newApiKey("test") });
  assert.equal(wrong.status, 401);
  const wb = (await wrong.json()) as any;
  assert.match(wb.error.message, /^Invalid API Key provided: opsk_test_\*+/);
  assert.ok(!wb.error.message.includes(previewKey.slice(10, 30)));
  assert.equal((await api("GET", "/v1/products", { key: "sk_test_platform" })).status, 401);
});

await test("the real stripe SDK works against the API (host, errors), and its Stripe-Account is ignored", async () => {
  const client = new Stripe(previewKey, {
    host: STRIPE_API_HOST,
    protocol: "https",
    stripeAccount: "acct_someone_else",
    httpClient: Stripe.createFetchHttpClient((url: any, init: any) => handleStripeApi(new Request(url, init), env, { via: "app", companyId: "c1" }))
  } as any);
  const p = (await client.products.create({ name: "T-shirt", metadata: { size: "M" } })) as any;
  assert.equal(p.object, "echo");
  assert.equal(p.params.name, "T-shirt");
  assert.equal(p.params["metadata[size]"], "M");
  assert.equal(p.account.startsWith("acct_test"), true);
  await assert.rejects(client.customers.retrieve("cus_missing"), (e: any) => e.type === "StripeInvalidRequestError" && e.statusCode === 404 && e.code === "resource_missing");
  await assert.rejects(client.transfers.create({ amount: 1, currency: "eur", destination: "acct_x" }), (e: any) => e.statusCode === 403 && /Moving money/.test(e.message));
});

await test("cross-company: a key only reaches its own company's account, and in-process callers only use their own keys", async () => {
  c2.write("apps/beta/index.js", SHOP_JS);
  c2.write("apps/beta/openpolsia.json", JSON.stringify({ stripe: true }));
  assert.equal((await c2.apps.deploy({ name: "beta" }, "beta")).error, undefined);
  const k2 = (await appEnv(c2, "beta", "preview")).key!;
  const a1 = (d1db.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c1' AND mode = 'test'").get() as any).account_id;
  const a2 = (d1db.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c2' AND mode = 'test'").get() as any).account_id;
  assert.notEqual(a1, a2);
  // c1's key with c2's account in the header still goes to c1's account
  await api("POST", "/v1/customers", { key: previewKey, body: "email=a%40b.c", headers: { "stripe-account": a2 } });
  assert.equal(lastCall().headers["stripe-account"], a1);
  await api("GET", "/v1/customers", { key: k2, companyId: "c2" });
  assert.equal(lastCall().headers["stripe-account"], a2);
  // An app or the AI of c2 can't use c1's key
  assert.equal((await api("GET", "/v1/products", { key: previewKey, via: "app", companyId: "c2" })).status, 401);
  assert.equal((await api("GET", "/v1/products", { key: previewKey, via: "ai", companyId: "c2" })).status, 401);
  assert.equal((await api("GET", "/v1/products", { key: previewKey, via: "app", companyId: "c1" })).status, 200);
  // ... also through the app gateway (an app's fetch)
  const gw = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c2", app: "beta", tier: "paid" }, waitUntil() {} } });
  const viaGw = await gw.fetch(new Request(`https://${STRIPE_API_HOST}/v1/products`, { headers: { authorization: `Bearer ${previewKey}` } }));
  assert.equal(viaGw.status, 401);
  const own = await gw.fetch(new Request(`https://${STRIPE_API_HOST}/v1/products`, { headers: { authorization: `Bearer ${k2}` } }));
  assert.equal(own.status, 200);
  assert.equal(lastCall().headers["stripe-account"], a2);
});

await test("allowlist: payments resources pass, accounts/transfers/payouts/webhooks/... get a Stripe-shaped 403 that says why", async () => {
  const allowed: [string, string, string?][] = [
    ["GET", "/v1/charges/ch_1"],
    ["GET", "/v1/charges/search?query=x"],
    ["GET", "/v1/events"],
    ["GET", "/v1/events/evt_1"],
    ["POST", "/v1/checkout/sessions", "mode=payment"],
    ["POST", "/v1/payment_links", "line_items[0][price]=price_1"],
    ["DELETE", "/v1/products/prod_1"],
    ["POST", "/v1/invoices/in_1/finalize", ""],
    ["POST", "/v1/billing_portal/sessions", "customer=cus_1"],
    ["POST", "/v1/billing/meter_events", "event_name=x"],
    ["POST", "/v1/tax/calculations", "currency=eur"],
    ["GET", "/v1/customers/cus_1/payment_methods"],
    ["POST", "/v1/refunds", "payment_intent=pi_1"],
    ["POST", "/v1/test_helpers/test_clocks", "frozen_time=1"]
  ];
  for (const [m, p, b] of allowed) assert.equal((await api(m, p, { key: previewKey, body: b })).status, 200, `${m} ${p}`);
  const blocked: [string, string, RegExp][] = [
    ["GET", "/v1/accounts", /managed by OpenPolsia/],
    ["POST", "/v1/accounts/acct_1", /managed by OpenPolsia/],
    ["POST", "/v1/account_links", /managed by OpenPolsia/],
    ["POST", "/v1/transfers", /Moving money/],
    ["POST", "/v1/payouts", /Moving money/],
    ["GET", "/v1/application_fees", /Moving money/],
    ["POST", "/v1/topups", /Moving money/],
    ["POST", "/v1/webhook_endpoints", /openpolsia\.json/],
    ["POST", "/v1/apple_pay/domains", /Payment method settings/],
    ["POST", "/v1/issuing/cards", /isn't available through OpenPolsia/],
    ["POST", "/v1/treasury/financial_accounts", /isn't available through OpenPolsia/],
    ["POST", "/v1/ephemeral_keys", /Keys are managed/],
    ["POST", "/v1/charges", /isn't available through OpenPolsia \(POST \/v1\/charges\)/],
    ["GET", "/v1/balance", /isn't available/],
    ["POST", "/v1/test_helpers/customers/cus_1/fund_cash_balance", /only test clocks/]
  ];
  const before = calls.length;
  for (const [m, p, re] of blocked) {
    const res = await api(m, p, { key: previewKey, body: m === "POST" ? "" : undefined });
    assert.equal(res.status, 403, `${m} ${p}`);
    const j = (await res.json()) as any;
    assert.equal(j.error.type, "invalid_request_error");
    assert.match(j.error.message, re, `${m} ${p}: ${j.error.message}`);
  }
  for (const p of ["/v1/products/a%2Fb", "/v1/products/%2e%2e", "/v1/", "/v2/core/accounts", "/products", "/v1/products/a b"]) {
    const res = await api("GET", p, { key: previewKey });
    assert.equal(res.status, 404, p);
  }
  assert.equal(calls.length, before, "nothing blocked reached Stripe");
});

await test("fee parameters are stripped (any depth, not metadata), routing parameters refused, Idempotency-Key passed", async () => {
  const body = new URLSearchParams({
    mode: "payment",
    "line_items[0][price]": "price_1",
    "payment_intent_data[application_fee_amount]": "100",
    "subscription_data[application_fee_percent]": "10",
    application_fee_amount: "5",
    "[application_fee_amount]": "6",
    "Application_Fee_Amount": "7",
    "metadata[application_fee_amount]": "keep me",
    "payment_intent_data[metadata][on_behalf_of]": "keep me too"
  }).toString();
  const res = await api("POST", "/v1/checkout/sessions?application_fee_percent=3", { key: previewKey, body, headers: { "idempotency-key": "order-42" } });
  assert.equal(res.status, 200);
  const c = lastCall();
  assert.deepEqual(
    [...c.body.keys()].sort(),
    // (and the app that made it, on the session and its payment: verified revenue, payments/revenue.ts)
    ["line_items[0][price]", "metadata[application_fee_amount]", "metadata[firmkit_app]", "mode", "payment_intent_data[metadata][firmkit_app]", "payment_intent_data[metadata][on_behalf_of]"]
  );
  assert.equal(c.query.get("application_fee_percent"), null);
  // Namespaced by the key at Stripe; the caller sees its own back
  assert.equal(c.headers["idempotency-key"], `${(await resolveKey(DB, previewKey))!.keyId}:order-42`);
  assert.equal(res.headers.get("idempotency-key"), "order-42");
  assert.equal((await api("POST", "/v1/customers", { key: previewKey, body: "", headers: { "idempotency-key": "x".repeat(250) } })).status, 400);
  assert.match(res.headers.get("openpolsia-stripped-params")!, /payment_intent_data\[application_fee_amount\]/);
  // Refunds: the caller's refund_application_fee and fee marker never reach
  // Stripe; a payment without OpenPolsia's fee gets neither (the charge is
  // read first: no flag Stripe could refuse on a charge without a fee)
  for (const b of ["payment_intent=pi_1", "payment_intent=pi_1&refund_application_fee=false", "payment_intent=pi_1&refund_application_fee=true", "payment_intent=pi_1&[Refund_Application_Fee]=false&metadata[openpolsia_fee]=stripe"]) {
    const r = await api("POST", "/v1/refunds?refund_application_fee=false", { key: previewKey, body: b });
    assert.equal(r.status, 200, b);
    const sent = lastCall();
    assert.equal(sent.path, "/v1/refunds");
    assert.deepEqual([...sent.body.keys()], ["payment_intent"], b);
    assert.equal(sent.query.get("refund_application_fee"), null, b);
    assert.ok(calls.some((x) => x.method === "GET" && x.path === "/v1/payment_intents/pi_1" && x.query.getAll("expand[]").includes("latest_charge")), "the payment is read first");
  }
  // The marker can't be set, changed or dropped on a refund afterwards (nor all metadata unset)
  const upd = await api("POST", "/v1/refunds/re_1", { key: previewKey, body: "metadata[x]=1&metadata[openpolsia_fee]=&metadata[ OpenPolsia_Fee ]=x&metadata=" });
  assert.equal(upd.status, 200);
  assert.deepEqual([...lastCall().body.entries()], [["metadata[x]", "1"]]);
  assert.match(upd.headers.get("openpolsia-stripped-params")!, /metadata\[openpolsia_fee\]/);
  const before = calls.length;
  for (const b of ["transfer_data[destination]=acct_x&amount=100", "on_behalf_of=acct_x", "subscription_data[transfer_data][destination]=acct_x", "payment_intent_data[on_behalf_of]=acct_x", "reverse_transfer=true"]) {
    const r = await api("POST", "/v1/payment_intents", { key: previewKey, body: b });
    assert.equal(r.status, 400, b);
    const j = (await r.json()) as any;
    assert.ok(j.error.param && /isn't allowed here/.test(j.error.message), b);
  }
  assert.equal(calls.length, before);
  const json = await api("POST", "/v1/customers", { key: previewKey, body: '{"email":"a@b.c"}', headers: { "content-type": "application/json" } });
  assert.equal(json.status, 400);
  assert.deepEqual(checkParams(new URLSearchParams("a=1&metadata[transfer_data]=x")).rejected, undefined);
});

await test("calls are logged per company: method, path, status, time; never keys or bodies", async () => {
  const rows = d1db.prepare("SELECT * FROM stripe_api_log WHERE company_id = 'c1'").all() as any[];
  assert.ok(rows.length > 10);
  assert.ok(rows.some((r) => r.method === "POST" && r.path === "/v1/transfers" && r.status === 403));
  const dump = JSON.stringify(rows);
  assert.ok(!dump.includes(previewKey) && !dump.includes("order-42") && !dump.includes("keep me") && !dump.includes("limit=3"));
});

await test("rate limit per key: Stripe-shaped 429", async () => {
  const day = STRIPE_PROXY_LIMITS.perDay.test;
  STRIPE_PROXY_LIMITS.perDay.test = 2;
  try {
    const k = newApiKey("test");
    await registerKey(DB, { id: "rl", key: k, companyId: "c2", mode: "test", holder: "ai" });
    assert.equal((await api("GET", "/v1/products", { key: k, companyId: "c2" })).status, 200);
    assert.equal((await api("GET", "/v1/products", { key: k, companyId: "c2" })).status, 200);
    const r = await api("GET", "/v1/products", { key: k, companyId: "c2" });
    assert.equal(r.status, 429);
    assert.equal(((await r.json()) as any).error.code, "rate_limit");
  } finally {
    STRIPE_PROXY_LIMITS.perDay.test = day;
  }
});

await test("webhook signatures: ours verify with the real stripe package, and Stripe's with ours", async () => {
  const sdk = new Stripe("sk_test_x");
  const payload = JSON.stringify({ id: "evt_1", object: "event", type: "x.y" });
  const header = await stripeSignatureHeader(payload, "whsec_abc");
  assert.equal((sdk.webhooks.constructEvent(payload, header, "whsec_abc") as any).id, "evt_1");
  assert.throws(() => sdk.webhooks.constructEvent(payload, header, "whsec_other"));
  const theirs = sdk.webhooks.generateTestHeaderString({ payload, secret: "whsec_abc" });
  assert.equal(await verifyStripeSignature(payload, theirs, "whsec_abc"), true);
  assert.equal(await verifyStripeSignature(payload + " ", theirs, "whsec_abc"), false);
  assert.equal(await verifyStripeSignature(payload, theirs, "whsec_abd"), false);
  assert.equal(await verifyStripeSignature(payload, null, "whsec_abc"), false);
  const old = await stripeSignatureHeader(payload, "whsec_abc", Math.floor(Date.now() / 1000) - 600);
  assert.equal(await verifyStripeSignature(payload, old, "whsec_abc"), false, "older than 5 minutes");
  // Several v1 values (Stripe sends two while a secret rolls): one must match
  const t = theirs.match(/t=(\d+)/)![1];
  const v1 = theirs.split(",").find((p) => p.startsWith("v1="))!;
  assert.equal(await verifyStripeSignature(payload, `t=${t},v1=${"0".repeat(64)},${v1}`, "whsec_abc"), true);
  assert.equal(await verifyStripeSignature(payload, `t=${t},v1=${"0".repeat(64)}`, "whsec_abc"), false);
});

// --- Webhooks: Stripe -> OpenPolsia -> the app ---

const pending: Promise<unknown>[] = [];
const waitUntil = (p: Promise<unknown>) => void pending.push(p);
const settle = async () => {
  while (pending.length) await pending.shift();
};
async function sendEvent(mode: "test" | "live", event: Record<string, unknown>, opts: { secret?: string; t?: number } = {}) {
  const payload = JSON.stringify({ object: "event", api_version: STRIPE_API_VERSION, created: Math.floor(Date.now() / 1000), data: { object: {} }, ...event });
  // The newest endpoint OpenPolsia made for this deployment
  const secret = opts.secret || endpoints.filter((e) => e.mode === mode && e.url.startsWith("https://openpolsia.com/") && e.metadata.openpolsia).pop()!.secret;
  const res = await handleConnectWebhook(
    new Request(`https://openpolsia.com/webhooks/stripe-connect/${mode}`, { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, secret, opts.t) }, body: payload }),
    env,
    mode,
    waitUntil
  );
  await settle();
  return res;
}
const acctOf = (company: string, mode: string) => (d1db.prepare("SELECT account_id FROM stripe_account WHERE company_id = ? AND mode = ?").get(company, mode) as any)?.account_id as string;

await test("a test event reaches the app's preview, signed so stripe.webhooks.constructEvent works with env.STRIPE_WEBHOOK_SECRET", async () => {
  const res = await sendEvent("test", { id: "evt_t1", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: false });
  assert.equal(res.status, 200);
  const h = hooks();
  assert.equal(h.length, 1);
  const token = (c1.sql.exec("SELECT preview_token FROM app WHERE name = 'shop'")[0] as any).preview_token;
  assert.equal(new URL(h[0].url).hostname, `shop--preview-${token}--acme.openpolsia.app`);
  assert.equal(new URL(h[0].url).pathname, "/stripe/webhook");
  const ev = new Stripe("sk_test_x").webhooks.constructEvent(h[0].body, h[0].sig, h[0].whsec) as any;
  assert.equal(ev.id, "evt_t1");
  assert.equal(h[0].whsec, shopWhsec);
  const d = await listDeliveries(DB, "c1");
  assert.equal(d.length, 1);
  assert.equal(d[0].status, "delivered");
  assert.equal(d[0].last_status, 200);
  assert.equal(d[0].env, "preview");
});

await test("a replayed event is ignored; bad signatures, wrong mode and unknown accounts are not delivered", async () => {
  await sendEvent("test", { id: "evt_t1", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: false });
  assert.equal(hooks().length, 1, "replay not delivered again");
  assert.equal((await sendEvent("test", { id: "evt_bad", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: false }, { secret: "whsec_wrong" })).status, 400);
  assert.equal((await sendEvent("test", { id: "evt_old", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: false }, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 400);
  assert.equal((await sendEvent("test", { id: "evt_live", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: true })).status, 400);
  assert.equal((await sendEvent("test", { id: "evt_other", type: "checkout.session.completed", account: "acct_not_ours", livemode: false })).status, 200);
  assert.equal(hooks().length, 1);
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_event WHERE id IN ('evt_bad', 'evt_old', 'evt_live', 'evt_other')").get()!.n, 0);
});

await test("events go only to the company of the account, and only to apps that list the type", async () => {
  // c2's app asks for no webhook: its event is kept, delivered nowhere
  await sendEvent("test", { id: "evt_c2", type: "checkout.session.completed", account: acctOf("c2", "test"), livemode: false });
  assert.equal(hooks().length, 1);
  assert.equal((await listDeliveries(DB, "c2")).length, 0);
  // c1's app doesn't list customer.created
  await sendEvent("test", { id: "evt_cust", type: "customer.created", account: acctOf("c1", "test"), livemode: false });
  assert.equal(hooks().length, 1);
  // ... but invoice.* matches
  await sendEvent("test", { id: "evt_inv", type: "invoice.paid", account: acctOf("c1", "test"), livemode: false });
  assert.equal(hooks().length, 2);
});

await test("account.updated keeps the account's status", async () => {
  const a = acctOf("c1", "test");
  await sendEvent("test", { id: "evt_acct", type: "account.updated", account: a, livemode: false, data: { object: { id: a, charges_enabled: false, payouts_enabled: true, details_submitted: true, requirements: { currently_due: ["individual.id_number"], disabled_reason: "requirements.past_due" } } } });
  // A requirement that came up later is filled with test values, and the
  // status as Stripe has it afterwards is kept
  const fill = calls.filter((c) => c.method === "POST" && c.path === `/v1/accounts/${a}`).pop()!;
  assert.equal(fill.body.get("individual[id_number]"), "000000000");
  let row = d1db.prepare("SELECT * FROM stripe_account WHERE account_id = ?").get(a) as any;
  assert.equal(row.charges_enabled, 1);
  assert.equal(row.requirements_due, "[]");
  // The same list again (Stripe didn't take the values): not sent again
  d1db.prepare("UPDATE stripe_account SET requirements_due = ? WHERE account_id = ?").run('["individual.id_number"]', a);
  const n = calls.length;
  await sendEvent("test", {
    id: "evt_acct2",
    type: "account.updated",
    account: a,
    livemode: false,
    data: { object: { id: a, charges_enabled: false, requirements: { currently_due: ["individual.id_number"], disabled_reason: "requirements.past_due" } } }
  });
  assert.equal(calls.length, n);
  row = d1db.prepare("SELECT * FROM stripe_account WHERE account_id = ?").get(a) as any;
  assert.equal(row.charges_enabled, 0);
  assert.equal(row.disabled_reason, "requirements.past_due");
});

await test("a failing app gets retries with backoff, then the delivery fails for good", async () => {
  await sendEvent("test", { id: "evt_fail", type: "invoice.payment_failed", account: acctOf("c1", "test"), livemode: false });
  let d = (await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_fail")!;
  assert.equal(d.status, "pending");
  assert.equal(d.attempts, 1);
  assert.equal(d.last_status, 500);
  const firstNext = Date.parse(d.next_at!);
  assert.ok(firstNext - Date.now() > 14 * 60_000 && firstNext - Date.now() < 16 * 60_000);
  // Not due yet: nothing happens
  await retryStripeDeliveries(env, Date.now());
  assert.equal((await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_fail")!.attempts, 1);
  for (let i = 2; i <= MAX_DELIVERY_ATTEMPTS; i++) {
    await retryStripeDeliveries(env, Date.now() + 13 * 60 * 60_000 * (i - 1));
    d = (await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_fail")!;
    assert.equal(d.attempts, i);
  }
  assert.equal(d.status, "failed");
  assert.equal(d.next_at, null);
});

await test("the test-event helper re-sends a recent test event to the preview (recorded as a test send), or makes one", async () => {
  const before = hooks().length;
  const r = await c1.apps.stripeTestEvent({ app: "shop", type: "checkout.session.completed" }, "acme");
  assert.equal(r.sent, "evt_t1");
  assert.equal(r.status, 200);
  assert.equal(hooks().length, before + 1);
  const manual = (await listDeliveries(DB, "c1")).filter((x) => x.manual === 1);
  assert.equal(manual.length, 1);
  assert.equal(manual[0].status, "delivered");
  // Another company's event can't be sent by id
  assert.match(String((await c1.apps.stripeTestEvent({ app: "shop", eventId: "evt_c2" }, "acme")).error), /No test event/);
  // No such event yet: made on the company's test account
  const made = await c1.apps.stripeTestEvent({ app: "shop", type: "invoice.created" }, "acme");
  assert.match(String(made.error), /can't be made here/);
  c1.write("apps/shop/openpolsia.json", JSON.stringify({ stripe: { webhook: "/stripe/webhook", events: ["*"] } }));
  await c1.apps.deploy({ name: "shop" }, "acme");
  const t = await c1.apps.stripeTestEvent({ app: "shop", type: "payment_intent.succeeded" }, "acme");
  assert.equal(t.triggered, "payment_intent.succeeded");
  const c = lastCall();
  assert.equal(c.path, "/v1/payment_intents");
  assert.equal(c.headers["stripe-account"], acctOf("c1", "test"));
  assert.equal(c.body.get("application_fee_amount"), null);
  assert.match(String((await c1.apps.stripeTestEvent({ app: "beta" }, "acme")).error), /No app named/);
});

await test("before the founder onboards: production gets a marker key the API answers clearly", async () => {
  const promoted = c1.apps.promote("shop", "acme");
  assert.equal(promoted.live, true);
  const prod = await appEnv(c1, "shop", "production");
  assert.equal(prod.key, LIVE_OFF_KEY);
  assert.equal(prod.whsec, null);
  const r = await api("GET", "/v1/products", { key: LIVE_OFF_KEY });
  assert.equal(r.status, 403);
  assert.match(((await r.json()) as any).error.message, /connects Stripe on the dashboard/);
  assert.equal(calls.filter((c) => c.headers.authorization === "Bearer sk_live_platform").length, 0, "nothing in live mode at Stripe");
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_key WHERE mode = 'live'").get()!.n, 0);
});

await test("modes stay apart: a key's prefix must match its mode, and test clocks need a test key", async () => {
  // A test key registered as live (or the other way round) is no key
  const k = newApiKey("test");
  await registerKey(DB, { id: "mm", key: k, companyId: "c1", mode: "live", holder: "ai" });
  assert.equal(await resolveKey(DB, k), null);
});

await test("live payments on: onboarding (Express, Stripe carries losses), a live key for production, live events to production", async () => {
  // Before onboarding: production still has no live key, and says so
  let prod = await appEnv(c1, "shop", "production");
  assert.equal(prod.key, LIVE_OFF_KEY);
  assert.match(((await (await api("GET", "/v1/products", { key: LIVE_OFF_KEY })).json()) as any).error.message, /connects Stripe on the dashboard/);
  assert.equal("error" in (await startLiveOnboarding(env, "c1", { returnUrl: "https://r", refreshUrl: "https://f" })), true, "a country is needed");
  const ob = await startLiveOnboarding(env, "c1", { country: "nl", email: "founder@example.com", returnUrl: "https://r", refreshUrl: "https://f" });
  assert.ok("url" in ob, JSON.stringify(ob));
  const create = calls.find((c) => c.method === "POST" && c.path === "/v1/accounts" && c.headers.authorization === "Bearer sk_live_platform")!;
  assert.equal(create.body.get("controller[losses][payments]"), "stripe");
  assert.equal(create.body.get("controller[fees][payer]"), "application");
  assert.equal(create.body.get("controller[stripe_dashboard][type]"), "express");
  assert.equal(create.body.get("controller[requirement_collection]"), "stripe");
  assert.equal(create.body.get("capabilities[card_payments][requested]"), "true");
  assert.equal(create.body.get("country"), "NL");
  assert.equal(create.body.get("business_profile[url]"), "https://acme.openpolsia.app");
  const link = lastCall();
  assert.equal(link.path, "/v1/account_links");
  assert.equal(link.body.get("type"), "account_onboarding");
  // Production's next request gets a live key (and the live webhook endpoint is made)
  await new Promise((r) => setTimeout(r, 5));
  (c1.apps as any).stripe.failedAt.clear();
  (c1.apps as any).stripe.noLiveAccountUntil = 0;
  prod = await appEnv(c1, "shop", "production");
  assert.ok(prod.key!.startsWith("opsk_live_"), String(prod.key));
  assert.match(prod.whsec!, /^whsec_/);
  assert.notEqual(prod.whsec, shopWhsec);
  const liveEp = endpoints.find((e) => e.mode === "live")!;
  assert.equal(liveEp.url, "https://openpolsia.com/webhooks/stripe-connect/live");
  const lr = await api("POST", "/v1/products", { key: prod.key!, body: "name=Live" });
  assert.equal(lr.status, 200);
  assert.equal(lastCall().headers.authorization, "Bearer sk_live_platform");
  assert.equal(lastCall().headers["stripe-account"], acctOf("c1", "live"));
  assert.equal((await api("POST", "/v1/test_helpers/test_clocks", { key: prod.key!, body: "" })).status, 403);
  // A live event goes to production, not to the preview
  const before = hooks().length;
  await sendEvent("live", { id: "evt_l1", type: "checkout.session.completed", account: acctOf("c1", "live"), livemode: true });
  const h = hooks().slice(before);
  assert.equal(h.length, 1);
  assert.equal(new URL(h[0].url).hostname, "shop--acme.openpolsia.app");
  assert.equal((new Stripe("sk_test_x").webhooks.constructEvent(h[0].body, h[0].sig, prod.whsec!) as any).id, "evt_l1");
  // ... and a test event still to the preview only
  await sendEvent("test", { id: "evt_t9", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: false });
  const h2 = hooks().slice(before + 1);
  assert.equal(h2.length, 1);
  assert.match(new URL(h2[0].url).hostname, /--preview-/);
  // The test account's event can't come in on the live endpoint
  assert.equal((await sendEvent("live", { id: "evt_x", type: "checkout.session.completed", account: acctOf("c1", "test"), livemode: true })).status, 200);
  assert.equal(hooks().length, before + 2);
});

await test("Open Access: a top-up for a company that is gone (its account unknown now) goes to the admins to refund; anything else there stays silent", async () => {
  const was = env.ADMIN_EMAILS;
  env.ADMIN_EMAILS = "admin@example.test";
  try {
    const before = emails.length;
    const session = { id: "cs_gone", object: "checkout.session", payment_status: "paid", payment_intent: "pi_gone", amount_total: 500, currency: "eur", metadata: { fk_open: "1", fk_company: "c_gone", fk_app: "api", fk_obj: "o_" + "A".repeat(24) } };
    const res = await sendEvent("live", { id: "evt_gone_open", type: "checkout.session.completed", account: "acct_gone_company", livemode: true, data: { object: session } });
    assert.equal(res.status, 200);
    const sent = emails.slice(before);
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /Open Access: a top-up for a deleted company/);
    assert.match(sent[0].html, /payment pi_gone, 500 eur\) on acct_gone_company, for the app api of company c_gone[\s\S]*refund it on that Stripe account/);
    // Not a paid top-up (unpaid, or another product's checkout): nothing
    await sendEvent("live", { id: "evt_gone_unpaid", type: "checkout.session.completed", account: "acct_gone_company", livemode: true, data: { object: { ...session, payment_status: "unpaid" } } });
    await sendEvent("live", { id: "evt_gone_other", type: "checkout.session.completed", account: "acct_gone_company", livemode: true, data: { object: { ...session, metadata: {} } } });
    assert.equal(emails.length, before + 1);
  } finally {
    env.ADMIN_EMAILS = was;
  }
});

await test("a live version a member put there gets no live key nor signing secret; an admin's promote gives them back (apps.ts trusted)", async () => {
  const live = await appEnv(c1, "shop", "production");
  assert.ok(live.key!.startsWith("opsk_live_"));
  // The member's code (Jan's "Put live" is the one member's promote that runs)
  c1.write("apps/shop/index.js", SHOP_JS + "\n// a member's change\n");
  await c1.apps.deploy({ name: "shop", by: { role: "member", who: "bob@example.com" } }, "acme");
  assert.equal(c1.apps.promote("shop", "acme", { role: "member", who: "bob@example.com" }).live, true);
  const off = await appEnv(c1, "shop", "production");
  assert.equal(off.key, LIVE_OFF_KEY, "never the live key");
  assert.equal(off.whsec, null);
  assert.deepEqual(c1.apps.list("acme").find((a) => a.name === "shop")!.production!.withheld, ["the live Stripe key"]);
  // Never silent: stripeStatus says which live app lacks the live key, and how to restore it
  const stripeStatus = () => (stripeTools({ sql: c1.sql, env, companyId: "c1", slug: () => "acme", apps: c1.apps }) as any).stripeStatus.execute({}, { toolCallId: "t", messages: [] });
  const status = await stripeStatus();
  assert.deepEqual(status.liveKeyWithheld.map((w: any) => [w.app, w.withheld]), [["shop", ["the live Stripe key"]]]);
  assert.match(status.liveKeyWithheld[0].note, /Re-promote to restore them/);
  // An admin promotes the same code (the preview is the member's: theirs now once an admin deploys it)
  c1.write("apps/shop/index.js", SHOP_JS + "\n// an admin's look\n");
  await c1.apps.deploy({ name: "shop", by: { role: "admin", who: "olive@example.com" } }, "acme");
  c1.apps.promote("shop", "acme", { role: "admin", who: "olive@example.com" });
  const back = await appEnv(c1, "shop", "production");
  assert.equal(back.key, live.key, "the same live key again");
  assert.equal((await stripeStatus()).liveKeyWithheld, undefined, "nothing to say any more");
  assert.match(back.whsec!, /^whsec_/);
  // The original code again, by the owner (later checks expect it)
  c1.write("apps/shop/index.js", SHOP_JS);
  await c1.apps.deploy({ name: "shop" }, "acme");
  c1.apps.promote("shop", "acme");
});

await test("payment keys are masked in app output and logs", async () => {
  const mask = await c1.apps.masker();
  assert.ok(!mask(`key=${previewKey} whsec=${shopWhsec}`).includes(previewKey));
  assert.ok(!mask(`whsec=${shopWhsec}`).includes(shopWhsec));
  assert.ok(!maskObviousSecrets(`using ${newApiKey("live")}`).includes("opsk_live_"));
  assert.ok(!maskObviousSecrets(`secret whsec_${"a".repeat(40)}`).includes("whsec_a"));
});

await test("revoked keys stop working: a deleted app's keys, a deleted company's keys and test account", async () => {
  await c1.apps.stripe.revokeApp("shop");
  assert.equal((await api("GET", "/v1/products", { key: previewKey })).status, 401);
  assert.equal([...c1.sql.exec("SELECT * FROM stripe_local_key WHERE holder = ?", appHolder("shop", "preview"))].length, 0);
  // The next request makes a new key
  const fresh = (await appEnv(c1, "shop", "preview")).key!;
  assert.notEqual(fresh, previewKey);
  assert.equal((await api("GET", "/v1/products", { key: fresh })).status, 200);
  const testAcct = acctOf("c2", "test");
  const k2 = await c2.apps.stripe.aiKey(false);
  await removeCompanyStripe(env, "c2");
  assert.equal((await api("GET", "/v1/products", { key: k2!, companyId: "c2" })).status, 401);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === `/v1/accounts/${testAcct}`));
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_account WHERE company_id = 'c2'").get()!.n, 0);
});

await test("ensureConnectWebhook: one endpoint per mode; a stale one with our URL is replaced", async () => {
  const n = endpoints.filter((e) => e.mode === "test").length;
  await ensureConnectWebhook(env, "test");
  assert.equal(endpoints.filter((e) => e.mode === "test").length, n);
  d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'test'").run();
  await ensureConnectWebhook(env, "test");
  const mine = endpoints.filter((e) => e.mode === "test" && e.url === "https://openpolsia.com/webhooks/stripe-connect/test");
  assert.equal(mine.length, 1, "the old one was deleted");
});

await test("calls from the internet are refused for every key, before any key is looked up", async () => {
  const k = (await appEnv(c1, "shop", "preview")).key!;
  const before = calls.length;
  for (const key of [k, newApiKey("test"), LIVE_OFF_KEY, undefined]) {
    const r = await api("GET", "/v1/products", { key, via: "public" });
    assert.equal(r.status, 403);
    const j = (await r.json()) as any;
    assert.equal(j.error.type, "invalid_request_error");
    assert.match(j.error.message, /only work from the company's own apps and its AI/);
  }
  assert.equal(calls.length, before);
});

await test("a platform customer's payment method can't be cloned onto the account; the other cloning doors are closed", async () => {
  const k = (await appEnv(c1, "shop", "preview")).key!;
  const before = calls.length;
  for (const b of ["customer=cus_platform&payment_method=pm_platform", "payment_method=pm_platform", "customer=cus_platform&type=card", "[customer]=cus_x&type=card", "Customer=cus_x"]) {
    const r = await api("POST", "/v1/payment_methods", { key: k, body: b });
    assert.equal(r.status, 400, b);
    assert.match(((await r.json()) as any).error.message, /copying a payment method from another Stripe account/, b);
  }
  assert.equal((await api("POST", "/v1/payment_methods?customer=cus_platform", { key: k, body: "type=card" })).status, 400);
  assert.equal((await api("POST", "/v1/tokens", { key: k, body: "customer=cus_platform" })).status, 403);
  assert.equal((await api("POST", "/v1/sources", { key: k, body: "original_source=src_1&customer=cus_platform" })).status, 403);
  assert.equal(calls.length, before, "none reached Stripe");
  // Making one from card details, and attaching to the account's own customer, work
  assert.equal((await api("POST", "/v1/payment_methods", { key: k, body: "type=card&card[token]=tok_visa&metadata[customer]=x" })).status, 200);
  assert.equal((await api("POST", "/v1/payment_methods/pm_1/attach", { key: k, body: "customer=cus_1" })).status, 200);
});

await test("account creation: a fixed terms date, one creation when the AI and an app ask at once, found again after a lost row", async () => {
  setAccountRetryMs(1);
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c3', 'u3', 'Gamma', 'gamma', '2026-03-04T05:06:07.000Z')").run();
  const c3 = makeCompany("c3", "gamma");
  c3.write("apps/pay/index.js", SHOP_JS);
  c3.write("apps/pay/openpolsia.json", JSON.stringify({ stripe: true }));
  const creates = () => calls.filter((c) => c.method === "POST" && c.path === "/v1/accounts" && c.headers["idempotency-key"] === "openpolsia-account-c3-test");
  const lists = () => calls.filter((c) => c.method === "GET" && c.path === "/v1/accounts").length;
  const listsBefore = lists();
  const [, dep] = await Promise.all([c3.apps.stripe.aiKey(true), c3.apps.deploy({ name: "pay" }, "gamma")]);
  assert.equal(dep.error, undefined);
  assert.equal(creates().length, 1, "one creation for both");
  assert.equal(lists(), listsBefore, "a first creation doesn't search Stripe");
  assert.equal(creates()[0].body.get("tos_acceptance[date]"), String(Date.parse("2026-03-04T05:06:07.000Z") / 1000));
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_account_attempt").get()!.n, 0, "the attempt is cleared once saved");
  const acct = acctOf("c3", "test");
  // An earlier try that made the account at Stripe but never saved its row
  // (an attempt is left): found by its metadata, not made again
  const lostRow = () => {
    d1db.prepare("DELETE FROM stripe_account WHERE company_id = 'c3'").run();
    d1db.prepare("INSERT INTO stripe_account_attempt (company_id, mode, at) VALUES ('c3', 'test', ?)").run(new Date().toISOString());
  };
  lostRow();
  assert.equal((await ensureTestAccount(env, "c3")).account_id, acct);
  assert.equal(creates().length, 1);
  assert.ok(lists() > listsBefore);
  // The search misses it and the name changed (Stripe's idempotency error): searched again
  lostRow();
  d1db.prepare("UPDATE company SET name = 'Gamma Renamed' WHERE id = 'c3'").run();
  hideAccountsOnce = true;
  assert.equal((await ensureTestAccount(env, "c3")).account_id, acct);
  assert.equal(creates().length, 2);
  assert.equal(accounts.size, [...new Set([...accounts.values()].map((a) => a.id))].length);
  assert.equal([...accounts.values()].filter((a) => a.metadata?.openpolsia_company === "c3").length, 1, "never two accounts");
  // A creation still running (409) is waited for
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c4', 'u4', 'Delta', 'delta', '2026-03-04T05:06:07.000Z')").run();
  conflictOnce = true;
  const r4 = await ensureTestAccount(env, "c4");
  assert.match(r4.account_id, /^acct_test/);
  assert.equal([...accounts.values()].filter((a) => a.metadata?.openpolsia_company === "c4").length, 1);
});

await test("a delivery whose first try never ran is sent by the cron; a fan-out that never ran too", async () => {
  const a = acctOf("c1", "test");
  const ev = (id: string) => JSON.stringify({ id, object: "event", type: "checkout.session.completed", account: a, livemode: false, data: { object: {} } });
  d1db.prepare("INSERT INTO stripe_event (id, company_id, mode, type, payload, received_at) VALUES (?, 'c1', 'test', 'checkout.session.completed', ?, ?)").run("evt_lost", ev("evt_lost"), new Date().toISOString());
  // The worker stopped right after making the rows
  await createDeliveries(env, "evt_lost");
  let d = (await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_lost")!;
  assert.equal(d.attempts, 0);
  assert.equal(d.status, "pending");
  const before = hooks().length;
  await retryStripeDeliveries(env, Date.now());
  assert.equal(hooks().length, before, "not before its first try had time");
  await retryStripeDeliveries(env, Date.now() + 6 * 60_000);
  d = (await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_lost")!;
  assert.equal(d.status, "delivered");
  assert.equal(hooks().length, before + 1);
  // Stored, but its fan-out never started
  d1db.prepare("INSERT INTO stripe_event (id, company_id, mode, type, payload, received_at) VALUES (?, 'c1', 'test', 'checkout.session.completed', ?, ?)").run(
    "evt_lost2",
    ev("evt_lost2"),
    new Date(Date.now() - 10 * 60_000).toISOString()
  );
  await retryStripeDeliveries(env, Date.now());
  await retryStripeDeliveries(env, Date.now() + 6 * 60_000);
  assert.equal((await listDeliveries(DB, "c1")).find((x) => x.event_id === "evt_lost2")?.status, "delivered");
});

await test("webhook endpoints: each deployment at its own URL; only our marked endpoints are deleted; none without https", async () => {
  const freshDb = () => {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(join(ROOT, "migrations/0027_stripe_connect.sql"), "utf8"));
    return fakeD1(db);
  };
  const PROD = "https://openpolsia.com/webhooks/stripe-connect/test";
  const STAGING = "https://staging.example.dev/webhooks/stripe-connect/test";
  // Made by hand in the dashboard: never ours to delete
  endpoints.push({ id: "we_hand", url: PROD, mode: "test", secret: "whsec_hand", params: new URLSearchParams(), metadata: {} });
  await ensureConnectWebhook({ ...env, DB: freshDb(), BETTER_AUTH_URL: "https://staging.example.dev/api/auth" }, "test");
  assert.equal(endpoints.filter((e) => e.url === STAGING && e.metadata.openpolsia === "connect-webhook").length, 1);
  assert.equal(endpoints.filter((e) => e.url === PROD && e.metadata.openpolsia).length, 1, "prod's endpoint untouched");
  // Prod makes its own again: the staging one and the hand-made one stay
  d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'test'").run();
  await ensureConnectWebhook(env, "test");
  assert.equal(endpoints.filter((e) => e.url === PROD && e.metadata.openpolsia).length, 1);
  assert.ok(endpoints.some((e) => e.id === "we_hand"));
  assert.equal(endpoints.filter((e) => e.url === STAGING).length, 1);
  // wrangler dev on http: no endpoint
  const n = endpoints.length;
  await ensureConnectWebhook({ ...env, DB: freshDb(), BETTER_AUTH_URL: "http://localhost:8787" }, "test");
  assert.equal(endpoints.length, n);
  endpoints.splice(endpoints.findIndex((e) => e.id === "we_hand"), 1);
});

await test("self-heal: bad signatures never touch the endpoint; the hourly check makes a gone or disabled one again, new first", async () => {
  const PROD = "https://openpolsia.com/webhooks/stripe-connect/test";
  const epId = () => (d1db.prepare("SELECT endpoint_id FROM stripe_connect_webhook WHERE mode = 'test'").get() as any)?.endpoint_id;
  const event = (id: string) => ({ id, type: "customer.created", account: acctOf("c1", "test"), livemode: false });
  const first = epId();
  // Anyone can send these: no Stripe call, no D1 write, no new endpoint
  const n = calls.length;
  const row = JSON.stringify(d1db.prepare("SELECT * FROM stripe_connect_webhook").all());
  for (let i = 0; i < 30; i++) assert.equal((await sendEvent("test", event(`evt_bad${i}`), { secret: "whsec_not_ours" })).status, 400);
  assert.equal(calls.length, n);
  assert.equal(JSON.stringify(d1db.prepare("SELECT * FROM stripe_connect_webhook").all()), row);
  // The check: fine at Stripe, nothing happens; and at most once an hour
  let t = Date.now() + WEBHOOK_CHECK_EVERY_MS + 1000;
  await checkConnectWebhooks(env, t);
  assert.equal(epId(), first);
  assert.ok(calls.some((c) => c.method === "GET" && c.path === `/v1/webhook_endpoints/${first}`));
  const m = calls.length;
  await checkConnectWebhooks(env, t + 60_000);
  assert.equal(calls.length, m, "not again within the hour");
  // Disabled at Stripe: a new one is made and stored first, then the old one is deleted
  endpoints.find((e) => e.id === first)!.status = "disabled";
  t += WEBHOOK_CHECK_EVERY_MS + 1000;
  const k = calls.length;
  await checkConnectWebhooks(env, t);
  const second = epId();
  assert.ok(second && second !== first && second !== "pending");
  const after = calls.slice(k);
  const created = after.findIndex((c) => c.method === "POST" && c.path === "/v1/webhook_endpoints");
  const deleted = after.findIndex((c) => c.method === "DELETE" && c.path === `/v1/webhook_endpoints/${first}`);
  assert.ok(created >= 0 && deleted > created, "create, then delete");
  assert.ok(!endpoints.some((e) => e.id === first));
  assert.equal(endpoints.filter((e) => e.url === PROD && e.metadata.openpolsia).length, 1);
  assert.equal((await sendEvent("test", event("evt_good1"))).status, 200);
  // Gone at Stripe (deleted in the dashboard): made again too
  endpoints.splice(endpoints.findIndex((e) => e.id === second), 1);
  t += WEBHOOK_CHECK_EVERY_MS + 1000;
  await checkConnectWebhooks(env, t);
  const third = epId();
  assert.ok(third && third !== second && third !== "pending");
  assert.equal((await sendEvent("test", event("evt_good2"))).status, 200);
  // The row is lost: an event makes it again, but at most once per 10 minutes whoever sends them
  d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'test'").run();
  assert.equal((await sendEvent("test", event("evt_good3"), { secret: "whsec_not_ours" })).status, 400);
  const fourth = epId();
  assert.ok(fourth && fourth !== third && fourth !== "pending");
  assert.ok(!endpoints.some((e) => e.id === third), "the endpoint without a row is deleted after the new one is made");
  d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'test'").run();
  const j = calls.length;
  for (let i = 0; i < 5; i++) await sendEvent("test", event(`evt_x${i}`), { secret: "whsec_not_ours" });
  assert.equal(calls.length, j, "no Stripe calls per request");
  assert.equal(epId(), undefined);
  await ensureConnectWebhook(env, "test");
  assert.equal((await sendEvent("test", event("evt_good4"))).status, 200);
});

await test("keys are revoked when an app no longer asks for stripe, or is turned off", async () => {
  c1.write("apps/plain/index.js", SHOP_JS);
  c1.write("apps/plain/openpolsia.json", JSON.stringify({ stripe: true }));
  assert.equal((await c1.apps.deploy({ name: "plain" }, "acme")).error, undefined);
  const k = (await appEnv(c1, "plain", "preview")).key!;
  assert.equal((await api("GET", "/v1/products", { key: k })).status, 200);
  c1.write("apps/plain/openpolsia.json", JSON.stringify({ secrets: [] }));
  await c1.apps.deploy({ name: "plain" }, "acme");
  assert.equal((await api("GET", "/v1/products", { key: k })).status, 401);
  assert.equal((await appEnv(c1, "plain", "preview")).key, null);
  const s = (await appEnv(c1, "shop", "preview")).key!;
  c1.apps.setDisabled("shop", true, "test");
  await c1.apps.syncStripeKeys("shop");
  assert.equal((await api("GET", "/v1/products", { key: s })).status, 401);
  c1.apps.setDisabled("shop", false);
});

// ===================== Part 2: payments for the AI and the founder =====================

await test("links into OpenPolsia's own Stripe dashboard are taken out; the company's metadata, descriptions and other links stay", async () => {
  const k = (await appEnv(c1, "shop", "preview")).key!;
  const res = await api("GET", "/v1/customers/cus_logurl", { key: k });
  assert.equal(res.status, 404);
  const j = JSON.parse(await res.text());
  assert.equal(j.error.code, "resource_missing");
  assert.equal(j.error.request_log_url, undefined);
  const m = (await (await api("GET", "/v1/customers/cus_meta", { key: k })).json()) as any;
  assert.equal(m.metadata.link, "https://dashboard.stripe.com/acct_PLATFORM123/x", "metadata untouched");
  assert.equal(m.description, "see https://dashboard.stripe.com/acct_PLATFORM123/notes", "description untouched");
  assert.equal(m.log, undefined, "a link into the platform's dashboard goes");
  assert.equal(m.theirs, "https://dashboard.stripe.com/acct_test1/payments", "a link into the company's own stays");
});

await test("the Connect endpoint is made with the first account of a mode, and by the cron when missing; stale rows are read again", async () => {
  d1db.prepare("DELETE FROM stripe_connect_webhook").run();
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c5', 'u5', 'Echo', 'echo', '2026-05-01T00:00:00.000Z')").run();
  const c5 = makeCompany("c5", "echo");
  await c5.apps.stripe.aiKey(true);
  const row = d1db.prepare("SELECT * FROM stripe_connect_webhook WHERE mode = 'test'").get() as any;
  assert.ok(row && row.endpoint_id.startsWith("we_"), "made with the first test account, no app with a webhook needed");
  const a5 = acctOf("c5", "test");
  assert.ok(calls.some((c) => c.method === "GET" && c.path === `/v1/accounts/${a5}`));
  assert.equal((d1db.prepare("SELECT charges_enabled FROM stripe_account WHERE account_id = ?").get(a5) as any).charges_enabled, 1);
  d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'test'").run();
  await checkConnectWebhooks(env);
  assert.ok((d1db.prepare("SELECT endpoint_id FROM stripe_connect_webhook WHERE mode = 'test'").get() as any)?.endpoint_id.startsWith("we_"));
  d1db.prepare("UPDATE stripe_account SET charges_enabled = 0, updated_at = ? WHERE account_id = ?").run(new Date(Date.now() - 20 * 60_000).toISOString(), a5);
  d1db.prepare("UPDATE stripe_account SET created_at = ? WHERE account_id = ?").run(new Date().toISOString(), a5);
  await refreshStaleAccounts(env);
  assert.equal((d1db.prepare("SELECT charges_enabled FROM stripe_account WHERE account_id = ?").get(a5) as any).charges_enabled, 1);
});

await test("revenue per charge: captured only, refunds by the increase (any order), lost disputes, fees from Stripe or about 20%; a failure makes Stripe send again", async () => {
  const a = acctOf("c1", "test");
  d1db.prepare("UPDATE stripe_account SET charges_enabled = 1, requirements_due = '[]', disabled_reason = NULL WHERE account_id = ?").run(a);
  const charge = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    object: "charge",
    amount: 2900,
    amount_captured: 2900,
    captured: true,
    paid: true,
    amount_refunded: 0,
    currency: "eur",
    description: "Starter box",
    created: Math.floor(Date.now() / 1000),
    ...extra
  });
  const ev = (id: string, type: string, object: unknown) => sendEvent("test", { id, type, account: a, livemode: false, data: { object } });
  await ev("evt_pay1", "charge.succeeded", charge("ch_1"));
  await ev("evt_pay1", "charge.succeeded", charge("ch_1"));
  await ev("evt_pay2", "charge.succeeded", charge("ch_2", { amount: 1000, amount_captured: 1000, application_fee_amount: 200, description: "Mug" }));
  // Authorized only: not a payment until captured
  await ev("evt_auth", "charge.succeeded", charge("ch_3", { amount: 500, amount_captured: 0, captured: false, description: "Held" }));
  let s = await paymentsSummary(env, "c1");
  assert.equal(s.revenue.test[0].payments, 2);
  await ev("evt_cap", "charge.captured", charge("ch_3", { amount: 500, amount_captured: 500, description: "Held" }));
  await ev("evt_ref2", "charge.refunded", charge("ch_1", { amount_refunded: 1200 }));
  // An older refund event arriving late changes nothing
  await ev("evt_ref1", "charge.refunded", charge("ch_1", { amount_refunded: 900 }));
  await ev("evt_dsp", "charge.dispute.closed", { id: "dp_1", object: "dispute", charge: "ch_2", amount: 1000, currency: "eur", status: "lost" });
  await ev("evt_dsp_won", "charge.dispute.closed", { id: "dp_2", object: "dispute", charge: "ch_3", amount: 500, currency: "eur", status: "won" });
  s = await paymentsSummary(env, "c1");
  // The estimated fee is on what wasn't refunded: 200 + 20% of (2900 - 1200 + 500)
  assert.deepEqual(s.revenue.test, [{ currency: "eur", payments: 3, gross: 4400, refunds: 1200, disputes: 1000, fee: 640, feeEstimated: true, net: 1560 }]);
  assert.deepEqual(s.revenue.live, []);
  assert.equal(s.recent.find((p) => p.description === "Starter box")!.refunded, 1200);
  assert.ok(!s.recent.some((p) => p.amount === 0));
  // The store fails: Stripe gets a 500 (and sends the event again); nothing is half done
  const prepare = DB.prepare;
  (DB as any).prepare = (q: string) => (q.includes("stripe_charge") ? { bind: () => ({ run: async () => { throw new Error("D1 down"); } }) } : prepare(q));
  try {
    assert.equal((await ev("evt_pay4", "charge.succeeded", charge("ch_4", { amount: 700, amount_captured: 700 }))).status, 500);
  } finally {
    (DB as any).prepare = prepare;
  }
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_event WHERE id = 'evt_pay4'").get()!.n, 0);
  assert.equal((await ev("evt_pay4", "charge.succeeded", charge("ch_4", { amount: 700, amount_captured: 700 }))).status, 200);
  s = await paymentsSummary(env, "c1");
  assert.equal(s.revenue.test[0].gross, 5100);
  d1db.prepare("DELETE FROM stripe_charge WHERE charge_id = 'ch_4'").run();
});

await test("stripeStatus: taking payments, but Stripe needs details or payouts are paused", async () => {
  const base = await paymentsSummary(env, "c1");
  const at = (live: Partial<typeof base.live>) => {
    const p = { ...base, live: { ...base.live, state: "ready" as const, detailsSubmitted: true, payoutsEnabled: true, due: [] as string[], disabledReason: null, ...live } };
    return { ai: liveModeText(p) };
  };
  const ok = at({});
  assert.equal(ok.ai, "taking real payments");
  const due = at({ due: ["individual.verification.document"] });
  assert.match(due.ai, /^taking real payments, but Stripe needs details: individual\.verification\.document\./);
  assert.match(due.ai, /setupPayments gives the founder Stripe.s form to add them/);
  assert.doesNotMatch(due.ai, /dashboard/);
  const paused = at({ payoutsEnabled: false, disabledReason: "requirements.past_due" });
  assert.match(paused.ai, /^taking real payments, but payouts are paused \(requirements past due\)/);
  // Not verified yet: the founder never finished Stripe's form (whose move it is), or Stripe is checking
  const setup = (live: Partial<typeof base.live>) => liveModeText({ ...base, live: { ...base.live, state: "setting_up" as const, chargesEnabled: false, payoutsEnabled: false, disabledReason: "requirements.past_due", ...live } });
  const unfinished = setup({ detailsSubmitted: false, due: ["external_account", "individual.dob.day"] });
  assert.match(unfinished, /^not finished: Stripe's form was never completed \(still needed: external_account, individual\.dob\.day\), so nobody can pay for real\./);
  assert.match(unfinished, /setupPayments opens the form again where it was left off/);
  assert.match(setup({ detailsSubmitted: false, due: [] }), /^not finished: Stripe's form was never completed, so nobody/);
  assert.match(setup({ detailsSubmitted: true, due: ["individual.verification.document"] }), /^Stripe is checking the founder's details; still needed: individual\.verification\.document$/);
  assert.doesNotMatch(setup({ detailsSubmitted: true, due: [] }), /not finished/);
  const both = at({ due: ["external_account"], payoutsEnabled: false });
  assert.ok(both.ai.includes("Stripe needs details: external_account") && both.ai.includes("payouts are paused") && both.ai.includes("adding the details above lifts it"), both.ai);
});

/** The AI's payment tools for c1, run as the model would. */
const tools = (more: Record<string, unknown> = {}) => stripeTools({ sql: c1.sql, env, companyId: "c1", slug: () => "acme", apps: c1.apps, ...more }) as any;
const run = (t: any, input: unknown = {}) => t.execute(input, { toolCallId: "t", messages: [] });
const actions = () => stripeCardActions({ env, sql: c1.sql, companyId: async () => "c1", stripe: c1.apps.stripe });
const cardsOf = (action: string) => [...c1.sql.exec("SELECT * FROM card WHERE json_extract(payload, '$._action') = ? ORDER BY created_at", action)] as any[];

await test("stripeStatus: test and live state (a row behind Stripe is read again), keys, apps that take payments, revenue", async () => {
  d1db.prepare("UPDATE stripe_account SET charges_enabled = 0, updated_at = ? WHERE company_id = 'c1' AND mode = 'test'").run(new Date(Date.now() - 5 * 60_000).toISOString());
  const s = await run(tools().stripeStatus);
  assert.equal(s.testMode, "ready");
  assert.deepEqual(Object.keys(s.keys), ["STRIPE_KEY", "STRIPE_LIVE_KEY"]);
  assert.ok(s.apps.some((a: any) => a.app === "shop" && a.preview && a.webhook === "/stripe/webhook"));
  assert.equal(s.revenue.test[0].net, 1560);
});

await test("setupPayments: a founder-only card that opens Stripe with only what is due", async () => {
  assert.equal(cardsOf(STRIPE_ONBOARD_ACTION).length, 0);
  d1db.prepare("UPDATE stripe_account SET charges_enabled = 0 WHERE company_id = 'c1' AND mode = 'live'").run();
  assert.match(String((await run(tools().setupPayments, { country: "Netherlands" })).error), /two letters/);
  // A country Stripe doesn't take: said before any card, with the source (stripe-countries.ts)
  const calls0 = calls.length;
  assert.match(String((await run(tools().setupPayments, { country: "cm" })).error), /Stripe doesn't take businesses in Cameroon yet \(stripe\.com\/global, 16 Dec 2026\)/);
  assert.match(String((await run(tools().setupPayments, { country: "GH" })).error), /In Ghana, Stripe works through Paystack/);
  assert.equal(cardsOf(STRIPE_ONBOARD_ACTION).length, 0);
  // ... and when the account would be made (the dashboard's Get paid, a card from before): no call to Stripe
  const made = await ensureLiveAccount(env, "c-none", { country: "CM" });
  assert.ok("error" in made && /Cameroon/.test(made.error) && made.status === 400);
  assert.equal(calls.length, calls0);
  const out = await run(tools().setupPayments, { country: "nl" });
  assert.ok(out.cardId, JSON.stringify(out));
  const card = [...c1.sql.exec("SELECT * FROM card WHERE id = ?", out.cardId)][0] as any;
  assert.match(card.title, /Take payments: verify with Stripe \(about 5 minutes\)/);
  assert.match(card.body, /bank account/);
  assert.ok(!/IBAN/.test(card.body));
  assert.equal(JSON.parse(card.payload).country, "NL");
  assert.match(String((await run(tools().setupPayments, { country: "NL" })).error), /already waiting/);
  const done = (await actions()[STRIPE_ONBOARD_ACTION](JSON.parse(card.payload))) as any;
  assert.match(done.reply.url, /^https:\/\/connect\.stripe\.com\//);
  const link = lastCall();
  assert.equal(link.path, "/v1/account_links");
  assert.equal(link.body.get("collection_options[fields]"), "currently_due");
  assert.equal(link.body.get("return_url"), "https://openpolsia.com/api/company/c1/stripe/onboard");
  c1.sql.exec("UPDATE card SET status = 'approved' WHERE id = ?", out.cardId);
  // Without a company id the card actions refuse (never another DO's id)
  const blind = stripeCardActions({ env, sql: c1.sql, companyId: async () => null, stripe: c1.apps.stripe });
  await assert.rejects(Promise.resolve(blind[STRIPE_ONBOARD_ACTION]({ country: "NL" })), /isn't known/);
});

await test("setupPayments without a country: where the owner signed up from, else NL, said with the link (no question first); a guess Stripe doesn't take: ask, never refused; a client's: required", async () => {
  const charges = (d1db.prepare("SELECT charges_enabled AS c FROM stripe_account WHERE company_id = 'c1' AND mode = 'live'").get() as any)?.c;
  d1db.prepare("UPDATE stripe_account SET charges_enabled = 0 WHERE company_id = 'c1' AND mode = 'live'").run();
  d1db.exec(`ALTER TABLE "user" ADD COLUMN country TEXT`);
  const fresh = async (country: string | null) => {
    c1.sql.exec("UPDATE card SET status = 'rejected' WHERE status IN ('pending', 'sending')");
    d1db.prepare(`UPDATE "user" SET country = ? WHERE id = 'u1'`).run(country);
    return run(tools().setupPayments, {});
  };
  const be = await fresh("BE");
  assert.ok(be.cardId, JSON.stringify(be));
  assert.equal(be.say, "Your Stripe account will be in Belgium (where you live or your business is registered). Say so if that's wrong.");
  assert.match(be.note, /in the same message as the link, not as a question before it \(the country is where they signed up from\)\. Wrong country: decideApproval reject/);
  const card = [...c1.sql.exec("SELECT * FROM card WHERE id = ?", be.cardId)][0] as any;
  assert.equal(JSON.parse(card.payload).country, "BE");
  assert.match(card.body, /Your Stripe account will be in Belgium \(where you live or your business is registered\)\. OpenPolsia's fee/);
  assert.match(String((await run(tools().setupPayments, {})).error), /to change the country, decideApproval reject it first/);
  assert.equal(JSON.parse(([...c1.sql.exec("SELECT payload FROM card WHERE id = ?", (await fresh(null)).cardId)][0] as any).payload).country, "NL", "nothing known: NL");
  // Signed up from Ghana: a question this once, no refusal
  const gh = await fresh("GH");
  assert.match(String(gh.error), /^Ask where the founder lives or where the business is registered \(they signed up from Ghana/);
  // Said by the founder: theirs, and checked
  const said = await fresh("GH");
  assert.ok(said.error);
  c1.sql.exec("UPDATE card SET status = 'rejected' WHERE status IN ('pending', 'sending')");
  assert.equal((await run(tools().setupPayments, { country: "fr" })).say, "Your Stripe account will be in France (where you live or your business is registered). Say so if that's wrong.");
  c1.sql.exec("UPDATE card SET status = 'rejected' WHERE status IN ('pending', 'sending')");
  d1db.prepare("UPDATE stripe_account SET charges_enabled = ? WHERE company_id = 'c1' AND mode = 'live'").run(charges ?? 1);
});

// ---------- Live payments in the client's name (setupPayments for) ----------

d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('cl1', 'u1', 'Client Bakery', 'client-bakery', '2026-01-01')").run();
d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('cl2', 'u1', 'Switch Co', 'switch-co', '2026-01-01')").run();
// Email domains of companies (0064's table, its columns that matter here)
d1db.exec("CREATE TABLE IF NOT EXISTS mail_domain (domain TEXT PRIMARY KEY, company_id TEXT NOT NULL)");
const clientTools = () => stripeTools({ sql: c1.sql, env, companyId: "cl1", slug: () => "client-bakery", apps: c1.apps }) as any;
const clientActions = () => stripeCardActions({ env, sql: c1.sql, companyId: async () => "cl1", stripe: c1.apps.stripe });
const sw = () => stripeCardActions({ env, sql: c1.sql, companyId: async () => "cl2", stripe: c1.apps.stripe });
const liveRow = (company: string) => d1db.prepare("SELECT * FROM stripe_account WHERE company_id = ? AND mode = 'live'").get(company) as any;
const setupPage = (url: string, init: RequestInit = {}) => handlePaymentsSetupLink(new Request(url, { redirect: "manual", ...init }), env, new URL(url));
/** An open invite to the company (members.ts): the client is invited first */
const invite = (company: string, email: string) =>
  d1db
    .prepare("INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, 'member', 'u1', ?, ?)")
    .run(`inv_${company}_${email}`, `h_${company}_${email}`, company, email, new Date().toISOString(), Date.now() + 86400_000);
const linkIn = (text: string) => text.match(/https:\/\/openpolsia\.com\/payments-setup\/opps_[A-Za-z0-9_-]{43}/)?.[0] || "";
let clientLink = "";

await test("setupPayments for: only someone invited or in the team, at a mailbox outside OpenPolsia, never the founder's own address (Gmail dots too)", async () => {
  assert.equal(mailboxKey("Ada.Lovelace+shop@googlemail.com"), "adalovelace@gmail.com");
  assert.ok(sameMailbox("ada.lovelace@gmail.com", "adalovelace@gmail.com"));
  assert.ok(!sameMailbox("ada.lovelace@example.com", "adalovelace@example.com"), "dots count outside Gmail");
  assert.match(String((await run(clientTools().setupPayments, { country: "NL", for: { email: "not-an-email" } })).error), /for\.email/);
  // A client's country can't be guessed: asked
  assert.match(String((await run(clientTools().setupPayments, { for: { email: "klant@example.com" } })).error), /^country: the client's, two letters/);
  assert.match(String((await run(clientTools().setupPayments, { country: "BE", for: { email: "klant@example.com" } })).error), /Invite them first \(manageTeam invite with klant@example\.com; role owner hands the company over when they accept\)/);
  assert.match(String((await run(clientTools().setupPayments, { country: "BE", for: { email: "Founder@Acme.example" } })).error), /is your own address/);
  // Mail that comes into OpenPolsia: the companies' addresses, any company's email domain, domains bought here
  d1db.prepare("INSERT INTO mail_domain (domain, company_id) VALUES ('beta-shop.com', 'c2')").run();
  d1db.prepare(
    "INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_x', 'bought-here.com', 'c2', 'u2', 1, 'registered', 1, 1, 1, '{}', '', '', '')"
  ).run();
  for (const email of ["client-bakery@openpolsia.app", "kim@acme.firmkit.cloud", "kim@beta-shop.com", "kim@mail.beta-shop.com", "kim@bought-here.com"]) {
    invite("cl1", email);
    const r = await run(clientTools().setupPayments, { country: "BE", for: { email } });
    assert.match(String(r.error), /use an address the client reads outside OpenPolsia \(e\.g\. their personal or existing work email\)/, email);
  }
  assert.equal(cardsOf(STRIPE_ONBOARD_ACTION).filter((c) => c.status === "pending").length, 0, "no card for any of them");
});

await test("setupPayments for a client: the owner's card emails the client our link (never the founder); an account made for them, with their email", async () => {
  invite("cl1", "klant@example.com");
  const out = await run(clientTools().setupPayments, { country: "be", for: { email: "Klant@Example.com ", name: "Kim Klant" } });
  assert.ok(out.cardId, JSON.stringify(out));
  assert.match(out.note, /never shown here/);
  const card = [...c1.sql.exec("SELECT * FROM card WHERE id = ?", out.cardId)][0] as any;
  assert.equal(card.title, "Take payments in Kim Klant's name: we email them Stripe's verification");
  const payload = JSON.parse(card.payload);
  assert.deepEqual([payload.country, payload._for_email, payload._for_name, payload._action], ["BE", "klant@example.com", "Kim Klant", STRIPE_ONBOARD_ACTION]);
  assert.match(String((await run(clientTools().setupPayments, { country: "BE", for: { email: "klant@example.com" } })).error), /already waiting/);
  const n = emails.length;
  const done = (await clientActions()[STRIPE_ONBOARD_ACTION](payload)) as any;
  assert.equal(done.reply, undefined, "no link for the founder");
  assert.match(done.result, /We emailed klant@example\.com the link to Stripe's verification .*on a Stripe account made for them; you don't see their details/);
  assert.ok(!/payments-setup/.test(done.result));
  c1.sql.exec("UPDATE card SET status = 'approved' WHERE id = ?", out.cardId);
  // The live account: Express as always, the client's email prefilled, tagged for them
  const create = calls.filter((c) => c.method === "POST" && c.path === "/v1/accounts" && c.headers.authorization === "Bearer sk_live_platform").pop()!;
  assert.equal(create.body.get("email"), "klant@example.com");
  assert.equal(create.body.get("country"), "BE");
  assert.equal(create.body.get("controller[stripe_dashboard][type]"), "express");
  assert.equal(create.body.get("metadata[openpolsia_company]"), "cl1");
  assert.match(create.body.get("metadata[openpolsia_for]")!, /^[0-9a-f]{24}$/);
  assert.match(create.headers["idempotency-key"], /^openpolsia-account-cl1-live-BE-for-[0-9a-f]{24}$/);
  const row = liveRow("cl1");
  assert.deepEqual(
    [row.created_for_email, row.onboarding_for_email, row.onboarding_for_name, row.onboarding_invited_by, row.onboarding_opened_at, row.onboarded_by_email],
    ["klant@example.com", "klant@example.com", "Kim Klant", "u1", null, null]
  );
  // The email: to the client, from us, naming the company, who invited them, who runs it until the handover, the fee, /privacy
  const sent = emails.slice(n);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["klant@example.com"]);
  assert.equal(sent[0].subject, "Set up payments for Client Bakery");
  // A letter from the one who builds it (PlatformEmail.sentFor): their name in From; their
  // address isn't verified here, so no Reply-To and no "reply" line
  assert.equal(sent[0].from, '"Ada Founder via OpenPolsia" <noreply@openpolsia.com>');
  assert.equal(sent[0].reply_to, undefined);
  assert.match(sent[0].text, /Questions: ask Ada Founder\. Don't know them\? Ignore this email\.\n\nSent by OpenPolsia for Ada Founder$/);
  assert.doesNotMatch(sent[0].html, /<img|<table/, "a plain letter");
  assert.match(sent[0].text, /^Hi Kim,/);
  assert.match(sent[0].text, /Ada Founder \(founder@acme\.example\) is building Client Bakery for you/);
  assert.match(sent[0].text, /You become the holder of its Stripe account, and payouts go to your bank account\./);
  assert.match(sent[0].text, /Until Ada Founder hands the business over to you, Ada Founder runs it: prices, refunds and the checkout on its website\. OpenPolsia keeps a fee of /);
  assert.match(sent[0].text, /Ada Founder doesn't see these details/);
  assert.match(sent[0].text, /How we handle your details: https:\/\/openpolsia\.com\/privacy\./);
  clientLink = linkIn(sent[0].text);
  assert.ok(clientLink);
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_setup_link WHERE company_id = 'cl1' AND revoked_at IS NULL").get()!.n, 1);
});

await test("the client's page: no sign-in; its button makes a fresh Stripe link each time; Stripe's return reads the status at most every 30 seconds", async () => {
  const page = await setupPage(clientLink);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Set up payments for Client Bakery/);
  assert.match(html, /they run it: prices, refunds and the checkout/);
  assert.match(html, /<form method="post" action="\/payments-setup\/opps_/);
  assert.equal(liveRow("cl1").onboarding_opened_at, null, "only looking opens nothing");
  const before = calls.length;
  const go = await setupPage(clientLink, { method: "POST" });
  assert.equal(go.status, 303);
  assert.match(go.headers.get("location")!, /^https:\/\/connect\.stripe\.com\/setup\/e\/acct_live\d+\/x$/);
  const link = calls.slice(before).find((c) => c.path === "/v1/account_links")!;
  assert.equal(link.body.get("account"), liveRow("cl1").account_id);
  assert.equal(link.body.get("return_url"), `${clientLink}?done=1`);
  assert.equal(link.body.get("refresh_url"), clientLink, "an expired Stripe link comes back here for a fresh one");
  assert.ok(liveRow("cl1").onboarding_opened_at, "opened");
  assert.equal((await setupPage(clientLink, { method: "POST" })).status, 303, "again: a fresh one");
  assert.equal((await setupPage("https://openpolsia.com/payments-setup/opps_" + "x".repeat(43))).status, 404);
  assert.equal((await setupPage("https://openpolsia.com/payments-setup/nope")).status, 404);
  // Back from Stripe: read again only when the row is 30 seconds old
  const reads = () => calls.filter((c) => c.method === "GET" && c.path === `/v1/accounts/${liveRow("cl1").account_id}`).length;
  d1db.prepare("UPDATE stripe_account SET updated_at = ? WHERE company_id = 'cl1' AND mode = 'live'").run(new Date().toISOString());
  let r0 = reads();
  assert.match(await (await setupPage(`${clientLink}?done=1`)).text(), /Continue with Stripe/);
  assert.equal(reads(), r0, "just read: not again");
  d1db.prepare("UPDATE stripe_account SET updated_at = ? WHERE company_id = 'cl1' AND mode = 'live'").run(new Date(Date.now() - 60_000).toISOString());
  await setupPage(`${clientLink}?done=1`);
  assert.equal(reads(), r0 + 1, "a minute old: read");
});

await test("once the client opened Stripe, the form is theirs: the founder's own-name setup and another client are refused", async () => {
  assert.match(String((await run(clientTools().setupPayments, { country: "BE" })).error), /sent to klant@example\.com, who opened it: it stays theirs/);
  const own = (await clientActions()[STRIPE_ONBOARD_ACTION]({ country: "BE" })) as any;
  assert.match(own.error, /who opened it/);
  assert.equal(own.close, true);
  invite("cl1", "other@example.com");
  assert.match(String((await run(clientTools().setupPayments, { country: "BE", for: { email: "other@example.com" } })).error), /sent to klant@example\.com, who opened it/);
  // The same client again: the same account, a new link; the old one stops
  const acct = liveRow("cl1").account_id;
  const again = (await clientActions()[STRIPE_ONBOARD_ACTION]({ country: "BE", _for_email: "klant@example.com", _for_name: "Kim Klant" })) as any;
  assert.match(again.result, /We emailed klant@example\.com/);
  assert.doesNotMatch(again.result, /closed/);
  assert.equal(liveRow("cl1").account_id, acct);
  assert.equal((await setupPage(clientLink)).status, 410, "the older link is revoked");
  clientLink = linkIn(emails.at(-1).text);
  assert.ok(liveRow("cl1").onboarding_opened_at, "still opened (same person)");
});

await test("a client always gets an account made for them: the founder's unfinished one, or another client's, is replaced and retired at Stripe, never reused", async () => {
  // The founder started in their own name (entered their bank, say) and never finished
  const ownCard = (await sw()[STRIPE_ONBOARD_ACTION]({ country: "NL" })) as any;
  assert.match(ownCard.reply.url, /^https:\/\/connect\.stripe\.com\//);
  const founders = liveRow("cl2").account_id;
  assert.equal(liveRow("cl2").created_for_email, null);
  invite("cl2", "first@example.com");
  invite("cl2", "second@example.com");
  const r1 = (await sw()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "first@example.com" })) as any;
  assert.match(r1.result, /the earlier one, never finished, is closed/);
  const firsts = liveRow("cl2").account_id;
  assert.notEqual(firsts, founders, "a fresh account for the client");
  assert.equal(accounts.has(founders), false, "the founder's unfinished account deleted at Stripe");
  assert.equal(liveRow("cl2").created_for_email, "first@example.com");
  // Another client before anyone opened it: again a fresh one
  await sw()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "second@example.com" });
  assert.notEqual(liveRow("cl2").account_id, firsts);
  assert.equal(accounts.has(firsts), false);
  assert.deepEqual([liveRow("cl2").created_for_email, liveRow("cl2").onboarding_for_email], ["second@example.com", "second@example.com"]);
  // The founder's own name after all (nobody opened it): an account made for the founder, the client's retired
  const seconds = liveRow("cl2").account_id;
  const mine = (await sw()[STRIPE_ONBOARD_ACTION]({ country: "NL" })) as any;
  assert.match(mine.reply.url, /^https:\/\/connect\.stripe\.com\//);
  assert.notEqual(liveRow("cl2").account_id, seconds);
  assert.equal(accounts.has(seconds), false);
  assert.deepEqual([liveRow("cl2").created_for_email, liveRow("cl2").onboarding_for_email], [null, null]);
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_setup_link WHERE company_id = 'cl2' AND revoked_at IS NULL").get()!.n, 0, "the client's link stopped");
  // Read fresh from Stripe first: the founder submitted a moment ago (our row behind): never taken over
  const now = liveRow("cl2").account_id;
  accounts.get(now).details_submitted = true;
  invite("cl2", "third@example.com");
  const late = (await sw()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "third@example.com" })) as any;
  assert.match(late.error, /in the founder's own name already/);
  assert.equal(liveRow("cl2").account_id, now);
  assert.equal(accounts.has(now), true, "not retired");
});

await test("the client's links are capped: 5 a day per company, 3 a day per recipient", async () => {
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('cl3', 'u1', 'Cap Co', 'cap-co', '2026-01-01')").run();
  const cap = () => stripeCardActions({ env, sql: c1.sql, companyId: async () => "cl3", stripe: c1.apps.stripe });
  invite("cl3", "same@example.com");
  for (let i = 0; i < 3; i++) assert.match(((await cap()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "same@example.com" })) as any).result, /We emailed same@example\.com/);
  assert.match(((await cap()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "same@example.com" })) as any).error, /Limit: 3 payment set-up emails a day to same@example\.com/);
  invite("cl3", "next@example.com");
  await cap()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "next@example.com" });
  invite("cl3", "late@example.com");
  assert.match(((await cap()[STRIPE_ONBOARD_ACTION]({ country: "NL", _for_email: "late@example.com" })) as any).error, /Limit: 5 payment set-up emails a day/);
});

await test("Stripe reports the client's details submitted: onboarded_by_email records the address the link went to, only on their account after they opened our page", async () => {
  const acct = liveRow("cl1").account_id;
  // Not opened (the founder entered the details through some other way): nothing recorded
  d1db.prepare("UPDATE stripe_account SET onboarding_opened_at = NULL WHERE company_id = 'cl1' AND mode = 'live'").run();
  accounts.get(acct).details_submitted = true;
  accounts.get(acct).charges_enabled = true;
  accounts.get(acct).requirements.currently_due = [];
  await sendEvent("live", { id: "evt_client_notopened", type: "account.updated", account: acct, livemode: true, data: { object: { ...accounts.get(acct) } } });
  assert.equal(liveRow("cl1").onboarded_by_email, null);
  // Opened from our page: recorded
  d1db.prepare("UPDATE stripe_account SET onboarding_opened_at = ? WHERE company_id = 'cl1' AND mode = 'live'").run(new Date().toISOString());
  const res = await sendEvent("live", { id: "evt_client_done", type: "account.updated", account: acct, livemode: true, data: { object: { ...accounts.get(acct) } } });
  assert.equal(res.status, 200);
  const row = liveRow("cl1");
  assert.equal(row.details_submitted, 1);
  assert.equal(row.onboarded_by_email, "klant@example.com");
  // Done and nothing due: the client's link stops, its page says so
  assert.equal(d1db.prepare("SELECT COUNT(*) AS n FROM stripe_setup_link WHERE company_id = 'cl1' AND revoked_at IS NULL").get()!.n, 0);
  const donePage = await setupPage(clientLink);
  assert.equal(donePage.status, 410);
  assert.match(await donePage.text(), /Payments for Client Bakery are set up/);
  // The founder's own name: refused; the client again: fine; anyone else: refused
  assert.match(String((await run(clientTools().setupPayments, { country: "BE" })).error), /Live payments are in klant@example\.com's name/);
  assert.match(String((await run(clientTools().setupPayments, { country: "BE", for: { email: "other@example.com" } })).error), /Stripe verified klant@example\.com/);
  assert.ok((await run(clientTools().setupPayments, { country: "BE", for: { email: "KLANT@example.com" } })).cardId);
  c1.sql.exec("UPDATE card SET status = 'rejected' WHERE json_extract(payload, '$._for_email') = 'klant@example.com' AND status = 'pending'");
  const s = await run(clientTools().stripeStatus);
  assert.match(s.liveInNameOf, /^klant@example\.com \(they verified with Stripe through the link we emailed them; we can't check who filled it in beyond that address\)/);
  // A second account.updated never moves it to someone else
  d1db.prepare("UPDATE stripe_account SET onboarding_for_email = 'other@example.com' WHERE company_id = 'cl1' AND mode = 'live'").run();
  await sendEvent("live", { id: "evt_client_again", type: "account.updated", account: acct, livemode: true, data: { object: { ...accounts.get(acct) } } });
  assert.equal(liveRow("cl1").onboarded_by_email, "klant@example.com");
  d1db.prepare("UPDATE stripe_account SET onboarding_for_email = 'klant@example.com' WHERE company_id = 'cl1' AND mode = 'live'").run();
});

await test("an account made for the founder never counts as the client's, even with the client's email on it", async () => {
  // The founder's own account (created_for_email NULL) with a client's address set on the row by hand: no record
  const acct = liveRow("cl2").account_id;
  d1db.prepare("UPDATE stripe_account SET onboarding_for_email = 'third@example.com', onboarding_opened_at = ? WHERE company_id = 'cl2' AND mode = 'live'").run(new Date().toISOString());
  await sendEvent("live", { id: "evt_founder_acct", type: "account.updated", account: acct, livemode: true, data: { object: { ...accounts.get(acct), details_submitted: true } } });
  assert.equal(liveRow("cl2").onboarded_by_email, null);
});

await test("stripeEvents and stripeTestEvent: recent events with each app's delivery, and a test event to a preview", async () => {
  const ev = await run(tools().stripeEvents, { app: "shop", limit: 10 });
  assert.ok(ev.events.some((e: any) => e.id === "evt_pay1" && e.mode === "test"));
  assert.ok(ev.deliveries.length && ev.deliveries.every((d: any) => d.app === "shop"));
  assert.ok(ev.deliveries.some((d: any) => d.httpStatus === 200 && d.status === "delivered"));
  const t = await run(tools().stripeTestEvent, { app: "shop", type: "charge.succeeded" });
  assert.match(t.sent, /^evt_/);
  assert.equal(t.status, 200);
});

await test("stripeBranding: test mode changes at once; live waits for the founder's card, then applies", async () => {
  c1.write("apps/site/images/logo.png", Buffer.from("\x89PNG fake image bytes").toString("base64"));
  assert.match(String((await run(tools().stripeBranding, { primaryColor: "blue" })).error), /colour/);
  assert.match(String((await run(tools().stripeBranding, { statementDescriptor: "AB" })).error), /5-22/);
  assert.match(String((await run(tools().stripeBranding, { icon: "nope.png" })).error), /No image named/);
  const input = { businessName: "Acme Shop", icon: "apps/site/images/logo.png", primaryColor: "#112233", statementDescriptor: "ACME SHOP" };
  const liveAcct = acctOf("c1", "live");
  const n = calls.filter((x) => x.path === `/v1/accounts/${liveAcct}`).length;
  const out = await run(tools().stripeBranding, input);
  assert.equal(out.results.test, "updated");
  assert.match(out.results.live, /waiting for the founder's approval \(card/);
  assert.equal(calls.filter((x) => x.path === `/v1/accounts/${liveAcct}`).length, n, "nothing live before approval");
  const up = uploads[uploads.length - 1];
  assert.equal(up.purpose, "business_icon");
  assert.equal(up.account, acctOf("c1", "test"));
  const c = lastCall();
  assert.equal(c.path, `/v1/accounts/${acctOf("c1", "test")}`);
  assert.equal(c.body.get("settings[branding][icon]"), `file_${uploads.length}`);
  assert.equal(c.body.get("settings[branding][primary_color]"), "#112233");
  assert.equal(c.body.get("settings[payments][statement_descriptor]"), "ACME SHOP");
  assert.equal(c.body.get("business_profile[name]"), "Acme Shop");
  const card = cardsOf(STRIPE_BRANDING_ACTION).pop();
  const done = (await actions()[STRIPE_BRANDING_ACTION](JSON.parse(card.payload))) as any;
  assert.match(done.result, /live Stripe pages/);
  const lc = lastCall();
  assert.equal(lc.path, `/v1/accounts/${liveAcct}`);
  assert.equal(lc.headers.authorization, "Bearer sk_live_platform");
  assert.equal(lc.body.get("business_profile[name]"), "Acme Shop");
  assert.equal(uploads[uploads.length - 1].account, liveAcct);
});

await test("stripeBranding: the support phone, email, page and website are set and shown; a phone copied from another company is replaced, never cleared", async () => {
  const live = acctOf("c1", "live");
  // Stripe's reuse of the founder's details copied the other company's
  accounts.get(live).business_profile = { ...accounts.get(live).business_profile, support_phone: "+31600000000", support_email: "help@other.example" };
  const posts = () => calls.filter((x) => x.method === "POST" && x.path.startsWith("/v1/accounts/")).length;
  const n = posts();
  const seen = await run(tools().stripeBranding, {});
  assert.equal(seen.shown.live.supportPhone, "+31600000000");
  assert.equal(seen.shown.live.businessName, "Acme Shop");
  assert.equal(posts(), n, "only read");
  for (const [bad, why] of [[{ supportPhone: "0612345678" }, /supportPhone/], [{ supportEmail: "nobody" }, /supportEmail/], [{ supportUrl: "javascript:alert(1)" }, /supportUrl/], [{ website: "example" }, /website/], [{ website: "" }, /not cleared/], [{ supportPhone: "" }, /cannot be unset/]] as const) {
    assert.match(String((await run(tools().stripeBranding, bad)).error), why);
  }
  assert.equal(posts(), n, "nothing sent for a wrong value");
  // The founder's agent: at once, also live, with what Stripe has then
  const out = await run(tools({ founderDriving: true }).stripeBranding, { supportPhone: "+31 20 123 4567", supportEmail: "help@acme.example", supportUrl: "https://acme.example/help", website: "https://acme.example" });
  assert.deepEqual(out.results, { test: "updated", live: "updated" });
  assert.deepEqual([out.shown.live.supportPhone, out.shown.live.supportEmail, out.shown.live.supportUrl, out.shown.live.website], ["+31 20 123 4567", "help@acme.example", "https://acme.example/help", "https://acme.example"]);
  assert.equal(lastCall().body.get("business_profile[support_phone]"), "+31 20 123 4567");
  assert.equal(lastCall().body.has("business_profile[name]"), false, "nothing else is touched");
  // Waiting for a card: clearing survives the card
  await run(tools().stripeBranding, { supportEmail: "" });
  const card = cardsOf(STRIPE_BRANDING_ACTION).pop();
  await actions()[STRIPE_BRANDING_ACTION](JSON.parse(card.payload));
  assert.equal(accounts.get(live).business_profile.support_email, null);
});

await test("which live requests need approval: the AI's live key (all writes but a few creations) and apps' live keys (the money-moving set, customer money params)", () => {
  const ai = (m: string, p: string, body = "") => liveApprovalNeeded("ai_live", m, p, [new URLSearchParams(body)]);
  const app = (m: string, p: string, body = "") => liveApprovalNeeded("app:shop:production", m, p, [new URLSearchParams(body)]);
  for (const [m, p] of [["GET", "/v1/charges"], ["GET", "/v1/checkout/sessions"], ["POST", "/v1/products"], ["POST", "/v1/prices"], ["POST", "/v1/customers"], ["POST", "/v1/checkout/sessions"], ["POST", "/v1/payment_links"], ["POST", "/v1/setup_intents"]]) {
    assert.equal(ai(m, p), false, `AI free: ${m} ${p}`);
    assert.equal(app(m, p), false, `app free: ${m} ${p}`);
  }
  // Changing or turning off a payment link still waits (it's not making one)
  for (const [m, p] of [["POST", "/v1/refunds"], ["POST", "/v1/prices/price_1"], ["POST", "/v1/payment_links/plink_1"], ["POST", "/v1/payment_intents"], ["POST", "/v1/subscriptions"]]) {
    assert.equal(ai(m, p), true, `AI gated: ${m} ${p}`);
  }
  // Apps take payments themselves; the money-moving set waits for the founder
  assert.equal(app("POST", "/v1/payment_intents"), false);
  assert.equal(app("POST", "/v1/subscriptions"), false);
  for (const [m, p] of [
    ["POST", "/v1/refunds"],
    ["POST", "/v1/refunds/re_1/cancel"],
    ["POST", "/v1/payment_intents/pi_1/cancel"],
    ["POST", "/v1/payment_intents/pi_1/capture"],
    ["POST", "/v1/invoices/in_1/void"],
    ["POST", "/v1/invoices/in_1/pay"],
    ["POST", "/v1/invoices/in_1/send"],
    ["POST", "/v1/invoices/in_1/mark_uncollectible"],
    ["POST", "/v1/subscriptions/sub_1"],
    ["DELETE", "/v1/subscriptions/sub_1"],
    ["POST", "/v1/coupons"],
    ["POST", "/v1/promotion_codes/promo_1"],
    ["POST", "/v1/customers/cus_1/balance_transactions"],
    ["DELETE", "/v1/customers/cus_1/discount"],
    ["POST", "/v1/payment_links/plink_1"]
  ]) {
    assert.equal(app(m, p), true, `app gated: ${m} ${p}`);
  }
  for (const body of ["balance=-500", "coupon=FREE", "promotion_code=promo_1", "discounts[0][coupon]=X", "invoice_settings[default_payment_method]=pm_1", "cash_balance[settings][reconciliation_mode]=manual"]) {
    assert.equal(ai("POST", "/v1/customers", body), true, body);
    assert.equal(app("POST", "/v1/customers/cus_1", body), true, body);
  }
  assert.equal(app("POST", "/v1/customers", "email=a%40b.c&metadata[coupon]=x"), false, "metadata isn't a coupon");
});

await test("live approval for the AI's live key: free creations go through; a refund becomes one card with amounts in money; approving sends it once, never twice", async () => {
  // The AI's keys through the proxy (as the company AI's bash sent them)
  const testKey = (await c1.apps.stripe.aiKey(true))!;
  const liveKey = (await c1.apps.stripe.aiLiveKey(true))!;
  const curl = async (path: string, key: string, body?: string) => {
    const res = await handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }) },
        body
      }),
      env,
      { via: "ai", companyId: "c1", approve: (held, holder) => askApproval({ sql: c1.sql, env, companyId: "c1", slug: "acme" }, held, holder) }
    );
    return { status: res.status, stdout: await res.text() };
  };
  const liveAcct = acctOf("c1", "live");
  let r = await curl("/v1/charges", liveKey);
  assert.equal(r.status, 200, r.stdout);
  assert.equal(lastCall().headers["stripe-account"], liveAcct);
  await curl("/v1/products", liveKey, "name=Box");
  assert.equal(lastCall().path, "/v1/products", "a free live write goes through");
  const before = calls.filter((c) => c.method === "POST").length;
  r = await curl("/v1/refunds", liveKey, "payment_intent=pi_1&amount=500");
  assert.equal(calls.filter((c) => c.method === "POST").length, before, "nothing sent to Stripe");
  assert.match(r.stdout, /approval_required/);
  const cardId = r.stdout.match(/card \(([0-9a-f-]{36})\)/)?.[1];
  assert.ok(cardId, r.stdout);
  r = await curl("/v1/refunds", liveKey, "payment_intent=pi_1&amount=500");
  assert.ok(r.stdout.includes(cardId!), "the same request: the same card");
  const card = [...c1.sql.exec("SELECT * FROM card WHERE id = ?", cardId)][0] as any;
  const p = JSON.parse(card.payload);
  assert.equal(p.request, "POST /v1/refunds");
  assert.match(p.what, /Refund €5\.00 of payment pi_1 \(€80\.00, Starter box\)/);
  assert.match(p.what, /amount = €5\.00/);
  assert.match(card.body, /^The AI wants/);
  assert.ok(!card.payload.includes("opsk_"), "no key on the card");
  // Refused or blocked requests never become cards
  const n = cardsOf(STRIPE_LIVE_REQUEST_ACTION).length;
  r = await curl("/v1/refunds", liveKey, "payment_intent=pi_1&transfer_data[destination]=acct_x");
  assert.match(r.stdout, /isn't allowed here/);
  r = await curl("/v1/payment_methods", liveKey, "customer=cus_platform&payment_method=pm_platform");
  assert.match(r.stdout, /copying a payment method/);
  r = await curl("/v1/transfers", liveKey, "amount=1");
  assert.match(r.stdout, /Moving money/);
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, n);
  // A customer with a balance waits too; a plain one doesn't
  r = await curl("/v1/customers", liveKey, "email=a@b.c&balance=-5000");
  assert.match(r.stdout, /approval_required/);
  await curl("/v1/customers", liveKey, "email=a@b.c");
  assert.equal(lastCall().path, "/v1/customers");
  // The test key isn't gated
  await curl("/v1/refunds", testKey, "payment_intent=pi_1");
  assert.equal(lastCall().headers.authorization, "Bearer sk_test_platform");
  // The founder approves: sent once, live, with its own idempotency key
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  const done = (await actions()[STRIPE_LIVE_REQUEST_ACTION](p)) as any;
  assert.match(done.result, /Done in live mode/);
  const sent = lastCall();
  assert.equal(sent.path, "/v1/refunds");
  assert.equal(sent.headers.authorization, "Bearer sk_live_platform");
  assert.equal(sent.headers["stripe-account"], liveAcct);
  assert.deepEqual(Object.fromEntries(sent.body), { payment_intent: "pi_1", amount: "500" }, "no fee on this payment: no flag");
  assert.match(sent.headers["idempotency-key"], new RegExp(`:approval-${p._ref}$`));
  // Approved again (its answer was lost, days later): never sent twice
  const k = calls.length;
  const again = (await actions()[STRIPE_LIVE_REQUEST_ACTION](p)) as any;
  assert.match(again.result, /Already sent once/);
  assert.equal(calls.length, k);
});

const shopGateway = async () => {
  (c1.apps as any).stripe.noLiveAccountUntil = 0;
  const key = (await appEnv(c1, "shop", "production")).key!;
  assert.match(key, /^opsk_live_/);
  const gw = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c1", app: "shop", tier: "paid" }, waitUntil() {} } });
  const call = (path: string, body: string, method = "POST") =>
    gw.fetch(
      new Request(`https://${STRIPE_API_HOST}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
        ...(method === "POST" ? { body } : {})
      })
    );
  const trial = (i: number, days: number | string = 60, param = "trial_period_days") =>
    call("/v1/checkout/sessions", `mode=subscription&line_items[0][price]=price_1&line_items[0][quantity]=1&customer_email=v${i}%40x.y&subscription_data[${param}]=${days}`);
  const ruleCards = () => cardsOf(STRIPE_APP_RULE_ACTION).filter((c) => JSON.parse(c.payload)._app === "shop");
  const pending = () => ruleCards().filter((c) => c.status === "pending");
  const decide = (id: string, action: "approve" | "reject") => decideCard({ sql: c1.sql, companySlug: "acme" } as any, id, action, undefined, undefined, actions());
  const reset = () => {
    d1db.prepare("DELETE FROM stripe_app_rule").run();
    d1db.prepare("DELETE FROM stripe_app_refusal").run();
    c1.sql.exec(`DELETE FROM card WHERE json_extract(payload, '$._action') = ?`, STRIPE_APP_RULE_ACTION);
  };
  return { call, trial, ruleCards, pending, decide, reset };
};

await test("live approval for apps: a kind of request, not each visitor's: 50 requests make 1 card; approved, that kind passes; another kind asks; revoked, it asks again", async () => {
  const { call, trial, ruleCards, pending, decide, reset } = await shopGateway();
  reset();
  assert.equal((await call("/v1/payment_intents", "amount=1000&currency=eur")).status, 200, "taking a payment is free");
  const posts = calls.filter((c) => c.method === "POST").length;
  // 50 visitors, each a sign-up with a 60-day trial (a different customer email each)
  for (let i = 0; i < 50; i++) {
    const r = await trial(i);
    assert.equal(r.status, 403);
    const j = (await r.json()) as any;
    assert.equal(j.error.code, "approval_required");
    if (i === 0) assert.match(j.error.message, /would let shop give free trials of up to 60 days, for every customer/);
  }
  assert.equal(calls.filter((c) => c.method === "POST").length, posts, "nothing sent to Stripe");
  assert.equal(ruleCards().length, 1, "one card for the kind, not one per visitor");
  const card = ruleCards()[0];
  const p = JSON.parse(card.payload);
  assert.equal(p.asked, 50);
  assert.equal(card.title, "Your app shop wants to give free trials of up to 60 days");
  assert.equal(p.allows, "give free trials of up to 60 days");
  assert.match(card.body, /^Allow shop to give free trials of up to 60 days, for every customer\? This is for this app, including future versions of it, until you revoke it in the Payments section/);
  assert.match(p.example, /^POST \/v1\/checkout\/sessions\n/);
  assert.match(p.example, /subscription_data\[trial_period_days\] = 60/);
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).filter((c) => JSON.parse(c.payload)._holder === "app:shop:production").length, 0, "no replay cards for apps");
  // The founder allows it: that kind goes through from now on, nothing replayed
  const done = (await decide(card.id, "approve")) as any;
  assert.match(done.card.result, /shop can send this kind/);
  assert.equal(calls.filter((c) => c.method === "POST").length, posts, "approving sends nothing");
  assert.equal((await trial(51)).status, 200);
  assert.equal(lastCall().path, "/v1/checkout/sessions");
  assert.equal(lastCall().headers["stripe-account"], acctOf("c1", "live"));
  // Another kind still asks: a longer trial, a refund
  assert.equal((await trial(52, 365)).status, 403);
  assert.equal((await call("/v1/refunds", "payment_intent=pi_2&amount=1000")).status, 403);
  assert.equal(pending().length, 2);
  assert.ok(pending().some((c) => JSON.parse(c.payload).allows === "give free trials of up to 365 days"));
  const refund = pending().find((c) => /refund/.test(c.title))!;
  assert.equal(refund.title, "Your app shop wants to refund any payment, in full or in part, up to the daily refund limit");
  assert.match(JSON.parse(refund.payload).example, /Refund €10\.00 of payment pi_2/);
  // stripeStatus lists the rule
  const s = await paymentsSummary(env, "c1");
  const rule = s.rules.find((r) => r.app === "shop")!;
  assert.equal(rule.allows, "give free trials of up to 60 days");
  assert.equal(rule.request, "POST /v1/checkout/sessions");
  // Revoked: that kind asks again (a new card)
  assert.equal(await revokeAppRules(DB, "c1", { id: rule.id }), 1);
  assert.equal((await trial(53)).status, 403);
  assert.equal(pending().filter((c) => JSON.parse(c.payload).allows === "give free trials of up to 60 days").length, 1);
  // A deleted app's rules go
  await allowAppKind(DB, "c1", "shop", rule.kind);
  await c1.apps.stripe.revokeApp("shop");
  assert.equal((await paymentsSummary(env, "c1")).rules.filter((r) => r.app === "shop").length, 0);
  reset();
});

await test("live approval for apps: each gated request says plainly everything an approval allows", async () => {
  const why = (method: string, path: string, body = "") => liveApprovalReasons("app:shop:production", method, path, body ? [new URLSearchParams(body)] : []);
  assert.deepEqual(why("POST", "/v1/subscriptions/sub_1", "cancel_at_period_end=true"), ["change, pause or cancel any of your subscriptions (prices, quantities, trials, discounts)"]);
  assert.deepEqual(why("DELETE", "/v1/subscriptions/sub_1"), ["cancel any of your subscriptions right away"]);
  assert.deepEqual(why("POST", "/v1/invoices/in_1/void"), ["void any invoice, so the customer no longer owes it"]);
  assert.deepEqual(why("POST", "/v1/invoices/in_1/mark_uncollectible"), ["write off any invoice as uncollectible"]);
  assert.deepEqual(why("POST", "/v1/customers/cus_1/balance_transactions", "amount=-500&currency=eur"), ["change customers' balances by any amount (credit or debt)"]);
  assert.deepEqual(why("POST", "/v1/invoiceitems", "customer=cus_1&amount=-500&currency=eur"), ["add credits (negative amounts) of any size to invoices"]);
  assert.deepEqual(why("POST", "/v1/customers", "email=a%40b.c&balance=-1000"), ["set customers' balances to any amount (credit or debt)"]);
  assert.match(why("POST", "/v1/coupons", "percent_off=100&duration=forever")[0], /^create coupons of any size \(up to 100% off, forever\), usable on any number of sign-ups unless limited$/);
  assert.equal(approvalKind("POST", "/v1/invoices/in_1/void", why("POST", "/v1/invoices/in_1/void")), "POST /v1/invoices/:id/void: void any invoice, so the customer no longer owes it");
  assert.deepEqual(why("POST", "/v1/payment_intents", "amount=1000&currency=eur"), [], "taking a payment is free");
  for (const [m, path] of [
    ["POST", "/v1/refunds"],
    ["POST", "/v1/refunds/re_1/cancel"],
    ["POST", "/v1/payment_intents/pi_1/cancel"],
    ["POST", "/v1/payment_intents/pi_1/capture"],
    ["POST", "/v1/payment_intents/pi_1/increment_authorization"],
    ["POST", "/v1/invoices/in_1/pay"],
    ["POST", "/v1/invoices/in_1/send"],
    ["POST", "/v1/subscriptions/sub_1/resume"],
    ["DELETE", "/v1/subscriptions/sub_1/discount"],
    ["POST", "/v1/subscription_items/si_1"],
    ["DELETE", "/v1/subscription_items/si_1"],
    ["POST", "/v1/subscription_schedules/sub_sched_1"],
    ["POST", "/v1/subscription_schedules/sub_sched_1/cancel"],
    ["POST", "/v1/subscription_schedules/sub_sched_1/release"],
    ["POST", "/v1/coupons/c_1"],
    ["DELETE", "/v1/coupons/c_1"],
    ["POST", "/v1/promotion_codes"],
    ["POST", "/v1/promotion_codes/promo_1"],
    ["POST", "/v1/customers/cus_1/balance_transactions/cbtxn_1"],
    ["DELETE", "/v1/customers/cus_1/discount"],
    ["POST", "/v1/payment_links/plink_1"],
    ["POST", "/v1/invoices/in_1/add_lines"],
    ["POST", "/v1/invoices/in_1/lines/il_1"]
  ]) {
    const r = why(m, path);
    assert.equal(r.length, 1, `${m} ${path}`);
    assert.ok(r[0].length > 15 && !/this request/.test(r[0]), `${m} ${path}: ${r[0]}`);
  }
});

await test("live approval for apps: trials are whole days, approved by bucket (up to 60/90/180/365 days, then any length); trial_end counts from now", async () => {
  const { call, trial, pending, decide, reset } = await shopGateway();
  reset();
  // Not a number of days: refused outright (test mode too), never a kind
  for (const [param, v] of [
    ["trial_period_days", "sixty"],
    ["trial_period_days", "45.5"],
    ["trial_end", "tomorrow"],
    ["trial_end", "-5"]
  ]) {
    const r = await trial(1, v, param);
    assert.equal(r.status, 400, `${param}=${v}`);
    assert.equal(((await r.json()) as any).error.param, `subscription_data[${param}]`);
  }
  const testKey = (await appEnv(c1, "shop", "preview")).key!;
  const t = await api("POST", "/v1/subscriptions", { key: testKey, via: "app", companyId: "c1", body: "customer=cus_1&items[0][price]=price_1&trial_end=soon" });
  assert.equal(t.status, 400);
  assert.match(((await t.json()) as any).error.message, /trial_end must be a Unix timestamp or "now"/);
  assert.equal(pending().length, 0);
  // Buckets
  const sig = (body: string) => appSignupReasons([new URLSearchParams(body)]);
  assert.deepEqual(sig("trial_period_days=30"), []);
  assert.deepEqual(sig("trial_period_days=31"), ["give free trials of up to 60 days"]);
  assert.deepEqual(sig("trial_period_days=60"), ["give free trials of up to 60 days"]);
  assert.deepEqual(sig("trial_period_days=61"), ["give free trials of up to 90 days"]);
  assert.deepEqual(sig("trial_period_days=365"), ["give free trials of up to 365 days"]);
  assert.deepEqual(sig("trial_period_days=366"), ["give free trials longer than a year (of any length)"]);
  assert.deepEqual(sig("trial_end=now"), []);
  const inDays = (d: number) => Math.floor(Date.now() / 1000) + d * 86400;
  assert.deepEqual(sig(`trial_end=${inDays(50)}`), ["give free trials of up to 60 days"]);
  // trial_end a day later still lands in the same bucket (the kind is stable over time)
  assert.deepEqual(appSignupReasons([new URLSearchParams(`trial_end=${inDays(50)}`)], Date.now() + 86400000), ["give free trials of up to 60 days"]);
  // An approved bucket allows anything up to it, not past it
  assert.equal((await trial(2, 75)).status, 403);
  const c90 = pending()[0];
  assert.equal(JSON.parse(c90.payload).allows, "give free trials of up to 90 days");
  await decide(c90.id, "approve");
  assert.equal((await trial(3, 45)).status, 200, "45 days: within the 90-day rule");
  assert.equal((await trial(4, 90)).status, 200);
  assert.equal((await trial(5, inDays(80), "trial_end")).status, 200, "a trial_end 80 days ahead");
  assert.equal((await trial(6, 120)).status, 403, "past the bucket asks");
  assert.equal(JSON.parse(pending()[0].payload).allows, "give free trials of up to 180 days");
  assert.equal((await trial(7, 1000)).status, 403);
  assert.ok(pending().some((c) => JSON.parse(c.payload).allows === "give free trials longer than a year (of any length)"));
  reset();
  void call;
});

await test("live approval for apps: after a no the kind isn't asked again for 7 days; the Payments section shows it with Allow, the 403 and stripeStatus say so", async () => {
  const { trial, ruleCards, pending, decide, reset } = await shopGateway();
  reset();
  assert.equal((await trial(1)).status, 403);
  const card = pending()[0];
  await decide(card.id, "reject");
  const n = ruleCards().length;
  const r = await trial(2);
  assert.equal(r.status, 403);
  const msg = ((await r.json()) as any).error.message as string;
  const until = new Date(Date.now() + 7 * 86400000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  assert.match(msg, new RegExp(`said no to this kind of request; it isn't asked about again until ${until}`));
  assert.match(msg, /allow it in the Payments section/);
  assert.equal(ruleCards().length, n, "no new card");
  // The summary and stripeStatus
  const s = await paymentsSummary(env, "c1");
  assert.equal(s.refused.length, 1);
  const st = await run(tools().stripeStatus);
  assert.match(st.appApprovals.refused[0], new RegExp(`^shop may not give free trials of up to 60 days \\(POST /v1/checkout/sessions\\); not asked again until ${until}`));
  // A rejection hook can't be approved as a card of its own
  const hook = createCard(c1.sql, "acme", { kind: "decision", title: "x", body: "y", payload: { _action: STRIPE_APP_RULE_ACTION + CARD_REJECTED, _app: "shop", _kind: "k" } }, "operator", { allowAction: true }) as any;
  assert.match(((await decide(hook.card.id, "approve")) as any).error, /can't be approved here/);
  c1.sql.exec("DELETE FROM card WHERE id = ?", hook.card.id);
  // The founder allows it from the Payments section
  assert.equal(await allowRefusedAppKind(DB, "c2", s.refused[0].id), false, "another company's refusal: not found");
  assert.equal(await allowRefusedAppKind(DB, "c1", s.refused[0].id), true);
  const after = await paymentsSummary(env, "c1");
  assert.equal(after.refused.length, 0);
  assert.equal(after.rules[0].allows, "give free trials of up to 60 days");
  assert.equal((await trial(3)).status, 200);
  // An expired refusal asks again
  reset();
  await refuseAppKind(DB, "c1", "shop", after.rules[0].kind, new Date(Date.now() - 1000));
  assert.equal((await trial(4)).status, 403);
  assert.equal(pending().length, 1);
  reset();
});

await test("live approval for apps: one live rule per kind, also when approved twice at once; a revoked one can be allowed again", async () => {
  const kind = "POST /v1/refunds: refund any payment, in full or in part, up to the daily refund limit";
  d1db.prepare("DELETE FROM stripe_app_rule").run();
  const p = { _app: "shop", _kind: kind };
  await Promise.all([actions()[STRIPE_APP_RULE_ACTION](p), actions()[STRIPE_APP_RULE_ACTION](p), allowAppKind(DB, "c1", "shop", kind)]);
  const live = () => (d1db.prepare("SELECT COUNT(*) AS n FROM stripe_app_rule WHERE company_id = 'c1' AND app = 'shop' AND revoked_at IS NULL").get() as any).n;
  assert.equal(live(), 1);
  assert.throws(() => d1db.prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('x', 'c1', 'shop', ?, 'now')").run(kind), /UNIQUE/);
  await revokeAppRules(DB, "c1", { app: "shop" });
  assert.equal(live(), 0);
  await allowAppKind(DB, "c1", "shop", kind);
  assert.equal(live(), 1);
  d1db.prepare("DELETE FROM stripe_app_rule").run();
});

await test("coupon and promotion code cards say what they give and that, without max_redemptions, apps can use them on any number of sign-ups", async () => {
  const a = await describeHeld(env, null, { method: "POST", path: "/v1/coupons", query: "", body: "percent_off=20&duration=once" });
  assert.equal(a[0], "Coupon: 20% off, once.");
  assert.match(a[1], /^No limit: once approved, apps can apply it to any number of sign-ups/);
  const b = await describeHeld(env, null, { method: "POST", path: "/v1/coupons", query: "", body: "amount_off=500&currency=eur&duration=repeating&duration_in_months=3&max_redemptions=5" });
  assert.equal(b[0], "Coupon: €5.00 off, for 3 months.");
  assert.equal(b[1], "It can be used at most 5 times.");
  assert.ok(b.includes("amount_off = €5.00"));
  const c = await describeHeld(env, null, { method: "POST", path: "/v1/coupons", query: "", body: "percent_off=100&duration=forever" });
  assert.equal(c[0], "Coupon: 100% off, on every payment, forever.");
  const d = await describeHeld(env, null, { method: "POST", path: "/v1/promotion_codes", query: "", body: "coupon=LAUNCH&code=SPRING" });
  assert.equal(d[0], "Promotion code SPRING for coupon LAUNCH.");
  assert.match(d[1], /any number of sign-ups/);
});

await test(`live refunds: at most ${LIVE_REFUND_CAP.count} a day per company and about €500 a day per currency, also when approved, also for a paid account`, async () => {
  // c1's owner has paid (a wallet top-up): money limits stay (paid-limits.ts)
  d1db.exec(readFileSync(join(ROOT, "migrations/0055_wallet.sql"), "utf8"));
  d1db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 20000000, 'pi:pi_paid', 'pi_paid', '2026-01-01')`).run();
  forgetPaidAccounts();
  assert.equal(await isPaidCompany(env.DB, "c1"), true);
  const key = (await c1.apps.stripe.aiLiveKey(true))!;
  const refund = async (body: string) =>
    handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}/v1/refunds`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body }),
      env,
      { via: "ai", companyId: "c1", approved: true }
    );
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  for (let i = 0; i < LIVE_REFUND_CAP.count; i++) assert.equal((await refund("payment_intent=pi_1&amount=100")).status, 200);
  const over = await refund("payment_intent=pi_1&amount=100");
  assert.equal(over.status, 403);
  assert.equal(((await over.json()) as any).error.code, "refund_limit");
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  assert.equal((await refund("payment_intent=pi_1&amount=45000")).status, 200);
  assert.equal((await refund("payment_intent=pi_1&amount=6000")).status, 403, "over the amount");
  // Without an amount: what is left of the payment (€80.00) counts
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  assert.equal((await refund("payment_intent=pi_1&amount=43000")).status, 200);
  assert.equal((await refund("payment_intent=pi_1")).status, 403, "43000 + 8000 is over 50000");
});

await test("the founder gets an email for every live refund and dispute (not for test ones)", async () => {
  const live = acctOf("c1", "live");
  const n = emails.length;
  await sendEvent("live", { id: "evt_lref", type: "charge.refunded", account: live, livemode: true, data: { object: { id: "ch_l1", object: "charge", amount: 4000, amount_captured: 4000, amount_refunded: 1500, currency: "eur", description: "Box" }, previous_attributes: { amount_refunded: 0 } } });
  await sendEvent("live", { id: "evt_ldsp", type: "charge.dispute.created", account: live, livemode: true, data: { object: { id: "dp_l1", object: "dispute", charge: "ch_l1", amount: 2500, currency: "eur", reason: "fraudulent", status: "needs_response" } } });
  await sendEvent("test", { id: "evt_tref", type: "charge.refunded", account: acctOf("c1", "test"), livemode: false, data: { object: { id: "ch_t9", object: "charge", amount: 100, amount_refunded: 100, currency: "eur" } } });
  const sent = emails.slice(n);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].to, ["founder@acme.example"]);
  assert.equal(sent[0].subject, "Refund of €15.00 at Acme Shop");
  assert.match(sent[0].text, /€15\.00 of a €40\.00 payment \(Box\) was refunded/);
  assert.equal(sent[0].idempotencyKey, "stripe-evt_lref");
  assert.equal(sent[1].subject, "A customer disputed a payment at Acme Shop");
  assert.match(sent[1].text, /€25\.00.*fraudulent/);
  // Live revenue counts it too
  const s = await paymentsSummary(env, "c1");
  assert.equal(s.revenue.live[0].refunds, 1500);
});

await test("a live payment, refund or dispute starts no Claude routine any more (routine triggers ended 24 Dec): nothing to Anthropic", async () => {
  const live = acctOf("c1", "live");
  anthropicCalls.length = 0;
  const customer = { receipt_email: "ann@customer.example", billing_details: { name: "Ann Smith", email: "ann@customer.example" }, description: "Order for Ann Smith" };
  await sendEvent("live", { id: "evt_rt_pay", type: "charge.succeeded", account: live, livemode: true, data: { object: { id: "ch_rt1", object: "charge", amount: 1250, amount_captured: 1250, captured: true, paid: true, currency: "eur", ...customer } } });
  await sendEvent("live", { id: "evt_rt_dsp", type: "charge.dispute.created", account: live, livemode: true, data: { object: { id: "dp_rt1", object: "dispute", charge: "ch_rt1", amount: 1250, currency: "eur", reason: "fraudulent", status: "needs_response", evidence: { customer_email_address: "ann@customer.example" } } } });
  assert.equal(anthropicCalls.length, 0);
});

await test("data scripts have the app's payment env (the app's own requests run in that sandbox while a script runs); their live calls are the app's", async () => {
  c1.write("apps/dbapp/index.js", `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject {\n  async fetch() { return Response.json({ key: this.env.STRIPE_KEY || null }); }\n}\n`);
  c1.write("apps/dbapp/openpolsia.json", JSON.stringify({ stripe: true }));
  c1.write("apps/dbapp/scripts/setup.js", `export default async function (db, env) { db.exec("CREATE TABLE IF NOT EXISTS seen (k TEXT)"); db.exec("INSERT INTO seen (k) VALUES (?)", String(env.STRIPE_KEY || "none").slice(0, 10)); }`);
  assert.equal((await c1.apps.deploy({ name: "dbapp" }, "acme")).error, undefined);
  const res = await c1.apps.serve("dbapp", "preview", new Request("https://x.example/"));
  const appKey = ((await res.response.json()) as any).key;
  assert.match(appKey, /^opsk_test_/, "the app has its key");
  const out = (await c1.apps.runScript({ app: "dbapp", script: "scripts/setup.js", env: "preview" }, "test", "acme")) as any;
  assert.equal(out.ok, true, JSON.stringify(out));
  const q = (await c1.apps.queryDb({ name: "dbapp", env: "preview", sql: "SELECT k FROM seen" })) as any;
  assert.equal(q.rows[0].k, "opsk_test_", "the script's sandbox has the same STRIPE_KEY");
  const scriptCall = loaderCalls.filter((c) => c.id.includes(":script:")).pop()!;
  assert.equal(scriptCall.code.env.STRIPE_KEY, appKey);
  // The same key: its live calls are gated by the holder app:<name>:production, like the app's
  assert.equal(liveApprovalNeeded("app:dbapp:production", "POST", "/v1/refunds"), true);
});

await test("the first request after deployApp reaches the new version (plain and database apps), with its payment env", async () => {
  const plain = (v: string) => `export default { async fetch(request, env) { const u = new URL(request.url); if (u.pathname === "/buy" && request.method === "POST") return Response.json({ v: "${v}", key: !!env.STRIPE_KEY }); return new Response("nope ${v}", { status: 404 }); } };`;
  c1.write("apps/race/index.js", plain("v1").replace('u.pathname === "/buy"', 'u.pathname === "/old"'));
  c1.write("apps/race/openpolsia.json", JSON.stringify({ stripe: true }));
  await c1.apps.deploy({ name: "race" }, "acme");
  assert.equal((await c1.apps.test({ name: "race", path: "/buy", method: "POST" }, "acme")).status, 404, "v1 has no /buy");
  c1.write("apps/race/index.js", plain("v2"));
  await c1.apps.deploy({ name: "race" }, "acme");
  const t = (await c1.apps.test({ name: "race", path: "/buy", method: "POST" }, "acme")) as any;
  assert.equal(t.status, 200);
  assert.match(t.body, /"v":"v2","key":true/);
  // A database app: its running facet is restarted with the new class
  const cls = (v: string, path: string) =>
    `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject {\n  async fetch(request) { const u = new URL(request.url); if (u.pathname === "${path}") return Response.json({ v: "${v}", key: !!this.env.STRIPE_KEY }); return new Response("nope", { status: 404 }); }\n}\n`;
  c1.write("apps/racedb/index.js", cls("v1", "/old"));
  c1.write("apps/racedb/openpolsia.json", JSON.stringify({ stripe: true }));
  await c1.apps.deploy({ name: "racedb" }, "acme");
  assert.equal((await c1.apps.test({ name: "racedb", path: "/buy", method: "POST" }, "acme")).status, 404);
  c1.write("apps/racedb/index.js", cls("v2", "/buy"));
  await c1.apps.deploy({ name: "racedb" }, "acme");
  const d = (await c1.apps.test({ name: "racedb", path: "/buy", method: "POST" }, "acme")) as any;
  assert.equal(d.status, 200);
  assert.match(d.body, /"v":"v2","key":true/);
});

await test("an app's redirect is its answer: testApp shows a 303 to checkout.stripe.com with its Location (never followed back into the app); webhook deliveries don't follow either", async () => {
  // What the AI's /buy did: a Checkout Session, then a 303 to Stripe; every other path is the app's 404
  const buy = `export default { async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/buy" && request.method === "POST") return Response.redirect("https://checkout.stripe.com/g/pay/cs_test_a1b2", 303);
    if (u.pathname === "/stripe/webhook") return Response.redirect("https://example.com/elsewhere", 302);
    if (u.pathname === "/here") return Response.redirect(new URL("/thanks", request.url).toString(), 302);
    return new Response("This page doesn't exist", { status: 404 });
  } };`;
  c1.write("apps/buyer/index.js", buy);
  c1.write("apps/buyer/openpolsia.json", JSON.stringify({ stripe: { webhook: "/stripe/webhook", events: ["checkout.session.completed"] } }));
  assert.equal((await c1.apps.deploy({ name: "buyer" }, "acme")).error, undefined);
  const t = (await c1.apps.test({ name: "buyer", path: "/buy", method: "POST" }, "acme")) as any;
  assert.equal(t.status, 303, JSON.stringify(t));
  assert.equal(t.location, "https://checkout.stripe.com/g/pay/cs_test_a1b2");
  assert.ok(!/doesn't exist/.test(t.body));
  // A redirect within the app isn't followed either: the 302 and where it points
  const same = (await c1.apps.test({ name: "buyer", path: "/here" }, "acme")) as any;
  assert.equal(same.status, 302);
  assert.match(same.location, /\/thanks$/);
  // A webhook delivery records the app's own status
  const r = await c1.apps.deliverStripeEvent("buyer", "preview", JSON.stringify({ id: "evt_r", type: "checkout.session.completed" }), "acme");
  assert.equal(r.status, 302);
});

await test("parameters are read as Stripe reads them: bracket forms can't slip past, a key sent twice is refused", async () => {
  const app = (m: string, p: string, body: string) => liveApprovalNeeded("app:shop:production", m, p, [new URLSearchParams(body)]);
  for (const body of ["[invoice_settings][default_payment_method]=pm_1", "invoice_settings[ default_payment_method ]=pm_1", "[balance]=-1", "COUPON=x", "[discounts][0][coupon]=x"]) {
    assert.equal(app("POST", "/v1/customers", body), true, body);
  }
  assert.equal(app("POST", "/v1/customers", "metadata[invoice_settings][default_payment_method]=x"), false, "inside metadata: the caller's own");
  // A key twice (Stripe takes the last; checks would read the first)
  const k = (await appEnv(c1, "shop", "preview")).key!;
  const before = calls.length;
  let r = await api("POST", "/v1/refunds", { key: k, body: "payment_intent=pi_1&amount=1&amount=90000" });
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as any).error.param, "amount");
  r = await api("POST", "/v1/refunds?amount=90000", { key: k, body: "payment_intent=pi_1&amount=1" });
  assert.equal(r.status, 400, "once in the query and once in the body");
  r = await api("POST", "/v1/customers", { key: k, body: "email=a%40b.c&[email]=c%40d.e" });
  assert.equal(r.status, 400, "the same parameter written two ways");
  assert.equal(calls.length, before, "none reached Stripe");
  // Lists may repeat
  assert.equal((await api("GET", "/v1/charges?expand[]=data.customer&expand[]=data.invoice", { key: k })).status, 200);
});

await test("apps can't lower what customers pay without approval: credits and discounts on invoices, long trials; the AI's live key waits for them too", () => {
  const app = (m: string, p: string, body = "") => liveApprovalNeeded("app:shop:production", m, p, [new URLSearchParams(body)]);
  const ai = (m: string, p: string, body = "") => liveApprovalNeeded("ai_live", m, p, [new URLSearchParams(body)]);
  const gated: [string, string, string][] = [
    ["POST", "/v1/invoiceitems", "customer=cus_1&amount=-500&currency=eur"],
    ["POST", "/v1/invoiceitems", "customer=cus_1&unit_amount=-500"],
    ["POST", "/v1/invoiceitems", "customer=cus_1&price_data[unit_amount_decimal]=-5"],
    ["POST", "/v1/invoiceitems/ii_1", "amount=-1"],
    ["POST", "/v1/invoiceitems", "customer=cus_1&price=price_1&discounts[0][coupon]=X"],
    ["POST", "/v1/invoices", "customer=cus_1&discounts[0][coupon]=X"],
    ["POST", "/v1/invoices/in_1", "discounts[0][promotion_code]=promo_1"],
    ["POST", "/v1/invoices/in_1/add_lines", "lines[0][amount]=-500"],
    ["POST", "/v1/invoices/in_1/update_lines", "lines[0][id]=il_1"],
    ["POST", "/v1/invoices/in_1/remove_lines", "lines[0][id]=il_1"],
    ["POST", "/v1/invoices/in_1/lines/il_1", "amount=1"],
    ["POST", "/v1/subscriptions", "customer=cus_1&items[0][price]=price_1&trial_period_days=365"],
    ["POST", "/v1/subscriptions", "customer=cus_1&items[0][price]=price_1&trial_end=9999999999"],
    ["POST", "/v1/subscription_schedules", "customer=cus_1&phases[0][items][0][price]=price_1&phases[0][trial_end]=9999999999"]
  ];
  for (const [m, p, body] of gated) {
    assert.equal(app(m, p, body), true, `app: ${p} ${body}`);
    assert.equal(ai(m, p, body), true, `AI: ${p} ${body}`);
  }
  // What apps do to take payments stays free
  for (const [m, p, body] of [
    ["POST", "/v1/invoiceitems", "customer=cus_1&amount=500&currency=eur"],
    ["POST", "/v1/invoices", "customer=cus_1"],
    ["POST", "/v1/subscriptions", "customer=cus_1&items[0][price]=price_1"],
    ["POST", "/v1/subscription_schedules", "customer=cus_1&phases[0][items][0][price]=price_1"],
    ["POST", "/v1/invoiceitems", "customer=cus_1&amount=500&metadata[discounts]=x"]
  ]) {
    assert.equal(app(m, p, body), false, `app free: ${p} ${body}`);
  }
});

await test("sign-ups: apps give existing discounts and trials up to 30 days freely; longer trials and free first periods wait; the AI's checkouts with any of these wait", () => {
  const app = (p: string, body: string) => liveApprovalNeeded("app:shop:production", "POST", p, [new URLSearchParams(body)]);
  const ai = (p: string, body: string) => liveApprovalNeeded("ai_live", "POST", p, [new URLSearchParams(body)]);
  const inDays = (days: number) => String(Math.floor(Date.now() / 1000) + days * 86400);
  const sub = "customer=cus_1&items[0][price]=price_1";
  const cs = "mode=subscription&line_items[0][price]=price_1&line_items[0][quantity]=1&success_url=https%3A%2F%2Fx";
  const pl = "line_items[0][price]=price_1&line_items[0][quantity]=1";
  // A normal SaaS sign-up: no card for the founder per visitor
  for (const [p, body] of [
    ["/v1/checkout/sessions", cs],
    ["/v1/checkout/sessions", `${cs}&subscription_data[trial_period_days]=14`],
    ["/v1/checkout/sessions", `${cs}&subscription_data[trial_end]=${inDays(29)}`],
    ["/v1/checkout/sessions", `${cs}&discounts[0][coupon]=LAUNCH`],
    ["/v1/checkout/sessions", `${cs}&discounts[0][promotion_code]=promo_1`],
    ["/v1/checkout/sessions", `${cs}&allow_promotion_codes=true`],
    ["/v1/checkout/sessions", `${cs}&subscription_data[billing_cycle_anchor]=${inDays(10)}`],
    ["/v1/payment_links", `${pl}&subscription_data[trial_period_days]=30`],
    ["/v1/payment_links", `${pl}&allow_promotion_codes=true`],
    ["/v1/subscriptions", `${sub}&trial_period_days=30`],
    ["/v1/subscriptions", `${sub}&trial_end=now`],
    ["/v1/subscriptions", `${sub}&coupon=LAUNCH`],
    ["/v1/subscriptions", `${sub}&discounts[0][coupon]=LAUNCH`],
    ["/v1/subscriptions", `${sub}&promotion_code=promo_1`],
    ["/v1/subscription_schedules", `customer=cus_1&phases[0][items][0][price]=price_1&phases[0][discounts][0][coupon]=LAUNCH`],
    ["/v1/subscription_schedules", `customer=cus_1&phases[0][items][0][price]=price_1&phases[0][trial_end]=${inDays(20)}`],
    ["/v1/checkout/sessions", `${cs}&metadata[trial_period_days]=999`]
  ]) {
    assert.equal(app(p, body), false, `app free: ${p} ${body}`);
  }
  // Giving more away waits
  for (const [p, body] of [
    ["/v1/checkout/sessions", `${cs}&subscription_data[trial_period_days]=31`],
    ["/v1/checkout/sessions", `${cs}&subscription_data[trial_end]=${inDays(45)}`],
    ["/v1/checkout/sessions", `${cs}&subscription_data[billing_cycle_anchor]=${inDays(25)}&subscription_data[proration_behavior]=none`],
    ["/v1/payment_links", `${pl}&subscription_data[trial_period_days]=90`],
    ["/v1/subscriptions", `${sub}&trial_period_days=60`],
    ["/v1/subscriptions", `${sub}&trial_from_plan=true`],
    ["/v1/subscriptions", `${sub}&billing_cycle_anchor=${inDays(25)}&proration_behavior=none`],
    ["/v1/subscriptions", `${sub}&billing_cycle_anchor_config[day_of_month]=28&proration_behavior=none`],
    ["/v1/subscriptions/sub_1", `trial_end=${inDays(60)}`],
    ["/v1/subscription_schedules", `customer=cus_1&phases[0][items][0][price]=price_1&phases[0][trial]=true&phases[0][iterations]=12`],
    ["/v1/subscription_schedules", `customer=cus_1&phases[0][items][0][price]=price_1&phases[0][trial_end]=${inDays(90)}`]
  ]) {
    assert.equal(app(p, body), true, `app gated: ${p} ${body}`);
  }
  // Coupons and promotion codes themselves are made only through the approval
  assert.equal(liveApprovalNeeded("app:shop:production", "POST", "/v1/coupons", [new URLSearchParams("percent_off=100&duration=forever")]), true);
  assert.equal(liveApprovalNeeded("app:shop:production", "POST", "/v1/promotion_codes", [new URLSearchParams("coupon=LAUNCH")]), true);
  // The AI's live checkouts and payment links: free without a giveaway (a
  // founder needed a card for a plain $1 payment link before); a discount,
  // coupon, promotion code, long trial or free first period waits
  assert.equal(ai("/v1/checkout/sessions", cs), false, "a plain checkout is free for the AI");
  assert.equal(ai("/v1/payment_links", pl), false, "a plain payment link is free for the AI");
  for (const p of ["/v1/checkout/sessions", "/v1/payment_links"]) {
    const base = p === "/v1/payment_links" ? pl : cs;
    for (const extra of [
      "subscription_data[trial_period_days]=7",
      `subscription_data[trial_end]=${inDays(3)}`,
      "subscription_data[billing_cycle_anchor]=1",
      "allow_promotion_codes=false",
      "after_completion[type]=redirect&after_completion[redirect][url]=https%3A%2F%2Fx"
    ]) {
      assert.equal(ai(p, `${base}&${extra}`), false, `AI free: ${p} ${extra}`);
    }
    for (const extra of [
      "discounts[0][coupon]=LAUNCH",
      "[discounts][0][promotion_code]=promo_1",
      "allow_promotion_codes=true",
      "subscription_data[trial_period_days]=31",
      `subscription_data[trial_end]=${inDays(45)}`,
      `subscription_data[billing_cycle_anchor]=${inDays(25)}&subscription_data[proration_behavior]=none`,
      "subscription_data[trial_from_plan]=true"
    ]) {
      assert.equal(ai(p, `${base}&${extra}`), true, `AI gated: ${p} ${extra}`);
    }
  }
  assert.deepEqual(liveApprovalReasons("ai_live", "POST", "/v1/payment_links", [new URLSearchParams(`${pl}&allow_promotion_codes=true`)]), ["a discount, promotion code, long trial or free first period"]);
  // Changing a payment link (prices, trial, discounts, turning it off) still waits
  assert.equal(ai("/v1/payment_links/plink_1", "active=false"), true);
});

await test("the AI's live key makes a payment link without a card; one with a promotion code becomes a card", async () => {
  const key = (await c1.apps.stripe.aiLiveKey(true))!;
  const cardsBefore = cardsOf(STRIPE_LIVE_REQUEST_ACTION).length;
  const send = (body: string) =>
    handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}/v1/payment_links`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body }),
      env,
      { via: "ai", companyId: "c1", approve: (held, holder) => askApproval({ sql: c1.sql, env, companyId: "c1", slug: "acme" }, held, holder) }
    );
  const n = calls.length;
  const plain = await send("line_items[0][price]=price_1&line_items[0][quantity]=1");
  assert.equal(plain.status, 200, "sent to Stripe at once");
  assert.equal(calls.length, n + 1);
  assert.equal(lastCall().path, "/v1/payment_links");
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, cardsBefore, "no card for the founder");
  const promo = await send("line_items[0][price]=price_1&line_items[0][quantity]=1&allow_promotion_codes=true");
  assert.equal(promo.status, 403);
  assert.equal(((await promo.json()) as any).error.code, "approval_required");
  assert.equal(calls.length, n + 1, "not sent");
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, cardsBefore + 1);
});

await test("holdLiveWrites (stripeWrite over MCP): every live write is held, even one the AI's key sends freely; live reads and test mode aren't", async () => {
  const live = (await c1.apps.stripe.aiLiveKey(true))!;
  const test = (await c1.apps.stripe.aiKey(true))!;
  const held: { method: string; path: string; body: string }[] = [];
  const send = (key: string, method: string, path: string, body?: string) =>
    handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body }),
      env,
      { via: "ai", companyId: "c1", holdLiveWrites: true, approve: async (h) => (held.push(h), stripeError(403, "held", { code: "approval_required" })) }
    );
  const n = calls.length;
  assert.equal(liveApprovalNeeded("ai_live", "POST", "/v1/payment_links", [new URLSearchParams("line_items[0][price]=price_1&line_items[0][quantity]=1")]), false, "free for the AI's key");
  assert.equal((await send(live, "POST", "/v1/payment_links", "line_items[0][price]=price_1&line_items[0][quantity]=1")).status, 403);
  assert.equal((await send(live, "DELETE", "/v1/coupons/SPRING")).status, 403);
  assert.deepEqual(held.map((h) => `${h.method} ${h.path} ${h.body}`), ["POST /v1/payment_links line_items%5B0%5D%5Bprice%5D=price_1&line_items%5B0%5D%5Bquantity%5D=1", "DELETE /v1/coupons/SPRING "]);
  assert.equal(calls.length, n, "nothing sent");
  assert.equal((await send(live, "GET", "/v1/charges?limit=1")).status, 200, "a live read goes through");
  assert.equal((await send(test, "POST", "/v1/products", "name=Box")).status, 200, "test mode goes through");
  assert.equal(held.length, 2);
  assert.equal(calls.length, n + 2);
});

await test("stripeRead and stripeWrite: one sender; a read at once in both modes, a test write at once, a live write held as a card and never sent; the proxy's checks first", async () => {
  const ctx = { sql: c1.sql, env, companyId: "c1", slug: () => "acme", apps: c1.apps };
  const read = stripeReadTool(ctx) as any;
  const write = stripeWriteTool(ctx) as any;
  const writes = () => calls.filter((x) => x.method !== "GET").length;
  // Reads, test and live
  for (const mode of ["test", "live"]) {
    const r = await run(read, { mode, path: "/v1/charges?limit=1" });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.mode, mode);
    assert.equal(lastCall().method, "GET");
    assert.equal(lastCall().path, "/v1/charges");
  }
  // The schemas: stripeRead has no method and takes no other key; stripeWrite only POST and DELETE
  assert.equal(read.inputSchema.safeParse({ mode: "live", path: "/v1/charges" }).success, true);
  assert.equal(read.inputSchema.safeParse({ mode: "live", method: "POST", path: "/v1/refunds" }).success, false, "no method");
  assert.equal(read.inputSchema.safeParse({ mode: "live", path: "/v1/products", body: "name=Box" }).success, false, "no body");
  assert.equal(write.inputSchema.safeParse({ mode: "live", method: "GET", path: "/v1/charges" }).success, false, "no GET");
  assert.equal(write.inputSchema.safeParse({ mode: "live", method: "PATCH", path: "/v1/charges" }).success, false);
  assert.equal(write.inputSchema.safeParse({ mode: "live", method: "DELETE", path: "/v1/coupons/X" }).success, true);
  // A test write: at once
  const n = writes();
  const made = await run(write, { mode: "test", method: "POST", path: "/v1/products", body: { name: "Box" } });
  assert.equal(made.status, 200, JSON.stringify(made));
  assert.equal(writes(), n + 1);
  // A live write: a card, nothing sent (no confirm link outside MCP)
  const cards = cardsOf(STRIPE_LIVE_REQUEST_ACTION).length;
  const held = await run(write, { mode: "live", method: "POST", path: "/v1/products", body: "name=Box" });
  assert.equal(held.waitingForFounder, true, JSON.stringify(held));
  assert.equal(held.request, "POST /v1/products");
  assert.match(held.note, /No confirm link from here\. decideApproval approve with this card id/);
  assert.equal(writes(), n + 1, "not sent");
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, cards + 1);
  // The proxy's checks and the tool's own still come first
  assert.match((await run(write, { mode: "live", method: "POST", path: "/v1/transfers", body: "amount=1" })).error, /Stripe answered 4\d\d/);
  assert.match((await run(read, { mode: "test", path: "https://evil.example/v1/x" })).error, /must start with \/v1\//);
  assert.match((await run(write, { mode: "test", method: "DELETE", path: "/v1/coupons/X", body: "a=1" })).error, /body is for POST only/);
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, cards + 1);
  c1.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", held.cardId);
});

await test("stripeRequest (old cached tool lists) routes by method: GET to stripeRead without the method, the rest to stripeWrite as asked", () => {
  assert.deepEqual(stripeRequestAlias({ mode: "live", method: "GET", path: "/v1/charges" }), { name: "stripeRead", args: { mode: "live", path: "/v1/charges" } });
  const post = { mode: "live", method: "POST", path: "/v1/refunds", body: "payment_intent=pi_1", idempotencyKey: "k" };
  assert.deepEqual(stripeRequestAlias(post), { name: "stripeWrite", args: post });
  assert.equal(stripeRequestAlias({ mode: "test", method: "DELETE", path: "/v1/coupons/X" }).name, "stripeWrite");
  assert.equal(stripeRequestAlias({ mode: "test", method: "PATCH", path: "/v1/x" }).name, "stripeWrite", "and stripeWrite's schema refuses it");
  assert.equal(stripeRequestAlias({ mode: "test", path: "/v1/x" }).name, "stripeWrite", "no method: refused there too");
});

await test("live refund limits per currency, checked before a card is made", async () => {
  const key = (await c1.apps.stripe.aiLiveKey(true))!;
  const send = (body: string, approved: boolean, query = "") =>
    handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}/v1/refunds${query}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body }),
      env,
      { via: "ai", companyId: "c1", approved, approve: (held, holder) => askApproval({ sql: c1.sql, env, companyId: "c1", slug: "acme" }, held, holder) }
    );
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  assert.equal((await send("payment_intent=pi_1&amount=45000", true)).status, 200, "€450");
  assert.equal((await send("payment_intent=pi_usd_1&amount=45000", true)).status, 200, "$450: another currency's own limit");
  const over = await send("payment_intent=pi_1&amount=6000", true);
  assert.equal(over.status, 403);
  assert.match(((await over.json()) as any).error.message, /€500\.00/);
  // The amount once, written plainly: a list form next to it, or twice, is refused
  for (const body of ["payment_intent=pi_1&amount[]=1&amount=90000", "payment_intent=pi_1&amount=1&amount[]=90000", "payment_intent=pi_1&[amount]=90000", "payment_intent=pi_1&amount[]=90000"]) {
    const r = await send(body, true);
    assert.ok([400, 403].includes(r.status), body);
  }
  assert.equal(((await (await send("payment_intent=pi_1&amount[]=90000", true)).json()) as any).error.code, "refund_limit");
  // An amount only in the query counts too
  d1db.prepare("DELETE FROM daily_cap WHERE kind LIKE 'stripe_refund%'").run();
  const q = await send("payment_intent=pi_big_1", true, "?amount=90000");
  assert.equal(q.status, 403, "amount in the query, over the limit");
  // A currency without a limit here: refused (the founder's dashboard)
  assert.equal((await send("payment_intent=pi_xts_1&amount=100", true)).status, 403);
  // Not yet approved and over the limit: no card
  const n = cardsOf(STRIPE_LIVE_REQUEST_ACTION).length;
  const r = await send("payment_intent=pi_big_1", false);
  assert.equal(r.status, 403);
  assert.equal(((await r.json()) as any).error.code, "refund_limit");
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, n, "no card for a refund that couldn't be sent");
  // Within the limit: a card (nothing counted until it is sent)
  const ok = await send("payment_intent=pi_1&amount=300", false);
  assert.equal(((await ok.json()) as any).error.code, "approval_required");
  assert.equal(cardsOf(STRIPE_LIVE_REQUEST_ACTION).length, n + 1);
});

await test("synthetic test events: checkout.session.completed built from the app's own latest test Checkout Session, signed for the preview, recorded; test mode only", async () => {
  const k = (await appEnv(c1, "shop", "preview")).key!;
  // The app's /buy made a real test Checkout Session
  await api("POST", "/v1/checkout/sessions", { key: k, body: "mode=payment&line_items[0][quantity]=1&line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=2900&line_items[0][price_data][product_data][name]=Box&success_url=https%3A%2F%2Fx&cancel_url=https%3A%2F%2Fx" });
  const before = hooks().length;
  const out = await run(tools().stripeTestEvent, { app: "shop", type: "checkout.session.completed", synthetic: true });
  assert.equal(out.synthetic, true, JSON.stringify(out));
  assert.equal(out.status, 200);
  assert.match(out.from, /latest test Checkout Session \(cs_test_\d+\)/);
  const h = hooks().slice(before);
  assert.equal(h.length, 1);
  assert.match(new URL(h[0].url).hostname, /--preview-/, "the preview only");
  const ev = new Stripe("sk_test_x").webhooks.constructEvent(h[0].body, h[0].sig, h[0].whsec) as any;
  assert.equal(ev.type, "checkout.session.completed");
  assert.equal(ev.livemode, false);
  assert.equal(ev.account, acctOf("c1", "test"));
  assert.match(ev.data.object.id, /^cs_test_/);
  assert.equal(ev.data.object.amount_total, 2900);
  assert.equal(ev.data.object.status, "complete");
  assert.equal(ev.data.object.payment_status, "paid");
  assert.equal(ev.data.object.metadata.openpolsia_test_event, "true");
  assert.equal(ev.data.object.metadata.order, "o1", "the session's own metadata stays");
  assert.ok(ev.data.object.customer_details.email);
  const d = (await listDeliveries(DB, "c1")).find((x) => x.event_id === out.sent)!;
  assert.equal(d.manual, 1);
  assert.equal(d.status, "delivered");
  // charge.refunded built from the latest test payment
  const refund = await run(tools().stripeTestEvent, { app: "shop", type: "charge.refunded", synthetic: true });
  assert.equal(refund.synthetic, true, JSON.stringify(refund));
  const last = JSON.parse(hooks().pop()!.body);
  assert.equal(last.data.object.id, "ch_latest");
  assert.equal(last.data.object.amount_refunded, 2500);
  assert.equal(last.data.previous_attributes.amount_refunded, 0);
  // Nothing to build from: a clear message
  assert.match(String((await run(tools().stripeTestEvent, { app: "shop", type: "invoice.paid", synthetic: true })).error), /no test invoice yet/);
  // Only the test account is ever read for it
  assert.ok(calls.filter((c) => c.path === "/v1/checkout/sessions" && c.method === "GET").every((c) => c.headers.authorization === "Bearer sk_test_platform"));
});

await test("no text says payments can't be taken or asks for the founder's own payment link", () => {
  const src = readFileSync(join(ROOT, "src/capabilities/payments/stripe-tools.ts"), "utf8") + readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  assert.ok(!/can't take payments|ask the founder for a payment link|founder's own payment link/i.test(src));
});

await test("describeHeld: amounts in their currency", async () => {
  const lines = await describeHeld(env, null, { method: "POST", path: "/v1/coupons", query: "", body: "amount_off=2500&currency=eur&duration=once" });
  assert.deepEqual(lines, [
    "Coupon: €25.00 off, once.",
    "No limit: once approved, apps can apply it to any number of sign-ups (it has no max_redemptions).",
    "amount_off = €25.00",
    "currency = eur",
    "duration = once"
  ]);
});

await test("describeHeld: one line per parameter whatever it holds (control characters escaped), the query string's parameters too, negative amounts with their sign; approvalView takes amounts from the parameters", async () => {
  const spoof = await describeHeld(env, null, { method: "POST", path: "/v1/customers/cus_1", query: "", body: "metadata[note]=Thanks%0Aamount = €1.00%E2%80%A8x%0D&currency=eur&amount=50000" });
  assert.deepEqual(spoof, ["metadata[note] = Thanks\\u000aamount = €1.00\\u2028x\\u000d", "currency = eur", "amount = €500.00"]);
  const keys = await describeHeld(env, null, { method: "POST", path: "/v1/customers/cus_1", query: "", body: "a%0Aamount=1" });
  assert.deepEqual(keys, ["a\\u000aamount = 1"]);
  const forever = await describeHeld(env, null, { method: "POST", path: "/v1/coupons", query: "?duration=forever", body: "percent_off=100" });
  assert.deepEqual(forever.slice(0, 1), ["Coupon: 100% off, on every payment, forever."]);
  assert.ok(forever.includes("duration = forever"));
  const debit = await describeHeld(env, null, { method: "POST", path: "/v1/customers/cus_1/balance_transactions", query: "", body: "amount=-5000000&currency=eur" });
  assert.deepEqual(debit, ["amount = -€50,000.00", "currency = eur"]);
  // The confirm page: the Amount row from the parameters, never from the text
  const card: any = {
    id: "x",
    status: "pending",
    payload: {
      _action: STRIPE_LIVE_REQUEST_ACTION,
      _req: { method: "POST", path: "/v1/refunds", query: "?amount=70000", body: "metadata[note]=Thanks%0Aamount%20%3D%20%E2%82%AC1.00&payment_intent=pi_A&amount=50000" },
      _currency: "eur",
      what: "amount = €1.00\nmetadata[note] = x"
    }
  };
  const v = approvalView("Acme", card);
  assert.deepEqual(v.amounts, ["amount: €700.00", "amount: €500.00"]);
  assert.equal(v.request, "POST /v1/refunds?amount=70000");
  assert.deepEqual(v.ids, ["pi_A"]);
  const noCurrency = approvalView("Acme", { ...card, payload: { ...card.payload, _currency: "", _req: { method: "POST", path: "/v1/refunds", query: "", body: "amount=-5" } } });
  assert.deepEqual(noCurrency.amounts, ["amount: -5 (cents, in the payment's currency)"]);
  // A payment link with its price in it (the launch skill's one call): each amount in the currency beside it
  const link = (body: string) => ({ method: "POST", path: "/v1/payment_links", query: "", body });
  const item = (n: number, amount: string, currency: string) => `line_items[${n}][quantity]=1&line_items[${n}][price_data][unit_amount]=${amount}&line_items[${n}][price_data][currency]=${currency}&line_items[${n}][price_data][product_data][name]=Box`;
  const shown = (body: string) => approvalView("Acme", { ...card, payload: { ...card.payload, _currency: "", _req: link(body) } }).amounts;
  assert.deepEqual(shown(item(0, "4900", "eur")), ["line_items[0][price_data][unit_amount]: €49.00"]);
  assert.deepEqual(shown(`${item(0, "4900", "EUR")}&${item(1, "500", "jpy")}`), ["line_items[0][price_data][unit_amount]: €49.00", "line_items[1][price_data][unit_amount]: ¥500"]);
  assert.ok((await describeHeld(env, null, link(item(0, "4900", "eur")))).includes("line_items[0][price_data][unit_amount] = €49.00"));
  // Two currencies for one amount, or no real one: plain cents, never a guess
  assert.deepEqual(shown(`${item(0, "4900", "jpy")}&line_items[0][price_data][currency]=eur`), ["line_items[0][price_data][unit_amount]: 4900 (cents, in the payment's currency)"]);
  assert.deepEqual(shown(item(0, "4900", "%E2%82%AC1")), ["line_items[0][price_data][unit_amount]: 4900 (cents, in the payment's currency)"]);
  // What an agent could send to show another amount than the one charged
  const P = "line_items[0][price_data]";
  assert.deepEqual(shown(`${P}[currency]=eur&${P}[unit_amount_decimal]=490000&metadata[unit_amount]=4900&metadata[currency]=eur`), [`${P}[unit_amount_decimal]: €4,900.00`], "metadata is no amount; the decimal one is");
  assert.deepEqual(shown(`[line_items][0][price_data][currency]=usd&${P}[unit_amount]=4900&currency=vnd`), [`${P}[unit_amount]: $49.00`], "brackets another way");
  assert.deepEqual(shown(`${P}[unit_amount]=4900&currency=vnd`), [`${P}[unit_amount]: 4900 (cents, in the payment's currency)`], "price_data never takes the request's currency");
  assert.deepEqual(shown("currency=vnd&unit_amount=4900&currency_options[usd][unit_amount]=4900"), ["unit_amount: ₫4,900", "currency_options[usd][unit_amount]: $49.00"]);
  assert.deepEqual(shown("currency=eur&tiers[0][unit_amount]=500&tiers[0][flat_amount]=100&custom_unit_amount[preset]=700"), ["tiers[0][unit_amount]: €5.00", "tiers[0][flat_amount]: €1.00", "custom_unit_amount[preset]: €7.00"]);
  assert.deepEqual(shown(`${item(0, "4900", "eur").replace("[quantity]=1", "[quantity]=100")}`), [`${P}[unit_amount]: €49.00 x 100`]);
  assert.deepEqual(shown("currency=eur&unit_amount_decimal=4.9e5"), ["unit_amount_decimal: 4.9e5 (cents, in the payment's currency)"]);
  assert.deepEqual(shown("currency=eur&unit_amount_decimal=0.5"), ["unit_amount_decimal: 0.5 (cents, in the payment's currency)"]);
  // A quantity above the amount (an invoice item), and one with decimals
  assert.deepEqual(shown("customer=cus_1&quantity=100&price_data[currency]=eur&price_data[unit_amount]=4900"), ["price_data[unit_amount]: €49.00 x 100"]);
  assert.deepEqual(shown("quantity_decimal=2.5&price_data[currency]=eur&price_data[unit_amount]=4900"), ["price_data[unit_amount]: €49.00 x 2.5"]);
  // A price by its id stands beside a small amount of the request's own
  assert.deepEqual(shown(`line_items[1][price]=price_big&line_items[1][quantity]=100&${item(0, "100", "eur")}`), ["line_items[1][price]: price_big x 100 (its amount isn't in this request)", `${P}[unit_amount]: €1.00`]);
  assert.deepEqual(shown("currency=eur&balance=-500000"), ["balance: -€5,000.00"]);
  assert.deepEqual(shown("amount[monetary][value]=5000&amount[monetary][currency]=usd"), ["amount[monetary][value]: $50.00"]);
  // A refund: the payment's currency or none, never the request's
  const refund = { method: "POST", path: "/v1/refunds", query: "", body: "[payment_intent]=pi_1&amount=4900&currency=vnd" };
  assert.deepEqual(approvalView("Acme", { ...card, payload: { ...card.payload, _currency: "", _req: refund } }).amounts, ["amount: 4900 (cents, in the payment's currency)"]);
  assert.deepEqual(approvalView("Acme", { ...card, payload: { ...card.payload, _currency: "eur", _req: refund } }).amounts, ["amount: €49.00"]);
  // Stripe's scale: KWD has three decimals, UGX is counted in hundredths
  assert.deepEqual(shown("currency=kwd&unit_amount=4900"), [`unit_amount: ${new Intl.NumberFormat("en", { style: "currency", currency: "KWD" }).format(4.9)}`]);
  assert.deepEqual(shown("currency=ugx&unit_amount=4900"), [`unit_amount: ${new Intl.NumberFormat("en", { style: "currency", currency: "UGX" }).format(49)}`]);
});

await test("sellsOnly: a new product, price or payment link with nothing given away; anything else, however it is spelled, isn't", () => {
  const is = (path: string, body: string, o: { method?: string; query?: string } = {}) => sellsOnly({ method: "POST", query: "", ...o, path, body });
  const P = "line_items[0][price_data]";
  const link = `line_items[0][quantity]=1&${P}[currency]=eur&${P}[unit_amount]=4900&${P}[product_data][name]=Box`;
  for (const [path, body] of [
    ["/v1/products", "name=Box&description=Blue&images[0]=https://a.com/b.png&default_price_data[currency]=eur&default_price_data[unit_amount]=100"],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=4900&recurring[interval]=month&metadata[Plan-1]=gold"],
    ["/v1/prices", "currency=eur&unit_amount_decimal=1.5&product_data[name]=Call"],
    ["/v1/payment_links", link],
    ["/v1/payment_links", `${link}&${P}[recurring][interval]=month&after_completion[type]=redirect&after_completion[redirect][url]=https://a.com/thanks`]
  ])
    assert.equal(is(path, body), true, `${path} ${body}`);
  const no: [string, string, { method?: string; query?: string }?][] = [
    // Given away
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=0"],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount_decimal=0.00"],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount_decimal=0.000000000001"],
    // A price by its id can be free, or the customer's choice
    ["/v1/payment_links", "line_items[0][price]=price_free&line_items[0][quantity]=1"],
    ["/v1/payment_links", `${link}&line_items[1][price]=price_free&line_items[1][quantity]=1`],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=-100"],
    ["/v1/prices", "product=prod_1&currency=eur&custom_unit_amount[enabled]=true"],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=100&recurring[interval]=month&recurring[trial_period_days]=365"],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=100&currency_options[usd][unit_amount]=0"],
    ["/v1/payment_links", `${link}&allow_promotion_codes=true`],
    ["/v1/payment_links", `${link}&subscription_data[trial_period_days]=30`],
    ["/v1/payment_links", `${link}&payment_method_collection=if_required`],
    ["/v1/payment_links", link.replace("[quantity]=1", "[quantity]=0")],
    ["/v1/payment_links", `${link}&line_items[0][adjustable_quantity][enabled]=true&line_items[0][adjustable_quantity][minimum]=0`],
    // What an app sells would change; money elsewhere
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount=100&lookup_key=pro&transfer_lookup_key=true"],
    ["/v1/payment_links", `${link}&transfer_data[destination]=acct_x`],
    ["/v1/payment_links", `${link}&application_fee_amount=4000`],
    ["/v1/payment_links", `${link}&on_behalf_of=acct_x`],
    ["/v1/payment_links", `${link}&metadata[openpolsia_company]=c2`],
    ["/v1/payment_links", `${link}&after_completion[redirect][url]=javascript:alert(1)`],
    // Spelled another way
    ["/v1/payment_links", `${link}&[allow_promotion_codes]=true`],
    ["/v1/payment_links", `${link}&metadata[a]][allow_promotion_codes]=true`],
    ["/v1/payment_links", `${link}& allow_promotion_codes=true`],
    ["/v1/prices", "product=prod_1&currency=eur&unit_amount= 0"],
    // Another request
    ["/v1/payment_links/plink_1", "active=false"],
    ["/v1/prices/price_1", "active=false"],
    ["/v1/products/", "name=Box"],
    ["/v1/refunds", "payment_intent=pi_1"],
    ["/v1/coupons", "percent_off=100&duration=once"],
    ["/v1/checkout/sessions", link],
    ["constructor", "name=Box"],
    ["/v1/products", ""],
    ["/v1/products", "name=Box", { method: "DELETE" }],
    ["/v1/products", "name=Box", { query: "?id=x" }]
  ];
  for (const [path, body, o] of no) assert.equal(is(path, body, o), false, `${path} ${body}`);
  assert.equal(sellsOnly(undefined), false);
});

await test("a payment key rotated at the edge: the next record has a new sandbox id and the app the new key", async () => {
  const pending: Promise<unknown>[] = [];
  const edgeLoader = fakeLoader();
  try {
    c1.write("apps/rotor/index.js", SHOP_JS);
    c1.write("apps/rotor/openpolsia.json", SHOP_SETTINGS);
    assert.equal((await c1.apps.deploy({ name: "rotor" }, "acme")).error, undefined);
    let now = Date.now();
    const edge = new AppEdge({ now: () => now, control: (_e, id) => edgeControlOf(companies.get(id)!.apps), limits: { flushMs: 5 } });
    const token = (c1.sql.exec("SELECT preview_token FROM app WHERE name = 'rotor'")[0] as any).preview_token;
    const visit = async () =>
      (await (
        await edge.serve(
          new Request(`https://rotor--preview-${token}--acme.openpolsia.app/env`),
          { ...env, LOADER: edgeLoader.loader },
          { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: {} } as any,
          { companyId: "c1", slug: "acme", app: "rotor", env: "preview", token, via: "app-host" }
        )
      ).json()) as any;
    const settle = async () => {
      while (pending.length) await Promise.all(pending.splice(0));
    };
    const before = await visit();
    assert.match(before.key, KEY_PATTERN);
    const idBefore = edgeLoader.calls.at(-1)!.id;
    // Rotate: the old key is revoked, a new one made (CompanyStripe onChange
    // marks the records changed)
    await c1.apps.stripe.revoke([appHolder("rotor", "preview")]);
    await c1.apps.stripe.ensureApp("rotor", "preview", parseStripeSettings(JSON.parse(SHOP_SETTINGS).stripe, "f") as any);
    now += 2_001;
    await visit();
    await settle();
    const after = await visit();
    assert.match(after.key, KEY_PATTERN);
    assert.notEqual(after.key, before.key, "the new key");
    assert.notEqual(edgeLoader.calls.at(-1)!.id, idBefore, "in a new sandbox");
    await settle();
    c1.apps.flushLogs();
  } finally {
    edgeLoader.cleanup();
  }
});

await test("payments without webhook events: stripeStatus reads the latest charges from Stripe (a $1 live payment with its $0.20 fee), the Payments panel too when a mode has no endpoint", async () => {
  try {
    const live = await DB.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c1' AND mode = 'live'").first<{ account_id: string }>();
    assert.ok(live, "c1 has a live account");
    d1db.prepare("DELETE FROM stripe_charge WHERE company_id = 'c1' AND mode = 'live'").run();
    // The founder paid $1 through a live payment link; no event came (no endpoint)
    listedCharges.push({
      account: live!.account_id,
      mode: "live",
      charge: { id: "ch_live_dollar", object: "charge", amount: 100, amount_captured: 100, amount_refunded: 0, captured: true, paid: true, status: "succeeded", livemode: true, currency: "usd", application_fee_amount: 20, description: "Payment link", created: Math.floor(Date.now() / 1000) }
    });
    // A failed attempt and a test charge on the live list never count
    listedCharges.push({ account: live!.account_id, mode: "live", charge: { id: "ch_live_failed", object: "charge", amount: 100, amount_captured: 0, paid: false, status: "failed", livemode: true, currency: "usd" } });
    forgetChargeReads();
    const s = await run(tools().stripeStatus);
    const dollar = s.recentPayments.find((p: any) => p.mode === "live");
    assert.ok(dollar, JSON.stringify(s.recentPayments));
    assert.equal(dollar.amount, 100);
    assert.equal(dollar.currency, "usd");
    assert.deepEqual(s.revenue.live, [{ currency: "usd", payments: 1, gross: 100, refunds: 0, disputes: 0, fee: 20, feeEstimated: false, net: 80 }]);
    assert.match(s.paymentsCheckedAtStripe, /live/);
    assert.ok(calls.some((x) => x.method === "GET" && x.path === "/v1/charges" && x.headers["stripe-account"] === live!.account_id));
    // Asked again right away: not read again (at most every 15 seconds)
    const n = calls.length;
    await run(tools().stripeStatus);
    assert.equal(calls.filter((x, i) => i >= n && x.path === "/v1/charges").length, 0);
    // stripeEvents with no events says where payments are
    d1db.prepare("DELETE FROM stripe_event WHERE company_id = 'c2'").run();
    const none = await stripeTools({ sql: c1.sql, env, companyId: "c2", slug: () => "beta", apps: c1.apps }).stripeEvents.execute!({}, { toolCallId: "t", messages: [] } as any) as any;
    if (!none.events.length) assert.match(none.note, /stripeStatus/);

    // Read from Stripe: only for a mode without its Connect webhook endpoint
    d1db.prepare("DELETE FROM stripe_charge WHERE charge_id = 'ch_live_dollar'").run();
    forgetChargeReads();
    let m = calls.length;
    let p = await paymentsSummary(env, "c1", { fromStripe: true });
    assert.equal(calls.filter((x, i) => i >= m && x.path === "/v1/charges").length, 0, "endpoints exist: events bring payments");
    assert.ok(!p.recent.some((r) => r.mode === "live"));
    const saved = d1db.prepare("SELECT * FROM stripe_connect_webhook WHERE mode = 'live'").get() as any;
    d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'live'").run();
    try {
      m = calls.length;
      p = await paymentsSummary(env, "c1", { fromStripe: true });
      assert.ok(calls.slice(m).some((x) => x.path === "/v1/charges" && x.headers["stripe-account"] === live!.account_id), "read from Stripe");
      assert.ok(p.recent.some((r) => r.mode === "live" && r.amount === 100), JSON.stringify(p.recent));
      // A later webhook event for the same charge changes nothing (amounts only go up)
      p = await paymentsSummary(env, "c1");
      assert.equal(p.revenue.live[0].gross, 100);
    } finally {
      if (saved) d1db.prepare("INSERT OR REPLACE INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, url, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(saved.mode, saved.endpoint_id, saved.secret_enc, saved.url, saved.checked_at, saved.created_at);
    }
  } finally {
    listedCharges.length = 0;
  }
});

await test("payments once the live account takes payments: many newer test payments don't hide the live one", async () => {
  const was = d1db.prepare("SELECT charges_enabled, payouts_enabled, details_submitted, requirements_due, updated_at FROM stripe_account WHERE company_id = 'c1' AND mode = 'live'").get() as any;
  assert.ok(was, "c1 has a live account");
  // c1's payments so far, put back afterwards
  const kept = d1db.prepare("SELECT * FROM stripe_charge WHERE company_id = 'c1'").all() as any[];
  const later = (i: number) => new Date(Date.now() + 60_000 + i * 1000).toISOString();
  try {
    d1db.prepare("DELETE FROM stripe_charge WHERE company_id = 'c1'").run();
    d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, description, created_at, updated_at) VALUES ('ch_live_one', 'c1', 'live', 'eur', 2500, 0, 500, 'Bike day', ?, ?)").run(later(0), later(0));
    for (let i = 1; i <= 12; i++)
      d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, description, created_at, updated_at) VALUES (?, 'c1', 'test', 'usd', 100, 0, 20, ?, ?, ?)").run(`ch_test_${i}`, `Try ${i}`, later(i), later(i));
    // Stripe still checking: today's view, test and live together
    d1db.prepare("UPDATE stripe_account SET charges_enabled = 0, details_submitted = 1, updated_at = ? WHERE company_id = 'c1' AND mode = 'live'").run(new Date().toISOString());
    let s = await paymentsSummary(env, "c1");
    assert.equal(s.recent.filter((r) => r.mode === "test").length, 10, "the latest 10 test payments");
    assert.deepEqual(s.recent.filter((r) => r.mode === "live").map((r) => r.description), ["Bike day"], "the older live payment is kept");
    // Taking payments: the live one still there
    d1db.prepare("UPDATE stripe_account SET charges_enabled = 1, payouts_enabled = 1, requirements_due = '[]', updated_at = ? WHERE company_id = 'c1' AND mode = 'live'").run(new Date().toISOString());
    s = await paymentsSummary(env, "c1");
    assert.deepEqual(s.recent.filter((r) => r.mode === "live").map((r) => r.description), ["Bike day"]);
    // stripeStatus sees both modes
    const st = await run(tools().stripeStatus);
    assert.ok(st.recentPayments.some((r: any) => r.mode === "test") && st.recentPayments.some((r: any) => r.mode === "live"));
    assert.equal(st.revenue.test[0].gross, 1200);
  } finally {
    d1db
      .prepare("UPDATE stripe_account SET charges_enabled = ?, payouts_enabled = ?, details_submitted = ?, requirements_due = ?, updated_at = ? WHERE company_id = 'c1' AND mode = 'live'")
      .run(was.charges_enabled, was.payouts_enabled, was.details_submitted, was.requirements_due, was.updated_at);
    d1db.prepare("DELETE FROM stripe_charge WHERE company_id = 'c1'").run();
    for (const r of kept) {
      const cols = Object.keys(r);
      d1db.prepare(`INSERT INTO stripe_charge (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c]));
    }
  }
});

await test("a Connect webhook endpoint Stripe refuses to make: Stripe's words are logged and kept, /admin/metrics warns while accounts have no endpoint, and it clears once one is made", async () => {
  const saved = d1db.prepare("SELECT * FROM stripe_connect_webhook WHERE mode = 'live'").get() as any;
  const errors: string[] = [];
  const consoleError = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  try {
    d1db.prepare("DELETE FROM stripe_connect_webhook WHERE mode = 'live'").run();
    endpointError = "You have reached the maximum of 16 <mode> webhook endpoints.";
    await assert.rejects(ensureConnectWebhook(env, "live"), /maximum of 16 live webhook endpoints/);
    assert.ok(errors.some((l) => /stripe connect webhook \(live\): making the endpoint failed: Stripe answered 400: invalid_request_error: You have reached the maximum of 16 live webhook endpoints/.test(l)), errors.join("\n"));
    const health = await connectWebhookHealth(env);
    const liveHealth = health.find((h) => h.mode === "live")!;
    assert.equal(liveHealth.state, "missing");
    assert.ok(liveHealth.accounts >= 1);
    assert.match(String(liveHealth.lastError?.message), /maximum of 16 live webhook endpoints/);
    assert.equal(health.find((h) => h.mode === "test")!.state, "ok");
    const warn = webhookWarningsHTML(health);
    assert.match(warn, /No Stripe Connect webhook endpoint for live mode/);
    assert.match(warn, /maximum of 16 live webhook endpoints/);
    assert.ok(!/test mode/.test(warn));
    // The cron tries again; once Stripe makes it, the warning goes
    endpointError = null;
    await checkConnectWebhooks(env);
    const after = await connectWebhookHealth(env);
    assert.equal(after.find((h) => h.mode === "live")!.state, "ok");
    assert.equal(after.find((h) => h.mode === "live")!.lastError, null);
    assert.equal(webhookWarningsHTML(after), "");
  } finally {
    console.error = consoleError;
    endpointError = null;
    if (saved) d1db.prepare("INSERT OR REPLACE INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, url, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(saved.mode, saved.endpoint_id, saved.secret_enc, saved.url, saved.checked_at, saved.created_at);
  }
});

await test("healing a broken endpoint that Stripe refuses (its API version limit): a warning, not 'ok', and the dashboard reads charges from Stripe meanwhile", async () => {
  const consoleError = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  const VERSION_LIMIT = "Webhook endpoints can only use up to 3 different API versions in live mode.";
  try {
    const row = d1db.prepare("SELECT endpoint_id FROM stripe_connect_webhook WHERE mode = 'live'").get() as any;
    assert.ok(row?.endpoint_id && row.endpoint_id !== "pending");
    // Disabled at Stripe (or already gone): the hourly check makes it again
    const ep = endpoints.find((e) => e.id === row.endpoint_id);
    if (ep) ep.status = "disabled";
    d1db.prepare("UPDATE stripe_connect_webhook SET checked_at = ? WHERE mode = 'live'").run(new Date(Date.now() - 2 * WEBHOOK_CHECK_EVERY_MS).toISOString());
    endpointError = VERSION_LIMIT;
    await assert.rejects(checkConnectWebhooks(env), /3 different API versions/);
    assert.ok(errors.some((l) => l.includes(`stripe connect webhook (live): making the endpoint failed: Stripe answered 400: invalid_request_error: ${VERSION_LIMIT}`)), errors.join("\n"));
    const live = (await connectWebhookHealth(env)).find((h) => h.mode === "live")!;
    assert.equal(live.state, "failing", "the old row is still there, but events may not come");
    const warn = webhookWarningsHTML(await connectWebhookHealth(env));
    assert.match(warn, /webhook endpoint for live mode is broken/);
    assert.ok(warn.includes(VERSION_LIMIT));
    // The Payments panel reads charges for that mode now
    forgetChargeReads();
    const n = calls.length;
    await paymentsSummary(env, "c1", { fromStripe: true });
    const acct = (await DB.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c1' AND mode = 'live'").first<{ account_id: string }>())!;
    assert.ok(calls.slice(n).some((x) => x.path === "/v1/charges" && x.headers["stripe-account"] === acct.account_id));
    // Stripe makes it the next time: all clear
    endpointError = null;
    d1db.prepare("UPDATE stripe_connect_webhook SET checked_at = ? WHERE mode = 'live'").run(new Date(Date.now() - 2 * WEBHOOK_CHECK_EVERY_MS).toISOString());
    await checkConnectWebhooks(env);
    const healed = (await connectWebhookHealth(env)).find((h) => h.mode === "live")!;
    assert.equal(healed.state, "ok");
    assert.equal(webhookWarningsHTML(await connectWebhookHealth(env)), "");
  } finally {
    console.error = consoleError;
    endpointError = null;
  }
});

await test("charges read from Stripe again: unchanged ones aren't written again", async () => {
  try {
    const acct = (await DB.prepare("SELECT account_id FROM stripe_account WHERE company_id = 'c1' AND mode = 'live'").first<{ account_id: string }>())!;
    listedCharges.push({
      account: acct.account_id,
      mode: "live",
      charge: { id: "ch_live_again", object: "charge", amount: 300, amount_captured: 300, amount_refunded: 0, paid: true, status: "succeeded", livemode: true, currency: "usd", application_fee_amount: 60, created: Math.floor(Date.now() / 1000) }
    });
    forgetChargeReads();
    await syncRecentCharges(env, "c1", {});
    const first = (d1db.prepare("SELECT updated_at FROM stripe_charge WHERE charge_id = 'ch_live_again'").get() as any).updated_at;
    await new Promise((r) => setTimeout(r, 5));
    forgetChargeReads();
    await syncRecentCharges(env, "c1", {});
    assert.equal((d1db.prepare("SELECT updated_at FROM stripe_charge WHERE charge_id = 'ch_live_again'").get() as any).updated_at, first, "not written again");
    listedCharges[listedCharges.length - 1].charge.amount_refunded = 100;
    forgetChargeReads();
    await syncRecentCharges(env, "c1", {});
    assert.equal((d1db.prepare("SELECT refunded FROM stripe_charge WHERE charge_id = 'ch_live_again'").get() as any).refunded, 100, "a change is written");
  } finally {
    listedCharges.length = 0;
  }
});

// ===================== OpenPolsia's fee on refunds =====================

d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c9', 'u1', 'Delta', 'delta', '2026-01-01')").run();
makeCompany("c9", "delta");
for (const [mode, acct] of [["test", "acct_fee9"], ["live", "acct_fee9live"]]) {
  const at = new Date().toISOString();
  d1db
    .prepare("INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, requirements_due, created_at, updated_at) VALUES ('c9', ?, ?, 1, 1, 1, '[]', ?, ?)")
    .run(mode, acct, at, at);
}
/** When fees started going back by themselves (env.FEE_RETURNS_FROM), and a moment after */
const FEE_START = Date.parse(env.FEE_RETURNS_FROM) / 1000;
const NOW_S = Math.max(Math.floor(Date.now() / 1000), FEE_START + 60);
function feeCharge(id: string, amount: number, fee: number, mode: "test" | "live" = "test", currency = "eur", feeCurrency = currency) {
  const account = mode === "test" ? "acct_fee9" : "acct_fee9live";
  const ch: any = {
    id, object: "charge", amount, amount_captured: amount, amount_refunded: 0, refunded: false, captured: true, paid: true, status: "succeeded", currency,
    description: "Fee box", application_fee: `fee_${id}`, application_fee_amount: fee, payment_intent: `pi_${id}`, created: NOW_S, livemode: mode === "live", _account: account
  };
  feeCharges.set(id, ch);
  appFees.set(`fee_${id}`, { id: `fee_${id}`, object: "application_fee", account, charge: id, amount: fee, amount_refunded: 0, currency: feeCurrency, refunded: false, _mode: mode, _refunds: [] });
  return ch;
}
/** The founder refunds in their Stripe dashboard: Stripe keeps OpenPolsia's fee */
const dashRefund = (ch: any, amount: number, created = NOW_S) => makeRefund(ch, amount, { created });
const feeOf = (ch: any) => appFees.get(ch.application_fee);
/** What OpenPolsia itself returned of a fee */
const ourReturns = (ch: any) => feeOf(ch)._refunds.map((r: any) => r.amount);
const feeEv = (id: string, type: string, object: any, mode: "test" | "live" = "test") =>
  sendEvent(mode, { id, type, account: mode === "test" ? "acct_fee9" : "acct_fee9live", livemode: mode === "live", data: { object: pubOf(object) } });
const feePosts = () => calls.filter((c) => c.method === "POST" && /^\/v1\/application_fees\/[^/]+\/refunds$/.test(c.path));
const c9Key = newApiKey("test");
await registerKey(DB, { id: "c9ai", key: c9Key, companyId: "c9", mode: "test", holder: "ai" });

await test("the fee's share of refunds: a slice per refund in the order they were made; what went back per refund and Stripe's own returns are left out; never more than the fee", () => {
  assert.equal(feeShare(200, 1000, 250), 50);
  assert.equal(feeShare(200, 1000, 1000), 200);
  assert.equal(feeShare(200, 1000, 5000), 200);
  assert.equal(feeShare(200, 0, 100), 0);
  const refunds = [
    { id: "re_c", amount: 98, created: 3 },
    { id: "re_a", amount: 1, created: 1 },
    { id: "re_b", amount: 1, created: 2 }
  ];
  const plan = (o: { feeRefunded?: number; returned?: Record<string, number>; since?: number | null; stripe?: string[] } = {}) =>
    planFeeReturns({
      fee: 33,
      feeRefunded: o.feeRefunded || 0,
      captured: 100,
      refunds: refunds.map((r) => ({ ...r, byStripe: (o.stripe || []).includes(r.id) })),
      returned: o.returned,
      since: o.since ?? null
    });
  const amounts = (p: ReturnType<typeof plan>) => p.returns.map((r) => [r.refund, r.amount]);
  // 33 on 100: rounding never adds up to more than the fee
  assert.deepEqual(amounts(plan()), [["re_b", 1], ["re_c", 32]]);
  // Refunded of the fee by someone else: never past the fee's share less that
  assert.deepEqual(amounts(plan({ feeRefunded: 10 })), [["re_b", 1], ["re_c", 22]]);
  assert.deepEqual(amounts(plan({ feeRefunded: 40 })), []);
  // A refund made through the API: Stripe returns its slice, never here
  assert.deepEqual(amounts(plan({ stripe: ["re_c"], feeRefunded: 32 })), [["re_b", 1]]);
  assert.deepEqual(amounts(plan({ stripe: ["re_c"], feeRefunded: 0 })), [["re_b", 1]], "also before Stripe returned it");
  // What went back per refund (our fee refunds' metadata) is subtracted, a top-up only for the rest
  assert.deepEqual(amounts(plan({ returned: { re_c: 32 }, feeRefunded: 32 })), [["re_b", 1]]);
  assert.deepEqual(amounts(plan({ returned: { re_c: 20 }, feeRefunded: 20 })), [["re_b", 1], ["re_c", 12]]);
  // Refunds before `since` are left (skipped), the rest goes back
  const p = plan({ since: 3 });
  assert.deepEqual(amounts(p), [["re_c", 32]]);
  assert.deepEqual(p.skipped.map((r) => [r.refund, r.amount]), [["re_b", 1]]);
  // Any refunds, any of them through the API, any part returned already:
  // exactly what is owed, and the fee's total never past its share
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
  for (let i = 0; i < 500; i++) {
    const captured = 1 + rnd(10_000);
    const fee = rnd(captured + 1);
    const list: { id: string; amount: number; created: number; byStripe: boolean }[] = [];
    let left = captured;
    for (let j = 0; j < 1 + rnd(5) && left > 0; j++) {
      const a = 1 + rnd(left);
      list.push({ id: `re_${j}`, amount: a, created: j, byStripe: rnd(3) === 0 });
      left -= a;
    }
    let total = 0;
    let feeRefunded = 0;
    let owed = 0;
    const returned: Record<string, number> = {};
    for (const r of list) {
      const slice = feeShare(fee, captured, total + r.amount) - feeShare(fee, captured, total);
      total += r.amount;
      if (r.byStripe) feeRefunded += slice;
      else {
        returned[r.id] = rnd(slice + 1);
        feeRefunded += returned[r.id];
        owed += slice - returned[r.id];
      }
    }
    const sum = planFeeReturns({ fee, feeRefunded, captured, refunds: list, returned, since: null }).returns.reduce((s, r) => s + r.amount, 0);
    assert.equal(sum, owed, JSON.stringify({ captured, fee, list, returned }));
    assert.ok(feeRefunded + sum <= feeShare(fee, captured, total) && feeShare(fee, captured, total) <= fee);
  }
});

await test("a refund in the Stripe dashboard: the fee on it goes back once (partial refunds, a second refund, retries, also after Idempotency-Keys expired), never more than the fee; the dashboard shows the fee less it", async () => {
  const n = feePosts().length;
  const ch = feeCharge("ch_fee1", 1000, 200);
  await feeEv("evt_f_pay", "charge.succeeded", ch);
  assert.equal(feePosts().length, n, "nothing refunded: nothing to do");
  const r1 = dashRefund(ch, 250);
  const k0 = calls.length;
  assert.equal((await feeEv("evt_f_r1", "refund.created", r1)).status, 200);
  // The refunds are read before the fee
  const reads = calls.slice(k0).map((c) => `${c.method} ${c.path}`);
  assert.ok(reads.indexOf("GET /v1/refunds") >= 0 && reads.indexOf("GET /v1/refunds") < reads.indexOf("GET /v1/application_fees/fee_ch_fee1"), reads.join(", "));
  let posts = feePosts().slice(n);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, `/v1/application_fees/fee_ch_fee1/refunds`);
  assert.equal(posts[0].body.get("amount"), "50");
  assert.equal(posts[0].body.get("metadata[openpolsia_refund]"), r1.id);
  assert.equal(posts[0].headers["idempotency-key"], `openpolsia-fee-return-${r1.id}-0`);
  assert.equal(posts[0].headers["stripe-account"], undefined, "as the platform");
  assert.equal(posts[0].headers.authorization, "Bearer sk_test_platform");
  assert.equal(feeOf(ch).amount_refunded, 50);
  // The same refund again: as another event, the same event sent again, and
  // days later when Stripe forgot the Idempotency-Keys
  await feeEv("evt_f_r1c", "charge.refunded", ch);
  await feeEv("evt_f_r1", "refund.created", r1);
  feeIdem.clear();
  await feeEv("evt_f_r1u", "refund.updated", r1);
  assert.deepEqual(ourReturns(ch), [50], "returned once");
  // A pending refund isn't counted until it goes through
  const r2 = dashRefund(ch, 750);
  r2.status = "pending";
  await feeEv("evt_f_r2p", "refund.created", r2);
  assert.equal(feeOf(ch).amount_refunded, 50);
  r2.status = "succeeded";
  await feeEv("evt_f_r2", "refund.updated", r2);
  assert.equal(feeOf(ch).amount_refunded, 200, "the rest of the fee");
  posts = feePosts().slice(n);
  assert.deepEqual(posts.map((p) => p.body.get("amount")), ["50", "150"]);
  await feeEv("evt_f_r2c", "charge.refunded", ch);
  assert.deepEqual(ourReturns(ch), [50, 150]);
  // Fully refunded: nothing for anyone
  const s = await paymentsSummary(env, "c9");
  assert.deepEqual(s.revenue.test, [{ currency: "eur", payments: 1, gross: 1000, refunds: 1000, disputes: 0, fee: 0, feeEstimated: false, net: 0 }]);
  // A charge without a fee costs no call
  const k = calls.length;
  await feeEv("evt_f_nofee", "charge.refunded", { id: "ch_nofee", object: "charge", amount: 500, amount_captured: 500, amount_refunded: 500, currency: "eur", created: NOW_S });
  assert.equal(calls.length, k);
});

await test("a lost dispute counts like a refund: the fee on it goes back once (replayed events, forgotten Idempotency-Keys), on its part for a partial one, after refunds; open and won disputes keep the fee", async () => {
  // The plan: a lost dispute owns a slice like a refund
  assert.deepEqual(
    planFeeReturns({ fee: 200, feeRefunded: 0, captured: 1000, refunds: [{ id: "re_x", amount: 250, created: 1 }, { id: "dp_x", amount: 500, created: 2, dispute: true }], since: null }).returns.map((r) => [r.refund, r.amount, !!r.dispute]),
    [["re_x", 50, false], ["dp_x", 100, true]]
  );
  // Left out (the admin route by default): the dispute keeps its slice, a later refund gets only its own
  assert.deepEqual(
    planFeeReturns({ fee: 200, feeRefunded: 0, captured: 1000, refunds: [{ id: "dp_y", amount: 500, created: 1, dispute: true }, { id: "re_y", amount: 250, created: 2 }], since: null, payDisputes: false }).returns.map((r) => [r.refund, r.amount]),
    [["re_y", 50]]
  );
  // A lost dispute isn't cut by the refunds' start (it has its own: when it was lost)
  assert.deepEqual(
    planFeeReturns({ fee: 200, feeRefunded: 0, captured: 1000, refunds: [{ id: "dp_z", amount: 500, created: 1, dispute: true }], since: 100 }).returns.map((r) => [r.refund, r.amount]),
    [["dp_z", 100]]
  );
  const n = feePosts().length;
  const ch = feeCharge("ch_dsp1", 1000, 200);
  await feeEv("evt_d1_pay", "charge.succeeded", ch);
  // Open: nothing changes
  const d = makeDispute(ch, 1000, "needs_response", NOW_S);
  assert.equal((await feeEv("evt_d1_open", "charge.dispute.created", d)).status, 200);
  assert.equal(feePosts().length, n, "open: the fee stays");
  // Won: nothing changes, no call
  const won = feeCharge("ch_dsp2", 1000, 200);
  const dw = makeDispute(won, 1000, "won", NOW_S);
  const k = calls.length;
  assert.equal((await feeEv("evt_d2_won", "charge.dispute.closed", dw)).status, 200);
  assert.equal(calls.length, k, "won: no call");
  assert.equal(feeOf(won).amount_refunded, 0);
  // Lost: the whole fee goes back, as the platform, marked with the dispute
  d.status = "lost";
  assert.equal((await feeEv("evt_d1_lost", "charge.dispute.closed", d)).status, 200);
  const posts = feePosts().slice(n);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "/v1/application_fees/fee_ch_dsp1/refunds");
  assert.equal(posts[0].body.get("amount"), "200");
  assert.equal(posts[0].body.get("metadata[openpolsia_dispute]"), d.id);
  assert.equal(posts[0].body.get("metadata[openpolsia_refund]"), null);
  assert.equal(posts[0].body.get("metadata[openpolsia_charge]"), ch.id);
  assert.equal(posts[0].headers["idempotency-key"], `openpolsia-fee-return-${d.id}-0`);
  assert.equal(posts[0].headers["stripe-account"], undefined, "as the platform");
  // Replayed: the same event, another event, days later when Stripe forgot the keys
  await feeEv("evt_d1_lost", "charge.dispute.closed", d);
  await feeEv("evt_d1_lost2", "charge.dispute.closed", d);
  feeIdem.clear();
  await feeEv("evt_d1_lost3", "charge.dispute.closed", d);
  assert.deepEqual(ourReturns(ch), [200], "returned exactly once");
  // The dashboard's row: the dispute, and the fee less what went back
  const row = d1db.prepare("SELECT captured, disputed_lost, fee, fee_refunded FROM stripe_charge WHERE charge_id = ?").get(ch.id) as any;
  assert.deepEqual({ ...row }, { captured: 1000, disputed_lost: 1000, fee: 200, fee_refunded: 200 });

  // Partial, after a refund: €2.50 refunded (50 back), then €5 of the rest lost (100 back)
  const p = feeCharge("ch_dsp3", 1000, 200);
  const r = dashRefund(p, 250);
  await feeEv("evt_d3_ref", "refund.created", r);
  const dp = makeDispute(p, 500, "lost", NOW_S + 1);
  await feeEv("evt_d3_lost", "charge.dispute.closed", dp);
  await feeEv("evt_d3_lost", "charge.dispute.closed", dp);
  await feeEv("evt_d3_ref", "refund.created", r);
  await feeEv("evt_d3_chref", "charge.refunded", p);
  assert.deepEqual(ourReturns(p), [50, 100]);
  assert.equal(feeOf(p).amount_refunded, 150, "the fee on €7.50 of €10");
  // A partial dispute alone: the fee on its part
  const q = feeCharge("ch_dsp4", 3000, 600);
  const dq = makeDispute(q, 1000, "lost", NOW_S);
  await feeEv("evt_d4_lost", "charge.dispute.closed", dq);
  assert.deepEqual(ourReturns(q), [200]);

});

await test("refunds through the API: refund_application_fee and the marker on a charge with a fee (the caller can't change them); Stripe's part is never returned again, also when Stripe returns it late", async () => {
  // Two refunds whose events come at once
  const ch = feeCharge("ch_fee2", 1000, 200);
  const a = dashRefund(ch, 300);
  const b = dashRefund(ch, 300, NOW_S + 1);
  const res = await Promise.all([feeEv("evt_f2_a", "refund.created", a), feeEv("evt_f2_b", "refund.created", b), feeEv("evt_f2_c", "charge.refunded", ch)]);
  assert.deepEqual(res.map((r) => r.status), [200, 200, 200]);
  assert.equal(feeOf(ch).amount_refunded, 120);
  assert.deepEqual(ourReturns(ch), [60, 60]);
  // Through the API, by charge and by payment intent, whatever the caller sends
  const ch3 = feeCharge("ch_fee3", 2000, 400);
  let r = await api("POST", "/v1/refunds", { key: c9Key, body: "charge=ch_fee3&amount=500&refund_application_fee=false&metadata[openpolsia_fee]=no&metadata[order]=7", companyId: "c9" });
  assert.equal(r.status, 200);
  let sent = lastCall();
  assert.deepEqual(sent.body.getAll("refund_application_fee"), ["true"]);
  assert.deepEqual(sent.body.getAll("metadata[openpolsia_fee]"), ["stripe"]);
  assert.equal(sent.body.get("metadata[order]"), "7");
  assert.equal(feeOf(ch3).amount_refunded, 100, "Stripe returned it");
  r = await api("POST", "/v1/refunds", { key: c9Key, body: "payment_intent=pi_ch_fee3&amount=500", companyId: "c9" });
  sent = lastCall();
  assert.equal(sent.body.get("refund_application_fee"), "true");
  assert.equal(feeOf(ch3).amount_refunded, 200);
  const n = feePosts().length;
  for (const x of feeRefunds.filter((x) => x.charge === "ch_fee3")) await feeEv(`evt_f3_${x.id}`, "refund.created", x);
  await feeEv("evt_f3_b", "charge.refunded", ch3);
  assert.equal(feePosts().length, n, "Stripe returned it already");
  // The founder refunds the rest in their dashboard: only that part goes back
  const rest = dashRefund(ch3, 1000, NOW_S + 5);
  await feeEv("evt_f3_c", "charge.refunded", ch3);
  assert.equal(feeOf(ch3).amount_refunded, 400);
  assert.deepEqual(feePosts().slice(n).map((p) => [p.body.get("amount"), p.headers["idempotency-key"]]), [["200", `openpolsia-fee-return-${rest.id}-0`]]);
  await feeEv("evt_f3_d", "refund.created", rest);
  assert.equal(feePosts().length, n + 1);
  // Stripe returns the fee of an API refund late: its part is still never posted here
  const ch8 = feeCharge("ch_fee8", 1000, 200);
  const api8 = makeRefund(ch8, 500, { byStripe: true, stripeLate: true });
  const dash8 = dashRefund(ch8, 500, NOW_S + 1);
  await feeEv("evt_f8_a", "refund.created", api8);
  await feeEv("evt_f8_b", "refund.created", dash8);
  assert.deepEqual(ourReturns(ch8), [100], "only the dashboard refund's part");
  stripeReturnsFee(ch8, 500);
  await feeEv("evt_f8_c", "charge.refunded", ch8);
  assert.equal(feeOf(ch8).amount_refunded, 200);
  assert.deepEqual(ourReturns(ch8), [100]);
});

await test("a refund made through the API between reading the refunds and the fee (an inconsistent snapshot) never gets its part returned twice", async () => {
  for (const [id, between] of [["ch_snap1", "api"], ["ch_snap2", "dashboard"]] as const) {
    const ch = feeCharge(id, 1000, 200);
    const d = dashRefund(ch, 250);
    // Made right after the first read (the refunds, or the fee in the old order)
    betweenReads = { charge: id, run: () => (between === "api" ? makeRefund(ch, 250, { byStripe: true }) : dashRefund(ch, 250, NOW_S + 2)) };
    await feeEv(`evt_${id}_1`, "refund.created", d);
    assert.equal(betweenReads, null, "it ran");
    assert.ok(feeOf(ch).amount_refunded <= 100, `${id}: at most the two refunds' share now (${feeOf(ch).amount_refunded})`);
    // Then the events of the refund made in between
    const later = feeRefunds.filter((r) => r.charge === id && r.id !== d.id);
    for (const r of later) await feeEv(`evt_${id}_${r.id}`, "refund.created", r);
    await feeEv(`evt_${id}_c`, "charge.refunded", ch);
    assert.equal(feeOf(ch).amount_refunded, 100, `${id}: exactly the two refunds' share`);
    assert.deepEqual(ourReturns(ch), between === "api" ? [50] : [50, 50]);
  }
});

await test("Stripe fails: 500 (also unreachable) and the fee goes back when the event comes again; a refusal or a bug here is logged and answered 200; a used Idempotency-Key isn't an error", async () => {
  const consoleError = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const ch = feeCharge("ch_fee4", 1000, 200);
    dashRefund(ch, 1000);
    feeRefundFail = 500;
    assert.equal((await feeEv("evt_f4", "charge.refunded", ch)).status, 500);
    assert.equal(feeOf(ch).amount_refunded, 0);
    feeRefundFail = null;
    feeNetworkDown = true;
    assert.equal((await feeEv("evt_f4", "charge.refunded", ch)).status, 500, "Stripe can't be reached");
    feeNetworkDown = false;
    assert.equal((await feeEv("evt_f4", "charge.refunded", ch)).status, 200, "Stripe sends it again");
    assert.deepEqual(ourReturns(ch), [200]);
    // A refusal (e.g. the key may not refund fees): not worth sending again
    const ch5 = feeCharge("ch_fee5", 1000, 200);
    dashRefund(ch5, 500);
    feeRefundFail = 403;
    assert.equal((await feeEv("evt_f5", "charge.refunded", ch5)).status, 200);
    assert.ok(errors.some((e) => /fee on a refund not returned \(test\)/.test(e)));
    feeRefundFail = null;
    // A bug here (the store throws after the return): logged, 200, not 3 days of retries
    const ch9 = feeCharge("ch_fee9", 1000, 200);
    dashRefund(ch9, 1000);
    const prepare = DB.prepare;
    let inserts = 0;
    (DB as any).prepare = (q: string) => {
      if (q.includes("INSERT INTO stripe_charge") && ++inserts === 2) throw new TypeError("x is undefined");
      return prepare(q);
    };
    try {
      assert.equal((await feeEv("evt_f9", "charge.refunded", ch9)).status, 200);
    } finally {
      (DB as any).prepare = prepare;
    }
    assert.ok(errors.some((e) => /x is undefined/.test(e)));
    // This refund's share was posted just now by another handler (the key with another amount): done
    const ch6 = feeCharge("ch_fee6", 1000, 200);
    const r6 = dashRefund(ch6, 500);
    feeIdem.set(`openpolsia-fee-return-${r6.id}-0`, "amount=7");
    const out = await returnRefundedFees(env, "test", "c9", "acct_fee9", "ch_fee6", { since: FEE_START, apply: true });
    assert.deepEqual(out!.returns, []);
    assert.equal(feeOf(ch6).amount_refunded, 0);
    // Another account's charge or fee: never
    assert.equal(await returnRefundedFees(env, "test", "c9", "acct_other", { ...pubOf(ch), id: "ch_fee4" }, { since: null, apply: true }), null);
  } finally {
    console.error = consoleError;
    feeRefundFail = null;
    feeNetworkDown = false;
  }
});

// A refund Stripe holds because the account's balance is too low (heldForBalance)
const heldRefund = (ch: any, amount: number, created = NOW_S) => Object.assign(dashRefund(ch, amount, created), { status: "pending", pending_reason: "insufficient_funds" });
const goesThrough = (r: any) => Object.assign(r, { status: "succeeded", pending_reason: null });
const fails = (ch: any, r: any, status = "failed") => (Object.assign(r, { status, pending_reason: null }), (ch.amount_refunded -= r.amount));

await test("a first sale refunded in full, held by Stripe as our fee is what the balance lacks: the fee goes back while it waits, once, also when every event comes again, late or out of order", async () => {
  for (const [i, order] of [["refund.created", "charge.refunded"], ["charge.refunded", "refund.created"]].entries()) {
    const ch = feeCharge(`ch_held${i}`, 100, 20);
    const r = heldRefund(ch, 100);
    const ev = (type: string, k: string, o: any = type === "charge.refunded" ? ch : r) => feeEv(`evt_held${i}_${k}`, type, o);
    const asMade = { ...r };
    assert.equal((await ev(order[0], "a")).status, 200);
    assert.deepEqual(ourReturns(ch), [20], "the balance has the 100 now");
    await ev(order[1], "b");
    await ev(order[0], "a");
    goesThrough(r);
    feeIdem.clear();
    await ev("refund.updated", "c");
    await ev("charge.refund.updated", "d");
    await ev("refund.created", "late", asMade);
    assert.deepEqual(ourReturns(ch), [20]);
  }
  // Two handlers at the same moment
  const ch = feeCharge("ch_held_par", 100, 20);
  const r = heldRefund(ch, 100);
  await Promise.all([feeEv("evt_hp_a", "refund.created", r), feeEv("evt_hp_b", "charge.refunded", ch), feeEv("evt_hp_c", "refund.updated", r)]);
  assert.deepEqual(ourReturns(ch), [20]);
});

await test("any other pending refund waits, as before: on its way (iDEAL, SEPA), no reason given, the buyer's details asked; one through the API gets its fee from Stripe, held or not", async () => {
  for (const [i, more] of [{ status: "pending", pending_reason: "processing" }, { status: "pending", pending_reason: "charge_pending" }, { status: "pending" }, { status: "requires_action", pending_reason: "insufficient_funds" }].entries()) {
    const ch = feeCharge(`ch_wait${i}`, 100, 20);
    const r = Object.assign(dashRefund(ch, 100), more);
    const n = feePosts().length;
    await feeEv(`evt_wait${i}_a`, "refund.created", r);
    await feeEv(`evt_wait${i}_b`, "charge.refunded", ch);
    assert.equal(feePosts().length, n, JSON.stringify(more));
    goesThrough(r);
    await feeEv(`evt_wait${i}_c`, "refund.updated", r);
    assert.deepEqual(ourReturns(ch), [20]);
  }
  const ch = feeCharge("ch_wait_api", 100, 20);
  const r = Object.assign(makeRefund(ch, 100, { byStripe: true, stripeLate: true }), { status: "pending", pending_reason: "insufficient_funds" });
  const n = feePosts().length;
  await feeEv("evt_wait_api", "refund.created", r);
  await feeEv("evt_wait_api2", "charge.refunded", ch);
  assert.equal(feePosts().length, n);
});

await test("a held refund that then fails or is canceled: its fee is kept for /admin/metrics and the next refund gets only what is left; partial and several refunds; with a lost dispute; never more than the fee", async () => {
  const error = console.error;
  console.error = () => {};
  try {
    for (const status of ["failed", "canceled"]) {
      const ch = feeCharge(`ch_hf_${status}`, 1000, 200);
      const r = heldRefund(ch, 500);
      await feeEv(`evt_hf_${status}_1`, "refund.created", r);
      assert.deepEqual(ourReturns(ch), [100]);
      fails(ch, r, status);
      await feeEv(`evt_hf_${status}_2`, "refund.updated", r);
      assert.deepEqual((d1db.prepare("SELECT * FROM stripe_fee_return_problem WHERE refund_id = ?").all(r.id) as any[]).map((x) => [x.returned, x.status]), [[100, status]]);
      // Its first event again: nothing
      await feeEv(`evt_hf_${status}_1`, "refund.created", { ...r, status: "pending", pending_reason: "insufficient_funds" });
      assert.deepEqual(ourReturns(ch), [100]);
      // The founder refunds the same part again: it has its fee already; then the rest
      await feeEv(`evt_hf_${status}_3`, "refund.created", heldRefund(ch, 500, NOW_S + 1));
      assert.deepEqual(ourReturns(ch), [100]);
      await feeEv(`evt_hf_${status}_4`, "refund.created", dashRefund(ch, 500, NOW_S + 2));
      assert.deepEqual(ourReturns(ch), [100, 100]);
    }
    // Several, the first one still held when the second goes through
    const ch = feeCharge("ch_hs", 1000, 200);
    const a = heldRefund(ch, 333, NOW_S);
    await feeEv("evt_hs_1", "refund.created", a);
    const b = dashRefund(ch, 333, NOW_S + 1);
    await feeEv("evt_hs_2", "refund.created", b);
    goesThrough(a);
    await feeEv("evt_hs_3", "refund.updated", a);
    await feeEv("evt_hs_4", "refund.created", heldRefund(ch, 334, NOW_S + 2));
    assert.equal(ourReturns(ch).length, 3);
    assert.equal(feeOf(ch).amount_refunded, 200);
    // Disputed while it was held: Stripe fails the refund, the dispute is lost; the fee went back once
    const cd = feeCharge("ch_hd", 1000, 200);
    const rd = heldRefund(cd, 1000);
    await feeEv("evt_hd_1", "refund.created", rd);
    fails(cd, rd);
    const d = makeDispute(cd, 1000, "lost", NOW_S + 5);
    await feeEv("evt_hd_2", "refund.updated", rd);
    await feeEv("evt_hd_3", "charge.dispute.closed", d);
    assert.equal(feeOf(cd).amount_refunded, 200);
    assert.deepEqual(ourReturns(cd), [200]);
  } finally {
    console.error = error;
    d1db.exec("DELETE FROM stripe_fee_return_problem");
  }
});

await test("held, pending, failed and API refunds in any order with their events repeated and shuffled: the fee returned is never more than taken, and exactly the refunds' share when none failed", async () => {
  const error = console.error;
  console.error = () => {};
  let seed = 4711;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
  try {
    for (let w = 0; w < 120; w++) {
      const amount = 50 + rnd(3000);
      const fee = Math.ceil(amount * 0.2);
      const ch = feeCharge(`ch_hr${w}`, amount, fee);
      const seen: any[] = [];
      const open: any[] = [];
      let failed = false;
      let k = 0;
      const ev = async (o: any, type = "refund.updated") => (seen.push([type, { ...o }]), feeEv(`evt_hr${w}_${++k}`, type, o));
      for (let step = 0; step < 8; step++) {
        const left = amount - ch.amount_refunded;
        if (left > 0 && rnd(3)) {
          const part = rnd(3) ? 1 + rnd(left) : left;
          const how = rnd(4);
          const r = how === 0 ? makeRefund(ch, part, { byStripe: true, created: NOW_S + step }) : how === 1 ? dashRefund(ch, part, NOW_S + step) : heldRefund(ch, part, NOW_S + step);
          if (how === 3) r.pending_reason = "processing";
          if (how > 1) open.push(r);
          await ev(r, "refund.created");
        } else if (open.length) {
          const r = open.splice(rnd(open.length), 1)[0];
          if (rnd(5)) goesThrough(r);
          else (failed = true), fails(ch, r);
          await ev(r);
        }
        if (seen.length && rnd(2)) await feeEv(`evt_hr${w}_${++k}`, ...(seen[rnd(seen.length)] as [string, any]));
        if (!rnd(3)) feeIdem.clear();
        assert.ok(feeOf(ch).amount_refunded <= fee, `world ${w}: ${feeOf(ch).amount_refunded} of ${fee}`);
      }
      for (const r of open) await ev(goesThrough(r));
      await feeEv(`evt_hr${w}_end`, "charge.refunded", ch);
      const got = feeOf(ch).amount_refunded;
      const share = feeShare(fee, amount, ch.amount_refunded);
      assert.ok(got <= fee && got >= share - 8, `world ${w}`);
      // (Stripe rounds each API refund's share by itself: a unit each)
      if (!failed) assert.ok(Math.abs(got - share) <= feeRefunds.filter((r: any) => r.charge === ch.id && r.metadata.openpolsia_fee).length, `world ${w}: ${got}, share ${share}`);
      for (const id of new Set(feeOf(ch)._refunds.map((x: any) => x.metadata?.openpolsia_refund).filter(Boolean))) {
        const r = feeRefunds.find((x: any) => x.id === id);
        assert.ok(feeOf(ch)._refunds.filter((x: any) => x.metadata?.openpolsia_refund === id).reduce((n: number, x: any) => n + x.amount, 0) <= Math.ceil((fee * r.amount) / amount) + 1, "no refund gets more than its part");
      }
    }
  } finally {
    console.error = error;
    d1db.exec("DELETE FROM stripe_fee_return_problem");
  }
});

await test("a refund that fails after its fee went back is kept for /admin/metrics (never taken back by itself)", async () => {
  const consoleError = console.error;
  console.error = () => {};
  try {
    const ch = feeCharge("ch_fail1", 1000, 200);
    const r = dashRefund(ch, 500);
    await feeEv("evt_fail1", "refund.created", r);
    assert.deepEqual(ourReturns(ch), [100]);
    r.status = "failed";
    await feeEv("evt_fail2", "refund.updated", r);
    assert.deepEqual(ourReturns(ch), [100], "nothing taken back");
    // Through the API: Stripe returned it
    const viaApi = makeRefund(ch, 200, { byStripe: true });
    viaApi.status = "canceled";
    await feeEv("evt_fail3", "refund.updated", viaApi);
    // Only refund.failed comes
    const lone = dashRefund(feeCharge("ch_fail3", 1000, 200), 500);
    await feeEv("evt_fail5", "refund.created", lone);
    lone.status = "failed";
    await feeEv("evt_fail6", "refund.failed", lone);
    // A failed refund whose fee never went back: nothing to say
    const quiet = dashRefund(feeCharge("ch_fail2", 1000, 200), 100);
    quiet.status = "failed";
    await feeEv("evt_fail4", "refund.updated", quiet);
    const rows = d1db.prepare("SELECT refund_id, mode, charge_id, returned, by_stripe, status FROM stripe_fee_return_problem ORDER BY refund_id").all() as any[];
    assert.deepEqual(
      rows.map((x) => ({ ...x })),
      [
        { refund_id: r.id, mode: "test", charge_id: "ch_fail1", returned: 100, by_stripe: 0, status: "failed" },
        { refund_id: viaApi.id, mode: "test", charge_id: "ch_fail1", returned: null, by_stripe: 1, status: "canceled" },
        { refund_id: lone.id, mode: "test", charge_id: "ch_fail3", returned: 100, by_stripe: 0, status: "failed" }
      ].sort((x, y) => (x.refund_id < y.refund_id ? -1 : 1))
    );
    const { feeReturnProblems } = await import("../src/capabilities/payments/stripe-connect");
    const html = feeReturnWarningsHTML(await feeReturnProblems(DB));
    assert.match(html, /Fees returned for refunds that didn't go through/);
    assert.ok(html.includes(r.id) && html.includes("€1.00 returned by OpenPolsia") && html.includes("fee returned by Stripe"));
    assert.equal(feeReturnWarningsHTML([]), "");
  } finally {
    console.error = consoleError;
  }
});

await test("charges read from Stripe (no event): the fee on a refund goes back, and is tried again while it is owed", async () => {
  const consoleError = console.error;
  console.error = () => {};
  const ch = feeCharge("ch_fee7", 1000, 200);
  listedCharges.push({ account: "acct_fee9", mode: "test", charge: ch });
  try {
    forgetChargeReads();
    await syncRecentCharges(env, "c9", {});
    assert.equal(feeOf(ch).amount_refunded, 0);
    dashRefund(ch, 400);
    feeRefundFail = 500;
    forgetChargeReads();
    await syncRecentCharges(env, "c9", {});
    assert.equal(feeOf(ch).amount_refunded, 0, "Stripe failed");
    feeRefundFail = null;
    forgetChargeReads();
    await syncRecentCharges(env, "c9", {});
    assert.equal(feeOf(ch).amount_refunded, 80, "tried again though the refund amount didn't change");
    assert.equal((d1db.prepare("SELECT fee_refunded FROM stripe_charge WHERE charge_id = 'ch_fee7'").get() as any).fee_refunded, 80);
    const n = calls.length;
    forgetChargeReads();
    await syncRecentCharges(env, "c9", {});
    assert.ok(!calls.slice(n).some((c) => c.path.startsWith("/v1/application_fees")), "nothing owed: no fee calls");
  } finally {
    listedCharges.length = 0;
    feeRefundFail = null;
    console.error = consoleError;
  }
});

await test("refunds from before fees went back: the webhook leaves them; the admin route lists them (a dry run, 100 charges a page), returns them once, and says what went back before a failure", async () => {
  const consoleError = console.error;
  console.error = () => {};
  const long = FEE_START - 86400;
  try {
    // Two $1 live payments refunded before: the founder saw -$0.40. A third
    // in euros whose fee Stripe keeps in dollars
    const old = [feeCharge("ch_old1", 100, 20, "live", "usd"), feeCharge("ch_old2", 100, 20, "live", "usd"), feeCharge("ch_old3", 100, 25, "live", "eur", "usd")];
    for (const ch of old) {
      ch.created = long;
      dashRefund(ch, 100, long);
      listedCharges.push({ account: "acct_fee9live", mode: "live", charge: ch });
    }
    const n = feePosts().length;
    await feeEv("evt_old1", "charge.refunded", old[0], "live");
    await feeEv("evt_old2", "charge.refunded", old[1], "live");
    assert.equal(feePosts().length, n, "past refunds aren't touched by themselves");
    let s = await paymentsSummary(env, "c9");
    assert.deepEqual(s.revenue.live, [{ currency: "usd", payments: 2, gross: 200, refunds: 200, disputes: 0, fee: 40, feeEstimated: false, net: -40 }]);
    // The dry run, one page at a time: what would go back, nothing sent or stored
    let dry = (await returnPastFees(env, "c9", "live", { apply: false, limit: 2 })) as any;
    assert.deepEqual(dry.charges.map((c: any) => [c.charge, c.currency, c.fee, c.feeRefunded, c.returns.map((r: any) => r.amount)]), [["ch_old1", "usd", 20, 0, [20]]]);
    assert.equal(dry.next, "ch_old1");
    dry = (await returnPastFees(env, "c9", "live", { apply: false, after: dry.next, limit: 2 })) as any;
    assert.deepEqual(dry.charges.map((c: any) => c.charge), ["ch_old2", "ch_old3"]);
    assert.deepEqual(dry.total, { usd: 45 }, "in the fee's currency");
    assert.equal(dry.next, null);
    assert.equal(feePosts().length, n);
    assert.equal(feeOf(old[0]).amount_refunded, 0);
    // Applied; Stripe fails on the second: what went back before is in the answer
    feeRefundFail = 500;
    feeRefundFailFees.add("fee_ch_old2");
    let done = (await returnPastFees(env, "c9", "live", { apply: true })) as any;
    assert.equal(done.failedCharge, "ch_old2");
    assert.match(done.error, /Stripe answered 500/);
    assert.deepEqual(done.charges.map((c: any) => c.charge), ["ch_old1"]);
    assert.deepEqual(done.total, { usd: 20 });
    feeRefundFail = null;
    feeRefundFailFees.clear();
    done = (await returnPastFees(env, "c9", "live", { apply: true })) as any;
    assert.deepEqual(done.charges.map((c: any) => c.charge), ["ch_old2", "ch_old3"], "the first isn't returned again");
    assert.equal(done.error, undefined);
    assert.equal(feePosts().length, n + 4, "three returns and the one Stripe failed");
    assert.ok(feePosts().slice(n).every((p) => p.headers.authorization === "Bearer sk_live_platform" && /^openpolsia-fee-return-re_ch_old\d_\d+-0$/.test(p.headers["idempotency-key"])));
    s = await paymentsSummary(env, "c9");
    assert.deepEqual(s.revenue.live.find((l) => l.currency === "usd"), { currency: "usd", payments: 2, gross: 200, refunds: 200, disputes: 0, fee: 0, feeEstimated: false, net: 0 });
    const again = (await returnPastFees(env, "c9", "live", { apply: true })) as any;
    assert.deepEqual(again.charges, []);
    assert.equal(feePosts().length, n + 4, "three returns and the one Stripe failed");
    assert.deepEqual(await returnPastFees(env, "c1", "test", { apply: false }).then((r: any) => r.charges), []);
    assert.match(((await returnPastFees(env, "nope", "live", { apply: false })) as any).error, /no live Stripe account/);
    assert.match(((await returnPastFees(env, "c9", "live", { apply: false, after: "x/y" })) as any).error, /charge id/);
  } finally {
    listedCharges.length = 0;
    feeRefundFail = null;
    feeRefundFailFees.clear();
    console.error = consoleError;
  }
});

await test("the start of fee returns: the FEE_RETURNS_FROM var, else when migration 0035 ran, else none by themselves; the estimate keeps the fee of payments from before", async () => {
  const saved = env.FEE_RETURNS_FROM;
  const consoleError = console.error;
  console.error = () => {};
  try {
    assert.equal(await feeReturnsFrom(env), FEE_START);
    env.FEE_RETURNS_FROM = undefined;
    forgetFeeReturnsFrom();
    const migrated = Date.parse((d1db.prepare("SELECT at FROM stripe_fee_return_start WHERE id = 1").get() as any).at) / 1000;
    assert.equal(await feeReturnsFrom(env), migrated);
    env.FEE_RETURNS_FROM = "soon";
    forgetFeeReturnsFrom();
    assert.equal(await feeReturnsFrom(env), migrated, "not a time: the migration's");
    forgetFeeReturnsFrom();
    assert.equal(await feeReturnsFrom({ DB: fakeD1(new DatabaseSync(":memory:")), FEE_RETURNS_FROM: undefined } as any), Infinity, "no migration: never by themselves");
    // Fee not known from Stripe: about 20% of what wasn't refunded, but of
    // all of it for a payment from before (its fee was kept)
    env.FEE_RETURNS_FROM = saved;
    forgetFeeReturnsFrom();
    const row = d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES (?, 'c8', 'live', 'eur', 1000, 1000, NULL, ?, ?)");
    row.run("ch_est_old", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z");
    row.run("ch_est_new", new Date(NOW_S * 1000).toISOString(), new Date(NOW_S * 1000).toISOString());
    const s = await paymentsSummary(env, "c8");
    assert.deepEqual(s.revenue.live, [{ currency: "eur", payments: 2, gross: 2000, refunds: 2000, disputes: 0, fee: 200, feeEstimated: true, net: -200 }]);
  } finally {
    env.FEE_RETURNS_FROM = saved;
    forgetFeeReturnsFrom();
    console.error = consoleError;
  }
});

await test("connected accounts' website address after the move to openpolsia.app: a dry run by default, then changed, then left alone", async () => {
  const live = [...accounts.values()].filter((a) => a._mode === "live");
  assert.ok(live.length > 0, "a live account from the onboarding test");
  for (const a of live) a.business_profile = { url: "https://acme.openpolsia.com" };
  const posts = () => calls.filter((c) => c.method === "POST" && live.some((a) => c.path === `/v1/accounts/${a.id}`)).length;
  const before = posts();
  const dry = await updateBusinessUrls(env, "live");
  assert.equal(dry.apply, false);
  const mine = dry.accounts.find((x) => x.company_id === "c1")!;
  assert.deepEqual({ from: mine.from, to: mine.to, status: mine.status }, { from: "https://acme.openpolsia.com", to: "https://acme.openpolsia.app", status: "would change" });
  assert.equal(posts(), before, "a dry run changes nothing");
  const done = await updateBusinessUrls(env, "live", { apply: true });
  assert.equal(done.accounts.find((x) => x.company_id === "c1")!.status, "changed");
  assert.equal(calls.filter((c) => c.method === "POST" && c.body.get("business_profile[url]") === "https://acme.openpolsia.app").length >= 1, true);
  const again = await updateBusinessUrls(env, "live", { apply: true });
  assert.equal(again.accounts.find((x) => x.company_id === "c1")!.status, "already right");
});

// ---------- OpenPolsia's fee by monthly revenue (fee-tiers.ts, stripe-fee-rebates.ts) ----------

const THIS_MONTH = monthOf(Date.now() / 1000);
const LAST_MONTH = previousMonth(THIS_MONTH);
const M2 = previousMonth(LAST_MONTH);
const M3 = previousMonth(M2);
const M4 = previousMonth(M3);
const M5 = previousMonth(M4);
const M6 = previousMonth(M5);
/** The cron two days into this month (a day after the grace), and a week later */
const JOB_NOW = (monthRange(THIS_MONTH).start + 2 * 86400) * 1000;
const JOB_LATER = (monthRange(THIS_MONTH).start + 9 * 86400) * 1000;
const ALL_MONTHS = { ...REBATE_LIMITS, monthsPerRun: 500, callsPerRun: 2000 };
let nTier = 0;
/** A payment on c9's account in a past month (Stripe's 20% taken), listed by the fake's charge list */
function tierCharge(amount: number, o: { mode?: "test" | "live"; month?: string; created?: number; fee?: number | null; currency?: string; feeCurrency?: string; bt?: any; feeBt?: any; account?: string } = {}) {
  const mode = o.mode || "live";
  const id = `ch_tier${String(++nTier).padStart(4, "0")}`;
  const ch = feeCharge(id, amount, o.fee ?? Math.round(amount * 0.2), mode, o.currency || "eur", o.feeCurrency || o.currency || "eur");
  if (o.account) {
    ch._account = o.account;
    appFees.get(`fee_${id}`).account = o.account;
  }
  ch.created = o.created ?? monthRange(o.month || LAST_MONTH).start + 3600 * nTier;
  if (o.fee === null) {
    ch.application_fee = null;
    ch.application_fee_amount = null;
    appFees.delete(`fee_${id}`);
  }
  if (o.bt) ch.balance_transaction = o.bt;
  if (o.feeBt) appFees.get(`fee_${id}`).balance_transaction = o.feeBt;
  listedCharges.push({ account: ch._account, mode, charge: ch });
  return ch;
}
/** What OpenPolsia still has of these payments' fees */
const keptOf = (...chs: any[]) => chs.reduce((n, ch) => n + (feeOf(ch) ? feeOf(ch).amount - feeOf(ch).amount_refunded : 0), 0);
const rebatePosts = () => feePosts().filter((c) => c.body.get("metadata[openpolsia_rebate]"));
const monthRow = (mode: string, month: string) => d1db.prepare("SELECT * FROM stripe_fee_month WHERE company_id = 'c9' AND mode = ? AND month = ?").get(mode, month) as any;
const rebateRows = (mode: string, month: string) =>
  (d1db.prepare("SELECT currency, payments, revenue, kept, target, rebated, skipped FROM stripe_fee_rebate WHERE company_id = 'c9' AND mode = ? AND month = ? ORDER BY currency").all(mode, month) as any[]).map((r) => ({ ...r }));
/** Other companies' accounts are checked too; their noise is not these tests' */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const e = console.error;
  const w = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = e;
    console.warn = w;
  }
}

await test("the brackets: 20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above (like tax brackets); where a month stands", () => {
  const cases: [number, number][] = [
    [0, 0],
    [-500, 0],
    [1, 1], // 0.2 cent: rounded up, never below
    [100_00, 20_00],
    [150_00, 25_00], // the founder's example: 20% × 100 + 10% × 50
    [1_000_00, 110_00],
    [10_000_00, 785_00],
    [20_000_00, 1_285_00]
  ];
  for (const [revenue, fee] of cases) assert.equal(bracketFee(revenue), fee, `€${revenue / 100}`);
  // Never more than Stripe's 20%, and it only goes up with revenue
  let last = 0;
  for (let r = 0; r <= 2_000_000; r += 777) {
    const f = bracketFee(r);
    assert.ok(f >= last && f <= Math.ceil(r * 0.2), String(r));
    last = f;
  }
  // Another currency: the brackets move with its rate to euros
  assert.equal(bracketFee(150_00, 0.9), 2612, "$150 at 0.90 €/$ = €135: €23.50 = $26.11, rounded up");
  assert.equal(bracketFee(20_000, 0.6), 3667, "¥20,000 at 0.6 euro cent per yen = €120: €22 = ¥3,666.67");
  assert.equal(bracketFee(100_00, 1e-6), 20_00, "a tiny rate: never more than 20%");
  // Months in UTC
  assert.equal(monthOf(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000), "2026-12");
  assert.equal(monthOf(Date.UTC(2027, 0, 1) / 1000), "2027-01");
  assert.equal(previousMonth("2027-01"), "2026-12");
  assert.deepEqual(monthRange("2026-12"), { start: Date.UTC(2026, 11, 1) / 1000, end: Date.UTC(2027, 0, 1) / 1000 });
  // A payment's month is the monthly check's once it is over, from FEE_TIERS_FROM to the end of the flat fee's notice period
  const dec = Date.UTC(2026, 11, 15) / 1000;
  const inJan = Date.UTC(2027, 0, 3);
  const flat = Date.UTC(2026, 11, 10, 12) / 1000; // the flat fee from 10 Dec: brackets up to January (30 days)
  const b = (FEE_TIERS_FROM: string | undefined, flatFrom = Infinity) => bracketMonths({ FEE_TIERS_FROM }, flatFrom);
  assert.deepEqual(b("2026-12"), { from: "2026-12", until: null }, "no flat start: no end");
  assert.deepEqual(b("2026-12", flat), { from: "2026-12", until: "2027-01" });
  assert.deepEqual(b("2026-12", Date.UTC(2026, 11, 1) / 1000), { from: "2026-12", until: "2026-12" }, "1 Dec + 30 days is still December");
  assert.equal(b("2027-03", flat), null, "the notice ends before the brackets would start: none");
  assert.equal(b(undefined, flat), null);
  assert.equal(settledMonth(b("2026-12"), dec, inJan), "2026-12");
  assert.equal(settledMonth(b("2026-12", flat), dec, inJan), "2026-12", "December stays a bracket month");
  assert.equal(settledMonth(b("2026-12", flat), Date.UTC(2027, 0, 20) / 1000, Date.UTC(2027, 1, 2)), "2027-01", "January: the notice period");
  assert.equal(settledMonth(b("2026-12", flat), Date.UTC(2027, 1, 5) / 1000, Date.UTC(2027, 2, 2)), null, "February: the flat fee alone");
  assert.equal(settledMonth(b("2026-12"), dec, Date.UTC(2026, 11, 20)), null, "this month: not yet");
  assert.equal(settledMonth(b("2027-01"), dec, inJan), null, "before the brackets");
  assert.equal(settledMonth(b(undefined), dec, inJan), null, "off");
  assert.equal(settledMonth(b("soon"), dec, inJan), null, "not a month: off");
  assert.ok(inBrackets(b("2026-12", flat), "2027-01") && !inBrackets(b("2026-12", flat), "2027-02") && !inBrackets(null, "2026-12"));
});

await test("the flat fee: 10% of each payment (at least €0.30, never more than the payment), Stripe's fees included; a month in the notice period costs the lower of the brackets and the old rules for payments before the change plus 10% after", () => {
  assert.equal(FEE_BPS, 1000);
  assert.equal(FEE_TEXT, "10% of each payment (at least €0.30), Stripe's fees included");
  // The minimum per payment, per currency; never more than the payment
  assert.equal(paymentFee(100_00, "eur"), 10_00);
  assert.equal(paymentFee(2_00, "eur"), 30, "€2: the €0.30 minimum, not €0.20");
  assert.equal(paymentFee(3_00, "eur"), 30);
  assert.equal(paymentFee(3_01, "eur"), 31, "10% rounded up from there");
  assert.equal(paymentFee(20, "eur"), 20, "never more than the payment");
  assert.equal(paymentFee(1_00, "USD"), 35, "about the same in dollars");
  assert.equal(paymentFee(100, "jpy"), 50, "zero-decimal: ¥50");
  assert.equal(paymentFee(1_00, "xyz"), 10, "a currency without a minimum: the rate");
  assert.equal(paymentFee(0, "eur"), 0);
  assert.equal(paymentFee(2_00, "eur", 750), 30, "a deal rate keeps the minimum");
  assert.equal(feeMinOf("EUR"), 30);
  assert.equal(feeText(750), "7.5% of each payment (at least €0.30; this company's own rate), Stripe's fees included");
  assert.ok(validFeeBps(0) && validFeeBps(750) && validFeeBps(1000) && !validFeeBps(1001) && !validFeeBps(7.5) && !validFeeBps(-1) && !validFeeBps("500"));
  // Without payments from the flat start: the brackets, as before
  for (const r of [0, 50_00, 150_00, 2_000_00, 20_000_00]) assert.equal(monthTarget(r, 0), bracketFee(r), String(r));
  // Only flat payments: 10% unless the brackets come lower (above €1,400 a month)
  assert.equal(monthTarget(50_00, 50_00), 5_00, "€50: 10%, not the brackets' €10");
  assert.equal(monthTarget(1_000_00, 1_000_00), 100_00, "€1,000: 10% (brackets €110)");
  assert.equal(monthTarget(1_400_00, 1_400_00), 140_00, "€1,400: the same either way");
  assert.equal(monthTarget(2_000_00, 2_000_00), bracketFee(2_000_00), "€2,000: the brackets' €185, not €200 (the notice period)");
  // Before and after the change in one month: payments before keep the brackets
  assert.equal(monthTarget(150_00, 50_00), bracketFee(100_00) + 5_00, "€100 before (€20) + €50 after (€5)");
  assert.equal(monthTarget(4_000_00, 2_000_00), Math.min(bracketFee(4_000_00), bracketFee(2_000_00) + 200_00), "never more than the brackets on the whole month");
  // Never above the brackets, never above the old rules plus 10%
  for (let r = 0; r <= 3_000_000; r += 9_973)
    for (const share of [0, 0.3, 1]) {
      const f = Math.round(r * share);
      const t = monthTarget(r, f);
      assert.ok(t <= bracketFee(r) && t <= bracketFee(r - f) + Math.ceil(f / 10) && t >= 0, `${r} ${f}`);
    }
  // The minimum counts per payment: ten €2 payments cost €3 (not €2), unless the brackets come lower
  assert.equal(monthTarget(20_00, 20_00, 10 * paymentFee(2_00, "eur")), 3_00);
  assert.equal(monthTarget(1_00, 1_00, paymentFee(1_00, "eur")), 20, "€1: the brackets' €0.20 is lower (the notice period)");
  assert.equal(monthTarget(1_00, 1_00, paymentFee(1_00, "eur"), false), 30, "after the bracket months: €0.30");
  // The plan: flat payments' own fees (by the company's rate and minimum) in the month's fee
  const plan = planMonth({
    payments: [{ currency: "eur", revenue: 2_00, flat: true, flatFee: 30 }, { currency: "eur", revenue: 2_00, flat: true, flatFee: 30 }],
    fees: [{ id: "fee_m1", charge: "ch_m1", currency: "eur", remaining: 40, refunded: 0, due: 30 }, { id: "fee_m2", charge: "ch_m2", currency: "eur", remaining: 31, refunded: 0, due: 30 }, { id: "fee_m3", charge: "ch_m3", currency: "eur", remaining: 40, refunded: 0 }],
    rates: { eur: 1 },
    ceiling: false
  });
  assert.deepEqual([plan.targetEur, plan.currencies[0].owed, plan.currencies[0].refunds.map((r) => [r.fee, r.amount])], [102, 9, [["fee_m1", 9]]], "per payment: €0.40 kept of a €0.30 fee gives €0.09 back (a cent of rounding each); €0.31 nothing; a fee without a due (unknown currency) nothing");
});

await test("the plan for a month: the brackets once on all currencies in euros, split by what was kept; from the fees with the most left; never more than was kept, never below the bracket fee", () => {
  const f = (id: string, remaining: number, currency = "eur", refunded = 0) => ({ id, charge: `ch_${id}`, currency, remaining, refunded });
  const owedOf = (p: ReturnType<typeof planMonth>) => p.currencies.reduce((n, c) => n + c.owed, 0);
  const p = planMonth({ payments: [{ currency: "eur", revenue: 100_00 }, { currency: "eur", revenue: 50_00 }], fees: [f("fee_b", 10_00), f("fee_a", 20_00)], rates: { eur: 1 } });
  assert.deepEqual(
    p.currencies.map((c) => ({ currency: c.currency, payments: c.payments, revenue: c.revenue, kept: c.kept, target: c.target, owed: c.owed, refunds: c.refunds })),
    [{ currency: "eur", payments: 2, revenue: 150_00, kept: 30_00, target: 25_00, owed: 5_00, refunds: [{ fee: "fee_a", charge: "ch_fee_a", amount: 5_00, refundedBefore: 0 }] }]
  );
  assert.deepEqual([p.revenueEur, p.keptEur, p.targetEur], [150_00, 30_00, 25_00]);
  // Refunds lower the revenue: €150 paid, €50 refunded (its 20% went back already)
  assert.equal(owedOf(planMonth({ payments: [{ currency: "eur", revenue: 100_00 }, { currency: "eur", revenue: 0 }], fees: [f("fee_a", 20_00), f("fee_b", 0, "eur", 10_00)], rates: { eur: 1 } })), 0);
  // Kept less than the bracket fee (a fee refunded by hand, a refund that failed after a rebate): nothing, never a charge
  assert.equal(owedOf(planMonth({ payments: [{ currency: "eur", revenue: 1_000_00 }], fees: [f("fee_a", 50_00, "eur", 150_00)], rates: { eur: 1 } })), 0);
  // Everything refunded, the fee kept: all of it, and not a cent more
  assert.deepEqual(planMonth({ payments: [{ currency: "eur", revenue: 0 }], fees: [f("fee_a", 20_00)], rates: { eur: 1 } }).currencies[0].refunds.map((r) => r.amount), [20_00]);
  // Two currencies: one month, not brackets twice. €150 + $150 at 0.90 = €285 -> €38.50 by the brackets, not €25 + €23.50
  const two = planMonth({ payments: [{ currency: "eur", revenue: 150_00 }, { currency: "usd", revenue: 150_00 }], fees: [f("fee_e", 30_00), f("fee_u", 30_00, "usd")], rates: { eur: 1, usd: 0.9 } });
  assert.deepEqual([two.revenueEur, two.keptEur, two.targetEur], [285_00, 57_00, 38_50]);
  // Split by what was kept in euros: €30 of €57 and €27 of €57
  assert.deepEqual(two.currencies.map((c) => [c.currency, c.kept, c.target, c.owed]), [["eur", 30_00, 20_27, 9_73], ["usd", 30_00, 20_27, 9_73]]);
  // A currency without a rate that kept 20%: it alone stays at 20%, the rest by the brackets without it
  const odd = planMonth({ payments: [{ currency: "eur", revenue: 150_00 }, { currency: "gbp", revenue: 10_00 }], fees: [f("fee_e", 30_00), f("fee_g", 2_00, "gbp")], rates: { eur: 1 } });
  assert.equal(odd.skipped, undefined);
  assert.deepEqual(odd.currencies.map((c) => [c.currency, c.kept, c.target, c.owed, !!c.skipped]), [["eur", 30_00, 25_00, 5_00, false], ["gbp", 2_00, 2_00, 0, true]]);
  // Kept less than 20% of it (a payment without a fee): the whole month stays at 20%
  const short = planMonth({ payments: [{ currency: "eur", revenue: 150_00 }, { currency: "gbp", revenue: 10_00 }, { currency: "gbp", revenue: 1_00 }], fees: [f("fee_e", 30_00), f("fee_g", 2_00, "gbp")], rates: { eur: 1 } });
  assert.match(short.skipped!, /no exchange rate to euros for gbp/);
  assert.equal(owedOf(short), 0);
  let seed = 11;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
  for (let i = 0; i < 500; i++) {
    const curs = ["eur", "usd", "jpy"].slice(0, 1 + rnd(3));
    const rates: Record<string, number> = { eur: 1, usd: 0.8 + rnd(40) / 100, jpy: 0.5 + rnd(20) / 100 };
    // Sometimes a currency without a rate: left out only when it kept 20% (its fees then stand)
    const rateless = rnd(4) === 0 && curs.length > 1 ? curs[curs.length - 1] : null;
    const fees = Array.from({ length: 1 + rnd(8) }, (_, j) => f(`fee_${j}`, rnd(50_000), curs[rnd(curs.length)], rnd(1000)));
    const payments = Array.from({ length: 1 + rnd(8) }, () => ({ currency: curs[rnd(curs.length)], revenue: rnd(500_000) }));
    const q = planMonth({ payments, fees, rates: rateless ? Object.fromEntries(Object.entries(rates).filter(([c]) => c !== rateless)) : rates });
    if (rateless) {
      const l = q.currencies.find((c) => c.currency === rateless);
      if (l) assert.equal(l.owed, 0);
      if (l && l.kept * 5 < l.revenue) assert.ok(q.skipped && owedOf(q) === 0);
    }
    const keptEur = q.currencies.reduce((n, c) => n + c.kept * rates[c.currency], 0);
    const owedEur = q.currencies.reduce((n, c) => n + c.owed * rates[c.currency], 0);
    const target = bracketFee(Math.ceil(payments.reduce((n, x) => n + x.revenue * rates[x.currency], 0) - 1e-9));
    // What stays is never below the bracket fee (rounding: never more than a unit per currency refunded)
    assert.ok(keptEur - owedEur >= Math.min(keptEur, target) - 1e-6, JSON.stringify({ keptEur, owedEur, target }));
    // ...and, with every rate known, never more than a unit per currency above it
    if (!rateless) assert.ok(keptEur - owedEur <= Math.max(target, 0) + curs.length + 1e-6 || owedEur === 0);
    for (const c of q.currencies) {
      assert.equal(c.refunds.reduce((n, r) => n + r.amount, 0), c.owed);
      assert.ok(c.owed <= c.kept && c.owed >= 0);
    }
    for (const r of q.currencies.flatMap((c) => c.refunds)) assert.ok(r.amount > 0 && r.amount <= fees.find((x) => x.id === r.fee)!.remaining);
  }
});

await test("the monthly refund: a dry run, then once per month (a second look a week later), as the platform, marked and idempotent; a refund later redoes the month (not 20% of it), Stripe failing is tried again", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = LAST_MONTH;
  try {
    const t1 = tierCharge(100_00); // €100, Stripe took €20
    const t2 = tierCharge(50_00); // €50, Stripe took €10
    tierCharge(70_00, { created: NOW_S }); // this month: not counted
    tierCharge(50_00, { mode: "test" }); // test mode: its own month, €50 is all at 20%
    const n = rebatePosts().length;
    const dry = await rebateMonth(env, "live", "c9", LAST_MONTH, { apply: false, nowMs: JOB_NOW });
    assert.deepEqual(
      dry.currencies.map((c) => ({ currency: c.currency, payments: c.payments, revenue: c.revenue, kept: c.kept, target: c.target, owed: c.owed, refunds: c.refunds })),
      [{ currency: "eur", payments: 2, revenue: 150_00, kept: 30_00, target: 25_00, owed: 5_00, refunds: [{ fee: `fee_${t1.id}`, charge: t1.id, amount: 5_00, refundedBefore: 0 }] }]
    );
    assert.equal(rebatePosts().length, n, "a dry run refunds nothing");
    await assert.rejects(rebateMonth(env, "live", "c9", THIS_MONTH, { apply: false }), /isn't over/);
    await assert.rejects(rebateMonth(env, "live", "c9", M2, { apply: false, nowMs: JOB_NOW }), /isn't checked/);

    // Not before the month is over for a day
    await quietly(() => runFeeRebates(env, (monthRange(THIS_MONTH).start + 3600) * 1000, ALL_MONTHS));
    assert.equal(monthRow("live", LAST_MONTH), undefined);
    await quietly(() => runFeeRebates(env, JOB_NOW, ALL_MONTHS));
    const posts = rebatePosts().slice(n);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, `/v1/application_fees/fee_${t1.id}/refunds`);
    assert.equal(posts[0].body.get("amount"), "500");
    assert.equal(posts[0].body.get("metadata[openpolsia_rebate]"), LAST_MONTH);
    assert.equal(posts[0].body.get("metadata[openpolsia_company]"), "c9");
    assert.equal(posts[0].body.get("metadata[openpolsia_refund]"), null, "never taken for a refund's return");
    assert.equal(posts[0].headers["idempotency-key"], `openpolsia-fee-rebate-fee_${t1.id}-0`);
    assert.equal(posts[0].headers["stripe-account"], undefined, "as the platform");
    assert.equal(posts[0].headers.authorization, "Bearer sk_live_platform");
    assert.equal(keptOf(t1, t2), 25_00, "€25 for €150");
    assert.deepEqual(rebateRows("live", LAST_MONTH), [{ currency: "eur", payments: 2, revenue: 150_00, kept: 25_00, target: 25_00, rebated: 5_00, skipped: null }]);
    assert.deepEqual(rebateRows("test", LAST_MONTH), [{ currency: "eur", payments: 1, revenue: 50_00, kept: 10_00, target: 10_00, rebated: 0, skipped: null }]);
    let row = monthRow("live", LAST_MONTH);
    assert.equal(row.state, "due");
    assert.equal(row.runs, 1);
    assert.equal(row.due_at, new Date((monthRange(LAST_MONTH).end + 8 * 86400) * 1000).toISOString(), "a second look a week after the month");
    // Again the same day: not due; a week later: nothing owed, done
    await quietly(() => runFeeRebates(env, JOB_NOW + 3600_000, ALL_MONTHS));
    await quietly(() => runFeeRebates(env, JOB_LATER, ALL_MONTHS));
    assert.equal(rebatePosts().length, n + 1);
    row = monthRow("live", LAST_MONTH);
    assert.deepEqual([row.state, row.runs], ["done", 2]);
    // Even when Stripe forgot the Idempotency-Keys and the table is gone: what is owed is read from Stripe
    feeIdem.clear();
    const again = await rebateMonth(env, "live", "c9", LAST_MONTH, { apply: true, nowMs: JOB_LATER });
    assert.deepEqual(again.currencies.map((c) => [c.kept, c.owed, c.rebatedBefore, c.done.length]), [[25_00, 0, 5_00, 0]]);
    assert.equal(rebatePosts().length, n + 1);

    // The founder refunds the €50 payment in their dashboard after the month: no 20% of it here, the month is checked again
    const nReturns = feePosts().length;
    const r = dashRefund(t2, 50_00);
    assert.equal((await feeEv("evt_tier_r1", "refund.created", r, "live")).status, 200);
    assert.equal((await feeEv("evt_tier_r1c", "charge.refunded", t2, "live")).status, 200);
    assert.equal(feePosts().length, nReturns, "nothing returned for the refund itself");
    row = monthRow("live", LAST_MONTH);
    assert.equal(row.state, "due");
    assert.ok(row.marks >= 1);
    // Stripe fails: the month waits 6 hours, /admin/metrics says so
    feeRefundFail = 500;
    await quietly(() => runFeeRebates(env, JOB_LATER + 3600_000, ALL_MONTHS));
    feeRefundFail = null;
    row = monthRow("live", LAST_MONTH);
    assert.equal(row.state, "error");
    assert.match(row.error, /Stripe answered 500/);
    assert.equal(row.due_at, new Date(JOB_LATER + 3600_000 + REBATE_LIMITS.retryMs).toISOString());
    assert.ok((await feeRebateProblems(DB)).some((p) => p.company_id === "c9" && p.month === LAST_MONTH && p.mode === "live"));
    assert.match(feeRebateWarningsHTML(await feeRebateProblems(DB)), new RegExp(`Monthly fee refunds to look at.*live · ${LAST_MONTH} · company c9`));
    await quietly(() => runFeeRebates(env, JOB_LATER + 2 * 3600_000, ALL_MONTHS));
    assert.equal(keptOf(t1, t2), 25_00, "not again before 6 hours");
    await quietly(() => runFeeRebates(env, JOB_LATER + 7 * 3600_000, ALL_MONTHS));
    assert.equal(keptOf(t1, t2), 20_00, "€100 left in the month: €20");
    assert.deepEqual(rebateRows("live", LAST_MONTH), [{ currency: "eur", payments: 2, revenue: 100_00, kept: 20_00, target: 20_00, rebated: 10_00, skipped: null }]);
    assert.equal(monthRow("live", LAST_MONTH).state, "done");
    assert.ok(!(await feeRebateProblems(DB)).some((p) => p.company_id === "c9" && p.month === LAST_MONTH && p.mode === "live"));
    // The dashboard's fee: less the monthly refunds
    assert.equal((d1db.prepare("SELECT fee_refunded FROM stripe_charge WHERE charge_id = ?").get(t1.id) as any)?.fee_refunded, 10_00);

    // Through the API: a payment of last month gets no refund_application_fee (its month is checked
    // again); one of this month still does
    const old = tierCharge(40_00, { mode: "test" });
    let res = await api("POST", "/v1/refunds", { key: c9Key, body: `charge=${old.id}&amount=1000`, companyId: "c9" });
    assert.equal(res.status, 200);
    let sent = lastCall();
    assert.equal(sent.body.get("refund_application_fee"), null);
    assert.equal(sent.body.get("metadata[openpolsia_fee]"), null);
    assert.equal(feeOf(old).amount_refunded, 0);
    const fresh = tierCharge(40_00, { mode: "test", created: NOW_S });
    res = await api("POST", "/v1/refunds", { key: c9Key, body: `charge=${fresh.id}&amount=1000`, companyId: "c9" });
    sent = lastCall();
    assert.equal(sent.body.get("refund_application_fee"), "true");
    assert.equal(feeOf(fresh).amount_refunded, 200, "20% of this month's refund, by Stripe");
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

await test("a check that stops half way (Stripe fails, a crash, forgotten Idempotency-Keys) refunds only the rest when run again, never more than was kept", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M3;
  try {
    // €3,000 in the month: €20 + €90 + €150 = €260; Stripe took €600
    const chs = [tierCharge(1_000_00, { month: M2 }), tierCharge(1_000_00, { month: M2 }), tierCharge(1_000_00, { month: M2 })];
    const plan = await rebateMonth(env, "live", "c9", M2, { apply: false, nowMs: JOB_NOW });
    assert.deepEqual(plan.currencies.map((c) => [c.revenue, c.kept, c.target, c.owed]), [[3_000_00, 600_00, 260_00, 340_00]]);
    assert.deepEqual(plan.currencies[0].refunds.map((r) => r.amount), [200_00, 140_00]);
    const n = rebatePosts().length;
    // The second refund fails: the first went through
    feeRefundFail = 500;
    feeRefundFailFees.add(plan.currencies[0].refunds[1].fee);
    const first = await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    feeRefundFail = null;
    feeRefundFailFees.clear();
    assert.match(first.error!, /Stripe answered 500/);
    assert.deepEqual(first.currencies[0].done.map((r) => r.amount), [200_00]);
    assert.equal(keptOf(...chs), 400_00);
    // A crash after the refund, before anything was written, and Stripe forgot the keys
    d1db.prepare("DELETE FROM stripe_fee_rebate WHERE company_id = 'c9' AND month = ?").run(M2);
    feeIdem.clear();
    const second = await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    assert.equal(second.error, undefined);
    assert.deepEqual(second.currencies.map((c) => [c.kept, c.owed, c.rebatedBefore]), [[400_00, 140_00, 200_00]]);
    assert.equal(keptOf(...chs), 260_00, "exactly the bracket fee");
    assert.deepEqual(rebateRows("live", M2), [{ currency: "eur", payments: 3, revenue: 3_000_00, kept: 260_00, target: 260_00, rebated: 340_00, skipped: null }]);
    // Run again and again: nothing more
    await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    // (The one that failed, then it again)
    assert.deepEqual(rebatePosts().slice(n).map((p) => Number(p.body.get("amount"))), [200_00, 140_00, 140_00]);
    // Two checks at the same moment: the same plan, the same keys, one refund each
    const c4 = tierCharge(1_000_00, { month: M2 });
    await Promise.all([rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW }), rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW })]);
    assert.equal(keptOf(...chs, c4), bracketFee(4_000_00), "€4,000: €335");
    // Everything refunded to customers, the fees not: all of the fees go back, not a cent more
    for (const ch of [...chs, c4]) dashRefund(ch, ch.amount_captured - ch.amount_refunded);
    await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    assert.equal(keptOf(...chs, c4), 0);
    for (const ch of [...chs, c4]) assert.ok(feeOf(ch).amount_refunded <= feeOf(ch).amount);
    const k = rebatePosts().length;
    await rebateMonth(env, "live", "c9", M2, { apply: true, nowMs: JOB_NOW });
    assert.equal(rebatePosts().length, k);
    // Out of Stripe calls for this cron run after one refund: the rest next time
    const more = [tierCharge(1_000_00, { month: M3 }), tierCharge(1_000_00, { month: M3 }), tierCharge(1_000_00, { month: M3 })];
    await assert.rejects(rebateMonth(env, "live", "c9", M3, { apply: true, nowMs: JOB_NOW, budget: { calls: 2 } }), RebateBudgetError);
    assert.equal(keptOf(...more), 400_00, "the list (fees in it) and one refund");
    await rebateMonth(env, "live", "c9", M3, { apply: true, nowMs: JOB_NOW });
    assert.equal(keptOf(...more), 260_00);
  } finally {
    env.FEE_TIERS_FROM = saved;
    feeRefundFail = null;
    feeRefundFailFees.clear();
  }
});

await test("currencies: the brackets once on the whole month in euros (euros exact, others at the rate Stripe converted OpenPolsia's fees at), split by what was kept; a month with a currency without a rate stays at 20%; fees read on their own when the list can't expand them", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M4;
  try {
    const o = { mode: "test" as const, month: M3 };
    const eur = tierCharge(150_00, o); // €30 taken
    const usdInEur = tierCharge(100_00, { ...o, currency: "usd", feeCurrency: "eur", fee: 18_00, bt: { object: "balance_transaction", currency: "eur", amount: 90_00 } });
    tierCharge(50_00, { ...o, fee: null }); // no fee: its revenue still counts
    const usd = tierCharge(150_00, { ...o, currency: "usd", feeBt: { object: "balance_transaction", currency: "eur", amount: 27_00 } }); // $30 taken = €27
    const odd = tierCharge(80_00, { ...o, feeCurrency: "usd", fee: 16_00 }); // settles in euros, its fee in dollars: both count
    // The same plan whether the list expands the fees or each is read on its own; fewer calls when it does
    const k0 = calls.length;
    const dry = await rebateMonth(env, "test", "c9", M3, { apply: false, nowMs: JOB_NOW });
    const withExpand = calls.length - k0;
    expandFees = false;
    const k1 = calls.length;
    const dry2 = await quietly(() => rebateMonth(env, "test", "c9", M3, { apply: false, nowMs: JOB_NOW }));
    const oneByOne = calls.length - k1;
    // A 403 (or any 4xx but 429) falls back too
    expandFees = 403;
    const dry3 = await quietly(() => rebateMonth(env, "test", "c9", M3, { apply: false, nowMs: JOB_NOW }));
    expandFees = 429;
    await assert.rejects(rebateMonth(env, "test", "c9", M3, { apply: false, nowMs: JOB_NOW }), (e: any) => e.status === 429);
    expandFees = true;
    assert.deepEqual(dry2, dry);
    assert.deepEqual(dry3, dry);
    assert.equal(withExpand, 1, "one list call");
    assert.equal(oneByOne, 2 + 4, "the refused list, the list, a call per fee");
    const r = await rebateMonth(env, "test", "c9", M3, { apply: true, nowMs: JOB_NOW });
    // €150 + €90 (the $100 settled in euros) + €50 + €80 + $150 at 0.90 (€135) = €505: €20 + €40.50 = €60.50
    assert.deepEqual([r.revenueEur, r.keptEur, r.targetEur, r.skipped], [505_00, 89_40, 60_50, undefined]);
    const view = r.currencies.map((c) => ({ currency: c.currency, payments: c.payments, revenue: c.revenue, kept: c.kept, target: c.target, owed: c.owed, eurPerUnit: c.eurPerUnit }));
    assert.deepEqual(view, [
      // kept €48 of €89.40 and $46 (€41.40): each keeps its share of €60.50, rounded up
      { currency: "eur", payments: 4, revenue: 370_00, kept: 48_00, target: 32_49, owed: 15_51, eurPerUnit: 1 },
      { currency: "usd", payments: 1, revenue: 150_00, kept: 46_00, target: 31_13, owed: 14_87, eurPerUnit: 0.9 }
    ]);
    assert.equal(keptOf(eur, usdInEur), 32_49);
    assert.equal(keptOf(usd, odd), 31_13);
    assert.ok(32_49 + 31_13 * 0.9 >= 60_50, "never below the bracket fee");
    assert.deepEqual(rebateRows("test", M3).map((x) => [x.currency, x.kept, x.target, x.rebated, x.skipped]), [
      ["eur", 32_49, 32_49, 15_51, null],
      ["usd", 31_13, 31_13, 14_87, null]
    ]);
    // A fee whose balance transaction isn't in euros: the rate its payment settled in euros at.
    // A currency without any rate that kept 20%: it alone stays at 20%
    const g = tierCharge(150_00, { mode: "test", month: M4, currency: "gbp", feeBt: { object: "balance_transaction", currency: "gbp", amount: 30_00 } });
    const e = tierCharge(1_000_00, { mode: "test", month: M4 });
    const u = tierCharge(100_00, { mode: "test", month: M4, currency: "usd", bt: { object: "balance_transaction", currency: "eur", amount: 90_00 }, feeBt: { object: "balance_transaction", currency: "usd", amount: 20_00 } });
    const part = await rebateMonth(env, "test", "c9", M4, { apply: true, nowMs: JOB_NOW });
    assert.equal(part.skipped, undefined);
    // €1,000 + €90 = €1,090: €116.75 over €200 and $20 at 0.90 (€218)
    assert.deepEqual([part.revenueEur, part.keptEur, part.targetEur], [1_090_00, 218_00, 116_75]);
    assert.deepEqual(part.currencies.map((c) => [c.currency, c.eurPerUnit, c.target, !!c.skipped]), [["eur", 1, 107_12, false], ["gbp", null, 30_00, true], ["usd", 0.9, 10_72, false]]);
    assert.deepEqual([keptOf(g), keptOf(e), keptOf(u)], [30_00, 107_12, 10_72]);
    assert.deepEqual(rebateRows("test", M4).map((x) => [x.currency, x.rebated, /no exchange rate/.test(x.skipped || "")]), [["eur", 92_88, false], ["gbp", 0, true], ["usd", 9_28, false]]);
    // Its revenue without 20% kept (a payment without a fee): the whole month stays at 20%
    const g2 = tierCharge(150_00, { mode: "test", month: M5, currency: "gbp", feeBt: { object: "balance_transaction", currency: "gbp", amount: 30_00 } });
    tierCharge(50_00, { mode: "test", month: M5, currency: "gbp", fee: null });
    const e2 = tierCharge(1_000_00, { mode: "test", month: M5 });
    env.FEE_TIERS_FROM = M5;
    const skip = await rebateMonth(env, "test", "c9", M5, { apply: true, nowMs: JOB_NOW });
    assert.match(skip.skipped!, /no exchange rate to euros for gbp/);
    assert.deepEqual([keptOf(g2), keptOf(e2)], [30_00, 200_00]);
    assert.ok(rebateRows("test", M5).every((x) => /no exchange rate/.test(x.skipped) && x.rebated === 0));
  } finally {
    env.FEE_TIERS_FROM = saved;
    expandFees = true;
  }
});

await test("pending refunds count as revenue until they go through (the month is checked again a day later); Stripe's late share of an API refund is never given twice; a refund that fails after a rebate takes nothing back; refund events mark the month", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M5;
  try {
    const key = { companyId: "c9", mode: "live" as const, month: M5 };
    const a = tierCharge(1_000_00, { month: M5 }); // Stripe took €200
    const b = tierCharge(100_00, { month: M5 }); // Stripe took €20
    // B refunded in full through the API while its month was on: pending, and Stripe returns its €20 later
    const rb = makeRefund(b, 100_00, { byStripe: true, stripeLate: true });
    rb.status = "pending";
    const first = await checkMonth(env, key, { nowMs: JOB_NOW, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(first.outcome, "pending");
    // Revenue still €1,100: €20 + €90 + €7.50 = €117.50; B's €20 is Stripe's to return, not ours
    assert.deepEqual([first.result!.revenueEur, first.result!.keptEur, first.result!.targetEur], [1_100_00, 200_00, 117_50]);
    assert.equal(keptOf(a), 117_50);
    assert.equal(feeOf(b).amount_refunded, 0, "nothing of B's fee from us");
    let row = monthRow("live", M5);
    assert.deepEqual([row.state, row.due_at], ["due", new Date(JOB_NOW + REBATE_LIMITS.pendingRetryMs).toISOString()]);
    // It goes through and Stripe returns B's share: €1,000 is €110, exactly
    rb.status = "succeeded";
    stripeReturnsFee(b, 100_00);
    const second = await checkMonth(env, key, { nowMs: JOB_NOW + 25 * 3600_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(second.outcome, "due", "the second look still to come");
    assert.equal(keptOf(a, b), bracketFee(1_000_00));
    assert.equal(feeOf(b).amount_refunded, 20_00, "Stripe's, once");
    // A refund of €500 goes through, then fails after the rebate: nothing is taken back, nothing breaks
    const ra = dashRefund(a, 500_00);
    await checkMonth(env, key, { nowMs: JOB_NOW + 26 * 3600_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(keptOf(a, b), bracketFee(500_00), "€500 left: €60");
    ra.status = "failed";
    a.amount_refunded -= 500_00;
    const n = rebatePosts().length;
    const back = await checkMonth(env, key, { nowMs: JOB_NOW + 27 * 3600_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(back.error, undefined);
    assert.equal(rebatePosts().length, n);
    assert.equal(keptOf(a, b), bracketFee(500_00), "kept below the bracket fee: OpenPolsia takes nothing back");
    assert.deepEqual(back.result!.currencies.map((c) => c.owed), [0]);
    // The failed refund's event marks the month (its charge is read for its date)
    const marks = monthRow("live", M5).marks;
    env.FEE_TIERS_FROM = M5;
    assert.equal((await feeEv("evt_tier_failed", "charge.refund.updated", ra, "live")).status, 200);
    row = monthRow("live", M5);
    assert.equal(row.marks, marks + 1);
    assert.equal(row.state, "due");
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

await test("a month waits for pending refunds a week at most (then finished without holding back, on /admin/metrics); a mark while it runs brings it back at once; the admin route stays under the Workers limit", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M6;
  try {
    const key = { companyId: "c9", mode: "live" as const, month: M6 };
    const a = tierCharge(1_000_00, { month: M6 });
    const b = tierCharge(100_00, { month: M6 });
    const rb = makeRefund(b, 100_00, { byStripe: true, stripeLate: true });
    rb.status = "requires_action";
    // Marked due while the check runs (between its reads of Stripe): due again at once, not in a day
    expandFees = false;
    betweenReads = { charge: b.id, run: () => d1db.prepare("UPDATE stripe_fee_month SET marks = marks + 1 WHERE company_id = 'c9' AND mode = 'live' AND month = ?").run(M6) };
    const t0 = JOB_NOW;
    const r1 = await quietly(() => checkMonth(env, key, { nowMs: t0, budget: { calls: 100 }, fullAllotment: true }));
    expandFees = true;
    assert.equal(betweenReads, null, "the mark came in during the check");
    assert.equal(r1.outcome, "pending");
    let row = monthRow("live", M6);
    assert.deepEqual([row.due_at, row.pending_since], [new Date(t0).toISOString(), new Date(t0).toISOString()]);
    // Not marked: a day later; B's €20 is held back (Stripe's to return)
    const r2 = await checkMonth(env, key, { nowMs: t0 + 3600_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(r2.outcome, "pending");
    row = monthRow("live", M6);
    assert.deepEqual([row.due_at, row.pending_since], [new Date(t0 + 3600_000 + REBATE_LIMITS.pendingRetryMs).toISOString(), new Date(t0).toISOString()]);
    assert.deepEqual([keptOf(a), keptOf(b)], [117_50, 20_00]);
    // Still pending a week later: finished without holding anything back, noted for the owner
    const r3 = await checkMonth(env, key, { nowMs: t0 + REBATE_LIMITS.pendingMaxMs + 3600_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(r3.outcome, "due", "the second look still to come");
    assert.equal(r3.result!.released, true);
    assert.equal(keptOf(a, b), bracketFee(1_100_00), "the €1,100 month at its bracket fee, B's €20 no longer held");
    row = monthRow("live", M6);
    assert.match(row.note, /pending since .*finished without waiting/);
    assert.match(feeRebateWarningsHTML(await feeRebateProblems(DB)), new RegExp(`live · ${M6} · company c9 · refunds or Stripe`));
    // Once nothing is pending the note goes
    rb.status = "succeeded";
    stripeReturnsFee(b, 100_00);
    const r4 = await checkMonth(env, key, { nowMs: t0 + 9 * 86400_000, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(r4.result!.pending, false);
    row = monthRow("live", M6);
    assert.deepEqual([row.note, row.pending_since], [null, null]);
    assert.ok(!(await feeRebateProblems(DB)).some((x) => x.month === M6 && x.company_id === "c9"));
    // The admin route: at most 900 calls (Workers allow 1,000 subrequests)
    assert.equal(ADMIN_MAX_CALLS, 900);
    // One list call covers this month (fees, refunds and their fee refunds come in it)
    const k = calls.length;
    assert.equal((await adminRebateMonth(env, "c9", "live", M6, { apply: false, calls: 1, nowMs: t0 + 9 * 86400_000 })).error, undefined);
    assert.equal(calls.length - k, 1);
  } finally {
    env.FEE_TIERS_FROM = saved;
    expandFees = true;
    betweenReads = null;
  }
});

await test("the cron: one huge company doesn't hold up the others (its own call allotment, then after them an hour later, its refunds kept); rows it can't check take no slots; a month that never gets anywhere is marked failed, and the admin route finishes it", async () => {
  const db2 = new DatabaseSync(":memory:");
  db2.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, description TEXT, active INTEGER, created_at TEXT);`);
  for (const m of ["0027_stripe_connect", "0028_stripe_revenue", "0035_stripe_fee_refunded", "0043_stripe_fee_tiers", "0062_stripe_dispute_lost"]) db2.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const env2: any = { ...env, DB: fakeD1(db2), FEE_TIERS_FROM: M3, STRIPE_TEST_SECRET_KEY: undefined };
  const at = new Date().toISOString();
  const addAccount = (company: string) =>
    db2.prepare("INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, requirements_due, created_at, updated_at) VALUES (?, 'live', ?, 1, 1, 1, '[]', ?, ?)").run(company, `acct_${company}`, at, at);
  // Rows the cron can't check (a month before FEE_TIERS_FROM, test mode without its key), due long ago
  const ins = db2.prepare("INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at) VALUES (?, ?, ?, 'due', '2000-01-01T00:00:00.000Z')");
  for (let i = 0; i < 60; i++) ins.run(`old${i}`, "live", previousMonth(M3), ), ins.run(`test${i}`, "test", M2);
  // The huge one first: 250 payments of €100
  addAccount("kbig");
  const big = Array.from({ length: 250 }, () => tierCharge(100_00, { month: M2, account: "acct_kbig" }));
  const small: any[] = [];
  for (let i = 0; i < 8; i++) {
    addAccount(`k${i}`);
    small.push(tierCharge(1_000_00, { month: M2, account: `acct_k${i}` }));
  }
  const limits = { ...REBATE_LIMITS, callsPerMonth: 40, callsPerRun: 100, maxBusyTries: 3 };
  const rowOf = (company: string, month = M2) => ({ ...(db2.prepare("SELECT * FROM stripe_fee_month WHERE company_id = ? AND month = ?").get(company, month) as any) });
  let t = JOB_NOW;
  const r1 = await quietly(() => runFeeRebates(env2, t, limits));
  assert.ok(r1.busy >= 1);
  for (const ch of small) assert.equal(keptOf(ch), bracketFee(1_000_00), "every small company in the first run");
  const bigKept = keptOf(...big);
  assert.ok(bigKept < 500_000 && bigKept > bracketFee(25_000_00), "the huge one went part of the way");
  assert.equal(rowOf("kbig").due_at, new Date(t + REBATE_LIMITS.busyRetryMs).toISOString(), "an hour later");
  assert.equal(rowOf("kbig").tries, 0, "it got somewhere");
  assert.equal(rowOf("old0", previousMonth(M3)).checked_at, null, "never looked at");
  for (let i = 0; i < 12 && keptOf(...big) > bracketFee(25_000_00); i++) {
    t += 3600_000;
    await quietly(() => runFeeRebates(env2, t, limits));
  }
  assert.equal(keptOf(...big), bracketFee(25_000_00), "€25,000: €1,535, in a few runs");
  assert.notEqual(rowOf("kbig").state, "error");
  // One that can't even read its month with its calls: failed after maxBusyTries, on /admin/metrics
  addAccount("kstuck");
  const stuck = Array.from({ length: 250 }, () => tierCharge(100_00, { month: M3, account: "acct_kstuck" }));
  const tight = { ...limits, callsPerMonth: 2 };
  for (let i = 0; i < 4; i++) {
    t += 3600_000;
    await quietly(() => runFeeRebates(env2, t, tight));
  }
  const failedRow = rowOf("kstuck", M3);
  assert.equal(failedRow.state, "error");
  assert.match(failedRow.error, /needs more than 2 Stripe calls/);
  assert.ok((await feeRebateProblems(env2.DB)).some((x) => x.company_id === "kstuck"));
  assert.equal(keptOf(...stuck), 5_000_00, "nothing refunded");
  // The admin route: with the lease (409-like while held), more calls, and the row cleared
  db2.prepare("UPDATE stripe_fee_month SET lease_until = ? WHERE company_id = 'kstuck'").run(new Date(t + 60_000).toISOString());
  assert.equal((await adminRebateMonth(env2, "kstuck", "live", M3, { apply: true, calls: 1000, nowMs: t })).outcome, "locked");
  db2.prepare("UPDATE stripe_fee_month SET lease_until = NULL WHERE company_id = 'kstuck'").run();
  const dry = await adminRebateMonth(env2, "kstuck", "live", M3, { apply: false, calls: 2, nowMs: t });
  assert.match(dry.error!, /needs more than 2 Stripe calls/);
  const fixed = await adminRebateMonth(env2, "kstuck", "live", M3, { apply: true, calls: 1000, nowMs: t });
  assert.equal(fixed.error, undefined);
  assert.equal(keptOf(...stuck), bracketFee(25_000_00));
  assert.notEqual(rowOf("kstuck", M3).state, "error");
  assert.deepEqual((await feeRebateProblems(env2.DB)).filter((x) => x.company_id === "kstuck"), []);
});

await test("the monthly check: an account Stripe gives no access to is left out only when it never took a payment; with a finished form, a stored payment, an earlier check's payment or another error it keeps failing", async () => {
  const db2 = new DatabaseSync(":memory:");
  db2.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, description TEXT, active INTEGER, created_at TEXT);`);
  for (const m of ["0027_stripe_connect", "0028_stripe_revenue", "0035_stripe_fee_refunded", "0043_stripe_fee_tiers", "0062_stripe_dispute_lost"]) db2.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const env2: any = { ...env, DB: fakeD1(db2), FEE_TIERS_FROM: LAST_MONTH, STRIPE_TEST_SECRET_KEY: undefined };
  const at = new Date().toISOString();
  const noAccess = { status: 403, error: { type: "invalid_request_error", code: "account_invalid", message: "The provided key does not have access to account (or that account does not exist)." } };
  const add = (company: string, o: { submitted?: number; charges?: number; answer?: { status: number; error: any } } = {}) => {
    db2
      .prepare("INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, requirements_due, created_at, updated_at) VALUES (?, 'live', ?, ?, 0, ?, '[]', ?, ?)")
      .run(company, `acct_${company}`, o.charges ?? 0, o.submitted ?? 0, at, at);
    chargeListError.set(`acct_${company}`, o.answer ?? noAccess);
  };
  const charge = (company: string, mode: string) =>
    db2.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES (?, ?, ?, 'eur', 1000, ?, ?)").run(`ch_${company}_${mode}`, company, mode, at, at);
  add("never");
  charge("never", "test"); // test payments say nothing about live ones
  add("submitted", { submitted: 1 });
  add("enabled", { charges: 1 });
  add("stored");
  charge("stored", "live");
  add("seen");
  db2.prepare("INSERT INTO stripe_fee_rebate (company_id, mode, month, currency, payments, at) VALUES ('seen', 'live', ?, 'eur', 1, ?)").run(M2, at);
  add("noright", { answer: { status: 403, error: { type: "invalid_request_error", message: "The provided key does not have the required permissions for this endpoint." } } });
  add("badkey", { answer: { status: 401, error: { type: "invalid_request_error", message: "Invalid API Key provided" } } });
  const loud = ["badkey", "enabled", "noright", "seen", "stored", "submitted"];
  const failing = async () => (await feeRebateProblems(env2.DB)).map((p) => p.company_id).sort();
  const rowOf = (company: string) => db2.prepare("SELECT * FROM stripe_fee_month WHERE company_id = ? AND month = ?").get(company, LAST_MONTH) as any;
  try {
    const r = await quietly(() => runFeeRebates(env2, JOB_NOW, ALL_MONTHS));
    assert.equal(r.errors, loud.length);
    assert.deepEqual(await failing(), loud);
    assert.deepEqual([rowOf("never").state, rowOf("never").error, rowOf("never").runs], ["due", null, 1], "waits for its second look");
    // A row that failed before the check knew this clears by itself
    db2.prepare("UPDATE stripe_fee_month SET state = 'error', error = 'Stripe answered 403', due_at = ? WHERE company_id = 'never'").run(new Date(JOB_NOW).toISOString());
    await quietly(() => runFeeRebates(env2, JOB_NOW + 7 * 3600_000, ALL_MONTHS));
    assert.deepEqual([rowOf("never").state, rowOf("never").error], ["done", null]);
    assert.deepEqual(await failing(), loud, "the others again after 6 hours");
    // The admin route says which of the two it is
    const dry = await quietly(() => adminRebateMonth(env2, "never", "live", LAST_MONTH, { apply: false, nowMs: JOB_NOW }));
    assert.deepEqual([dry.error, dry.result?.unreachable], [undefined, true]);
    assert.match(String((await quietly(() => adminRebateMonth(env2, "stored", "live", LAST_MONTH, { apply: false, nowMs: JOB_NOW }))).error), /Stripe answered 403/);
  } finally {
    chargeListError.clear();
  }
});

await test("off without FEE_TIERS_FROM: no rows, no calls, refunds of old payments get 20% back as before; the founder and the AI see the bracket months' refunds", async () => {
  const saved = env.FEE_TIERS_FROM;
  try {
    env.FEE_TIERS_FROM = undefined;
    const k = calls.length;
    assert.deepEqual(await runFeeRebates(env, JOB_LATER, ALL_MONTHS), { checked: 0, refunded: 0, errors: 0, busy: 0 });
    assert.equal(calls.length, k);
    await assert.rejects(rebateMonth(env, "live", "c9", LAST_MONTH, { apply: true, nowMs: JOB_NOW }), /FEE_TIERS_FROM is not set/);
    // A refund of last month's payment: its 20% goes back by itself
    const ch = tierCharge(100_00, { month: LAST_MONTH });
    const r = dashRefund(ch, 50_00);
    await feeEv("evt_tier_off", "refund.created", r, "live");
    assert.equal(feeOf(ch).amount_refunded, 10_00);
    const s = await paymentsSummary(env, "c9");
    assert.equal(s.feeBps, FEE_BPS);
    assert.deepEqual([s.thisMonth, s.pastMonths], [{ test: [], live: [] }, { test: [], live: [] }]);

    env.FEE_TIERS_FROM = M3;
    const on = await paymentsSummary(env, "c9");
    // Before the switch (FEE_FLAT_FROM in the future here): this month in the brackets, as before
    for (const l of [...on.thisMonth.live, ...on.thisMonth.test]) {
      assert.equal(l.month, THIS_MONTH);
      if (l.currency === "eur") assert.deepEqual(l.tier, tierView(l.revenue));
      else assert.match(l.note!, /converted at Stripe's rate/);
    }
    assert.ok(on.thisMonth.test.some((l) => l.currency === "eur" && l.revenue > 0), "this month's test payments");
    assert.deepEqual(
      on.pastMonths.live.find((l) => l.month === LAST_MONTH),
      { month: LAST_MONTH, currency: "eur", revenue: 100_00, fee: 20_00, refunded: 10_00 }
    );
    assert.equal(
      monthText("live", { month: "2026-12", currency: "eur", revenue: 150_00, tier: tierView(150_00) }),
      "live: €150.00 this month (2026-12): fee €25.00 by the brackets (16.7%); 10% until €1,000.00, then 7.5%. Stripe took 20%; the difference comes back early next month."
    );
    assert.match(monthText("test", { month: "2026-12", currency: "usd", revenue: 100, note: "The brackets are in euros: converted at Stripe's rate when the month is over." }), /^test \(no real money\): \$1\.00 this month \(2026-12\)\. The brackets are in euros/);
    assert.equal(
      pastMonthText("live", { month: "2026-12", currency: "eur", revenue: 150_00, fee: 25_00, refunded: 5_00 }, false),
      "live 2026-12: €150.00 revenue, fee €25.00 by the brackets, €5.00 of Stripe's 20% came back",
      "before the switch: as before"
    );
    assert.equal(
      pastMonthText("live", { month: "2026-12", currency: "eur", revenue: 150_00, fee: 25_00, refunded: 5_00 }),
      "live 2026-12: €150.00 revenue, fee €25.00 (at most the earlier brackets), €5.00 came back after the month"
    );
    // Once the flat fee has started: no running bracket view
    const flatOn = await paymentsSummary({ ...env, FEE_FLAT_FROM: new Date(Date.now() - 3600_000).toISOString() }, "c9");
    assert.deepEqual(flatOn.thisMonth, { test: [], live: [] });
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

await test("the change to the flat fee: payments before it keep the brackets (their month's refund once), a notice month never costs more than the brackets, Stripe's late 20% comes back, later months get no check and refunds get their fee back at once", async () => {
  const savedTiers = env.FEE_TIERS_FROM;
  const savedFlat = env.FEE_FLAT_FROM;
  // Months far back, so other tests' rows are no bracket months here: the brackets from P2,
  // the flat fee from the 15th of P2, its notice period up to P1; P0 is the flat fee alone
  const P0 = previousMonth(previousMonth(previousMonth(M6)));
  const P1 = previousMonth(P0);
  const P2 = previousMonth(P1);
  const flatAt = monthRange(P2).start + 14 * 86400;
  try {
    env.FEE_TIERS_FROM = P2;
    // First as it was before the change (no flat start yet): P2 by the brackets
    env.FEE_FLAT_FROM = "9999-01-01T00:00:00Z";
    const a = tierCharge(1_000_00, { month: P2, created: monthRange(P2).start + 3600 }); // before: Stripe took €200
    const b = tierCharge(1_000_00, { month: P2, created: flatAt + 5 * 86400, fee: 100_00 }); // after: Stripe took €100
    let plan = await rebateMonth(env, "live", "c9", P2, { apply: false, nowMs: JOB_NOW });
    assert.deepEqual([plan.revenueEur, plan.flatRevenueEur, plan.keptEur, plan.targetEur], [2_000_00, 0, 300_00, 185_00], "all by the brackets");
    // The change: the same month's fee is the lower of the brackets (€185) and €110 + 10% of €1,000 (€210)
    env.FEE_FLAT_FROM = new Date(flatAt * 1000).toISOString();
    assert.equal(await feeFlatFrom(env), flatAt);
    plan = await rebateMonth(env, "live", "c9", P2, { apply: false, nowMs: JOB_NOW });
    assert.deepEqual([plan.revenueEur, plan.flatRevenueEur, plan.keptEur, plan.targetEur], [2_000_00, 1_000_00, 300_00, 185_00]);
    // P1, all after the change: €50 at 10% (€5), and €100 Stripe still took 20% of (the rule changed late)
    const c = tierCharge(50_00, { month: P1, fee: 5_00 });
    const d = tierCharge(100_00, { month: P1 });
    // P0, after the notice period: €100 at 10%; €100 Stripe took 20% of (a rule set wrong); €2 at the minimum
    const e = tierCharge(100_00, { month: P0, fee: 10_00 });
    const e2 = tierCharge(100_00, { month: P0 });
    const e3 = tierCharge(2_00, { month: P0, fee: 30 });

    const n = rebatePosts().length;
    await quietly(() => runFeeRebates(env, JOB_NOW, ALL_MONTHS));
    assert.equal(keptOf(a, b), 185_00, "P2: the brackets of the whole month");
    assert.equal(keptOf(c, d), 15_00, "P1: 10% of €150 (Stripe's extra 10% of €100 back)");
    assert.deepEqual([keptOf(e), keptOf(e2), keptOf(e3)], [10_00, 10_01, 30], "P0: no brackets, each payment's own fee: Stripe's extra 10% back (less a cent of rounding), the minimum kept");
    assert.ok(monthRow("live", P2) && monthRow("live", P1) && monthRow("live", P0));
    // The second look a week later, then nothing more: never refunded twice
    await quietly(() => runFeeRebates(env, JOB_LATER, ALL_MONTHS));
    await quietly(() => runFeeRebates(env, JOB_LATER + 30 * 86400_000, ALL_MONTHS));
    const posts = rebatePosts().length - n;
    assert.deepEqual([monthRow("live", P2).state, monthRow("live", P1).state, monthRow("live", P0).state], ["done", "done", "done"]);
    feeIdem.clear();
    const again = await rebateMonth(env, "live", "c9", P2, { apply: true, nowMs: JOB_LATER });
    assert.deepEqual(again.currencies.map((x) => x.owed), [0], "read from Stripe again: nothing owed");
    assert.equal(rebatePosts().length - n, posts);
    await assert.rejects(rebateMonth(env, "live", "c9", previousMonth(P2), { apply: false, nowMs: JOB_NOW }), /isn't checked/);
    assert.match(String((await adminRebateMonth(env, "c9", "live", previousMonth(P2), { apply: true, nowMs: JOB_NOW })).error), /isn't checked/);

    // A refund of P0's payment: 10% of the refunded part back at once; the month is checked again, and nothing more goes
    const r = dashRefund(e, 50_00);
    assert.equal((await feeEv("evt_flat_r1", "refund.created", r, "live")).status, 200);
    assert.equal(feeOf(e).amount_refunded, 5_00, "half the €10 fee");
    // The rest of it, then a second event: never more than the fee
    const r2 = dashRefund(e, 50_00);
    await feeEv("evt_flat_r2", "refund.created", r2, "live");
    await feeEv("evt_flat_r2b", "charge.refunded", e, "live");
    assert.equal(feeOf(e).amount_refunded, 10_00);
    assert.equal(monthRow("live", P0).state, "due", "marked for another check");
    const p0Posts = rebatePosts().length;
    await quietly(() => runFeeRebates(env, JOB_LATER + 30 * 86400_000 + 3600_000, ALL_MONTHS));
    assert.equal(rebatePosts().length, p0Posts, "nothing owed after the refund's own return");
    // A deal: the company's own rate (5%) is P0's target from its next check
    d1db.prepare("UPDATE company SET fee_bps = 500 WHERE id = 'c9'").run();
    try {
      // A charge whose event didn't say the fee (no application_fee_amount): the check keeps it from the fee object
      d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES (?, 'c9', 'live', 'eur', 200, 0, NULL, ?, ?) ON CONFLICT(charge_id) DO UPDATE SET fee = NULL").run(e3.id, new Date(e3.created * 1000).toISOString(), new Date().toISOString());
      await markFeeMonthDue(DB, "c9", "live", P0);
      await quietly(() => runFeeRebates(env, JOB_LATER + 30 * 86400_000 + 2 * 3600_000, ALL_MONTHS));
      assert.deepEqual([keptOf(e2), keptOf(e3)], [5_01, 30], "5% of €100; the €2 payment keeps the €0.30 minimum");
      assert.equal((d1db.prepare("SELECT fee FROM stripe_charge WHERE charge_id = ?").get(e3.id) as any).fee, 30);
    } finally {
      d1db.prepare("UPDATE company SET fee_bps = NULL WHERE id = 'c9'").run();
    }
    // A refund of P1's payment after its month: the month is checked again (not 10% of it on the spot)
    const before = feeOf(c).amount_refunded;
    await feeEv("evt_flat_r3", "refund.created", dashRefund(c, 50_00), "live");
    assert.equal(feeOf(c).amount_refunded, before);
    assert.equal(monthRow("live", P1).state, "due");
    await quietly(() => runFeeRebates(env, JOB_LATER + 31 * 86400_000, ALL_MONTHS));
    assert.equal(keptOf(c, d), 10_00, "P1 is €100 now: 10%");
  } finally {
    env.FEE_TIERS_FROM = savedTiers;
    env.FEE_FLAT_FROM = savedFlat;
  }
});

await test("the flat fee's start: only FEE_FLAT_FROM (empty, not a time or before FEE_TIERS_FROM: never, the brackets go on, /admin/metrics says why); the terms show it; a company's own rate and the estimate", async () => {
  const saved = env.FEE_FLAT_FROM;
  try {
    env.FEE_FLAT_FROM = "2026-12-08T09:00:00Z";
    assert.equal(await feeFlatFrom(env), Date.parse("2026-12-08T09:00:00Z") / 1000);
    assert.equal(feeFlatFromProblem(env), null);
    for (const v of ["", undefined, "  "]) {
      assert.equal(await feeFlatFrom({ ...env, FEE_FLAT_FROM: v }), Infinity, `unset (${JSON.stringify(v)}): never`);
      assert.equal(feeFlatFromProblem({ ...env, FEE_FLAT_FROM: v }), null, "unset is no problem: no switch yet");
    }
    assert.equal(await feeFlatFrom({ ...env, FEE_FLAT_FROM: "soon" }), Infinity);
    assert.match(String(feeFlatFromProblem({ ...env, FEE_FLAT_FROM: "soon" })), /isn't a time/);
    assert.equal(await feeFlatFrom({ FEE_FLAT_FROM: "2026-11-30T23:59:00Z", FEE_TIERS_FROM: "2026-12" }), Infinity, "before the brackets started");
    assert.match(String(feeFlatFromProblem({ FEE_FLAT_FROM: "2026-11-30T23:59:00Z", FEE_TIERS_FROM: "2026-12" })), /before FEE_TIERS_FROM \(2026-12\)/);
    assert.equal(await feeFlatFrom({ FEE_FLAT_FROM: "2026-12-01T00:00:00Z", FEE_TIERS_FROM: "2026-12" }), Date.UTC(2026, 11, 1) / 1000);
    assert.equal(d1db.prepare("SELECT name FROM sqlite_master WHERE name = 'stripe_fee_flat_start'").get(), undefined, "migration 0069 starts nothing");

    // The terms page's dates
    const terms = readFileSync(join(ROOT, "public/terms.html"), "utf8");
    assert.ok(terms.includes("{{FEE_FLAT_DATE}}") && terms.includes("{{FEE_BRACKETS_UNTIL}}"));
    const dated = await withFeeDates(terms, { ...env, FEE_FLAT_FROM: "2026-12-08T09:00:00Z", FEE_TIERS_FROM: "2026-12" });
    assert.ok(!dated.includes("{{FEE_"));
    assert.match(dated, /10% of each payment a company takes, at least €0\.30 \(or about the same in\s+the payment's currency\) and never more than the payment, for payments made from 8 December 2026/);
    assert.match(dated, /up\s+to the end of January 2027, no calendar month costs more/);
    assert.match(dated, /Selling more than\s+\$10,000 a month\? Talk to us for a lower rate: <a href="mailto:support@firmkit.ai">/);
    assert.match(await bracketNote({ ...env, FEE_FLAT_FROM: "2026-12-08T09:00:00Z", FEE_TIERS_FROM: "2026-12" }, Date.UTC(2026, 11, 20)), /Payments from before 8 December 2026, 09:00 UTC went by the earlier monthly brackets.*Up to the end of January 2027/);
    assert.equal(await bracketNote({ ...env, FEE_FLAT_FROM: "2026-12-08T09:00:00Z", FEE_TIERS_FROM: "2026-12" }, Date.UTC(2027, 2, 2)), null, "gone once the last bracket month is settled");

    // A company's own rate (the admin route sets it): the estimate and the AI use it
    assert.equal(await companyFeeBps(DB, "c2"), FEE_BPS);
    d1db.prepare("UPDATE company SET fee_bps = 750 WHERE id = 'c2'").run();
    assert.equal(await companyFeeBps(DB, "c2"), 750);
    d1db.prepare("UPDATE company SET fee_bps = 5000 WHERE id = 'c2'").run();
    assert.equal(await companyFeeBps(DB, "c2"), FEE_BPS, "an impossible value counts as none");
    d1db.prepare("UPDATE company SET fee_bps = 750 WHERE id = 'c2'").run();
    env.FEE_FLAT_FROM = new Date((NOW_S - 86400) * 1000).toISOString();
    const at = new Date(NOW_S * 1000).toISOString();
    const old = new Date((NOW_S - 2 * 86400) * 1000).toISOString();
    const row = d1db.prepare(
      "INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, description, created_at, updated_at) VALUES (?, 'c2', 'live', 'usd', ?, 0, ?, NULL, ?, ?)"
    );
    row.run("ch_rate_new", 100_00, null, at, at); // fee unknown, after the change: 7.5%
    row.run("ch_rate_old", 100_00, null, old, old); // fee unknown, before: about 20%
    row.run("ch_rate_small", 2_00, null, at, at); // fee unknown, after: the $0.35 minimum, not 7.5% of $2
    const s = await paymentsSummary(env, "c2");
    const usd = s.revenue.live.find((l) => l.currency === "usd")!;
    assert.equal(s.feeBps, 750);
    assert.deepEqual([usd.fee, usd.feeEstimated], [7_50 + 20_00 + 35, true]);
    // Payments where Stripe took more than the rate (its rule not set): listed for /admin/metrics
    row.run("ch_rate_over", 100_00, 10_00, at, at); // 10% where 7.5% was agreed
    row.run("ch_rate_ok", 100_00, 7_50, at, at);
    row.run("ch_rate_min_ok", 2_00, 35, at, at); // the minimum: not over
    row.run("ch_rate_min_over", 2_00, 80, at, at); // 40% of $2: $0.45 over the minimum
    const over = await feeOverRate(DB, await feeFlatFrom(env));
    assert.deepEqual(over.filter((o) => o.company_id === "c2").map((o) => ({ ...o, last: undefined })), [{ company_id: "c2", mode: "live", currency: "usd", payments: 2, over: 2_50 + 45, last: undefined }]);
    const { feeOverRateWarningsHTML } = await import("../src/platform/pages/admin-metrics");
    assert.match(feeOverRateWarningsHTML(over), /Stripe took more than the fee.*live · company c2 · 2 payments · \$2\.95 above the rate/);
    assert.deepEqual(await feeOverRate(DB, Infinity), []);
  } finally {
    env.FEE_FLAT_FROM = saved;
    d1db.prepare("UPDATE company SET fee_bps = NULL WHERE id = 'c2'").run();
    d1db.prepare("DELETE FROM stripe_charge WHERE charge_id LIKE 'ch_rate_%'").run();
  }
});

await test("the pages say what is true now: VAT only once STRIPE_TAX is on, the switch's exact time; the owner hears of new over-charges once a day", async () => {
  const { renderPricePage, priceTexts } = await import("../src/platform/pages/price-pages");
  const { feeOverRateAlert } = await import("../src/capabilities/payments/fee");
  const pricing = readFileSync(join(ROOT, "public/pricing.html"), "utf8");
  const terms = readFileSync(join(ROOT, "public/terms.html"), "utf8");
  const saved = { tax: env.STRIPE_TAX, flat: env.FEE_FLAT_FROM };
  try {
    env.STRIPE_TAX = "";
    let page = await renderPricePage("/pricing", pricing, env);
    assert.ok(!/per company \/ month/.test(page), "no plan price on /pricing");
    assert.ok(!page.includes("{{") && !/VAT/.test(page), "no VAT while STRIPE_TAX is off");
    // Tax on: reverse charge said
    env.STRIPE_TAX = "1";
    page = await renderPricePage("/pricing", pricing, env);
    assert.match(page, /reverse charge/);
    // No plan price among the markers any more
    assert.ok(!Object.keys(priceTexts({ tax: false })).some((k) => /PLAN_PRICE|INCLUDED/.test(k)));
    // The terms: the switch to the minute, VAT by the flag
    env.FEE_FLAT_FROM = "2026-12-01T09:30:00Z";
    let t = await renderPricePage("/terms", terms, { ...env, FEE_TIERS_FROM: "2026-12" });
    assert.match(t, /for payments made from 1 December 2026, 09:30 UTC/);
    assert.match(t, /Prices exclude VAT\./);
    env.STRIPE_TAX = "";
    t = await renderPricePage("/terms", terms, { ...env, FEE_TIERS_FROM: "2026-12" });
    assert.ok(!/VAT/.test(t.split("<h3>10. Subscription</h3>")[1].split("<h3>11")[0]), "no VAT paragraph while STRIPE_TAX is off (the terms didn't have one)");
    assert.ok(!t.includes("{{") && !t.includes("<!--if:"));
    assert.match(t, /<strong>Before 1 December 2026, 09:30 UTC<\/strong> our fee went by each company's revenue/);
    // The fee on sales: the flat 10% only once FEE_FLAT_FROM has come; the brackets before (and while it's in the future)
    const flatEnv = { ...env, FEE_FLAT_FROM: "2026-12-01T09:30:00Z", FEE_TIERS_FROM: "2026-12" };
    page = await renderPricePage("/pricing", pricing, flatEnv);
    assert.match(page, /<b>When you sell:<\/b> 10% of each payment \(at least €0\.30\), Stripe's fees included\./);
    assert.match(page, /Selling more than \$10,000 a month\?<\/summary>/);
    assert.match(page, /<p>10% of each payment, at least €0\.30 \(never more than the payment\)/);
    assert.match(page, /The sales-fee minimum is €0\.30/);
    assert.ok(!/20% of the first €100/.test(page) && !page.includes("<!--if:"));
    for (const before of [{ ...env, FEE_FLAT_FROM: "" }, { ...env, FEE_FLAT_FROM: "2999-01-01T00:00:00Z" }, { ...env, FEE_FLAT_FROM: "2026-11-01T00:00:00Z", FEE_TIERS_FROM: "2026-12" }]) {
      page = await renderPricePage("/pricing", pricing, before);
      assert.match(page, /<b>When you sell:<\/b> 20% of the first €100 a month/);
      assert.ok(!/Talk to us/.test(page), "no big-volume line before the switch");
      assert.match(page, /<p>By your company's revenue in a calendar month/);
      assert.ok(!/at least €0\.30/.test(page));
      t = await renderPricePage("/terms", terms, before);
      assert.match(t, /<strong>Our fee<\/strong> goes by each company's revenue in a calendar month/);
      assert.ok(!/at least €0\.30/.test(t) && !t.includes("{{FEE_FLAT_DATE}}"));
    }
    // Any public page with a marker (the capability page, /alternatives/polsia)
    assert.equal(await renderPricePage("/payments", "<td>{{FEE_SALES}}</td>", flatEnv), "<td>10% of each payment (at least €0.30), Stripe's fees included</td>");
    assert.equal(await renderPricePage("/payments", "<td>{{FEE_SALES}}</td>", { ...env, FEE_FLAT_FROM: "" }), "<td>20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe's fees included</td>");
    assert.equal(await renderPricePage("/docs", "<p>no markers</p>", env), "<p>no markers</p>");

    // New over-charges: one email a day to the owner; old ones don't mail again
    const adb = new DatabaseSync(":memory:");
    adb.exec(`CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL); CREATE TABLE "company" (id TEXT PRIMARY KEY, fee_bps INTEGER);
      CREATE TABLE stripe_charge (charge_id TEXT PRIMARY KEY, company_id TEXT, mode TEXT, currency TEXT, captured INTEGER, refunded INTEGER, fee INTEGER, created_at TEXT, updated_at TEXT);`);
    const now = Date.now();
    const ins = adb.prepare(
      "INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES (?, 'c2', 'live', 'eur', ?, 0, ?, ?, ?)"
    );
    ins.run("ch_alert_old", 100_00, 20_00, new Date(now - 5 * 86400_000).toISOString(), new Date().toISOString());
    const aenv = { ...env, DB: fakeD1(adb), FEE_FLAT_FROM: new Date(now - 10 * 86400_000).toISOString(), ADMIN_EMAILS: "owner@example.com" };
    const n = emails.length;
    assert.equal(await feeOverRateAlert(aenv, now), false, "older than 2 days: no email (the monthly check corrects it)");
    ins.run("ch_alert_new", 100_00, 20_00, new Date(now - 3600_000).toISOString(), new Date().toISOString());
    assert.equal(await feeOverRateAlert(aenv, now), true);
    assert.equal(await feeOverRateAlert(aenv, now), false, "once a day");
    assert.equal(emails.length, n + 1);
    assert.match(emails.at(-1).subject, /Stripe took more than the fee/);
    assert.match(emails.at(-1).html, /company c2 · 1 payment\(s\) · 1000 eur/, "only the new over-charge, not the one from 5 days ago");
    // Months: every month from FEE_TIERS_FROM is checked; a refund marks a checked month once it is over
    const b = bracketMonths({ FEE_TIERS_FROM: "2026-12" }, Date.UTC(2026, 11, 10) / 1000);
    assert.ok(checkedMonth(b, "2027-05") && !inBrackets(b, "2027-05") && !checkedMonth(b, "2026-11") && !checkedMonth(null, "2027-05"));
    assert.equal(checkedMonthOver(b, Date.UTC(2027, 4, 3) / 1000, Date.UTC(2027, 5, 1)), "2027-05");
    assert.equal(checkedMonthOver(b, Date.UTC(2027, 4, 3) / 1000, Date.UTC(2027, 4, 20)), null, "this month: not yet");
  } finally {
    env.STRIPE_TAX = saved.tax;
    env.FEE_FLAT_FROM = saved.flat;
  }
});

await test("lost disputes of a month that is over: no 20% back on the spot, the month is checked again with its revenue less the lost part (won ones count); once; a dispute's own fee return is never taken for Stripe's", async () => {
  const saved = env.FEE_TIERS_FROM;
  const M7 = previousMonth(M6);
  const M8 = previousMonth(M7);
  try {
    env.FEE_TIERS_FROM = M7;
    const a = tierCharge(100_00, { month: M7 }); // Stripe took €20
    const b = tierCharge(50_00, { month: M7 }); // €10
    const c = tierCharge(50_00, { month: M7 }); // €10
    const nReturns = feePosts().length;
    // €30 of B lost, C won
    const db = makeDispute(b, 30_00, "lost", NOW_S);
    const dc = makeDispute(c, 50_00, "won", NOW_S);
    assert.equal((await feeEv("evt_m7_lost", "charge.dispute.closed", db, "live")).status, 200);
    assert.equal(feePosts().length, nReturns, "nothing returned for the dispute itself");
    let row = monthRow("live", M7);
    assert.equal(row.state, "due");
    const marks = row.marks;
    await feeEv("evt_m7_won", "charge.dispute.closed", dc, "live");
    assert.equal(monthRow("live", M7).marks, marks, "a won dispute doesn't mark the month");
    // Revenue €100 + €20 + €50 = €170: €20 + €7 = €27 of the €40 kept
    const res = await rebateMonth(env, "live", "c9", M7, { apply: true, nowMs: JOB_NOW });
    assert.deepEqual([res.revenueEur, res.keptEur, res.targetEur], [170_00, 40_00, 27_00]);
    assert.equal(keptOf(a, b, c), 27_00);
    // Again (a replayed event marks it again): nothing more
    await feeEv("evt_m7_lost", "charge.dispute.closed", db, "live");
    await feeEv("evt_m7_lost_again", "charge.dispute.closed", db, "live");
    feeIdem.clear();
    const again = await rebateMonth(env, "live", "c9", M7, { apply: true, nowMs: JOB_NOW + 3600_000 });
    assert.deepEqual(again.currencies.map((l) => [l.kept, l.owed]), [[27_00, 0]]);
    assert.equal(keptOf(a, b, c), 27_00);

    // A payment whose dispute was lost before its month went by the brackets
    // (its fee share went back at once), with a refund through the API whose
    // fee Stripe hasn't returned yet: the dispute's return is ours, not
    // Stripe's, so nothing more goes back for the refund
    env.FEE_TIERS_FROM = undefined;
    const x = tierCharge(1_000_00, { month: M8 }); // €200
    makeRefund(x, 500_00, { byStripe: true, stripeLate: true });
    const dx = makeDispute(x, 500_00, "lost", NOW_S + 5);
    await feeEv("evt_m8_lost", "charge.dispute.closed", dx, "live");
    assert.deepEqual(ourReturns(x), [100_00], "the dispute's half of the fee");
    env.FEE_TIERS_FROM = M8;
    const n = rebatePosts().length;
    const m8 = await rebateMonth(env, "live", "c9", M8, { apply: true, nowMs: JOB_NOW });
    assert.equal(m8.revenueEur + 0, 0);
    assert.equal(rebatePosts().length, n, "Stripe's €100 for the refund is Stripe's to return");
    assert.equal(m8.pending, true);

    // Live, this month: the founder's email says the fee goes back
    const live = feeCharge("ch_dsp5", 2000, 400, "live");
    const dl = makeDispute(live, 2000, "lost", NOW_S);
    const e = emails.length;
    await feeEv("evt_d5_lost", "charge.dispute.closed", dl, "live");
    assert.deepEqual(ourReturns(live), [400]);
    assert.match(emails.slice(e).map((m) => m.text).join("\n"), /the customer keeps the money, and our fee on it goes back to you/);
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

await test("lost disputes count from when they were lost: opened before the start but lost after it gets the fee back (the email says so); lost before the start keeps it (no promise, also when an event about it comes later); the admin route leaves disputes out unless asked", async () => {
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = undefined;
  const start = Date.parse(env.DISPUTE_FEE_RETURNS_FROM) / 1000;
  assert.equal(await disputeFeeReturnsFrom(env), start);
  const lostEvent = (id: string, d: any, created: number) =>
    sendEvent("live", { id, type: "charge.dispute.closed", account: "acct_fee9live", livemode: true, created, data: { object: pubOf(d) } });
  const textsSince = (n: number) => emails.slice(n).map((m) => m.text).join("\n---\n");
  try {
    const mark = tierCharge(1_00, { created: NOW_S });
    // Paid and disputed long before both starts, lost now: the fee goes back
    const a = tierCharge(40_00, { created: start - 60 * 86400 });
    const da = makeDispute(a, 40_00, "lost", start - 50 * 86400);
    let e = emails.length;
    assert.equal((await lostEvent("evt_c_lost_a", da, Math.floor(Date.now() / 1000))).status, 200);
    assert.deepEqual(ourReturns(a), [8_00]);
    assert.match(textsSince(e), /the customer keeps the money, and our fee on it goes back to you\./);
    // Lost before the start: the fee stays, the email promises nothing
    const b = tierCharge(40_00, { created: start - 60 * 86400 });
    const db = makeDispute(b, 40_00, "lost", start - 50 * 86400);
    e = emails.length;
    assert.equal((await lostEvent("evt_c_lost_b", db, start - 86400)).status, 200);
    assert.equal(feeOf(b).amount_refunded, 0);
    assert.match(textsSince(e), /the customer keeps the money\./);
    assert.doesNotMatch(textsSince(e), /our fee/);
    // Another event about it later doesn't move when it was lost
    e = emails.length;
    await lostEvent("evt_c_lost_b2", db, Math.floor(Date.now() / 1000));
    assert.equal(feeOf(b).amount_refunded, 0);
    assert.doesNotMatch(textsSince(e), /our fee/);
    // Without a start (no var, no migration): none go back; else the migration's own time
    forgetDisputeFeeStart();
    assert.equal(await quietly(() => disputeFeeReturnsFrom({ DB: fakeD1(new DatabaseSync(":memory:")), DISPUTE_FEE_RETURNS_FROM: "" } as any)), Infinity);
    forgetDisputeFeeStart();
    const dbm = new DatabaseSync(":memory:");
    dbm.exec(readFileSync(join(ROOT, "migrations/0062_stripe_dispute_lost.sql"), "utf8"));
    const m = await disputeFeeReturnsFrom({ DB: fakeD1(dbm), DISPUTE_FEE_RETURNS_FROM: undefined } as any);
    assert.ok(Math.abs(m - Date.now() / 1000) < 60);
    forgetDisputeFeeStart();

    // Counted, but Stripe refused the return: no promise; the admin route has it only when asked
    const c = tierCharge(50_00, { created: NOW_S });
    const dc = makeDispute(c, 50_00, "lost", NOW_S);
    feeRefundFail = 400;
    feeRefundFailFees.add(`fee_${c.id}`);
    e = emails.length;
    try {
      assert.equal((await quietly(() => lostEvent("evt_c_lost_c", dc, Math.floor(Date.now() / 1000)))).status, 200);
    } finally {
      feeRefundFail = null;
      feeRefundFailFees.clear();
    }
    assert.equal(feeOf(c).amount_refunded, 0);
    assert.doesNotMatch(textsSince(e), /our fee/);
    const page = async (o: { apply?: boolean; includeDisputes?: boolean }) => {
      const r: any = await returnPastFees(env, "c9", "live", { apply: !!o.apply, after: mark.id, includeDisputes: o.includeDisputes });
      assert.equal(r.error, undefined);
      return r.charges.map((x: any) => [x.charge, x.returns.map((y: any) => [y.refund, y.amount])]);
    };
    assert.deepEqual(await page({}), [], "disputes left out by default");
    assert.deepEqual(await page({ includeDisputes: true }), [[c.id, [[dc.id, 10_00]]]], "only the one lost after the start");
    assert.deepEqual(await page({ apply: true }), []);
    assert.equal(feeOf(c).amount_refunded, 0);
    assert.deepEqual(await page({ apply: true, includeDisputes: true }), [[c.id, [[dc.id, 10_00]]]]);
    feeIdem.clear();
    assert.deepEqual(await page({ apply: true, includeDisputes: true }), [], "once");
    assert.deepEqual([ourReturns(c), feeOf(b).amount_refunded, ourReturns(a)], [[10_00], 0, [8_00]]);
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

// ---------- The digital downloads recipe (skills/launch/downloads.md) ----------

/** The recipe's files, as the skill gives them: each code block after a line naming `apps/shop/<file>` */
function recipeFiles(): Record<string, string> {
  const md = readFileSync(join(ROOT, "skills/launch/downloads.md"), "utf8");
  const out: Record<string, string> = {};
  for (const m of md.matchAll(/`apps\/shop\/([a-z.]+)`[^\n]*\n\n```[a-z]+\n([\s\S]*?)```/g)) out[m[1]] = m[2];
  return out;
}

/** An in-memory R2 bucket (the parts files.ts uses) */
function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string }) => ({ key, size: o.bytes.byteLength, uploaded: ((o as { at?: Date }).at ??= new Date()), httpMetadata: { contentType: o.contentType } });
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { ...meta(key, o), body: new Response(o.bytes).body } : null;
    },
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
      return meta(key, objects.get(key)!);
    },
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }
  };
}

await test("the downloads recipe, end to end in a preview: the waiver box, Checkout, the paid event, the thank-you page's signed link, the file from env.FILES, the download limit, expiry, tampering, a licence key and the email", async () => {
  const files = recipeFiles();
  assert.deepEqual(Object.keys(files).sort(), ["index.html", "index.js", "openpolsia.json"], "the skill gives three files");
  const r2 = memoryR2();
  // The files' cleanup queue, and the app objects' register (an App class runs in an AppHost)
  d1db.exec(readFileSync(join(ROOT, "migrations/0022_files.sql"), "utf8"));
  d1db.exec(readFileSync(join(ROOT, "migrations/0031_usage_reconcile.sql"), "utf8"));
  env.FILES = r2;
  const realFetch = globalThis.fetch;
  // An app's call to the Stripe API host, as AppGateway answers it
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname === STRIPE_API_HOST) return handleStripeApi(req, env, { via: "app", companyId: "c1" });
    return realFetch(req);
  }) as typeof fetch;
  try {
    const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0xff, 0x00, 0x7f, 0x80]);
    c1.write("apps/dl/index.js", files["index.js"]);
    c1.write("apps/dl/index.html", files["index.html"]);
    c1.write("apps/dl/openpolsia.json", files["openpolsia.json"]);
    const dep = await c1.apps.deploy({ name: "dl" }, "acme");
    assert.equal(dep.error, undefined, String(dep.error));
    // The founder's upload: the preview's files
    await new ScopedFiles({ bucket: r2 as any, db: DB, companies: fileObjects(DB).ns, companyId: "c1", tier: "paid", scope: { kind: "app", app: "dl", env: "preview" } }).put("products/guide.pdf", PDF, { contentType: "application/pdf" });
    const ORIGIN = "https://dl--preview-t--acme.openpolsia.app";
    const visit = async (path: string, init: RequestInit = {}) => {
      const res = (await c1.apps.serve("dl", "preview", new Request(ORIGIN + path, { redirect: "manual", ...init }))).response;
      return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    const form = (body: string) => ({ method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    const linkIn = (html: string) => html.match(/href="https:\/\/[^"/]+(\/download\/[^"]+)"/)?.[1];

    const home = await visit("/");
    assert.equal(home.status, 200, "the page");
    assert.match(text(home.bytes), /<input type="checkbox" name="waiver" value="yes" required>/);
    assert.ok(!/checked/.test(text(home.bytes)), "never ticked in advance");
    // Without the waiver: no checkout
    const n = checkoutSessions.length;
    const refused = await visit("/buy", form(""));
    assert.equal(refused.status, 400);
    assert.match(text(refused.bytes), /tick the box/);
    assert.equal(checkoutSessions.length, n, "no session made");
    // With it: a Checkout Session with the product, the waiver's time and the success page
    const buy = await visit("/buy", form("waiver=yes"));
    assert.equal(buy.status, 303);
    assert.match(buy.headers.get("location") || "", /^https:\/\/checkout\.stripe\.com\//);
    const made = lastCall();
    assert.equal(made.path, "/v1/checkout/sessions");
    assert.equal(made.headers["stripe-account"], acctOf("c1", "test"));
    assert.equal(made.body.get("line_items[0][price_data][unit_amount]"), "1900");
    assert.equal(made.body.get("line_items[0][price_data][currency]"), "eur");
    assert.equal(made.body.get("metadata[download]"), "guide");
    assert.ok(!Number.isNaN(Date.parse(made.body.get("metadata[withdrawal_waiver]") || "")), "the waiver's time");
    assert.equal(made.body.get("metadata[origin]"), ORIGIN);
    assert.match(made.body.get("custom_text[submit][message]") || "", /14-day right of withdrawal/);
    assert.equal(made.body.get("success_url"), ORIGIN + "/thanks?session_id={CHECKOUT_SESSION_ID}");
    const session = checkoutSessions.at(-1)!.session;

    // Not paid yet: the thank-you page waits (it asked Stripe)
    const early = await visit("/thanks?session_id=" + session.id);
    assert.equal(early.status, 200, "thanks before payment");
    assert.match(text(early.bytes), /being confirmed/);
    assert.ok(!linkIn(text(early.bytes)));
    assert.match(text((await visit("/thanks?session_id=../etc")).bytes), /from the checkout/);
    // A bad or old signature is refused; another app's checkout gives no order
    // The preview's signing secret, as its sandbox gets it (the recipe has no /env)
    const whsec = ((await (c1.apps as any).stripe.appEnv("dl", "preview", { webhook: "/stripe/webhook", events: [] })) as Record<string, string>).STRIPE_WEBHOOK_SECRET;
    assert.match(whsec, /^whsec_/);
    const other = JSON.stringify({ id: "evt_other_x", type: "checkout.session.completed", data: { object: { ...session, id: "cs_test_other", payment_status: "paid", metadata: { order: "o9" } } } });
    const hook = async (body: string, sig: string) => (await visit("/stripe/webhook", { method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": sig } })).status;
    assert.equal(await hook(other, await stripeSignatureHeader(other, "whsec_wrong")), 400);
    assert.equal(await hook(other, await stripeSignatureHeader(other, whsec, Math.floor(Date.now() / 1000) - 600)), 400, "too old");
    assert.equal(await hook(other, await stripeSignatureHeader(other, whsec)), 200, "a signed event");
    assert.match(text((await visit("/thanks?session_id=cs_test_other")).bytes), /being confirmed/, "not this app's product: no order");

    // The paid event (stripeTestEvent, as the skill says): the order, and the link on the thank-you page
    const ev = await run(tools().stripeTestEvent, { app: "dl", type: "checkout.session.completed", synthetic: true });
    assert.equal(ev.status, 200, JSON.stringify(ev));
    assert.ok(String(ev.from).includes(session.id), ev.from);
    const thanks = text((await visit("/thanks?session_id=" + session.id)).bytes);
    assert.ok(thanks.length < 2048, "the link is in what testApp shows (2 KB)");
    const path = linkIn(thanks);
    assert.ok(path && thanks.includes(`href="${ORIGIN}/download/`), thanks);
    assert.match(thanks, /14-day right of withdrawal/);
    assert.match(thanks, /Bookmark this page/, "no email yet: the page is the delivery");
    // GET: a button, nothing counted (mail scanners)
    for (let i = 0; i < 3; i++) assert.match(text((await visit(path!)).bytes), /5 of 5 downloads left/);
    // POST: the file, byte for byte, five times
    for (let i = 0; i < 5; i++) {
      const d = await visit(path!, { method: "POST" });
      assert.equal(d.status, 200, `download ${i + 1}`);
      assert.deepEqual(d.bytes, PDF);
      assert.equal(d.headers.get("content-type"), "application/pdf");
      assert.equal(d.headers.get("content-disposition"), 'attachment; filename="guide.pdf"');
      assert.equal(d.headers.get("cache-control"), "private, no-store");
    }
    assert.equal((await visit(path!, { method: "POST" })).status, 410, "used up after 5");
    assert.equal((await visit(path!)).status, 410);
    // A fresh link from the thank-you page shares the count
    const again = linkIn(text((await visit("/thanks?session_id=" + session.id)).bytes))!;
    assert.notEqual(again, undefined);
    assert.equal((await visit(again, { method: "POST" })).status, 410);
    // Tampered and expired links
    const [id, exp, sig] = path!.slice("/download/".length).split(".");
    assert.equal((await visit(`/download/${id}.${Number(exp) + 1}.${sig}`)).status, 404, "a changed expiry");
    // (Its first character: the last one of a base64url HMAC holds padding
    // bits, so A and B there can decode to the same signature)
    assert.equal((await visit(`/download/${id}.${exp}.${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`)).status, 404, "a changed signature");
    const hmac = async (key: Uint8Array, data: string) => new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), new TextEncoder().encode(data)));
    const linkKey = await hmac(new TextEncoder().encode(whsec), "download links");
    const past = Math.floor(Date.now() / 1000) - 60;
    const pastSig = Buffer.from(await hmac(linkKey, `${id}.${past}`)).toString("base64url");
    assert.equal((await visit(`/download/${id}.${past}.${pastSig}`)).status, 410, "expired (signed right, in the past)");

    // A missing file isn't a download used
    r2.objects.delete("c1/apps/dl/preview/products/guide.pdf");
    await visit("/buy", form("waiver=yes"));
    await run(tools().stripeTestEvent, { app: "dl", type: "checkout.session.completed", synthetic: true });
    const second = checkoutSessions.at(-1)!.session.id;
    const p2 = linkIn(text((await visit("/thanks?session_id=" + second)).bytes))!;
    assert.equal((await visit(p2, { method: "POST" })).status, 503);
    assert.match(text((await visit(p2)).bytes), /5 of 5 downloads left/, "not counted");

    // With licence: true and the founder's own Resend key: the key on the page and in the email, sent once
    await saveSecret(c1.sql, AUTH, "c1", { name: "RESEND_KEY", value: "re_test_founder_shop" });
    c1.write("apps/dl/index.js", files["index.js"].replace("licence: false", "licence: true"));
    c1.write("apps/dl/openpolsia.json", JSON.stringify({ ...JSON.parse(files["openpolsia.json"]), secrets: ["RESEND_KEY"] }));
    const dep2 = await c1.apps.deploy({ name: "dl" }, "acme");
    assert.equal(dep2.error, undefined, String(dep2.error));
    await visit("/buy", form("waiver=yes"));
    const mails = emails.length;
    for (let i = 0; i < 2; i++) await run(tools().stripeTestEvent, { app: "dl", type: "checkout.session.completed", synthetic: true });
    assert.equal(emails.length, mails + 1, "one email per order, also when the event comes twice");
    const mail = emails.at(-1);
    assert.equal(mail.to, "test@example.com");
    assert.equal(mail.from, "onboarding@resend.dev"); // (the platform adds the company's name)
    assert.match(mail.subject, /The Freelance Pricing Guide/);
    assert.match(mail.idempotencyKey, /^download-[a-f0-9]{32}$/);
    assert.match(mail.text, new RegExp(`${ORIGIN}/download/[a-f0-9]{32}\\.\\d{10}\\.[A-Za-z0-9_-]{43}`));
    assert.match(mail.text, /14-day right of withdrawal/);
    const key = mail.text.match(/Your licence key: ([A-Z0-9]{5}(?:-[A-Z0-9]{5}){3})/)?.[1];
    assert.ok(key, mail.text);
    const third = checkoutSessions.at(-1)!.session.id;
    assert.ok(mail.text.includes(`${ORIGIN}/thanks?session_id=${third}`), mail.text);
    const page3 = text((await visit("/thanks?session_id=" + third)).bytes);
    assert.ok(page3.includes(`<code>${key}</code>`), page3);
    assert.match(page3, /We emailed it to you too/);
    const check = async (k: string) => {
      const res = (await c1.apps.serve("dl", "preview", new Request(ORIGIN + "/licence?key=" + encodeURIComponent(k)))).response;
      const body = await res.text();
      assert.equal(res.headers.get("access-control-allow-origin"), "*", `${res.status} ${body.slice(0, 300)}`);
      return JSON.parse(body);
    };
    assert.deepEqual(await check(key!), { valid: true });
    assert.deepEqual(await check(key!.toLowerCase()), { valid: true });
    assert.deepEqual(await check("AAAAA-BBBBB-CCCCC-DDDDD"), { valid: false });
    assert.deepEqual(await check("' OR 1=1 --"), { valid: false });
  } finally {
    globalThis.fetch = realFetch;
    delete env.FILES;
  }
});

cleanup();
await test("a payment of a month that is over, refunded in full and held for lack of balance: the month's check gives its fee back while it waits, once; another pending refund still counts as revenue; failed later: nothing is taken back", async () => {
  const M = [1, 2, 3, 4, 5, 6].reduce((m) => previousMonth(m), M6); // no other test's month
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M;
  try {
    const key = { companyId: "c9", mode: "live" as const, month: M };
    const check = (h: number) => checkMonth(env, key, { nowMs: JOB_NOW + h * 3600_000, budget: { calls: 100 }, fullAllotment: true });
    const a = tierCharge(2_00, { month: M }); // Stripe took €0.40, as the brackets say
    const b = tierCharge(1_00, { month: M });
    assert.equal((await check(0)).result!.revenueEur, 3_00);
    assert.equal(keptOf(a, b), 60);
    const rb = Object.assign(dashRefund(b, 1_00), { status: "pending", pending_reason: "processing" });
    const ra = heldRefund(a, 2_00);
    const marks = monthRow("live", M).marks;
    assert.equal((await feeEv("evt_hm_1", "charge.refunded", a, "live")).status, 200);
    assert.ok(monthRow("live", M).marks > marks, "marked for the check");
    assert.equal(ourReturns(a).length, 0, "not by the webhook");
    const first = await check(1);
    assert.equal(first.outcome, "pending");
    assert.equal(first.result!.revenueEur, 1_00, "the held one is no revenue, the other still is");
    assert.equal(keptOf(a, b), 20);
    await check(2);
    goesThrough(ra);
    await check(3);
    assert.equal(keptOf(a, b), 20, "once");
    // It fails after all: kept for /admin/metrics (how much was for it isn't known there), also when only refund.failed comes
    const problems = () => (d1db.prepare("SELECT refund_id, charge_id, mode, returned, by_stripe, status FROM stripe_fee_return_problem").all() as any[]).map((x) => ({ ...x }));
    d1db.exec("DELETE FROM stripe_fee_return_problem");
    fails(a, ra);
    const error = console.error;
    console.error = () => {};
    try {
      assert.equal((await feeEv("evt_hm_2", "refund.failed", ra, "live")).status, 200);
      // One whose payment the check gave nothing back of: no row
      assert.equal((await feeEv("evt_hm_3", "refund.failed", { ...rb, status: "failed" }, "live")).status, 200);
    } finally {
      console.error = error;
    }
    assert.deepEqual(problems(), [{ refund_id: ra.id, charge_id: a.id, mode: "live", returned: null, by_stripe: 0, status: "failed" }]);
    const { feeReturnProblems } = await import("../src/capabilities/payments/stripe-connect");
    const html = feeReturnWarningsHTML(await feeReturnProblems(DB));
    assert.ok(html.includes("maybe returned by the monthly check") && !html.includes("€0.00"));
    d1db.exec("DELETE FROM stripe_fee_return_problem");
    await check(4);
    assert.equal(keptOf(a, b), 20, "nothing taken back");
    goesThrough(rb);
    await check(5);
    assert.equal(keptOf(a, b), 20, "€2 of revenue left, €0.40 due: what was given for the failed one counts, nothing more goes back");
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

await test("the monthly check: a refund through the API that is held for lack of balance still counts as revenue, and its fee is Stripe's to return", async () => {
  const M = [1, 2, 3, 4, 5, 6, 7].reduce((m) => previousMonth(m), M6); // no other test's month
  const saved = env.FEE_TIERS_FROM;
  env.FEE_TIERS_FROM = M;
  try {
    const a = tierCharge(1_000_00, { month: M }); // Stripe took €200
    const b = tierCharge(100_00, { month: M }); // Stripe took €20
    Object.assign(makeRefund(b, 100_00, { byStripe: true, stripeLate: true }), { status: "pending", pending_reason: "insufficient_funds" });
    const r = await checkMonth(env, { companyId: "c9", mode: "live", month: M }, { nowMs: JOB_NOW, budget: { calls: 100 }, fullAllotment: true });
    assert.equal(r.outcome, "pending");
    assert.deepEqual([r.result!.revenueEur, r.result!.keptEur], [1_100_00, 200_00]);
    assert.equal(keptOf(a), bracketFee(1_100_00), "not a cent for the held refund");
    assert.equal(feeOf(b).amount_refunded, 0);
  } finally {
    env.FEE_TIERS_FROM = saved;
  }
});

// --- iDEAL, Bancontact and the like (stripe-local-methods.ts), and payments that settle later ---

const capPosts = (id: string) => calls.filter((c) => c.method === "POST" && c.path.startsWith(`/v1/accounts/${id}/capabilities/`));
const localAccount = (id: string, mode: string, over: Record<string, any> = {}, caps: Record<string, any> = {}) => {
  const a = {
    id, object: "account", _mode: mode, country: "NL", charges_enabled: true, payouts_enabled: true, details_submitted: true,
    requirements: { currently_due: [] }, metadata: {}, capabilities: { card_payments: "active", transfers: "active" },
    _caps: { card_payments: { requested: true, needs: ["individual.verification.document"] }, ...Object.fromEntries(LOCAL_METHODS.map((m) => [m, {}])), ...caps },
    ...over
  };
  accounts.set(id, a);
  return a;
};
const askedFor = (id: string) => capPosts(id).map((c) => c.path.split("/").pop());

await test("local methods: in live only once LOCAL_METHODS_LIVE is on", async () => {
  const a = localAccount("acct_lmoff", "live");
  const n = calls.length;
  for (const v of [undefined, "", "off"]) assert.deepEqual(await requestLocalMethods({ ...env, LOCAL_METHODS_LIVE: v } as any, "live", a.id, pubOf(a)), []);
  assert.equal(calls.length, n, "nothing is even read");
  assert.equal((await requestLocalMethods(env, "test", localAccount("acct_lmtest", "test").id)).length, 5, "test mode: on");
  env.LOCAL_METHODS_LIVE = "on"; // for the tests below
});

await test("local methods: requested once an account in Europe takes cards, only those that ask nothing more than cards do; at most once a day", async () => {
  forgetLocalMethodReads();
  const a = localAccount("acct_lm1", "live", {}, {
    ideal_payments: { needs: ["individual.verification.document"] }, // cards ask for it too
    eps_payments: { needs: ["company.tax_id"] }, // only for this one: not requested
    p24_payments: { refuse: true } // Stripe refuses: the others go on
  });
  assert.deepEqual(await requestLocalMethods(env, "live", a.id), ["ideal_payments", "bancontact_payments", "blik_payments"]);
  assert.deepEqual(askedFor(a.id), ["ideal_payments", "bancontact_payments", "p24_payments", "blik_payments"]);
  assert.ok(!capPosts(a.id).some((c) => /sepa|klarna/.test(c.path)));
  assert.deepEqual(await localMethodsNote(DB, a.id), ["EPS not on (cards are): Stripe still needs: the tax or company registration number.", "Przelewy24 not on (cards are): Stripe refused it."]);
  // Again the same day, here and in another isolate: nothing is requested
  const n = calls.length;
  await requestLocalMethods(env, "live", a.id);
  assert.equal(calls.length, n);
  forgetLocalMethodReads();
  await requestLocalMethods(env, "live", a.id);
  assert.equal(capPosts(a.id).length, 4);
  // Not verified yet, or not in Europe: nothing
  for (const over of [{ charges_enabled: false }, { country: "US" }]) {
    const b = localAccount(`acct_lm_${Object.keys(over)[0]}`, "live", over);
    assert.deepEqual(await requestLocalMethods(env, "live", b.id), []);
    assert.equal(capPosts(b.id).length, 0);
  }
  // Stripe did it by itself: only the account is read
  const own = localAccount("acct_lm2", "live", { capabilities: Object.fromEntries(["card_payments", ...LOCAL_METHODS].map((m) => [m, "active"])) });
  const before = calls.length;
  assert.deepEqual(await requestLocalMethods(env, "live", own.id), []);
  assert.equal(calls.length, before + 1);
  // Stripe doesn't know the account: never throws
  assert.deepEqual(await requestLocalMethods(env, "live", "acct_gone"), []);
});

const nextDay = (id: string) => {
  d1db.prepare("DELETE FROM daily_cap WHERE kind = ?").run(`local_methods:${id}`);
  forgetLocalMethodReads();
};
await test("local methods: one that needs something sooner than cards do isn't requested; one whose request adds something is taken back and not tried again", async () => {
  forgetLocalMethodReads();
  const a = localAccount("acct_lm3", "live", {}, {
    card_payments: { requested: true, needs: ["individual.id_number"] },
    ideal_payments: { due: ["individual.id_number"], needs: ["individual.id_number"] }, // cards: only later
    bancontact_payments: { dueAfter: ["interv_x.website.form"] }
  });
  assert.deepEqual(await requestLocalMethods(env, "live", a.id), ["eps_payments", "p24_payments", "blik_payments"]);
  assert.ok(!a._caps.ideal_payments.requested);
  assert.equal(a._caps.bancontact_payments.requested, false);
  assert.deepEqual(await localMethodsNote(DB, a.id), ["Bancontact not on (cards are): Stripe still needs: a few other details.", "iDEAL not on (cards are): Stripe still needs: ID number."]);
  const bancontact = () => capPosts(a.id).filter((c) => c.path.endsWith("/bancontact_payments")).length;
  assert.equal(bancontact(), 2, "requested, taken back");
  // Another day: cards need it now too, so iDEAL goes on; Bancontact isn't tried again
  a._caps.card_payments.due = ["individual.id_number"];
  nextDay(a.id);
  assert.deepEqual(await requestLocalMethods(env, "live", a.id), ["ideal_payments"]);
  assert.equal(bancontact(), 2);
});

await test("local methods: three triggers at once request each once; one switched off by hand stays off", async () => {
  forgetLocalMethodReads();
  const a = localAccount("acct_lm4", "live");
  await Promise.all([requestLocalMethods(env, "live", a.id, pubOf(a)), requestLocalMethods(env, "live", a.id, pubOf(a)), requestLocalMethods(env, "live", a.id)]);
  assert.equal(capPosts(a.id).length, 5);
  a._caps.ideal_payments.requested = false;
  nextDay(a.id);
  await requestLocalMethods(env, "live", a.id);
  assert.equal(a._caps.ideal_payments.requested, false);
});

await test("local methods: a request that couldn't be taken back is tried again the next day, and stripeStatus says so; without the table nothing is requested", async () => {
  forgetLocalMethodReads();
  const a = localAccount("acct_lm5", "live", {}, { ideal_payments: { dueAfter: ["company.tax_id"] } });
  const state = () => (d1db.prepare("SELECT state FROM stripe_local_method WHERE account_id = 'acct_lm5' AND method = 'ideal_payments'").get() as any).state;
  const real = globalThis.fetch;
  const error = console.error;
  console.error = () => {};
  globalThis.fetch = (async (u: any, i: any) =>
    String(u?.url || u).includes("acct_lm5/capabilities/ideal_payments") && String(i?.body || "").includes("false") ? Response.json({ error: { message: "no" } }, { status: 500 }) : real(u, i)) as any;
  try {
    await requestLocalMethods(env, "live", a.id);
  } finally {
    globalThis.fetch = real;
    console.error = error;
  }
  assert.equal(state(), "take_back");
  assert.deepEqual(await localMethodsNote(DB, a.id), ["iDEAL not on (cards are): Stripe still needs: the tax or company registration number. We asked for it and couldn't take that back yet: tried again each day."]);
  (a.capabilities as any).ideal_payments = "inactive";
  nextDay(a.id);
  await requestLocalMethods(env, "live", a.id, pubOf(a));
  assert.equal(a._caps.ideal_payments.requested, false);
  assert.equal(state(), "taken_back");

  const b = localAccount("acct_lm6", "live");
  d1db.exec("ALTER TABLE stripe_local_method RENAME TO x_slm");
  console.error = () => {};
  try {
    assert.deepEqual(await requestLocalMethods(env, "live", b.id, pubOf(b)), []);
    assert.deepEqual(await localMethodsNote(DB, b.id), []);
  } finally {
    console.error = error;
    d1db.exec("ALTER TABLE x_slm RENAME TO stripe_local_method");
  }
  assert.equal(capPosts(b.id).length, 0);
});

await test("local methods: from account.updated, and when the company next makes a checkout, also when Stripe refuses them", async () => {
  forgetLocalMethodReads();
  const id = "acct_lmhook";
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('lm1', 'u1', 'Local', 'local', '2026-01-01')").run();
  d1db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, created_at, updated_at) VALUES ('lm1', 'test', ?, 0, '2026-12-01', '2026-12-01')").run(id);
  const a = localAccount(id, "test", { charges_enabled: false });
  await sendEvent("test", { id: "evt_lm_0", type: "account.updated", account: id, livemode: false, data: { object: pubOf(a) } });
  assert.equal(capPosts(id).length, 0, "cards first");
  a.charges_enabled = true;
  await sendEvent("test", { id: "evt_lm_1", type: "account.updated", account: id, livemode: false, data: { object: pubOf(a) } });
  assert.deepEqual(askedFor(id), LOCAL_METHODS);

  // An account from before: at its next checkout, which never waits for it
  const old = "acct_lmold";
  d1db.prepare("UPDATE stripe_account SET account_id = ? WHERE company_id = 'lm1'").run(old);
  localAccount(old, "test", {}, { ideal_payments: { refuse: true } });
  const key = newApiKey("test");
  await registerKey(DB, { id: "lmkey", key, companyId: "lm1", mode: "test", holder: "ai" });
  const call = (method: string, path: string, body?: string) =>
    handleStripeApi(new Request(`https://${STRIPE_API_HOST}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body }), env, { via: "app", companyId: "lm1", waitUntil });
  await call("GET", "/v1/checkout/sessions");
  await settle();
  assert.equal(capPosts(old).length, 0, "reading isn't selling");
  assert.equal((await call("POST", "/v1/checkout/sessions", "mode=payment")).status, 200);
  await settle();
  assert.deepEqual(LOCAL_METHODS.filter((m) => accounts.get(old)._caps[m].requested), LOCAL_METHODS.slice(1), "iDEAL refused, the others requested");
});

await test("a payment that settles later counts from when it went through, one that fails never; a refund the bank sends back counts as a sale again", async () => {
  const row = (id: string) => d1db.prepare("SELECT captured, refunded FROM stripe_charge WHERE charge_id = ?").get(id) as any;
  const late = { id: "py_late", object: "charge", amount: 5000, amount_captured: 5000, amount_refunded: 0, currency: "eur", captured: true, paid: false, status: "pending", created: NOW_S };
  for (const status of ["pending", "failed"]) {
    assert.equal((await feeEv(`evt_late_${status}`, "charge.updated", { ...late, status })).status, 200);
    assert.equal(row("py_late"), undefined);
  }
  await feeEv("evt_late_ok", "charge.succeeded", { ...late, status: "succeeded", paid: true });
  assert.deepEqual({ ...row("py_late") }, { captured: 5000, refunded: 0 });

  const ch = feeCharge("py_back", 1000, 100);
  await feeEv("evt_back_1", "charge.succeeded", ch);
  const keep = dashRefund(ch, 200);
  const back = dashRefund(ch, 300, NOW_S + 1);
  await feeEv("evt_back_2", "charge.refunded", ch);
  assert.deepEqual({ ...row("py_back") }, { captured: 1000, refunded: 500 });
  const stale = JSON.parse(JSON.stringify(ch));
  fails(ch, back);
  const error = console.error;
  console.error = () => {};
  try {
    for (const i of [3, 4]) assert.equal((await feeEv(`evt_back_${i}`, "refund.failed", back)).status, 200);
    // Its charge.refunded again, or only now: the refund doesn't come back
    for (const i of [2, 5]) await feeEv(`evt_back_${i}`, "charge.refunded", stale);
  } finally {
    console.error = error;
  }
  assert.deepEqual({ ...row("py_back") }, { captured: 1000, refunded: 200 });
  assert.equal(keep.status, "succeeded");
});

await test("a live refund that failed: the founder hears the customer got nothing", async () => {
  const live = acctOf("c1", "live");
  const n = emails.length;
  listedCharges.push({ account: live, mode: "live", charge: { id: "py_rf", object: "charge", amount: 2000, amount_captured: 2000, amount_refunded: 0, currency: "eur" } });
  const event = { id: "evt_rf_1", type: "refund.failed", account: live, livemode: true, data: { object: { id: "re_rf", object: "refund", charge: "py_rf", amount: 2000, currency: "eur", status: "failed" } } };
  const error = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 2; i++) await sendEvent("live", event);
  } finally {
    console.error = error;
  }
  const sent = emails.slice(n);
  assert.equal(sent.length, 1, "once");
  assert.equal(sent[0].subject, "A refund of €20.00 at Acme Shop failed");
  assert.match(sent[0].text, /The customer didn't get their refund of €20\.00: their bank didn't take it\..*Refund them another way/);
  console.error = () => {};
  try {
    for (const [i, failure_reason] of ["insufficient_funds", "charge_for_pending_refund_disputed"].entries())
      await sendEvent("live", { ...event, id: `evt_rf_why${i}`, data: { object: { ...event.data.object, failure_reason } } });
  } finally {
    console.error = error;
  }
  assert.match(emails.at(-2).text, /your Stripe balance was too low\. Add money to your Stripe balance, then refund again/);
  assert.match(emails.at(-1).text, /Don't refund it again/);
});

await test("a payment Stripe took no fee on, or too little: shown as it is, not estimated, and the owner hears of each once, at most 3 emails a day", async () => {
  const { missingFees } = await import("../src/capabilities/payments/fee-missing");
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const menv = { ...env, FEE_FLAT_FROM: ago(24 * 60), FEE_TIERS_FROM: "2020-01", ADMIN_EMAILS: "owner@example.com" } as any;
  d1db.exec("CREATE TABLE IF NOT EXISTS alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL); DELETE FROM stripe_charge;");
  d1db.prepare("INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('mf1', 'u1', 'Fees', 'fees', '2026-01-01')").run();
  d1db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, created_at, updated_at) VALUES ('mf1', 'live', 'acct_mf1', 1, '2026-12-01', '2026-12-01')").run();
  const pay = (id: string, fee: number | null, min = 90, mode = "live") =>
    d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES (?, 'mf1', ?, 'eur', 5000, 0, ?, ?, ?)").run(id, mode, fee, ago(min), ago(min));
  const feeOfRow = (id: string) => (d1db.prepare("SELECT fee FROM stripe_charge WHERE charge_id = ?").get(id) as any).fee;
  // At Stripe: no fee on the first, 10% on the second (its event never said so)
  Object.assign(feeCharge("py_mf_none", 5000, 0), { _account: "acct_mf1", application_fee: null, application_fee_amount: null });
  Object.assign(feeCharge("py_mf_ok", 5000, 500, "live"), { _account: "acct_mf1" });
  pay("py_mf_none", null);
  pay("py_mf_ok", null);
  pay("py_mf_new", null, 10); // Stripe may still be making the fee
  pay("ch_mf_low", 100);
  pay("ch_mf_old", 0, 25 * 60); // before the flat fee
  pay("ch_mf_test", 0, 90, "test");
  const n = emails.length;
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(await missingFees({ ...menv, FEE_FLAT_FROM: "" }, now), 0);
    assert.equal(await missingFees(menv, now), 2);
    assert.deepEqual([feeOfRow("py_mf_none"), feeOfRow("py_mf_ok"), feeOfRow("py_mf_new")], [0, 500, null]);
    assert.match(emails.at(-1).html, /py_mf_none · €50\.00 · fee €0\.00, not €5\.00.*ch_mf_low · €50\.00 · fee €1\.00, not €5\.00/s);
    assert.equal(await missingFees(menv, now), 0, "each payment once");
    for (let i = 0; i < 4; i++) {
      pay(`ch_mf_more${i}`, 0);
      await missingFees(menv, now);
    }
    assert.equal(emails.length - n, 3, "3 a day; the rest wait");
    d1db.exec("DELETE FROM stripe_charge WHERE charge_id != 'py_mf_none'");
    const line = (await paymentsSummary(menv, "mf1")).revenue.live[0];
    assert.deepEqual([line.fee, line.feeEstimated, line.net], [0, false, 5000]);
  } finally {
    console.error = error;
  }
});

await test("missing fees: a fee in another currency is no alert; a payment just paid waits; an email that failed is sent later; a 0% deal and payments of over 14 days ago are left alone", async () => {
  const { missingFees } = await import("../src/capabilities/payments/fee-missing");
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const menv = { ...env, FEE_FLAT_FROM: ago(30 * 24 * 60), FEE_TIERS_FROM: "2020-01", ADMIN_EMAILS: "owner@example.com" } as any;
  const rate = (bps: number | null) => d1db.prepare("UPDATE company SET fee_bps = ? WHERE id = 'mf1'").run(bps);
  const only = (id: string, o: { cur?: string; fee?: number; min?: number; upd?: number } = {}) => {
    d1db.exec("DELETE FROM stripe_charge; DELETE FROM daily_cap WHERE kind = 'fee_short_alert'");
    const min = o.min ?? 90;
    d1db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, created_at, updated_at) VALUES (?, 'mf1', 'live', ?, 10000, 0, ?, ?, ?)").run(id, o.cur || "eur", o.fee ?? null, ago(min), ago(o.upd ?? min));
  };
  const fee = () => (d1db.prepare("SELECT fee FROM stripe_charge").get() as any).fee;
  const real = globalThis.fetch;
  const error = console.error;
  console.error = () => {};
  try {
    Object.assign(feeCharge("py_mg_pln", 10000, 230, "live", "pln", "eur"), { _account: "acct_mf1", application_fee_amount: null });
    only("py_mg_pln", { cur: "pln" });
    assert.deepEqual([await missingFees(menv, now), fee()], [0, null]);
    Object.assign(feeCharge("py_mg_late", 10000, 0, "live"), { _account: "acct_mf1", application_fee: null, application_fee_amount: null });
    only("py_mg_late", { min: 3 * 24 * 60, upd: 0 });
    assert.deepEqual([await missingFees(menv, now), fee()], [0, null]);
    // The email fails, then goes out, then nothing
    only("ch_mg_mail", { fee: 0 });
    globalThis.fetch = (async (u: any, i: any) => (String(u?.url || u).includes("resend.com") ? new Response("no", { status: 500 }) : real(u, i))) as any;
    assert.equal(await missingFees(menv, now), 0);
    globalThis.fetch = real;
    assert.deepEqual([await missingFees(menv, now), await missingFees(menv, now)], [1, 0]);
    only("ch_mg_free", { fee: 0 });
    rate(0);
    assert.equal(await missingFees(menv, now), 0);
    // A 5% deal that ended: its payments from then
    only("ch_mg_deal", { fee: 500, min: 20 * 24 * 60 });
    rate(null);
    assert.equal(await missingFees(menv, now), 0);
  } finally {
    globalThis.fetch = real;
    console.error = error;
    rate(null);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
