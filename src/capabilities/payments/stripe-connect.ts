// Payments for companies through Stripe Connect, with no Stripe dashboard
// work and no keys to paste. OpenPolsia's own Stripe account is the
// platform; every company gets its own connected account per mode, and
// every object (products, customers, payments) is made on that account with
// a direct charge (the Stripe-Account header), so each company's data lives
// on its own account. Stripe takes OpenPolsia's fee (10%, fee.ts) with the
// Platform pricing tool in the Stripe dashboard: it applies to payments
// without an application fee in the request, which is why stripe-proxy.ts
// strips those. That fee is final. On a refund the fee on the refunded part
// goes back (refund_application_fee through the API, the webhook for refunds
// made elsewhere; see "OpenPolsia's fee on refunds" below; a lost dispute
// counts like a refund). Before the flat fee it went by the month's revenue
// (fee-tiers.ts): for the bracket months, what Stripe took above the
// brackets is refunded after the month (stripe-fee-rebates.ts), and refunds
// of those months' payments are left to that monthly check.
//
// - Accounts (this file, D1 stripe_account): the TEST account is made by
//   OpenPolsia on first use (a custom-like account the platform onboards
//   through the API with Stripe's test values), for previews and the AI.
//   LIVE accounts are Express accounts where Stripe carries losses; the
//   founder onboards through an Account Link.
// - Keys: OpenPolsia-issued opsk_test_... / opsk_live_..., 32 random bytes,
//   stored as a SHA-256 hash (D1 stripe_key) for stripe.openpolsia.com, and
//   encrypted in the company DO to put in an app's env or the AI's bash
//   (stripe-apps.ts). The platform's own Stripe keys never leave the Worker.
// - The API (stripe-proxy.ts): stripe.openpolsia.com/v1/..., Stripe's own
//   API for an allowlist of resources.
// - Webhooks (this file): one Connect webhook endpoint per mode on the
//   platform, at this deployment's own origin (BETTER_AUTH_URL), made
//   through the API on first need, and checked at Stripe hourly by the
//   cron (made again when gone or disabled); events are checked (Stripe's
//   signature, 5 minutes), stored once (a replay is ignored), routed by
//   account and mode to the company,
//   and forwarded to each app whose openpolsia.json asks for that event
//   (test events to the preview, live ones to production), signed again in
//   Stripe's format with the app's own secret (env.STRIPE_WEBHOOK_SECRET),
//   so stripe.webhooks.constructEvent works unchanged. Every delivery is a
//   row first; a try that fails or never finishes is sent by the 15-minute
//   cron.

import { alertOwner } from "../../platform/owner-alert";
import type { Env } from "../../platform/types";
import { late } from "../../late";
import { sha256Hex, timingSafeEqual } from "../../platform/encode";
import { seal, open } from "../../platform/secrets";
import { readCapped } from "../../platform/net-guard";
import { reserveDailyCap } from "../../platform/caps";
import { sendPlatformEmail } from "../email/mail";
import { companyBrand } from "../../platform/brand";
import { activeOwnDomains, websiteAddress } from "../hosting/app-address";
import { companyAddress } from "../../platform/hosts";
import { outreachDoor, stripeCustomer, stripeLostRefs } from "../email/outreach";
import { closeSoldOut, ownerAccountById, removeCompanySharing, saveOwnerAccountStatus, sharedChargesOf, sharedEventCompany, tagCheckoutCustomer, tellOwner } from "./stripe-owner";
import { nowOf, otherTagIn, soldFor, soldNowBy, withTagOf } from "./stripe-sharing";
import { settledMonth, checkedMonthOver, markFeeMonthDue, feeBrackets, feeTiersFrom, monthOf, tierView, type TierView } from "./fee-tiers";
import { requestLocalMethods } from "./stripe-local-methods";
import { companyFeeBps, feeFlatFrom, flatFeeOn, paymentFee } from "./fee";
import { stripeCountryRefusal } from "./stripe-countries";
import { hmac } from "../../platform/hmac";

export const STRIPE_API_HOST = "stripe.openpolsia.com";
/** Every call and webhook endpoint uses this API version (the one of the
 *  stripe package in package.json); a client's Stripe-Version is ignored. */
export const STRIPE_API_VERSION = "2026-02-25.clover";
export type StripeMode = "test" | "live";
export const STRIPE_MODES: StripeMode[] = ["test", "live"];

/** What a production app gets as env.STRIPE_KEY while it can't take live
 *  payments: the API answers it with a clear error (stripe-proxy.ts). */
export const LIVE_OFF_KEY = "opsk_live_off";
export const KEY_PATTERN = /^opsk_(test|live)_[A-Za-z0-9]{43}$/;

export const CONNECT_WEBHOOK_PATH = "/webhooks/stripe-connect";
const PLATFORM = "platform";

/** Retries after a failed delivery (the 15-minute cron picks them up). */
export const RETRY_DELAYS_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 12 * 60 * 60_000];
export const MAX_DELIVERY_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const MAX_EVENT_BYTES = 1024 * 1024;
/** Open Access's events (app-open-pages.ts openStripeEvent) */
const OPEN_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded", "payment_intent.succeeded", "charge.refunded", "refund.failed", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"]);
/** Of those, the ones whose object carries no metadata of ours (asked from Stripe then) */
/** An Open Access top-up: paid credit (a Checkout, or an agent's charge) */
const openTopUp = (event: any) => {
  const o = event?.data?.object;
  if (o?.metadata?.fk_open !== "1") return false;
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") return o.payment_status === "paid";
  return event.type === "payment_intent.succeeded" && o.metadata.fk_auto === "1";
};
const OPEN_ASK = new Set(["charge.refunded", "refund.failed", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"]);
const SIGNATURE_TOLERANCE_S = 300;

export const LIVE_NOT_SET_UP = "Live payments aren't set up for this company yet: the founder connects Stripe on the dashboard first.";

/** OpenPolsia's own Connect key for a mode, or null when it isn't set. Live
 *  uses its own restricted key (STRIPE_CONNECT_LIVE_KEY, Connect permissions
 *  only), not STRIPE_SECRET_KEY, which bills founders' subscriptions (stripe.ts). */
export function platformKey(env: Pick<Env, "STRIPE_CONNECT_LIVE_KEY" | "STRIPE_TEST_SECRET_KEY">, mode: StripeMode): string | null {
  return (mode === "live" ? env.STRIPE_CONNECT_LIVE_KEY : env.STRIPE_TEST_SECRET_KEY) || null;
}

// ---------- Stripe's API as the platform ----------

export class StripeApiError extends Error {
  constructor(public status: number, public body: any) {
    super(String(body?.error?.message || `Stripe answered ${status}`).slice(0, 300));
  }
}

/** Stripe couldn't be reached (or didn't answer in time). */
export class StripeNetworkError extends Error {}

/** Nested values as Stripe's form encoding: a[b][0]=c. */
export function formParams(obj: Record<string, unknown>): URLSearchParams {
  const out = new URLSearchParams();
  const add = (key: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => add(`${key}[${i}]`, x));
    else if (typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) add(`${key}[${k}]`, x);
    else out.append(key, String(v));
  };
  for (const [k, v] of Object.entries(obj)) add(k, v);
  return out;
}

/** The website address on the connected accounts of one mode
 *  (business_profile.url, set when an account is made), brought up to date
 *  after the move to openpolsia.app (hosts.ts) or a new own domain: one
 *  page of up to 50 accounts (oldest first; `after` is the last page's
 *  `next`). A dry run (the default) lists what it would change, with what
 *  Stripe has now; `apply` changes it. Accounts whose address is right are
 *  left alone; a refusal from Stripe is reported per account and the rest
 *  go on. */
export async function updateBusinessUrls(
  env: Env,
  mode: StripeMode,
  opts: { apply?: boolean; after?: string; limit?: number } = {}
): Promise<{ apply: boolean; accounts: { company_id: string; account_id: string; from: string | null; to: string; status: string }[]; next: string | null }> {
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit || 50)));
  const { results } = await env.DB.prepare(
    `SELECT a.company_id, a.account_id, c.slug FROM stripe_account a JOIN "company" c ON c.id = a.company_id
     WHERE a.mode = ? AND a.account_id > ? ORDER BY a.account_id LIMIT ?`
  )
    .bind(mode, opts.after || "", limit)
    .all<{ company_id: string; account_id: string; slug: string }>();
  const rows = results || [];
  const accounts: { company_id: string; account_id: string; from: string | null; to: string; status: string }[] = [];
  for (const r of rows) {
    const to = websiteAddress(r.slug, await activeOwnDomains(env.DB, r.company_id), (await companyBrand(env.DB, r.company_id)).appsDomain);
    let from: string | null = null;
    try {
      const acct = await platformCall(env, mode, "GET", `/v1/accounts/${encodeURIComponent(r.account_id)}`);
      from = acct?.business_profile?.url || null;
      if (from === to) {
        accounts.push({ ...r, from, to, status: "already right" });
        continue;
      }
      if (!opts.apply) {
        accounts.push({ ...r, from, to, status: "would change" });
        continue;
      }
      await platformCall(env, mode, "POST", `/v1/accounts/${encodeURIComponent(r.account_id)}`, { business_profile: { url: to } });
      accounts.push({ ...r, from, to, status: "changed" });
    } catch (e) {
      accounts.push({ ...r, from, to, status: `error: ${String((e as Error)?.message || e).slice(0, 200)}` });
    }
  }
  return {
    apply: !!opts.apply,
    accounts: accounts.map(({ company_id, account_id, from, to, status }) => ({ company_id, account_id, from, to, status })),
    next: rows.length === limit ? rows[rows.length - 1].account_id : null
  };
}

/** One call to Stripe as OpenPolsia, on a connected account when `account`
 *  is given. Throws StripeApiError for an error answer. */
export async function platformCall(
  env: Env,
  mode: StripeMode,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params?: Record<string, unknown>,
  /** key: another key of the same platform account, for a call the
   *  Connect key may not make (Open Access clones a wallet card,
   *  app-open-pages.ts: the card is a customer of STRIPE_SECRET_KEY's) */
  opts: { account?: string; idempotencyKey?: string; key?: string } = {}
): Promise<any> {
  const key = opts.key || platformKey(env, mode);
  if (!key) throw new StripeApiError(503, { error: { message: `Stripe (${mode} mode) isn't configured on this server.` } });
  const form = params ? formParams(params).toString() : "";
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "stripe-version": STRIPE_API_VERSION,
    "user-agent": "OpenPolsia-Connect/1.0"
  };
  if (opts.account) headers["stripe-account"] = opts.account;
  if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
  let url = "https://api.stripe.com" + path;
  let body: string | undefined;
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = form;
  } else if (form) url += "?" + form;
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new StripeNetworkError(String((e as Error)?.message || e).slice(0, 200));
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new StripeApiError(res.status, json);
  return json;
}

/** Upload a file (an icon or logo for branding) to a connected account, at
 *  files.stripe.com as OpenPolsia. */
export async function platformUpload(
  env: Env,
  mode: StripeMode,
  account: string,
  input: { purpose: string; bytes: Uint8Array; filename: string; type: string }
): Promise<any> {
  const key = platformKey(env, mode);
  if (!key) throw new StripeApiError(503, { error: { message: `Stripe (${mode} mode) isn't configured on this server.` } });
  const form = new FormData();
  form.append("purpose", input.purpose);
  form.append("file", new Blob([input.bytes as BlobPart], { type: input.type }), input.filename);
  const res = await fetch("https://files.stripe.com/v1/files", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "stripe-version": STRIPE_API_VERSION, "stripe-account": account, "user-agent": "OpenPolsia-Connect/1.0" },
    body: form,
    signal: AbortSignal.timeout(30_000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new StripeApiError(res.status, json);
  return json;
}

// ---------- Connected accounts ----------

export interface StripeAccountRow {
  company_id: string;
  mode: StripeMode;
  account_id: string;
  charges_enabled: number;
  payouts_enabled: number;
  details_submitted: number;
  requirements_due: string | null;
  disabled_reason: string | null;
  created_at: string;
  updated_at: string;
  // Live payments in the client's name (migration 0073,
  // stripe-client-setup.ts); undefined before it is applied
  /** setupPayments for: the address the client's link was emailed to (lowercase) */
  /** The client the account was made for (lowercase); null: the founder */
  created_for_email?: string | null;
  onboarding_for_email?: string | null;
  onboarding_for_name?: string | null;
  /** The user id who sent it (the owner then) */
  onboarding_invited_by?: string | null;
  /** When the client first opened Stripe from the link */
  onboarding_opened_at?: string | null;
  /** Once Stripe reports the details submitted: the address the link went
   *  to (we can't verify who filled in the form beyond that) */
  onboarded_by_email?: string | null;
}

export async function getAccount(db: D1Database, companyId: string, mode: StripeMode): Promise<StripeAccountRow | null> {
  return db.prepare("SELECT * FROM stripe_account WHERE company_id = ? AND mode = ?").bind(companyId, mode).first<StripeAccountRow>();
}

/** Status columns from a Stripe Account object. */
export function accountStatus(a: any) {
  return {
    charges_enabled: a?.charges_enabled ? 1 : 0,
    payouts_enabled: a?.payouts_enabled ? 1 : 0,
    details_submitted: a?.details_submitted ? 1 : 0,
    requirements_due: JSON.stringify(Array.isArray(a?.requirements?.currently_due) ? a.requirements.currently_due.slice(0, 50) : []),
    disabled_reason: a?.requirements?.disabled_reason ? String(a.requirements.disabled_reason).slice(0, 200) : null
  };
}

export async function saveAccountStatus(db: D1Database, accountId: string, account: any): Promise<void> {
  const s = accountStatus(account);
  await db
    .prepare(
      "UPDATE stripe_account SET charges_enabled = ?, payouts_enabled = ?, details_submitted = ?, requirements_due = ?, disabled_reason = ?, updated_at = ? WHERE account_id = ?"
    )
    .bind(s.charges_enabled, s.payouts_enabled, s.details_submitted, s.requirements_due, s.disabled_reason, new Date().toISOString(), accountId)
    .run();
  // Submitted through the client's link (setupPayments for): from now on
  // the payments are in the name of the address it went to, once. Before
  // migration 0073 there is no such column: nothing to record
  if (s.details_submitted) {
    await db
      .prepare(
        // Only on an account made for that client, after they opened our
        // page (stripe-client-setup.ts): never details the founder entered
        `UPDATE stripe_account SET onboarded_by_email = onboarding_for_email
         WHERE account_id = ? AND onboarding_for_email IS NOT NULL AND onboarded_by_email IS NULL AND onboarding_opened_at IS NOT NULL
           AND created_for_email IS NOT NULL AND lower(created_for_email) = lower(onboarding_for_email)`
      )
      .bind(accountId)
      .run()
      .catch((e) => {
        if (!clientColumnsMissing(e)) throw e;
      });
    // The client is done and Stripe needs nothing more: their link stops
    // (the owner sends a new one when Stripe asks for more)
    if (s.requirements_due === "[]") {
      await db
        .prepare(
          `UPDATE stripe_setup_link SET revoked_at = ? WHERE revoked_at IS NULL AND company_id IN (SELECT company_id FROM stripe_account WHERE account_id = ? AND onboarded_by_email IS NOT NULL)`
        )
        .bind(Date.now(), accountId)
        .run()
        .catch((e) => {
          if (!clientColumnsMissing(e)) throw e;
        });
    }
  }
}

/** The error of a query on migration 0073's columns or table before it is applied. */
export const clientColumnsMissing = (e: unknown): boolean =>
  /no such (column|table): .*(onboarding_for|onboarded_by|onboarding_opened|onboarding_invited|registrant_email|handed_over|stripe_setup_link)/i.test(String((e as Error)?.message ?? e));

interface CompanyInfo {
  name: string;
  slug: string;
  user_id: string;
  created_at: string;
  description: string | null;
}
async function companyInfo(db: D1Database, companyId: string): Promise<CompanyInfo> {
  const c = await db.prepare(`SELECT name, slug, user_id, created_at, description FROM "company" WHERE id = ?`).bind(companyId).first<CompanyInfo>();
  if (!c) throw new Error("Unknown company.");
  return c;
}

/** The connected account OpenPolsia made for this company and mode, found
 *  at Stripe by its metadata (the newest accounts first, a few pages): an
 *  account made before its row was saved is found again, never made twice. */
export async function findAccountAtStripe(env: Env, mode: StripeMode, companyId: string, pages = 5, forTag: string | null = null): Promise<any | null> {
  let after: string | undefined;
  for (let i = 0; i < pages; i++) {
    const list = await platformCall(env, mode, "GET", "/v1/accounts", { limit: 100, ...(after ? { starting_after: after } : {}) });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    // The account for this person (a client's tag, or none: the founder's),
    // never one we rejected when it was replaced
    const hit = data.find(
      (a) =>
        a?.metadata?.openpolsia_company === companyId &&
        a?.metadata?.openpolsia_mode === mode &&
        (a?.metadata?.openpolsia_for || null) === forTag &&
        !String(a?.requirements?.disabled_reason || "").startsWith("rejected")
    );
    if (hit) return hit;
    if (!list?.has_more || !data.length) return null;
    after = data[data.length - 1].id;
  }
  return null;
}

/** Make the company's account (or find the one made before), and save its
 *  row. The creation has the same parameters on every try (no clock in
 *  them), so a retry gets Stripe's first answer. Stripe is searched (a few
 *  list calls) only when something says an account may exist already: an
 *  earlier try that never saved its row (stripe_account_attempt), Stripe's
 *  idempotency error (other parameters, or after 24 hours), or a creation
 *  that stays "in progress" (409). */
async function createAccount(env: Env, mode: StripeMode, companyId: string, params: Record<string, unknown>, idempotencyKey: string, forTag: string | null = null): Promise<any> {
  const earlier = await env.DB.prepare("SELECT 1 AS x FROM stripe_account_attempt WHERE company_id = ? AND mode = ?").bind(companyId, mode).first();
  let acct = earlier ? await findAccountAtStripe(env, mode, companyId, 5, forTag) : null;
  if (!earlier) {
    await env.DB.prepare("INSERT INTO stripe_account_attempt (company_id, mode, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").bind(companyId, mode, new Date().toISOString()).run();
  }
  for (let attempt = 0; !acct && attempt < 4; attempt++) {
    try {
      acct = await platformCall(env, mode, "POST", "/v1/accounts", params, { idempotencyKey });
    } catch (e) {
      if (!(e instanceof StripeApiError)) throw e;
      if (e.status === 409) {
        await new Promise((r) => setTimeout(r, ACCOUNT_RETRY_MS));
        continue;
      }
      if (e.body?.error?.type !== "idempotency_error") throw e;
      acct = await findAccountAtStripe(env, mode, companyId, 5, forTag);
      if (!acct) throw e;
    }
  }
  if (!acct) acct = await findAccountAtStripe(env, mode, companyId, 5, forTag);
  if (!acct?.id || typeof acct.id !== "string") throw new Error("Stripe didn't return an account.");
  // Never the founder's own account for a company
  if (mode === "live" && (await ownerAccountById(env.DB, acct.id))) throw new Error("Stripe answered with the founder's own account.");
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(company_id, mode) DO NOTHING"
  )
    .bind(companyId, mode, acct.id, now, now)
    .run();
  await env.DB.prepare("DELETE FROM stripe_account_attempt WHERE company_id = ? AND mode = ?").bind(companyId, mode).run();
  return acct;
}
/** How long to wait for a creation Stripe says is still running (tests shorten it). */
export let ACCOUNT_RETRY_MS = 1500;
export const setAccountRetryMs = (ms: number) => (ACCOUNT_RETRY_MS = ms);

// Stripe's documented test values (Connect testing: verification), which
// make a test account fully verified
const TEST_URL = "https://accessible.stripe.com";
const TEST_ADDRESS = { line1: "address_full_match", city: "Amsterdam", postal_code: "1011AB", country: "NL" };
const TEST_DOB = { day: 1, month: 1, year: 1901 };
const TEST_PHONE = "0000000000";
const TEST_BANK = { object: "bank_account", country: "NL", currency: "eur", account_number: "NL39RABO0300065264" };
const TEST_DOCUMENT = "file_identity_document_success";
/** Terms accepted "when the company was made": the same on every try, so a
 *  retried creation keeps its idempotency key valid. */
const tos = (c: { created_at?: string }) => ({ date: Math.floor((Date.parse(c.created_at || "") || Date.UTC(2026, 0, 1)) / 1000), ip: "127.0.0.1" });

function testIdentity(c: { name: string; slug: string }) {
  return {
    email: companyAddress(c.slug),
    name: String(c.name || c.slug).slice(0, 100),
    first: String(c.name || "Test").slice(0, 50),
    last: "OpenPolsia"
  };
}

/** The test account as OpenPolsia makes it: requirements collected by the
 *  platform (an Express account can't be onboarded by API), no Stripe
 *  dashboard, everything filled with test values. */
export function testAccountParams(companyId: string, c: { name: string; slug: string; created_at?: string }): Record<string, unknown> {
  const id = testIdentity(c);
  return {
    country: "NL",
    business_type: "individual",
    email: id.email,
    controller: {
      requirement_collection: "application",
      stripe_dashboard: { type: "none" },
      losses: { payments: "application" },
      fees: { payer: "application" }
    },
    capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    business_profile: { name: id.name, mcc: "5734", url: TEST_URL },
    individual: {
      first_name: id.first,
      last_name: id.last,
      email: id.email,
      phone: TEST_PHONE,
      dob: TEST_DOB,
      address: TEST_ADDRESS
    },
    external_account: TEST_BANK,
    tos_acceptance: tos(c),
    metadata: { openpolsia_company: companyId, openpolsia_mode: "test" }
  };
}

/** Test values for what a test account still needs (requirements
 *  currently_due), or null when none of them is known here. */
export function testFillParams(due: string[], c: { name: string; slug: string; created_at?: string }): Record<string, unknown> | null {
  const id = testIdentity(c);
  const out: Record<string, any> = {};
  const put = (path: string[], v: unknown) => {
    let o = out;
    for (const k of path.slice(0, -1)) o = o[k] ??= {};
    o[path[path.length - 1]] = v;
  };
  for (const r of due) {
    if (r === "business_profile.mcc") put(["business_profile", "mcc"], "5734");
    else if (r === "business_profile.url") put(["business_profile", "url"], TEST_URL);
    else if (r === "business_profile.name") put(["business_profile", "name"], id.name);
    else if (r === "business_profile.product_description") put(["business_profile", "product_description"], "Digital products and services.");
    else if (r === "individual.id_number") put(["individual", "id_number"], "000000000");
    else if (r === "individual.ssn_last_4") put(["individual", "ssn_last_4"], "0000");
    else if (r.startsWith("individual.verification.additional_document")) put(["individual", "verification", "additional_document", "front"], TEST_DOCUMENT);
    else if (r.startsWith("individual.verification.document")) put(["individual", "verification", "document", "front"], TEST_DOCUMENT);
    else if (r.startsWith("individual.dob.")) put(["individual", "dob"], TEST_DOB);
    else if (r.startsWith("individual.address.")) put(["individual", "address"], TEST_ADDRESS);
    else if (r === "individual.phone") put(["individual", "phone"], TEST_PHONE);
    else if (r === "individual.email") put(["individual", "email"], id.email);
    else if (r === "individual.first_name") put(["individual", "first_name"], id.first);
    else if (r === "individual.last_name") put(["individual", "last_name"], id.last);
    else if (r === "individual.political_exposure") put(["individual", "political_exposure"], "none");
    else if (r === "individual.nationality") put(["individual", "nationality"], "NL");
    else if (r === "external_account") put(["external_account"], TEST_BANK);
    else if (r.startsWith("tos_acceptance.")) put(["tos_acceptance"], tos(c));
  }
  return Object.keys(out).length ? out : null;
}

/** The company's test account, made (and filled with test values) on first
 *  use. Never made twice: an account made before is found again
 *  (createAccount), and callers in the company DO run one at a time
 *  (stripe-apps.ts). */
export async function ensureTestAccount(env: Env, companyId: string): Promise<StripeAccountRow> {
  const have = await getAccount(env.DB, companyId, "test");
  if (have) return have;
  const c = await companyInfo(env.DB, companyId);
  let acct = await createAccount(env, "test", companyId, testAccountParams(companyId, c), `openpolsia-account-${companyId}-test`);
  acct = await fillTestRequirements(env, acct, c);
  // Stripe turns charges on a moment after the last requirement: read the
  // account again for the row (account.updated and the cron keep it after)
  acct = await platformCall(env, "test", "GET", `/v1/accounts/${acct.id}`).catch(() => acct);
  await saveAccountStatus(env.DB, acct.id, acct);
  // The first account of a mode: its events need the Connect endpoint
  await ensureConnectWebhook(env, "test").catch((e) => console.log("stripe connect webhook setup failed", String(e).slice(0, 200)));
  const row = await getAccount(env.DB, companyId, "test");
  if (!row) throw new Error("The test account wasn't saved.");
  return row;
}

/** Fill what a test account still needs with test values (at most 3
 *  rounds: one requirement can bring the next). Returns the account as
 *  Stripe has it now. */
async function fillTestRequirements(env: Env, acct: any, c: { name: string; slug: string; created_at?: string }): Promise<any> {
  for (let round = 0; round < 3; round++) {
    const fill = testFillParams(acct?.requirements?.currently_due || [], c);
    if (!fill) break;
    try {
      acct = await platformCall(env, "test", "POST", `/v1/accounts/${acct.id}`, fill);
    } catch (e) {
      console.log("stripe test account: filling requirements failed", String((e as Error)?.message || e).slice(0, 200));
      break;
    }
  }
  return acct;
}

/** account.updated of a test account: requirements that came up later are
 *  filled with test values too. Only when the list changed since it was
 *  last saved, so values Stripe doesn't take aren't sent over and over. */
async function onTestAccountUpdated(env: Env, companyId: string, acct: any, before: string | null): Promise<void> {
  const due = accountStatus(acct).requirements_due;
  if (due === "[]" || due === before) return;
  const filled = await fillTestRequirements(env, acct, await companyInfo(env.DB, companyId));
  if (filled !== acct) await saveAccountStatus(env.DB, filled.id, filled);
}

/** Read an account's status from Stripe again (after onboarding, or when
 *  the row may be behind); a test account also gets what it still needs. */
export async function refreshAccount(env: Env, companyId: string, mode: StripeMode): Promise<StripeAccountRow | null> {
  const row = await getAccount(env.DB, companyId, mode);
  if (!row) return null;
  let acct = await platformCall(env, mode, "GET", `/v1/accounts/${row.account_id}`);
  if (mode === "test") acct = await fillTestRequirements(env, acct, await companyInfo(env.DB, companyId));
  await saveAccountStatus(env.DB, row.account_id, acct);
  return getAccount(env.DB, companyId, mode);
}

/** A row that may be behind Stripe: charges not on yet and not updated for
 *  `staleMs` (events normally keep it current). */
export const isStale = (row: StripeAccountRow, staleMs: number, now = Date.now()) => !row.charges_enabled && now - Date.parse(row.updated_at) > staleMs;

/** The 15-minute cron: accounts made in the last 3 days whose charges
 *  aren't on, not updated for 10 minutes, are read again (a few per run). */
export async function refreshStaleAccounts(env: Env, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT company_id, mode FROM stripe_account WHERE charges_enabled = 0 AND updated_at < ? AND created_at > ? ORDER BY updated_at LIMIT 20"
  )
    .bind(new Date(now - 10 * 60_000).toISOString(), new Date(now - 3 * 86400000).toISOString())
    .all<{ company_id: string; mode: StripeMode }>();
  for (const r of results) {
    await refreshAccount(env, r.company_id, r.mode).catch((e) => console.log("stripe account refresh failed", String(e).slice(0, 160)));
  }
}

/** A live Express account (Stripe carries losses, OpenPolsia pays Stripe's
 *  fees, Stripe collects requirements) and an onboarding link for the
 *  founder. The country can't change later. */
export async function startLiveOnboarding(
  env: Env,
  companyId: string,
  input: { country?: string; email?: string; returnUrl: string; refreshUrl: string; replaces?: string | null }
): Promise<{ url: string } | { error: string; status: number }> {
  const row = await ensureLiveAccount(env, companyId, input);
  if ("error" in row) return row;
  return { url: await onboardingLink(env, row.account_id, input) };
}

/** The company's live Express account, made on first need (its country,
 *  and prefilled the email Stripe's onboarding and Express dashboard use:
 *  the founder's, or the client's for setupPayments for). */
export async function ensureLiveAccount(
  env: Env,
  companyId: string,
  input: { country?: string; email?: string; forEmail?: string | null; replaces?: string | null }
): Promise<StripeAccountRow | { error: string; status: number }> {
  let row = await getAccount(env.DB, companyId, "live");
  if (!row) {
    const forTag = input.forEmail ? (await sha256Hex("openpolsia-for:" + input.forEmail)).slice(0, 24) : null;
    const country = String(input.country || "").toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return { error: "Choose the country of your business first.", status: 400 };
    const noStripe = stripeCountryRefusal(country);
    if (noStripe) return { error: noStripe, status: 400 };
    const c = await companyInfo(env.DB, companyId);
    // The account it had became the founder's own (stripe-owner.ts): another key, or Stripe answers with that one
    const replaces = input.replaces || (await env.DB.prepare(`SELECT account_id FROM stripe_owner_account WHERE first_company_id = ?`).bind(companyId).first<{ account_id: string }>().catch(() => null))?.account_id;
    const acct = await createAccount(
      env,
      "live",
      companyId,
      {
        country,
        ...(input.email ? { email: input.email } : {}),
        controller: {
          losses: { payments: "stripe" },
          fees: { payer: "application" },
          stripe_dashboard: { type: "express" },
          requirement_collection: "stripe"
        },
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
        // Known already, so the founder doesn't type it: what the company sells
        business_profile: {
          name: String(c.name || c.slug).slice(0, 100),
          url: websiteAddress(c.slug, await activeOwnDomains(env.DB, companyId), (await companyBrand(env.DB, companyId)).appsDomain),
          ...(c.description ? { product_description: String(c.description).slice(0, 500) } : {})
        },
        metadata: { openpolsia_company: companyId, openpolsia_mode: "live", ...(forTag ? { openpolsia_for: forTag } : {}) }
      },
      // A client's account, and one replacing an account (rejected at
      // Stripe), each get their own key: Stripe never answers with another
      `openpolsia-account-${companyId}-live-${country}${forTag ? `-for-${forTag}` : ""}${replaces ? `-after-${replaces}` : ""}`,
      forTag
    );
    // Made for a client: recorded, so it is never reused for anyone else
    if (input.forEmail) {
      await env.DB.prepare("UPDATE stripe_account SET created_for_email = ? WHERE company_id = ? AND mode = 'live' AND account_id = ?").bind(input.forEmail, companyId, acct.id).run();
    }
    await saveAccountStatus(env.DB, acct.id, acct);
    await ensureConnectWebhook(env, "live").catch((e) => console.log("stripe connect webhook setup failed", String(e).slice(0, 200)));
    row = await getAccount(env.DB, companyId, "live");
    if (!row) return { error: "Stripe isn't available right now. Try again in a minute.", status: 503 };
  }
  return row;
}

/** A live account we no longer use (replaced by one made for someone else,
 *  or dropped at a transfer): deleted at Stripe, or else rejected, only
 *  while Stripe says nobody submitted details and it takes no payments
 *  (read fresh). Best effort, never throws: what happened, in a word. */
export async function retireAccount(env: Env, accountId: string): Promise<"deleted" | "rejected" | "kept" | "failed"> {
  try {
    const a = await platformCall(env, "live", "GET", `/v1/accounts/${accountId}`);
    if (a?.details_submitted || a?.charges_enabled) return "kept";
    try {
      await platformCall(env, "live", "DELETE", `/v1/accounts/${accountId}`);
      return "deleted";
    } catch {
      await platformCall(env, "live", "POST", `/v1/accounts/${accountId}/reject`, { reason: "other" });
      return "rejected";
    }
  } catch (e) {
    console.error("stripe account not retired", accountId, String((e as Error)?.message || e).slice(0, 160));
    return "failed";
  }
}

/** Stripe's onboarding link of an account: only what is due now (the
 *  shortest onboarding; more comes later, when needed). Single use and
 *  short-lived: Stripe sends the person to refreshUrl for a new one. */
export async function onboardingLink(env: Env, accountId: string, o: { returnUrl: string; refreshUrl: string }): Promise<string> {
  const link = await platformCall(env, "live", "POST", "/v1/account_links", {
    account: accountId,
    type: "account_onboarding",
    return_url: o.returnUrl,
    refresh_url: o.refreshUrl,
    collection_options: { fields: "currently_due" }
  });
  return String(link.url);
}

// ---------- Keys ----------

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** n characters from [A-Za-z0-9], uniformly (rejection sampling). */
export function randomAlnum(n: number): string {
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b >= 248) continue; // 248 = 4 * 62
      out += ALNUM[b % 62];
      if (out.length === n) break;
    }
  }
  return out;
}

/** opsk_<mode>_ and 43 characters: 256 random bits. */
export const newApiKey = (mode: StripeMode) => `opsk_${mode}_${randomAlnum(43)}`;
/** An app's webhook signing secret, shaped like Stripe's. */
export const newWebhookSecret = () => `whsec_${randomAlnum(40)}`;

export async function registerKey(db: D1Database, k: { id: string; key: string; companyId: string; mode: StripeMode; holder: string }): Promise<void> {
  await db
    .prepare("INSERT INTO stripe_key (id, key_hash, company_id, mode, holder, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(k.id, await sha256Hex(k.key), k.companyId, k.mode, k.holder, new Date().toISOString())
    .run();
}

/** Revoke keys: by id, or every key of a holder, or all of a company. */
export async function revokeKeys(db: D1Database, companyId: string, by: { id?: string; holder?: string } = {}): Promise<void> {
  const now = new Date().toISOString();
  if (by.id) await db.prepare("UPDATE stripe_key SET revoked_at = ? WHERE id = ? AND company_id = ? AND revoked_at IS NULL").bind(now, by.id, companyId).run();
  else if (by.holder) await db.prepare("UPDATE stripe_key SET revoked_at = ? WHERE company_id = ? AND holder = ? AND revoked_at IS NULL").bind(now, companyId, by.holder).run();
  else await db.prepare("UPDATE stripe_key SET revoked_at = ? WHERE company_id = ? AND revoked_at IS NULL").bind(now, companyId).run();
}

export interface ResolvedKey {
  keyId: string;
  companyId: string;
  mode: StripeMode;
  holder: string;
  /** The company's connected account in that mode (null: none) */
  accountId: string | null;
}

/** An API key to its company, mode and account; null when it isn't a key
 *  of ours, or revoked. Looked up by its hash (an exact match in the index:
 *  nothing about a key's value can be learned from timing). */
export async function resolveKey(db: D1Database, key: string): Promise<ResolvedKey | null> {
  const m = key.match(KEY_PATTERN);
  if (!m) return null;
  const row = await db
    .prepare(
      `SELECT k.id, k.company_id, k.mode, k.holder, a.account_id FROM stripe_key k
       LEFT JOIN stripe_account a ON a.company_id = k.company_id AND a.mode = k.mode
       WHERE k.key_hash = ? AND k.revoked_at IS NULL`
    )
    .bind(await sha256Hex(key))
    .first<{ id: string; company_id: string; mode: StripeMode; holder: string; account_id: string | null }>();
  // The prefix must say the mode the key was made for
  if (!row || row.mode !== m[1]) return null;
  return { keyId: row.id, companyId: row.company_id, mode: row.mode, holder: row.holder, accountId: row.account_id };
}

// ---------- Webhook signatures (Stripe's scheme) ----------

async function hmacHex(secret: string, data: string): Promise<string> {
  const sig = await hmac(secret, data);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stripe-Signature: "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t.payload)>". */
export async function stripeSignatureHeader(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${payload}`)}`;
}

/** A Stripe-Signature header is valid for this payload and secret, and at
 *  most 5 minutes from now (either way). */
export async function verifyStripeSignature(payload: string, header: string | null, secret: string, now = Date.now()): Promise<boolean> {
  if (!header || !secret) return false;
  let t = NaN;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = /^\d{1,12}$/.test(v) ? Number(v) : NaN;
    else if (k === "v1" && /^[0-9a-f]{64}$/.test(v)) v1.push(v);
  }
  if (!Number.isFinite(t) || !v1.length) return false;
  if (Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_S) return false;
  const expected = await hmacHex(secret, `${t}.${payload}`);
  let ok = false;
  for (const s of v1) if (timingSafeEqual(s, expected)) ok = true;
  return ok;
}

// ---------- The platform's Connect webhook endpoints ----------

/** This deployment's own public origin (BETTER_AUTH_URL), https only: a
 *  local or staging deployment makes its own endpoint at its own address
 *  and never touches another's. Without one (wrangler dev on http), no
 *  endpoint is made: use `stripe listen` there. */
export function webhookOrigin(env: Pick<Env, "BETTER_AUTH_URL">): string | null {
  try {
    const u = new URL(env.BETTER_AUTH_URL);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}
export const connectWebhookUrl = (origin: string, mode: StripeMode) => `${origin}${CONNECT_WEBHOOK_PATH}/${mode}`;
const webhookSecretName = (mode: StripeMode) => `stripe:connect-webhook:${mode}`;
const PENDING = "pending";
/** The metadata marker of endpoints OpenPolsia made: only those (at this
 *  deployment's URL) are ever deleted. */
const ENDPOINT_MARKER = "connect-webhook";

/** The cron checks each endpoint at Stripe at most this often. */
export const WEBHOOK_CHECK_EVERY_MS = 60 * 60_000;
/** An event for a mode without an endpoint row (the row was lost) tries to
 *  make one at most this often per isolate; the D1 lock does the rest. */
const ENSURE_FROM_EVENT_EVERY_MS = 10 * 60_000;
const ensureFromEventAt = new Map<StripeMode, number>();
/** Failed signatures, counted in memory and logged (at most once a minute):
 *  anyone can send them, so they never change anything. */
const badSignatures = { count: 0, loggedAt: 0 };

interface WebhookRow {
  mode: StripeMode;
  endpoint_id: string;
  secret_enc: string;
  url: string | null;
  checked_at: string | null;
  created_at: string;
}

/** The Connect webhook endpoint for a mode exists (made on first need,
 *  with OpenPolsia's key). One maker at a time: a 'pending' row is the
 *  lock (taken over after 5 minutes, if its maker died). */
export async function ensureConnectWebhook(env: Env, mode: StripeMode): Promise<void> {
  const origin = webhookOrigin(env);
  if (!origin) return;
  const row = await env.DB.prepare("SELECT endpoint_id, created_at FROM stripe_connect_webhook WHERE mode = ?").bind(mode).first<{ endpoint_id: string; created_at: string }>();
  const now = new Date().toISOString();
  if (row && row.endpoint_id !== PENDING) return;
  if (row) {
    const taken = await env.DB.prepare("UPDATE stripe_connect_webhook SET created_at = ? WHERE mode = ? AND endpoint_id = ? AND created_at < ?")
      .bind(now, mode, PENDING, new Date(Date.now() - 5 * 60_000).toISOString())
      .run();
    if (!taken.meta?.changes) return;
  } else {
    const got = await env.DB.prepare("INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, created_at) VALUES (?, ?, '', ?) ON CONFLICT(mode) DO NOTHING")
      .bind(mode, PENDING, now)
      .run();
    if (!got.meta?.changes) return;
  }
  await makeEndpoint(env, mode, origin);
}

/** Make a new endpoint and keep its secret first, then delete what it
 *  replaces: the endpoint the row had (`replace`, when healing) and other
 *  endpoints OpenPolsia made at this URL (their secret is lost). Events
 *  always have an endpoint to go to. The row is switched only if it still
 *  has `replace` (or the 'pending' lock); otherwise the new endpoint is
 *  deleted again. */
async function makeEndpoint(env: Env, mode: StripeMode, origin: string, replace?: string): Promise<void> {
  const url = connectWebhookUrl(origin, mode);
  let ep: any;
  try {
    ep = await platformCall(env, mode, "POST", "/v1/webhook_endpoints", {
      url,
      connect: true,
      enabled_events: ["*"],
      api_version: STRIPE_API_VERSION,
      description: "OpenPolsia: events of companies' connected accounts",
      metadata: { openpolsia: ENDPOINT_MARKER }
    });
    if (!ep?.id || !ep?.secret) throw new Error("Stripe didn't return the endpoint's secret.");
  } catch (e) {
    if (!replace) await env.DB.prepare("DELETE FROM stripe_connect_webhook WHERE mode = ? AND endpoint_id = ?").bind(mode, PENDING).run();
    // Stripe's own words (e.g. "You have reached the maximum of 16 live
    // webhook endpoints"): logged as an error and kept for /admin/metrics,
    // since without an endpoint no payment event reaches OpenPolsia
    await recordWebhookProblem(env, mode, e);
    throw e;
  }
  await clearWebhookProblem(env, mode);
  const now = new Date().toISOString();
  const switched = await env.DB.prepare("UPDATE stripe_connect_webhook SET endpoint_id = ?, secret_enc = ?, url = ?, checked_at = ?, created_at = ? WHERE mode = ? AND endpoint_id = ?")
    .bind(ep.id, await seal(env.BETTER_AUTH_SECRET, PLATFORM, webhookSecretName(mode), ep.secret), url, now, now, mode, replace || PENDING)
    .run();
  if (!switched.meta?.changes) {
    await platformCall(env, mode, "DELETE", `/v1/webhook_endpoints/${ep.id}`).catch(() => {});
    return;
  }
  const list = await platformCall(env, mode, "GET", "/v1/webhook_endpoints", { limit: 100 });
  for (const old of list?.data || []) {
    if (old?.id === ep.id) continue;
    if (old?.id === replace || (old?.url === url && old?.metadata?.openpolsia === ENDPOINT_MARKER)) {
      await platformCall(env, mode, "DELETE", `/v1/webhook_endpoints/${old.id}`).catch((e) => console.log("stripe connect webhook: old endpoint not deleted", String(e).slice(0, 120)));
    }
  }
}

/** Why the last attempt to make a mode's endpoint failed, in Stripe's words. */
function webhookErrorText(e: unknown): string {
  if (e instanceof StripeApiError) {
    const err = e.body?.error || {};
    return [`Stripe answered ${e.status}`, err.type, err.code, err.message].filter(Boolean).join(": ").slice(0, 500);
  }
  return String((e as Error)?.message || e).slice(0, 500);
}

async function recordWebhookProblem(env: Env, mode: StripeMode, e: unknown): Promise<void> {
  const message = webhookErrorText(e);
  console.error(`stripe connect webhook (${mode}): making the endpoint failed: ${message}`);
  await env.DB.prepare(
    "INSERT INTO stripe_webhook_problem (mode, message, at) VALUES (?, ?, ?) ON CONFLICT(mode) DO UPDATE SET message = excluded.message, at = excluded.at"
  )
    .bind(mode, message, new Date().toISOString())
    .run()
    .catch((err: unknown) => console.error("stripe connect webhook: problem not stored", String(err).slice(0, 200)));
}

async function clearWebhookProblem(env: Env, mode: StripeMode): Promise<void> {
  await env.DB.prepare("DELETE FROM stripe_webhook_problem WHERE mode = ?").bind(mode).run().catch(() => {});
}

export interface WebhookHealth {
  mode: StripeMode;
  /** Connected accounts of this mode */
  accounts: number;
  /** ok, missing (accounts but no endpoint row), making (the 'pending' lock) */
  /** ok; missing: accounts but no endpoint row; failing: a row, but the
   *  last attempt to make it again (gone, disabled, at another address)
   *  failed, so it may get no events; making: the 'pending' lock */
  state: "ok" | "missing" | "failing" | "making" | "unused";
  endpointId: string | null;
  checkedAt: string | null;
  /** The last failure to make it, in Stripe's words */
  lastError: { message: string; at: string } | null;
}

/** Each mode's Connect webhook endpoint for the admin: a mode with
 *  connected accounts but no endpoint gets no payment events at all
 *  (revenue, refunds, apps' webhooks), so /admin/metrics warns about it. */
export async function connectWebhookHealth(env: Env): Promise<WebhookHealth[]> {
  const out: WebhookHealth[] = [];
  for (const mode of STRIPE_MODES) {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM stripe_account WHERE mode = ?").bind(mode).first<{ n: number }>();
    const row = await env.DB.prepare("SELECT endpoint_id, checked_at FROM stripe_connect_webhook WHERE mode = ?").bind(mode).first<{ endpoint_id: string; checked_at: string | null }>();
    const problem = await env.DB.prepare("SELECT message, at FROM stripe_webhook_problem WHERE mode = ?")
      .bind(mode)
      .first<{ message: string; at: string }>()
      .catch(() => null);
    const accounts = Number(n?.n) || 0;
    const state: WebhookHealth["state"] = row ? (row.endpoint_id === PENDING ? "making" : problem ? "failing" : "ok") : accounts ? "missing" : "unused";
    out.push({ mode, accounts, state, endpointId: row && row.endpoint_id !== PENDING ? row.endpoint_id : null, checkedAt: row?.checked_at || null, lastError: problem || null });
  }
  return out;
}

/** The 15-minute cron: each mode's endpoint is checked at Stripe at most
 *  once an hour, and made again (new first, then the old one deleted) when
 *  it is gone, disabled, at another address, or its secret can't be read
 *  here. Only what Stripe and our own storage say counts: nothing an
 *  outsider can send changes an endpoint. */
export async function checkConnectWebhooks(env: Env, now = Date.now()): Promise<void> {
  const origin = webhookOrigin(env);
  if (!origin) return;
  for (const mode of STRIPE_MODES) {
    const row = await env.DB.prepare("SELECT * FROM stripe_connect_webhook WHERE mode = ?").bind(mode).first<WebhookRow>();
    // None yet while accounts of this mode exist: made now
    if (!row) {
      const any = await env.DB.prepare("SELECT 1 AS x FROM stripe_account WHERE mode = ? LIMIT 1").bind(mode).first();
      if (any) await ensureConnectWebhook(env, mode);
      continue;
    }
    if (row.endpoint_id === PENDING) continue;
    const claimed = await env.DB.prepare("UPDATE stripe_connect_webhook SET checked_at = ? WHERE mode = ? AND endpoint_id = ? AND (checked_at IS NULL OR checked_at < ?)")
      .bind(new Date(now).toISOString(), mode, row.endpoint_id, new Date(now - WEBHOOK_CHECK_EVERY_MS).toISOString())
      .run();
    if (!claimed.meta?.changes) continue;
    let why: string | null = null;
    if (!(await open(env.BETTER_AUTH_SECRET, PLATFORM, webhookSecretName(mode), row.secret_enc))) why = "its secret can't be read here";
    else {
      try {
        const ep = await platformCall(env, mode, "GET", `/v1/webhook_endpoints/${row.endpoint_id}`);
        if (ep?.status === "disabled") why = "it is disabled";
        else if (ep?.url !== connectWebhookUrl(origin, mode)) why = "it is at another address";
      } catch (e) {
        if (e instanceof StripeApiError && e.status === 404) why = "it is gone";
        else throw e;
      }
    }
    if (!why) continue;
    console.log(`stripe connect webhook (${mode}): ${why}; making it again`);
    await makeEndpoint(env, mode, origin, row.endpoint_id);
  }
}

// ---------- Incoming events ----------

/** POST /webhooks/stripe-connect/<mode>: Stripe's Connect events. Checked,
 *  stored once per event id, then forwarded in the background. */
export async function handleConnectWebhook(request: Request, env: Env, mode: StripeMode, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  let payload: string;
  try {
    payload = new TextDecoder().decode(await readCapped(request, MAX_EVENT_BYTES));
  } catch {
    return Response.json({ error: "Too large" }, { status: 413 });
  }
  const row = await env.DB.prepare("SELECT * FROM stripe_connect_webhook WHERE mode = ?").bind(mode).first<WebhookRow>();
  const secret = row && row.endpoint_id !== PENDING && row.secret_enc ? await open(env.BETTER_AUTH_SECRET, PLATFORM, webhookSecretName(mode), row.secret_enc) : null;
  if (!row || !secret) {
    // No row: Stripe has an endpoint at our address whose row was lost.
    // Made again, but not more than once per ENSURE_FROM_EVENT_EVERY_MS
    // here, whoever sends these
    const last = ensureFromEventAt.get(mode) || 0;
    if (!row && Date.now() - last >= ENSURE_FROM_EVENT_EVERY_MS) {
      ensureFromEventAt.set(mode, Date.now());
      waitUntil(ensureConnectWebhook(env, mode).catch((e) => console.log("stripe connect webhook setup failed", String(e).slice(0, 200))));
    }
    return Response.json({ error: "Not configured" }, { status: 400 });
  }
  if (!(await verifyStripeSignature(payload, request.headers.get("stripe-signature"), secret))) {
    badSignatures.count++;
    if (Date.now() - badSignatures.loggedAt > 60_000) {
      console.log(`stripe connect webhook: ${badSignatures.count} invalid signatures (${mode} and others) so far in this isolate`);
      badSignatures.loggedAt = Date.now();
    }
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }
  let event: any;
  try {
    event = JSON.parse(payload);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof event?.id !== "string" || typeof event?.type !== "string" || !/^evt_/.test(event.id)) return Response.json({ error: "Not an event" }, { status: 400 });
  // A test event never counts as live, and the other way round
  if (!!event.livemode !== (mode === "live")) return Response.json({ error: "Wrong mode" }, { status: 400 });
  // Connect events carry the connected account; others aren't ours here
  if (typeof event.account !== "string") return Response.json({ received: true });
  let acct = await env.DB.prepare("SELECT company_id, requirements_due FROM stripe_account WHERE account_id = ? AND mode = ?")
    .bind(event.account, mode)
    .first<{ company_id: string; requirements_due: string | null }>();
  // An event on a founder's own account (stripe-owner.ts): the company its
  // object (or a parent) is tagged with, and its apps: it is that company's
  // own, also after someone joined, it moved to its own account or was
  // handed over (a subscription that keeps charging there); the founder
  // hears about money of those too. No company's: money on it, the founder
  // hears, nobody else. Deleted since: the amounts and OpenPolsia's fee on a
  // refund go on, the rest is the founder's alone
  let former: "former" | "gone" | null = null;
  let soldRef: string | null = null;
  let soldBy: string | null = null;
  const owner = !acct && mode === "live" ? await ownerAccountById(env.DB, event.account) : null;
  if (owner) {
    try {
      if (event.type === "account.updated" && event.data?.object?.id === event.account) await saveOwnerAccountStatus(env.DB, event.account, event.data.object);
      const of = await sharedEventCompany(env, event.account, event);
      if (of) acct = { company_id: of.company_id, requirements_due: null };
      soldBy = of?.sold_by ?? null;
      if (of && event.type === "charge.succeeded" && of.ref) soldRef = of.ref;
      if (of && of.whose !== "theirs") former = of.whose;
      if (!of || former) waitUntil(tellOwner(env, owner, event, of).catch((e) => console.log("stripe owner not told", String(e).slice(0, 200))));
      // The customer a checkout made there is the company's too (Stripe tags
      // it with nothing). Stripe or the network failing: Stripe sends the
      // event again; a refusal (a customer full of metadata) never blocks the sale
      if (of && former !== "gone" && event.type === "checkout.session.completed")
        await tagCheckoutCustomer(env, event.account, of.sold_by, event.data?.object?.customer).catch((e) => {
          if (isTransientStripeError(e)) throw e;
          console.log("stripe checkout customer not tagged", event.id, String((e as Error)?.message || e).slice(0, 200));
        });
    } catch (e) {
      console.error("stripe event on a founder's account not placed", event.id, String((e as Error)?.message || e).slice(0, 200));
      return Response.json({ error: "Try again" }, { status: 500 });
    }
  }
  // Cards on: iDEAL, Bancontact and the like too (stripe-local-methods.ts)
  if ((acct || owner) && event.type === "account.updated" && event.data?.object?.id === event.account && event.data.object.charges_enabled)
    waitUntil(requestLocalMethods(env, mode, event.account, event.data.object));
  // An Open Access top-up for a company that is gone (deleted since), or
  // whose payments moved to another one while its page was open (callers'
  // credit doesn't move: only the company it names credits it): kept and
  // told to the admins, unless it was credited before the move
  if ((!acct || former === "gone" || event.data?.object?.metadata?.fk_company !== acct.company_id) && openTopUp(event)) {
    try {
      await (await late()).uncreditedTopUp(env, event, !!acct && former !== "gone");
    } catch (e) {
      console.error("stripe open access top-up not kept for a person", event.id, String((e as Error)?.message || e).slice(0, 200));
      return Response.json({ error: "Try again" }, { status: 500 });
    }
  }
  // Another product's account on the same Stripe account, or a company that is gone
  if (!acct) return Response.json({ received: true });
  const company = acct;
  // Open Access (app-open-pages.ts): an app's prepaid credit, bought or
  // refunded or disputed. Credit is once per payment, a refund Stripe's
  // total, a dispute once per change: an event again changes nothing; when
  // it fails Stripe sends it again
  if (former !== "gone" && OPEN_EVENTS.has(event.type) && (event.data?.object?.metadata?.fk_open === "1" || OPEN_ASK.has(event.type))) {
    try {
      await (await late()).openStripeEvent(env, mode, company.company_id, event.account, event);
    } catch (e) {
      console.error(`stripe open access event not applied (${mode})`, company.company_id, event.id, String((e as Error)?.message || e).slice(0, 200));
      return Response.json({ error: "Try again" }, { status: 500 });
    }
  }
  if (event.type === "account.updated" && event.data?.object?.id === event.account) {
    await saveAccountStatus(env.DB, event.account, event.data.object);
    // A test account: what came up later is filled with test values too
    if (mode === "test") {
      waitUntil(
        onTestAccountUpdated(env, company.company_id, event.data.object, company.requirements_due).catch((e) => console.log("stripe test requirements failed", String(e).slice(0, 200)))
      );
    }
  }
  // Revenue (idempotent: amounts only go up to what Stripe says), also for
  // an event seen before; when it fails Stripe sends the event again
  try {
    if (former !== "gone") await addRevenue(env.DB, company.company_id, mode, event);
    // A payment of a checked month that is over changed (a refund, a late
    // capture): the month's fee is checked again (stripe-fee-rebates.ts)
    const o = event.data?.object;
    const brackets = FEE_MONTH_EVENTS.includes(event.type) || FEE_MONTH_REFUND_EVENTS.includes(event.type) ? await feeBrackets(env) : null;
    if (FEE_MONTH_EVENTS.includes(event.type) && o?.object === "charge") {
      const month = checkedMonthOver(brackets, Number(o.created));
      if (month) await markFeeMonthDue(env.DB, company.company_id, mode, month);
    }
    // A refund that changed (went through, failed, was canceled), or a lost
    // dispute (it counts like a refund): its charge's month, read from
    // Stripe (only while the monthly check is on)
    if (FEE_MONTH_REFUND_EVENTS.includes(event.type) && (o?.object === "refund" || isLostDispute(o)) && typeof o.charge === "string" && /^(ch|py)_[A-Za-z0-9_]+$/.test(o.charge) && brackets) {
      const ch = await platformCall(env, mode, "GET", `/v1/charges/${o.charge}`, undefined, { account: event.account }).catch((e) => {
        console.error(`stripe fee month: charge not read (${mode})`, company.company_id, String((e as Error)?.message || e).slice(0, 200));
        return null;
      });
      const month = ch ? checkedMonthOver(brackets, Number(ch.created)) : null;
      if (month) await markFeeMonthDue(env.DB, company.company_id, mode, month);
    }
  } catch (e) {
    console.log("stripe revenue not counted", String(e).slice(0, 200));
    return Response.json({ error: "Try again" }, { status: 500 });
  }
  // A lost dispute: its fee first, before the event is stored, so the
  // founder's email says only what really happens to the fee. When Stripe
  // or the network fails, the whole event comes again; a refusal or a bug
  // is logged (and the email promises nothing)
  let disputeFeeBack = false;
  if (event.type === "charge.dispute.closed" && isLostDispute(event.data?.object)) {
    try {
      disputeFeeBack = await onLostDispute(env, mode, company.company_id, event.account, event);
    } catch (e) {
      console.error(`stripe fee on a lost dispute not returned (${mode})`, company.company_id, String((e as Error)?.message || e).slice(0, 200));
      if (isTransientStripeError(e)) return Response.json({ error: "Try again" }, { status: 500 });
    }
  }
  const stored = former === "gone" ? null : await env.DB.prepare(
    "INSERT INTO stripe_event (id, company_id, sold_by, mode, type, payload, fanned_out, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING"
  )
    .bind(event.id, company.company_id, soldBy, mode, event.type.slice(0, 100), payload, 0, new Date().toISOString())
    .run();
  // The whole move ran since the company was looked up: what was written
  // above under the old one is the new one's (the move's history was first).
  // By the stored event's company, so it also holds when Stripe sends it again
  if (former !== "gone") {
    try {
      const now = owner && soldBy
        ? await soldNowBy(env.DB, event.account, soldBy)
        : (await env.DB.prepare("SELECT company_id FROM stripe_account WHERE account_id = ? AND mode = ?").bind(event.account, mode).first<{ company_id: string }>())?.company_id;
      const under = (await env.DB.prepare("SELECT company_id FROM stripe_event WHERE id = ?").bind(event.id).first<{ company_id: string }>())?.company_id;
      if (now && under && now !== under) await movedMeanwhile(env.DB, mode, under, now, event);
      if (now) company.company_id = now;
    } catch (e) {
      console.error("stripe event not counted for the company it moved to", event.id, String((e as Error)?.message || e).slice(0, 200));
      return Response.json({ error: "Try again" }, { status: 500 });
    }
  }
  // Seen before (Stripe sends again when an answer was lost): done already
  if (stored?.meta?.changes) {
    // A payment link made the old way that sold its last one goes off
    if (soldRef) {
      const ref = soldRef;
      waitUntil(closeSoldOut(env, ref).catch((e) => console.log("stripe sold-out link not switched off", String(e).slice(0, 200))));
    }
    waitUntil(fanOutEvent(env, event.id).catch((e) => console.log("stripe event fan-out failed", String(e).slice(0, 200))));
    // Live refunds and disputes: the founder hears about every one (one
    // left on the founder's own account by a company that moved on: the
    // owner of that account, above)
    if (mode === "live" && PAYMENT_ALERT_EVENTS.includes(event.type) && !former) {
      waitUntil(emailFounderAboutPayment(env, company.company_id, event, { disputeFeeBack }).catch((e) => console.log("stripe payment email failed", String(e).slice(0, 200))));
    }
    // A live buyer or customer: someone the company knows, so its email to
    // them (a receipt, an invoice link) isn't cold outreach (outreach.ts).
    // Live only, and only money really paid (stripeCustomer); a full refund
    // or a dispute of that payment takes it back (stripeLostRefs)
    const customer = mode === "live" ? stripeCustomer(event) : null;
    if (customer) waitUntil(Promise.resolve().then(() => outreachDoor(env, company.company_id).outreachContact(customer.email, customer.source, customer.ref)).catch((e) => console.log("stripe contact not recorded", String(e).slice(0, 120))));
    const lost = mode === "live" ? stripeLostRefs(event) : [];
    if (lost.length) waitUntil(Promise.resolve().then(() => outreachDoor(env, company.company_id).outreachForgetPayments(lost)).catch((e) => console.log("stripe contact not forgotten", String(e).slice(0, 120))));
  }
  // A refund: OpenPolsia's fee on it goes back (also for an event seen
  // before: what went back is read from Stripe first). When Stripe or the
  // network fails, Stripe sends the event again; a refusal or a bug here is
  // logged (sending it again for days wouldn't help)
  try {
    await onRefundEvent(env, mode, company.company_id, event.account, event);
  } catch (e) {
    console.error(`stripe fee on a refund not returned (${mode})`, company.company_id, String((e as Error)?.message || e).slice(0, 200));
    if (isTransientStripeError(e)) return Response.json({ error: "Try again" }, { status: 500 });
  }
  // A deleted company stays deleted: what the fee's return wrote goes
  if (former === "gone") await env.DB.prepare("DELETE FROM stripe_charge WHERE company_id = ?").bind(company.company_id).run();
  return Response.json({ received: true });
}

// ---------- Revenue (the founder's dashboard) ----------

/** OpenPolsia's share of a payment from before the flat fee when Stripe
 *  doesn't say it on the charge (the Platform pricing tool's scheme then):
 *  shown as "about". From the flat fee's start: the company's rate (fee.ts). */
export const PLATFORM_FEE_SHARE = 0.2;
/** Events about a payment that change its month's revenue: with the charge
 *  (FEE_MONTH_EVENTS), or with a refund (FEE_MONTH_REFUND_EVENTS: the
 *  charge is read for its date) */
export const FEE_MONTH_EVENTS = ["charge.succeeded", "charge.captured", "charge.refunded"];
export const FEE_MONTH_REFUND_EVENTS = ["charge.refund.updated", "refund.updated", "refund.failed", "charge.dispute.closed"];
/** A dispute the company lost: the customer's bank took the money back. It
 *  counts like a refund (fee-tiers.ts): no OpenPolsia fee on it. Won and
 *  open disputes change nothing. */
export const isLostDispute = (o: any) => o?.object === "dispute" && o.status === "lost" && typeof o.charge === "string";

/** A payment, capture, refund or lost dispute: the charge's row brought up
 *  to what Stripe says now. Each amount only goes up (MAX), so an event
 *  that comes twice or late changes nothing (except a refund that failed:
 *  refundFailed). A payment still on its way (a bank debit: pending for
 *  days) or failed isn't a sale: it counts from its charge.succeeded. */
export async function addRevenue(db: D1Database, companyId: string, mode: StripeMode, event: any): Promise<void> {
  const o = event?.data?.object;
  if (!o || typeof o !== "object") return;
  const now = new Date().toISOString();
  const currency = typeof o.currency === "string" ? o.currency.toLowerCase().slice(0, 10) : "";
  if (!currency) return;
  if (/^charge\.(succeeded|captured|refunded|updated)$/.test(event.type) && typeof o.id === "string" && o.object === "charge") {
    if (o.status === "pending" || o.status === "failed") return;
    const { captured, refunded, fee } = chargeAmounts(o);
    await db
      .prepare(
        `INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, fee, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(charge_id) DO UPDATE SET captured = MAX(captured, excluded.captured), refunded = MAX(refunded, excluded.refunded),
           fee = COALESCE(excluded.fee, fee), description = COALESCE(excluded.description, description), updated_at = excluded.updated_at
         WHERE company_id = excluded.company_id`
      )
      .bind(
        o.id,
        companyId,
        mode,
        currency,
        captured,
        refunded,
        fee,
        typeof o.description === "string" ? o.description.slice(0, 200) : null,
        typeof o.created === "number" ? new Date(o.created * 1000).toISOString() : now,
        now
      )
      .run();
    return;
  }
  // A dispute the company lost: what the customer got back
  if (event.type === "charge.dispute.closed" && isLostDispute(o) && Number.isInteger(o.amount)) {
    await db
      .prepare(
        `INSERT INTO stripe_charge (charge_id, company_id, mode, currency, disputed_lost, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(charge_id) DO UPDATE SET disputed_lost = MAX(disputed_lost, excluded.disputed_lost), updated_at = excluded.updated_at
         WHERE company_id = excluded.company_id`
      )
      .bind(o.charge, companyId, mode, currency, o.amount, now, now)
      .run();
  }
}

/** An event booked under a company whose payments had moved by then: its
 *  charge's rows and the fee months marked due, and the amounts, in the new one. */
async function movedMeanwhile(db: D1Database, mode: StripeMode, from: string, to: string, event: any): Promise<void> {
  const o = event?.data?.object;
  const charge = o?.object === "charge" ? o.id : o?.charge;
  if (typeof charge === "string")
    await db.batch(["stripe_charge", "stripe_dispute_lost", "stripe_fee_return_problem"].map((t) => db.prepare(`UPDATE ${t} SET company_id = ? WHERE company_id = ? AND mode = ? AND charge_id = ?`).bind(to, from, mode, charge)));
  await addRevenue(db, to, mode, event);
  const { results } = await db.prepare("SELECT month FROM stripe_fee_month WHERE company_id = ? AND mode = ? AND state = 'due'").bind(from, mode).all<{ month: string }>();
  for (const m of results ?? []) await markFeeMonthDue(db, to, mode, m.month);
  // (last: until then the event sent again does all of this again)
  await db.prepare("UPDATE stripe_event SET company_id = ? WHERE id = ? AND company_id = ?").bind(to, event.id, from).run();
}

/** Did a refund of this charge fail before (an event of the last 7 days)? */
export const hadFailedRefund = async (db: D1Database, companyId: string, mode: StripeMode, chargeId: string): Promise<boolean> =>
  !!(await db
    .prepare("SELECT 1 AS x FROM stripe_event WHERE company_id = ? AND mode = ? AND type = 'refund.failed' AND instr(payload, ?) > 0 LIMIT 1")
    .bind(companyId, mode, JSON.stringify(chargeId))
    .first());

/** A refund the customer's bank sent back (it can take days with iDEAL and
 *  the like) or that was canceled: the money is the company's again, so the
 *  charge's refunded amount goes down to what Stripe says now. */
async function refundFailed(env: Env, mode: StripeMode, companyId: string, account: string, chargeId: string): Promise<void> {
  const ch = await platformCall(env, mode, "GET", `/v1/charges/${chargeId}`, undefined, { account });
  if (ch?.id !== chargeId || !Number.isInteger(ch.amount_refunded)) return;
  await env.DB.prepare("UPDATE stripe_charge SET refunded = ?, updated_at = ? WHERE charge_id = ? AND company_id = ? AND refunded > ?")
    .bind(ch.amount_refunded, new Date().toISOString(), chargeId, companyId, ch.amount_refunded)
    .run();
}

/** What a charge counts for: captured, refunded, OpenPolsia's fee. */
function chargeAmounts(o: any): { captured: number; refunded: number; fee: number | null } {
  return {
    captured: Number.isInteger(o.amount_captured) ? o.amount_captured : o.captured && o.paid ? Number(o.amount) || 0 : 0,
    refunded: Number.isInteger(o.amount_refunded) ? o.amount_refunded : 0,
    fee: Number.isInteger(o.application_fee_amount) ? o.application_fee_amount : null
  };
}

// ---------- OpenPolsia's fee on refunds ----------
// When a company refunds a payment, OpenPolsia's fee on the refunded part
// goes back to it (terms 2b). Two ways, never both for one refund:
// Payments from a bracket month that is over (fee-tiers.ts: settledMonth;
// none after the flat fee's notice period) are left out of both: a refund there changes the month's
// fee, which the monthly check (stripe-fee-rebates.ts) works out again; the
// month is marked due here.
// - Refunds through the API (stripe-proxy.ts) on a charge with a fee ask
//   Stripe for it themselves (refund_application_fee=true) and carry the
//   marker metadata[openpolsia_fee]=stripe (FEE_BY_STRIPE), which callers
//   can't set, change or remove. Their slice is Stripe's to return, also
//   when Stripe does that later than the refund: never posted here.
// - Every other refund (the founder's Stripe Express dashboard) gets it
//   here, on a refund event or when charges are read from Stripe: its slice
//   of the fee is refunded as OpenPolsia (POST
//   /v1/application_fees/<fee>/refunds), with the refund's id in the fee
//   refund's metadata. What went back for a refund is read from those fee
//   refunds every time (Stripe's Idempotency-Keys only last 24 hours: they
//   only keep two handlers at the same moment from both posting), and in
//   total never more than the fee's share of what was refunded, less what
//   was refunded of it already. The refunds are read before the fee, so a
//   refund made in between only makes this return less now (the next event
//   returns the rest), never twice. One Stripe holds for lack of balance
//   gets it while it waits (heldForBalance); if it then fails, Stripe can't
//   take a returned fee back: it is kept for /admin/metrics
//   (flagFailedRefund), and a later refund of the payment gets that less.
// - A lost dispute (charge.dispute.closed with status lost) counts like a
//   refund of its amount, in the order of when it was opened: Stripe keeps
//   the fee on a dispute, so its slice goes back here the same way
//   (metadata openpolsia_dispute=<dispute id>), or for a month that is over
//   with the monthly check. A partial dispute gets the fee on its amount.
//   Won and open disputes change nothing. Only disputes LOST from the start
//   of this rule count (disputeFeeReturnsFrom: before it, the terms said a
//   lost dispute stays revenue), however long ago they were opened. When it
//   was lost is the signed charge.dispute.closed event's time, kept in
//   stripe_dispute_lost (Stripe's dispute has no closing time); that it is
//   lost is read from Stripe every time. A dispute without that row (lost
//   before the start, or its event never came) keeps the fee. A dispute
//   that Stripe later turns from lost to won keeps what went back: nothing
//   is taken back, but later returns on the charge never go past the fee's
//   share of what is refunded or lost, so it counts against those.

/** The marker on refunds made through the API with refund_application_fee
 *  (metadata[openpolsia_fee]): Stripe returns their fee. */
export const FEE_BY_STRIPE = "stripe";
/** A refund Stripe holds because the account's balance is too low (a first
 *  sale refunded in full: our fee is what is missing). It counts like one
 *  that went through, so the fee goes back now and helps pay it; else each
 *  would wait for the other. Not one made through the API with
 *  refund_application_fee: Stripe returns that fee. Any other pending refund
 *  (an iDEAL or SEPA one on its way) waits until it succeeded, as before. */
export const heldForBalance = (r: any): boolean => r?.status === "pending" && r.pending_reason === "insufficient_funds" && r.metadata?.openpolsia_fee !== FEE_BY_STRIPE;
/** Connect events that may mean a refund whose fee isn't returned yet (or,
 *  failed or canceled, one whose fee went back for nothing). */
export const FEE_RETURN_EVENTS = ["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"];

let disputeStartCache: number | null = null;
/** From when (unix seconds) lost disputes get the fee back: the
 *  DISPUTE_FEE_RETURNS_FROM var (an ISO time), else the time migration 0062
 *  ran (the first deploy with this rule). Disputes lost before keep the fee
 *  (the terms said they stayed revenue then). When neither can be read:
 *  never (Infinity). */
export async function disputeFeeReturnsFrom(env: Pick<Env, "DB" | "DISPUTE_FEE_RETURNS_FROM">): Promise<number> {
  const v = Date.parse(env.DISPUTE_FEE_RETURNS_FROM || "");
  if (Number.isFinite(v)) return v / 1000;
  if (disputeStartCache !== null) return disputeStartCache;
  try {
    const row = await env.DB.prepare("SELECT at FROM stripe_dispute_fee_start WHERE id = 1").first<{ at: string }>();
    const at = Date.parse(row?.at || "");
    if (!Number.isFinite(at)) throw new Error("no start time");
    return (disputeStartCache = at / 1000);
  } catch (e) {
    console.error("stripe dispute fee returns: no start time (migration 0062?); none go back", String(e).slice(0, 200));
    return Infinity;
  }
}
/** For the tests: read the start again. */
export const forgetDisputeFeeStart = () => (disputeStartCache = null);

/** A lost dispute's event: when it was lost (the signed event's time), kept
 *  once (the first event wins). Never throws: without the row the dispute
 *  keeps the fee. */
async function recordLostDispute(db: D1Database, companyId: string, mode: StripeMode, d: any, eventCreated: number): Promise<void> {
  const lostAt = Number.isFinite(eventCreated) && eventCreated > 0 ? new Date(eventCreated * 1000).toISOString() : new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO stripe_dispute_lost (dispute_id, company_id, mode, charge_id, amount, currency, lost_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dispute_id) DO NOTHING`
    )
    .bind(String(d.id), companyId, mode, String(d.charge), Number.isInteger(d.amount) ? d.amount : 0, typeof d.currency === "string" ? d.currency.toLowerCase().slice(0, 10) : null, lostAt)
    .run()
    .catch((e: unknown) => console.error("stripe lost dispute not recorded", String(e).slice(0, 200)));
}

/** Of these lost disputes (Stripe says lost), those that count like
 *  refunds: lost (by their event) from disputeFeeReturnsFrom on. */
export async function countedLostDisputes(env: Pick<Env, "DB" | "DISPUTE_FEE_RETURNS_FROM">, companyId: string, mode: StripeMode, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const start = await disputeFeeReturnsFrom(env);
  if (!Number.isFinite(start)) return out;
  const { results } = await env.DB.prepare(
    `SELECT dispute_id, lost_at FROM stripe_dispute_lost WHERE company_id = ? AND mode = ? AND dispute_id IN (${ids.map(() => "?").join(", ")})`
  )
    .bind(companyId, mode, ...ids)
    .all<{ dispute_id: string; lost_at: string }>();
  for (const r of results || []) if (Date.parse(r.lost_at) / 1000 >= start) out.add(r.dispute_id);
  return out;
}

let feeStartCache: number | null = null;
/** For the tests: read the start again. */
export const forgetFeeReturnsFrom = () => (feeStartCache = null);
/** From when (unix seconds) refunds get the fee back by themselves: the
 *  FEE_RETURNS_FROM var (an ISO time, set to the deploy time), else the
 *  time migration 0035 ran (the first deploy with it), else the first time
 *  this is asked. Older refunds only through the admin route
 *  (returnPastFees), when the owner decides. When none of these can be
 *  read: never (Infinity), so a past refund is never touched by itself. */
export async function feeReturnsFrom(env: Pick<Env, "DB" | "FEE_RETURNS_FROM">): Promise<number> {
  const v = Date.parse(env.FEE_RETURNS_FROM || "");
  if (Number.isFinite(v)) return v / 1000;
  if (feeStartCache !== null) return feeStartCache;
  try {
    await env.DB.prepare("INSERT INTO stripe_fee_return_start (id, at) VALUES (1, ?) ON CONFLICT DO NOTHING").bind(new Date().toISOString()).run();
    const row = await env.DB.prepare("SELECT at FROM stripe_fee_return_start WHERE id = 1").first<{ at: string }>();
    const at = Date.parse(row?.at || "");
    if (!Number.isFinite(at)) throw new Error("no start time");
    return (feeStartCache = at / 1000);
  } catch (e) {
    console.error("stripe fee returns: no start time (migration 0035?); none go back by themselves", String(e).slice(0, 200));
    return Infinity;
  }
}

/** The part of a fee that goes with `refunded` of `captured`: in proportion,
 *  and the whole fee for a full refund. Never more than the fee. */
export function feeShare(fee: number, captured: number, refunded: number): number {
  if (fee <= 0 || captured <= 0 || refunded <= 0) return 0;
  if (refunded >= captured) return fee;
  return Math.min(fee, Math.round((fee * refunded) / captured));
}

export interface FeeReturn {
  /** The refund's id, or the lost dispute's (with `dispute`) */
  refund: string;
  dispute?: boolean;
  amount: number;
  /** When the refund was made (ISO) */
  at: string;
}

export interface PlanRefund {
  id: string;
  amount: number;
  created: number;
  /** Made through the API with refund_application_fee: Stripe returns its slice */
  byStripe?: boolean;
  /** A lost dispute (its amount counts like a refund) */
  dispute?: boolean;
}

/** What of the fee each refund (or lost dispute) still gets back. In the order they were
 *  made, each refund owns a slice of the fee (feeShare of the total up to
 *  and including it, minus the share of the total before it), so rounding
 *  never adds up to more than the fee. A refund owes its slice less what
 *  went back for it already (`returned`, from our fee refunds' metadata);
 *  refunds Stripe returns the fee for (byStripe) owe nothing here. All
 *  together never more than the fee's share of what was refunded less
 *  `feeRefunded` (everything refunded of the fee, by anyone), oldest first.
 *  Refunds made before `since` (unix seconds) are in `skipped`. */
export function planFeeReturns(input: {
  fee: number;
  feeRefunded: number;
  captured: number;
  refunds: PlanRefund[];
  returned?: Record<string, number>;
  since: number | null;
  /** false: lost disputes own their slice but get nothing here (the admin route by default) */
  payDisputes?: boolean;
}): { returns: FeeReturn[]; skipped: FeeReturn[] } {
  const { fee, captured, since } = input;
  const returned = input.returned || {};
  const sorted = [...input.refunds].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const returns: FeeReturn[] = [];
  const skipped: FeeReturn[] = [];
  const refundedTotal = sorted.reduce((n, r) => n + r.amount, 0);
  let room = Math.max(0, Math.min(fee, feeShare(fee, captured, refundedTotal)) - Math.max(0, input.feeRefunded));
  let total = 0;
  for (const r of sorted) {
    const before = feeShare(fee, captured, total);
    total += r.amount;
    if (r.byStripe || (r.dispute && input.payDisputes === false)) continue;
    const owed = Math.max(0, feeShare(fee, captured, total) - before - (returned[r.id] || 0));
    if (owed <= 0) continue;
    const at = new Date(r.created * 1000).toISOString();
    const kind = r.dispute ? { dispute: true } : {};
    // (A lost dispute's own start is checked before: countedLostDisputes)
    if (since !== null && !r.dispute && r.created < since) {
      skipped.push({ refund: r.id, amount: owed, at, ...kind });
      continue;
    }
    const amount = Math.min(owed, room);
    if (amount <= 0) continue;
    returns.push({ refund: r.id, amount, at, ...kind });
    room -= amount;
  }
  return { returns, skipped };
}

export interface FeeReturnResult {
  charge: string;
  /** The application fee's currency */
  currency: string;
  captured: number;
  refunded: number;
  fee: number;
  /** Refunded of the fee, as Stripe says now (after what was returned here) */
  feeRefunded: number;
  /** Returned now (or, in a dry run, what would be) */
  returns: FeeReturn[];
  /** Refunds before the start whose fee isn't returned (the webhook leaves them) */
  skipped: FeeReturn[];
  /** The payment's month is over and goes by the brackets: nothing returned
   *  here, the month is checked again (stripe-fee-rebates.ts) */
  feeMonth?: string;
  /** Lost disputes that count like refunds (their fee goes back, here or with the month) */
  disputes?: string[];
}

/** A fee return that failed part way: what went back before it. */
export class FeeReturnError extends Error {
  constructor(public cause: unknown, public done: FeeReturn[]) {
    super(String((cause as Error)?.message || cause).slice(0, 300));
  }
}

/** Worth Stripe sending the event again: Stripe or the network failed (not
 *  a refusal, not a bug here, which would fail the same way for 3 days). */
export function isTransientStripeError(e: unknown): boolean {
  const c = e instanceof FeeReturnError ? e.cause : e;
  return c instanceof StripeNetworkError || (c instanceof StripeApiError && (c.status >= 500 || c.status === 429 || c.status === 409));
}

export const feeIdOf = (ch: any): string | null => {
  const f = ch?.application_fee;
  const id = typeof f === "string" ? f : typeof f?.id === "string" ? f.id : null;
  return id && /^fee_[A-Za-z0-9_]+$/.test(id) ? id : null;
};
/** The charge says it has an application fee (by id or amount). */
export const chargeHasFee = (ch: any) => !!feeIdOf(ch) || (Number.isInteger(ch?.application_fee_amount) && ch.application_fee_amount > 0);

interface FeeState {
  ch: any;
  feeId: string;
  fee: any;
  refunds: PlanRefund[];
  /** Refund or dispute id: what went back for it here (our fee refunds' metadata) */
  returned: Record<string, number>;
  /** The lost disputes in `refunds` */
  disputes: string[];
}

/** The charge's refunds and lost disputes (first), then its fee and what we
 *  returned of it. Null when there is nothing to look at (no fee, nothing
 *  refunded or lost, or a fee that isn't this account's for this charge). */
async function readFeeState(env: Env, mode: StripeMode, companyId: string, account: string, charge: any): Promise<FeeState | null> {
  if (typeof charge === "string") {
    if (!/^(ch|py)_[A-Za-z0-9_]+$/.test(charge)) return null;
    charge = await platformCall(env, mode, "GET", `/v1/charges/${charge}`, undefined, { account });
  }
  const ch = charge;
  if (!ch || ch.object !== "charge" || typeof ch.id !== "string") return null;
  const refunded = Number(ch.amount_refunded) > 0;
  if (!(refunded || ch.disputed === true) || !chargeHasFee(ch)) return null;
  // Refunds before the fee: one made in between is then in the fee's
  // amount_refunded but not in this list (less goes back now, never twice)
  const refundList = refunded ? await platformCall(env, mode, "GET", "/v1/refunds", { charge: ch.id, limit: 100 }, { account }) : null;
  const refunds: PlanRefund[] = (Array.isArray(refundList?.data) ? refundList.data : [])
    .filter((r: any) => r && typeof r.id === "string" && (r.status === "succeeded" || heldForBalance(r)) && Number.isInteger(r.amount) && r.amount > 0)
    .map((r: any) => ({ id: r.id as string, amount: r.amount as number, created: Number(r.created) || 0, byStripe: r.metadata?.openpolsia_fee === FEE_BY_STRIPE }));
  // Lost disputes count like refunds (on this account, for this charge,
  // lost from the start); open and won ones change nothing
  const disputes: string[] = [];
  if (ch.disputed === true) {
    const disputeList = await platformCall(env, mode, "GET", "/v1/disputes", { charge: ch.id, limit: 100 }, { account });
    const lost = (Array.isArray(disputeList?.data) ? disputeList.data : []).filter((d: any) => {
      const dCharge = typeof d?.charge === "string" ? d.charge : d?.charge?.id;
      return d && typeof d.id === "string" && d.status === "lost" && dCharge === ch.id && Number.isInteger(d.amount) && d.amount > 0;
    });
    const counted = await countedLostDisputes(env, companyId, mode, lost.map((d: any) => d.id as string));
    for (const d of lost) {
      if (!counted.has(d.id)) continue;
      refunds.push({ id: d.id, amount: d.amount, created: Number(d.created) || 0, dispute: true });
      disputes.push(d.id);
    }
    if (!refunded && !disputes.length) return null;
  }
  let feeId = feeIdOf(ch);
  if (!feeId) {
    const list = await platformCall(env, mode, "GET", "/v1/application_fees", { charge: ch.id, limit: 1 });
    feeId = feeIdOf({ application_fee: list?.data?.[0]?.id });
    if (!feeId) return null;
  }
  const fee = await platformCall(env, mode, "GET", `/v1/application_fees/${feeId}`);
  // Only a fee on this company's account, for this charge
  const feeAccount = typeof fee?.account === "string" ? fee.account : fee?.account?.id;
  const feeCharge = typeof fee?.charge === "string" ? fee.charge : fee?.charge?.id;
  if ((feeAccount && feeAccount !== account) || (feeCharge && feeCharge !== ch.id) || !Number.isInteger(fee?.amount)) return null;
  return { ch, feeId, fee, refunds, returned: (await returnedHere(env, mode, feeId)).per, disputes };
}

/** What went back here per refund or lost dispute: the fee's refunds with our
 *  metadata. `rebate`: the monthly check gave some of it back too (not per refund). */
async function returnedHere(env: Env, mode: StripeMode, feeId: string): Promise<{ per: Record<string, number>; rebate: boolean }> {
  const out: Record<string, number> = {};
  let rebate = false;
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const list = await platformCall(env, mode, "GET", `/v1/application_fees/${feeId}/refunds`, { limit: 100, ...(after ? { starting_after: after } : {}) });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    for (const fr of data) {
      const r = fr?.metadata?.openpolsia_refund || fr?.metadata?.openpolsia_dispute;
      if (typeof r === "string" && Number.isInteger(fr.amount)) out[r] = (out[r] || 0) + fr.amount;
      if (fr?.metadata?.openpolsia_rebate) rebate = true;
    }
    if (!list?.has_more || !data.length) break;
    after = data[data.length - 1].id;
  }
  return { per: out, rebate };
}

/** Return OpenPolsia's fee on a charge's refunds (see the top of this
 *  part). `charge`: the charge object (from an event or a list) or its id.
 *  `since`: only refunds made from then on (null: all, the admin route).
 *  `apply: false` only says what it would do (and stores nothing). Null
 *  when there is nothing to look at. Throws StripeApiError or
 *  StripeNetworkError when Stripe can't be read, and FeeReturnError (with
 *  what went back before) when a return fails. */
export async function returnRefundedFees(
  env: Env,
  mode: StripeMode,
  companyId: string,
  account: string,
  charge: any,
  opts: { since: number | null; apply: boolean; disputes?: boolean }
): Promise<FeeReturnResult | null> {
  const st = await readFeeState(env, mode, companyId, account, charge);
  if (!st) return null;
  const { ch, feeId, refunds, returned } = st;
  const disputes = opts.disputes === false ? [] : st.disputes;
  let fee = st.fee;
  const captured = Number.isInteger(ch.amount_captured) && ch.amount_captured > 0 ? ch.amount_captured : Number(ch.amount) || 0;
  // A payment of a bracket month that is over: the monthly check returns
  // what the refund changes of the month's fee, never a share of it here
  const feeMonth = settledMonth(await feeBrackets(env), Number(ch.created));
  if (feeMonth) {
    if (opts.apply) await markFeeMonthDue(env.DB, companyId, mode, feeMonth);
    return {
      charge: ch.id,
      currency: String(fee.currency || ch.currency || "").toLowerCase(),
      captured,
      refunded: Number(ch.amount_refunded) || 0,
      fee: fee.amount,
      feeRefunded: Number(fee.amount_refunded) || 0,
      returns: [],
      skipped: [],
      feeMonth,
      disputes
    };
  }
  const plan = planFeeReturns({ fee: fee.amount, feeRefunded: Number(fee.amount_refunded) || 0, captured, refunds, returned, since: opts.since, payDisputes: opts.disputes !== false });
  const done: FeeReturn[] = [];
  if (opts.apply) {
    for (const r of plan.returns) {
      try {
        await platformCall(
          env,
          mode,
          "POST",
          `/v1/application_fees/${feeId}/refunds`,
          { amount: r.amount, metadata: { [r.dispute ? "openpolsia_dispute" : "openpolsia_refund"]: r.refund, openpolsia_charge: ch.id } },
          // Two handlers at the same moment post once; a later top-up (after
          // a return capped by the fee's room) has its own key
          { idempotencyKey: `openpolsia-fee-return-${r.refund}-${returned[r.refund] || 0}` }
        );
        done.push(r);
      } catch (e) {
        // The same key with another amount: another handler returned it just now
        if (e instanceof StripeApiError && e.body?.error?.type === "idempotency_error") continue;
        throw new FeeReturnError(e, done);
      }
    }
    if (plan.returns.length) fee = await platformCall(env, mode, "GET", `/v1/application_fees/${feeId}`).catch(() => fee);
    // The dashboard's row: the charge as Stripe has it, and the fee net of what was refunded of it
    await addRevenue(env.DB, companyId, mode, { type: "charge.updated", data: { object: ch } });
    // (a fee in another currency can't be kept with the charge's amounts)
    const same = !fee.currency || String(fee.currency).toLowerCase() === String(ch.currency).toLowerCase();
    await env.DB.prepare("UPDATE stripe_charge SET fee = COALESCE(fee, ?), fee_refunded = MAX(fee_refunded, ?), updated_at = ? WHERE charge_id = ? AND company_id = ?")
      .bind(same ? fee.amount : null, same ? Number(fee.amount_refunded) || 0 : 0, new Date().toISOString(), ch.id, companyId)
      .run()
      .catch((e: unknown) => console.error("stripe fee refunded not stored", String(e).slice(0, 200)));
  }
  return {
    charge: ch.id,
    currency: String(fee.currency || ch.currency || "").toLowerCase(),
    captured,
    refunded: Number(ch.amount_refunded) || 0,
    fee: fee.amount,
    feeRefunded: Number(fee.amount_refunded) || 0,
    returns: opts.apply ? done : plan.returns,
    skipped: plan.skipped,
    disputes
  };
}

/** A refund that failed or was canceled after its fee went back (by us,
 *  or by Stripe for one made through the API): kept for /admin/metrics,
 *  never taken back by itself. When the monthly check gave it back (a month
 *  that is over), how much was for this refund isn't known: returned null. */
async function flagFailedRefund(env: Env, mode: StripeMode, companyId: string, account: string, refund: any): Promise<void> {
  const byStripe = refund.metadata?.openpolsia_fee === FEE_BY_STRIPE;
  let returned: number | null = null;
  let currency: string | null = typeof refund.currency === "string" ? refund.currency : null;
  if (!byStripe) {
    if (!/^(ch|py)_[A-Za-z0-9_]+$/.test(String(refund.charge))) return;
    const ch = await platformCall(env, mode, "GET", `/v1/charges/${refund.charge}`, undefined, { account });
    const feeId = feeIdOf(ch);
    if (!feeId) return;
    const back = await returnedHere(env, mode, feeId);
    returned = back.per[refund.id] || null;
    if (!returned && !back.rebate) return;
  }
  console.error(`stripe fee returned for a refund that ${refund.status === "canceled" ? "was canceled" : "failed"} (${mode})`, companyId, refund.id);
  await env.DB.prepare(
    `INSERT INTO stripe_fee_return_problem (refund_id, company_id, mode, charge_id, currency, returned, by_stripe, status, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(refund_id) DO UPDATE SET status = excluded.status, returned = excluded.returned, at = excluded.at`
  )
    .bind(refund.id, companyId, mode, String(refund.charge), currency, returned, byStripe ? 1 : 0, String(refund.status).slice(0, 20), new Date().toISOString())
    .run();
}

/** A lost dispute's event: when it was lost kept, then the fee on it
 *  returned (or its month marked). True when its fee goes back (now, or
 *  with the month's check): it was lost from the start of this rule and
 *  the payment had a fee. */
async function onLostDispute(env: Env, mode: StripeMode, companyId: string, account: string, event: any): Promise<boolean> {
  const o = event.data.object;
  if (typeof o.id !== "string" || !/^(ch|py)_[A-Za-z0-9_]+$/.test(o.charge)) return false;
  await recordLostDispute(env.DB, companyId, mode, o, Number(event.created));
  const r = await returnRefundedFees(env, mode, companyId, account, o.charge, { since: await feeReturnsFrom(env), apply: true });
  return !!r?.disputes?.includes(o.id);
}

/** A Connect event about a refund: the fee on it returned (or, for one
 *  that failed after its fee went back, flagged). */
async function onRefundEvent(env: Env, mode: StripeMode, companyId: string, account: string, event: any): Promise<void> {
  const o = event?.data?.object;
  if (!FEE_RETURN_EVENTS.includes(event?.type)) return;
  if (o?.object === "refund" && typeof o.charge === "string" && (o.status === "failed" || o.status === "canceled")) {
    if (/^(ch|py)_[A-Za-z0-9_]+$/.test(o.charge)) await refundFailed(env, mode, companyId, account, o.charge);
    await flagFailedRefund(env, mode, companyId, account, o);
    return;
  }
  let charge: any = null;
  if (o?.object === "charge") charge = o;
  else if (o?.object === "refund" && (o.status === "succeeded" || heldForBalance(o)) && typeof o.charge === "string") charge = o.charge;
  if (!charge) return;
  await returnRefundedFees(env, mode, companyId, account, charge, { since: await feeReturnsFrom(env), apply: true });
  // A late charge.refunded, from before its refund failed, raised the amount again
  if (o?.object === "charge" && typeof o.id === "string" && (await hadFailedRefund(env.DB, companyId, mode, o.id))) await refundFailed(env, mode, companyId, account, o.id);
}

export interface FeeReturnProblem {
  refund_id: string;
  company_id: string;
  mode: StripeMode;
  charge_id: string;
  currency: string | null;
  returned: number | null;
  by_stripe: number;
  status: string;
  at: string;
}
/** Refunds that failed after their fee went back (for /admin/metrics). */
export async function feeReturnProblems(db: D1Database): Promise<FeeReturnProblem[]> {
  const { results } = await db.prepare("SELECT * FROM stripe_fee_return_problem ORDER BY at DESC LIMIT 50").all<FeeReturnProblem>();
  return results;
}

/** The admin route (admin.ts): the fee on a company's refunds that didn't
 *  go back (those from before the start), for one mode, one page of up to
 *  100 charges at a time (newest first; `after` is the last page's `next`).
 *  Lost disputes only with `includeDisputes`, and then only those lost from
 *  their own start (disputeFeeReturnsFrom; older ones keep the fee); without
 *  it they still own their slice of the fee, so a refund never gets theirs.
 *  A dry run (the default) lists what it would return; `apply` returns it,
 *  per refund, with what went back read from Stripe first, so nothing goes
 *  back twice. A failure stops the page: what went back before it is in
 *  the answer, with the error. */
export async function returnPastFees(
  env: Env,
  companyId: string,
  mode: StripeMode,
  opts: { apply: boolean; after?: string; limit?: number; includeDisputes?: boolean }
): Promise<
  | { mode: StripeMode; apply: boolean; charges: FeeReturnResult[]; total: Record<string, number>; next: string | null; error?: string; failedCharge?: string }
  | { error: string }
> {
  const acct = await getAccount(env.DB, companyId, mode);
  if (!acct) return { error: `This company has no ${mode} Stripe account.` };
  if (opts.after !== undefined && !/^(ch|py)_[A-Za-z0-9_]+$/.test(opts.after)) return { error: "after is a charge id (the last answer's next)." };
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit || 100)));
  const charges: FeeReturnResult[] = [];
  const total: Record<string, number> = {};
  const add = (r: FeeReturnResult, returns: FeeReturn[]) => {
    if (!returns.length) return;
    charges.push({ ...r, returns });
    for (const x of returns) total[r.currency] = (total[r.currency] || 0) + x.amount;
  };
  const list = await platformCall(env, mode, "GET", "/v1/charges", { limit, ...(opts.after ? { starting_after: opts.after } : {}) }, { account: acct.account_id });
  const data: any[] = Array.isArray(list?.data) ? list.data : [];
  for (const ch of data) {
    if (!(Number(ch?.amount_refunded) > 0 || (opts.includeDisputes && ch?.disputed === true)) || !chargeHasFee(ch)) continue;
    try {
      const r = await returnRefundedFees(env, mode, companyId, acct.account_id, ch, { since: null, apply: opts.apply, disputes: opts.includeDisputes === true });
      if (r) add(r, r.returns);
    } catch (e) {
      const cause = e instanceof FeeReturnError ? e.cause : e;
      if (e instanceof FeeReturnError && e.done.length) {
        add({ charge: ch.id, currency: String(ch.currency || "").toLowerCase(), captured: 0, refunded: Number(ch.amount_refunded) || 0, fee: 0, feeRefunded: 0, returns: [], skipped: [] }, e.done);
      }
      const why = cause instanceof StripeApiError ? `Stripe answered ${cause.status}: ${cause.message}` : String((cause as Error)?.message || cause).slice(0, 300);
      return { mode, apply: opts.apply, charges, total, next: null, error: why, failedCharge: String(ch.id) };
    }
  }
  const next = list?.has_more && data.length ? String(data[data.length - 1].id) : null;
  return { mode, apply: opts.apply, charges, total, next };
}

/** Live events the founder gets an email about, each one. */
export const PAYMENT_ALERT_EVENTS = ["charge.refunded", "refund.failed", "charge.dispute.created", "charge.dispute.closed", "charge.dispute.funds_withdrawn"];

/** Why a refund failed and what to do (Stripe's failure_reason). With iDEAL
 *  and the like Stripe fails it at once when the balance is too low. */
const refundFailedWhy = (reason: unknown): string =>
  reason === "insufficient_funds"
    ? ": your Stripe balance was too low. Add money to your Stripe balance, then refund again."
    : reason === "charge_for_pending_refund_disputed"
      ? ": they disputed the payment with their bank meanwhile. Don't refund it again; the dispute decides."
      : ": their bank didn't take it. The money is in your Stripe balance again. Refund them another way, for example by bank transfer.";

async function emailFounderAboutPayment(env: Env, companyId: string, event: any, opts: { disputeFeeBack?: boolean } = {}): Promise<void> {
  const f = await env.DB.prepare(
    `SELECT u.email AS email, u.name AS user_name, c.name AS company_name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`
  )
    .bind(companyId)
    .first<{ email: string; user_name: string | null; company_name: string }>();
  if (!f?.email || !env.RESEND_API_KEY) return;
  if (!(await reserveDailyCap(env.DB, "payment_email"))) {
    console.log("payment email skipped: daily cap");
    return;
  }
  const o = event.data.object;
  const amount = (n: unknown) => moneyText(Number(n) || 0, String(o.currency || ""));
  const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
  const name = f.company_name || "your company";
  const before = Number(event.data?.previous_attributes?.amount_refunded) || 0;
  const [subject, line] =
    event.type === "charge.refunded"
      ? [`Refund of ${amount((Number(o.amount_refunded) || 0) - before)} at ${name}`, `${amount((Number(o.amount_refunded) || 0) - before)} of a ${amount(o.amount)} payment${o.description ? ` (${String(o.description).slice(0, 80)})` : ""} was refunded to the customer.`]
      : event.type === "refund.failed"
        ? [`A refund of ${amount(o.amount)} at ${name} failed`, `The customer didn't get their refund of ${amount(o.amount)}${refundFailedWhy(o.failure_reason)}`]
        : event.type === "charge.dispute.created"
        ? [`A customer disputed a payment at ${name}`, `A customer disputed a payment of ${amount(o.amount)} with their bank (reason: ${String(o.reason || "not given").replace(/_/g, " ")}). Stripe holds that amount until the bank decides. Answer it in your Stripe dashboard before the deadline.`]
        : event.type === "charge.dispute.funds_withdrawn"
          ? [`${amount(o.amount)} held for a dispute at ${name}`, `Stripe took ${amount(o.amount)} from your balance while the bank looks at a customer's dispute.`]
          : [`A dispute at ${name} was ${o.status === "won" ? "won" : "closed"}`, `The dispute about a payment of ${amount(o.amount)} is closed: ${o.status === "won" ? "you won, the money stays yours" : o.status === "lost" ? `the customer keeps the money${opts.disputeFeeBack ? ", and our fee on it goes back to you" : ""}` : String(o.status || "closed").replace(/_/g, " ")}.`];
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    { to: f.email, subject, text: [`Hi ${first},`, "", line, "", "In Claude, Open Polsia (appLogs webhooks) shows the details.", "", "OpenPolsia"].join("\n"), brand: await companyBrand(env.DB, companyId) },
    `stripe-${event.id}`
  );
}

export { moneyText } from "./money";
import { moneyText } from "./money";
import { companyDo } from "../../platform/company-region";

export interface AccountView {
  /** none: no account; setting_up: requirements left; ready: charges on */
  state: "none" | "setting_up" | "ready";
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  /** What Stripe still needs (requirement names) */
  due: string[];
  disabledReason: string | null;
}

export function accountView(row: StripeAccountRow | null): AccountView {
  let due: string[] = [];
  try {
    due = row?.requirements_due ? JSON.parse(row.requirements_due) : [];
  } catch {}
  return {
    state: !row ? "none" : row.charges_enabled ? "ready" : "setting_up",
    chargesEnabled: !!row?.charges_enabled,
    payoutsEnabled: !!row?.payouts_enabled,
    detailsSubmitted: !!row?.details_submitted,
    due,
    disabledReason: row?.disabled_reason ?? null
  };
}

export interface RevenueLine {
  currency: string;
  payments: number;
  /** captured */
  gross: number;
  refunds: number;
  /** lost disputes */
  disputes: number;
  /** OpenPolsia's fee, less what was refunded of it: from Stripe where the
   *  charge says it, else an estimate (the company's rate of what wasn't
   *  refunded; about 20% for payments from before the flat fee) */
  fee: number;
  /** some of the fee is the estimate */
  feeEstimated: boolean;
  net: number;
}
export interface RecentPayment {
  mode: StripeMode;
  amount: number;
  currency: string;
  description: string | null;
  at: string;
  refunded: number;
}
/** A bracket month that is over (fee-tiers.ts): its fee and what came back
 *  for it after the month (stripe-fee-rebates.ts) */
/** This month so far, per currency: what the fee comes to by the brackets
 *  (fee-tiers.ts), until the flat fee starts. Stripe takes 20% of each
 *  payment; the rest of it comes back early next month. */
export interface MonthLine {
  /** "2026-12" (UTC) */
  month: string;
  currency: string;
  /** Paid less refunded this month */
  revenue: number;
  /** In euros: where the month stands in the brackets (amounts in cents) */
  tier?: TierView;
  /** Not in euros: converted when the month is over */
  note?: string;
}
export interface FeeMonthLine {
  month: string;
  currency: string;
  revenue: number;
  /** The month's fee (at most the brackets) */
  fee: number;
  /** Refunded after the month */
  refunded: number;
}

export interface PaymentsSummary {
  test: AccountView;
  live: AccountView;
  revenue: Record<StripeMode, RevenueLine[]>;
  /** The company's fee on sales (fee.ts: basis points, 1000 = 10%) */
  feeBps: number;
  /** The last bracket months checked, newest first */
  pastMonths: Record<StripeMode, FeeMonthLine[]>;
  /** This month so far in the brackets (empty once the flat fee has started) */
  thisMonth: Record<StripeMode, MonthLine[]>;
  recent: RecentPayment[];
  /** Kinds of live requests the founder allowed for apps (revocable) */
  rules: AppRule[];
  /** Kinds the founder said no to, not asked about again until `until` */
  refused: AppRule[];
}

/** The last time a company's charges were read from Stripe, per mode (in
 *  this isolate): syncRecentCharges does it at most every minAgeMs. */
const chargesReadAt = new Map<string, number>();
const RECENT_CHARGES = 20;
/** For the tests: the next syncRecentCharges reads again. */
export const forgetChargeReads = () => chargesReadAt.clear();

/** Payments straight from Stripe: the connected account's latest charges
 *  (GET /v1/charges as OpenPolsia, on the company's account), counted like
 *  their webhook events would be (addRevenue: amounts only go up, so an
 *  event that comes later changes nothing). The fallback for when events
 *  don't arrive: the AI's stripeStatus reads them every time it is asked;
 *  the dashboard only for a mode without a Connect webhook endpoint.
 *  Never throws: a mode that couldn't be read is in `errors`. */
export async function syncRecentCharges(
  env: Env,
  companyId: string,
  opts: { minAgeMs?: number; onlyWithoutWebhook?: boolean; timeoutMs?: number } = {}
): Promise<{ checked: StripeMode[]; errors: string[] }> {
  const checked: StripeMode[] = [];
  const errors: string[] = [];
  // The modes at once (each its own call to Stripe)
  await Promise.all(
    STRIPE_MODES.map(async (mode) => {
      if (!platformKey(env, mode)) return;
      try {
        const acct = await getAccount(env.DB, companyId, mode);
        // ... and its own payments on the founder's account (stripe-owner.ts)
        const sources = [...(acct ? [{ account: acct.account_id, its: null }] : []), ...(mode === "live" ? await sharedChargesOf(env.DB, companyId, Date.now() / 1000 + 1) : [])];
        if (!sources.length) return;
        // Events arrive: nothing to do (a stored problem means the endpoint
        // was gone or disabled and making it again failed: they may not)
        if (opts.onlyWithoutWebhook && !(await webhookMayMissEvents(env, mode))) return;
        const key = `${companyId}:${mode}`;
        const last = chargesReadAt.get(key) || 0;
        if (Date.now() - last < (opts.minAgeMs ?? 60_000)) return;
        chargesReadAt.set(key, Date.now());
        for (const { account, its } of sources) {
          const list = platformCall(env, mode, "GET", "/v1/charges", { limit: its ? 100 : RECENT_CHARGES }, { account });
          list.catch(() => {}); // a late failure after the timeout is no unhandled rejection
          let timer: ReturnType<typeof setTimeout> | undefined;
          const res = await (opts.timeoutMs
            ? Promise.race([list, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${opts.timeoutMs} ms`)), opts.timeoutMs)))])
            : list
          ).finally(() => clearTimeout(timer));
          const charges = (Array.isArray(res?.data) ? res.data : []).filter(
            (ch: any) =>
              ch &&
              ch.object === "charge" &&
              (!its || its(ch)) &&
              typeof ch.id === "string" &&
              // Only payments that went through, of this mode
              (ch.paid === true || ch.status === "succeeded") &&
              !(typeof ch.livemode === "boolean" && ch.livemode !== (mode === "live"))
          );
          // Only new or changed charges are written (the AI may ask often)
          type Known = { charge_id: string; captured: number; refunded: number; fee: number | null; fee_refunded: number };
          const known = new Map<string, Known>();
          if (charges.length) {
            const { results } = await env.DB.prepare(
              `SELECT charge_id, captured, refunded, fee, fee_refunded FROM stripe_charge WHERE company_id = ? AND charge_id IN (${charges.map(() => "?").join(", ")})`
            )
              .bind(companyId, ...charges.map((ch: any) => ch.id))
              .all<Known>();
            for (const r of results || []) known.set(r.charge_id, r);
          }
          const since = await feeReturnsFrom(env);
          const brackets = await feeBrackets(env);
          for (const ch of charges) {
            if (its) await sharedEventCompany(env, account, { data: { object: ch } });
            const now = chargeAmounts(ch);
            const was = known.get(ch.id);
            // A refund no event told about, or one whose fee is still owed (a
            // return that failed before): the fee goes back too. One unit of
            // rounding (Stripe's own share on API refunds) isn't owed
            // (A payment of a bracket month that is over owes nothing here:
            // the refund marks its month for the monthly check)
            const owed =
              now.refunded > 0 &&
              chargeHasFee(ch) &&
              (now.refunded > (was?.refunded || 0) ||
                (Number(ch.created) >= since && !settledMonth(brackets, Number(ch.created)) && was?.fee != null && was.fee_refunded + 1 < feeShare(was.fee, now.captured, now.refunded)));
            const unchanged = was && was.captured >= now.captured && was.refunded >= now.refunded && (now.fee === null || was.fee === now.fee);
            if (!unchanged) await addRevenue(env.DB, companyId, mode, { type: "charge.updated", data: { object: ch } });
            if (owed) {
              await returnRefundedFees(env, mode, companyId, account, ch, { since, apply: true }).catch((e) =>
                console.error(`stripe fee on a refund not returned (${mode})`, companyId, String((e as Error)?.message || e).slice(0, 200))
              );
            }
          }
        }
        checked.push(mode);
      } catch (e) {
        const why = e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e);
        console.error(`stripe charges not read (${mode})`, companyId, why.slice(0, 200));
        errors.push(`${mode}: ${why.slice(0, 200)}`);
      }
    })
  );
  return { checked, errors };
}

/** No endpoint for the mode, or a stored failure to make it again (it was
 *  gone, disabled or at another address): events may not arrive. */
async function webhookMayMissEvents(env: Env, mode: StripeMode): Promise<boolean> {
  const hook = await env.DB.prepare("SELECT endpoint_id FROM stripe_connect_webhook WHERE mode = ?").bind(mode).first<{ endpoint_id: string }>();
  if (!hook || hook.endpoint_id === PENDING) return true;
  const problem = await env.DB.prepare("SELECT 1 AS x FROM stripe_webhook_problem WHERE mode = ?")
    .bind(mode)
    .first()
    .catch(() => null);
  return !!problem;
}

/** For the dashboard's Payments section and the AI's stripeStatus. With
 *  `fromStripe`, payments are first read from Stripe for a mode whose
 *  webhook events may not arrive (syncRecentCharges): the page waits for
 *  that at most `waitMs`, the rest goes on in the background (`waitUntil`)
 *  and shows on the next refresh. */
export async function paymentsSummary(
  env: Env,
  companyId: string,
  opts: { fromStripe?: boolean; waitMs?: number; waitUntil?: (p: Promise<unknown>) => void; /** Revenue only from payments since (ISO), e.g. this month's (overview, mcp-apps.ts) */ since?: string } = {}
): Promise<PaymentsSummary> {
  if (opts.fromStripe) {
    const sync = syncRecentCharges(env, companyId, { onlyWithoutWebhook: true, minAgeMs: 60_000, timeoutMs: 3_000 }).catch(() => null);
    opts.waitUntil?.(sync);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([sync, new Promise((r) => (timer = setTimeout(r, opts.waitMs ?? 3_000)))]).finally(() => clearTimeout(timer));
  }
  const [test, live] = await Promise.all([getAccount(env.DB, companyId, "test"), getAccount(env.DB, companyId, "live")]);
  // The fee net of what was refunded of it (on refunds it goes back); where
  // Stripe didn't say the fee, each payment's fee by the company's rate and
  // the minimum (fee.ts paymentFee) on what wasn't refunded, and for
  // payments from before the flat fee about 20% (of all of it for payments
  // from before fees went back: their fee was kept)
  type Row = { mode: StripeMode; currency: string; payments: number; gross: number; refunds: number; disputes: number; known_fee: number; unknown_old: number; unknown_new: number };
  const [since, flatFrom, feeBps] = await Promise.all([feeReturnsFrom(env), feeFlatFrom(env), companyFeeBps(env.DB, companyId)]);
  const isoOf = (t: number) => (Number.isFinite(t) ? new Date(t * 1000).toISOString() : "9999");
  const filter = `company_id = ?3${opts.since ? " AND created_at >= ?4" : ""}`;
  const binds = [isoOf(since), isoOf(flatFrom), companyId, ...(opts.since ? [opts.since] : [])];
  const { results: rows } = await env.DB.prepare(
    `SELECT mode, currency, SUM(CASE WHEN captured > 0 THEN 1 ELSE 0 END) AS payments, SUM(captured) AS gross, SUM(refunded) AS refunds,
       SUM(disputed_lost) AS disputes, SUM(CASE WHEN fee IS NULL THEN 0 ELSE MAX(0, fee - fee_refunded) END) AS known_fee,
       SUM(CASE WHEN fee IS NOT NULL OR created_at >= ?2 THEN 0 WHEN created_at >= ?1 THEN MAX(0, captured - refunded - disputed_lost) ELSE captured END) AS unknown_old,
       SUM(CASE WHEN fee IS NOT NULL OR created_at < ?2 OR captured <= 0 THEN 0 ELSE 1 END) AS unknown_new
     FROM stripe_charge WHERE ${filter} GROUP BY mode, currency ORDER BY gross DESC`
  )
    .bind(...binds)
    .all<Row>();
  // The flat fee per payment (a minimum per payment can't be summed in SQL)
  const flatEstimate = new Map<string, number>();
  if (rows.some((r) => Number(r.unknown_new) > 0)) {
    const { results: unknown } = await env.DB.prepare(
      `SELECT mode, currency, captured, refunded, disputed_lost FROM stripe_charge WHERE ${filter} AND fee IS NULL AND created_at >= ?2 AND captured > 0 LIMIT 5000`
    )
      .bind(...binds)
      .all<{ mode: StripeMode; currency: string; captured: number; refunded: number; disputed_lost: number }>();
    for (const c of unknown || []) {
      const left = Math.max(0, c.captured - c.refunded - (Number(c.disputed_lost) || 0));
      const key = `${c.mode}:${c.currency}`;
      flatEstimate.set(key, (flatEstimate.get(key) || 0) + (paymentFee(c.captured, c.currency, feeBps) * left) / c.captured);
    }
  }
  const revenue: Record<StripeMode, RevenueLine[]> = { test: [], live: [] };
  for (const r of rows) {
    const unknownOld = Number(r.unknown_old) || 0;
    const unknownNew = Number(r.unknown_new) || 0;
    const fee = (Number(r.known_fee) || 0) + Math.round(unknownOld * PLATFORM_FEE_SHARE) + Math.round(flatEstimate.get(`${r.mode}:${r.currency}`) || 0);
    const gross = Number(r.gross) || 0;
    const refunds = Number(r.refunds) || 0;
    const disputes = Number(r.disputes) || 0;
    revenue[r.mode === "live" ? "live" : "test"].push({
      currency: r.currency,
      payments: Number(r.payments) || 0,
      gross,
      refunds,
      disputes,
      fee,
      feeEstimated: unknownOld + unknownNew > 0,
      net: gross - refunds - disputes - fee
    });
  }
  // The latest 10 of each mode, so many test payments never hide live ones
  const { results: charges } = await env.DB.prepare(
    `SELECT mode, currency, captured, refunded, description, created_at FROM (
       SELECT mode, currency, captured, refunded, description, created_at, ROW_NUMBER() OVER (PARTITION BY mode ORDER BY created_at DESC) AS n
       FROM stripe_charge WHERE company_id = ? AND captured > 0
     ) WHERE n <= 10 ORDER BY created_at DESC`
  )
    .bind(companyId)
    .all<{ mode: StripeMode; currency: string; captured: number; refunded: number; description: string | null; created_at: string }>();
  const recent = charges.map((c) => ({ mode: c.mode, amount: c.captured, currency: c.currency, description: c.description, at: c.created_at, refunded: c.refunded }));
  return { test: accountView(test), live: accountView(live), revenue, feeBps, recent, ...(await feeMonths(env, companyId)), ...(await appRules(env.DB, companyId)) };
}

/** The last bracket months' checks (stripe-fee-rebates.ts): what each
 *  month's fee came to and what came back after it. */
async function feeMonths(env: Env, companyId: string, nowMs = Date.now()): Promise<Pick<PaymentsSummary, "thisMonth" | "pastMonths">> {
  const thisMonth: Record<StripeMode, MonthLine[]> = { test: [], live: [] };
  const pastMonths: Record<StripeMode, FeeMonthLine[]> = { test: [], live: [] };
  // This month in the brackets, as before the switch: only until the flat fee starts (fee.ts flatFeeOn)
  const from = feeTiersFrom(env);
  const month = monthOf(nowMs / 1000);
  // Without the brackets (no FEE_TIERS_FROM, or before them): nothing, as before
  if (!from || month < from) return { thisMonth, pastMonths };
  if (!flatFeeOn(env, nowMs)) {
    const { results } = await env.DB.prepare(
      `SELECT mode, currency, SUM(MAX(0, captured - refunded - disputed_lost)) AS revenue FROM stripe_charge
       WHERE company_id = ? AND captured > 0 AND created_at >= ? GROUP BY mode, currency ORDER BY revenue DESC`
    )
      .bind(companyId, `${month}-01T00:00:00.000Z`)
      .all<{ mode: StripeMode; currency: string; revenue: number }>();
    for (const r of results || []) {
      const revenue = Number(r.revenue) || 0;
      thisMonth[r.mode === "live" ? "live" : "test"].push(
        r.currency === "eur"
          ? { month, currency: r.currency, revenue, tier: tierView(revenue) }
          : { month, currency: r.currency, revenue, note: "The brackets are in euros: converted at Stripe's rate when the month is over." }
      );
    }
  }
  const past = await env.DB.prepare(
    "SELECT mode, month, currency, revenue, target, rebated FROM stripe_fee_rebate WHERE company_id = ? AND skipped IS NULL ORDER BY month DESC LIMIT 6"
  )
    .bind(companyId)
    .all<{ mode: StripeMode; month: string; currency: string; revenue: number; target: number; rebated: number }>()
    .catch(() => ({ results: [] as { mode: StripeMode; month: string; currency: string; revenue: number; target: number; rebated: number }[] }));
  for (const r of past.results || []) {
    pastMonths[r.mode === "live" ? "live" : "test"].push({ month: r.month, currency: r.currency, revenue: r.revenue, fee: r.target, refunded: r.rebated });
  }
  return { thisMonth, pastMonths };
}

export interface AppRule {
  id: string;
  app: string;
  /** The kind: "POST /v1/refunds: refund any payment, ..." */
  kind: string;
  /** What it allows, in plain words, and the request it is about */
  allows: string;
  request: string;
  /** Allowed since, or refused until */
  at: string;
}

const ruleView = (r: { id: string; app: string; kind: string; at: string }): AppRule => {
  const cut = r.kind.indexOf(": ");
  return { id: r.id, app: r.app, kind: r.kind, request: cut < 0 ? r.kind : r.kind.slice(0, cut), allows: cut < 0 ? "" : r.kind.slice(cut + 2), at: r.at };
};

/** The kinds of live requests the founder allowed for apps, and those they
 *  said no to lately (stripe-tools.ts). */
export async function appRules(db: D1Database, companyId: string): Promise<{ rules: AppRule[]; refused: AppRule[] }> {
  type Row = { id: string; app: string; kind: string; at: string };
  const none = { results: [] as Row[] };
  const [rules, refused] = await Promise.all([
    db
      .prepare("SELECT id, app, kind, created_at AS at FROM stripe_app_rule WHERE company_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 50")
      .bind(companyId)
      .all<Row>()
      .catch(() => none),
    db
      .prepare("SELECT id, app, kind, until AS at FROM stripe_app_refusal WHERE company_id = ? AND until > ? ORDER BY until DESC LIMIT 50")
      .bind(companyId, new Date().toISOString())
      .all<Row>()
      .catch(() => none)
  ]);
  return { rules: rules.results.map(ruleView), refused: refused.results.map(ruleView) };
}

/** Allow a kind of live request for an app (once: a second approval at the
 *  same time adds nothing) and forget any refusal of it. */
export async function allowAppKind(db: D1Database, companyId: string, app: string, kind: string): Promise<void> {
  await db.batch([
    db
      .prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(crypto.randomUUID(), companyId, app, kind, new Date().toISOString()),
    db.prepare("DELETE FROM stripe_app_refusal WHERE company_id = ? AND app = ? AND kind = ?").bind(companyId, app, kind)
  ]);
}

/** The founder said no to a kind: not asked about again until `until`. */
export async function refuseAppKind(db: D1Database, companyId: string, app: string, kind: string, until: Date): Promise<void> {
  await db
    .prepare("INSERT INTO stripe_app_refusal (id, company_id, app, kind, until) VALUES (?, ?, ?, ?, ?) ON CONFLICT (company_id, app, kind) DO UPDATE SET until = excluded.until")
    .bind(crypto.randomUUID(), companyId, app, kind, until.toISOString())
    .run();
}

/** Until when the founder refused this kind (null: not refused now). */
export async function appKindRefusedUntil(db: D1Database, companyId: string, app: string, kind: string): Promise<string | null> {
  const r = await db
    .prepare("SELECT until FROM stripe_app_refusal WHERE company_id = ? AND app = ? AND kind = ? AND until > ?")
    .bind(companyId, app, kind, new Date().toISOString())
    .first<{ until: string }>()
    .catch(() => null);
  return r?.until || null;
}

/** The founder allows a kind they refused (Payments section). */
export async function allowRefusedAppKind(db: D1Database, companyId: string, refusalId: string): Promise<boolean> {
  const r = await db.prepare("SELECT app, kind FROM stripe_app_refusal WHERE company_id = ? AND id = ?").bind(companyId, refusalId).first<{ app: string; kind: string }>();
  if (!r) return false;
  await allowAppKind(db, companyId, r.app, r.kind);
  return true;
}

/** The founder changes one kind of live request for apps: revokes an
 *  allowed one (a rule's id) or allows a refused one (a refusal's id):
 *  stripeRule over MCP (mcp-apps.ts). */
export async function changeAppRule(db: D1Database, companyId: string, action: "revoke" | "allow", id: string): Promise<boolean> {
  return action === "revoke" ? (await revokeAppRules(db, companyId, { id })) > 0 : allowRefusedAppKind(db, companyId, id);
}

/** Revoke rules: one (by id), or every rule of an app (also forgetting its
 *  refusals). */
export async function revokeAppRules(db: D1Database, companyId: string, by: { id?: string; app?: string }): Promise<number> {
  const now = new Date().toISOString();
  if (by.id) {
    const r = await db.prepare("UPDATE stripe_app_rule SET revoked_at = ? WHERE company_id = ? AND id = ? AND revoked_at IS NULL").bind(now, companyId, by.id).run();
    return Number(r.meta?.changes) || 0;
  }
  const [r] = await db.batch([
    db.prepare("UPDATE stripe_app_rule SET revoked_at = ? WHERE company_id = ? AND app = ? AND revoked_at IS NULL").bind(now, companyId, by.app || ""),
    db.prepare("DELETE FROM stripe_app_refusal WHERE company_id = ? AND app = ?").bind(companyId, by.app || "")
  ]);
  return Number(r.meta?.changes) || 0;
}
const companyStub = (env: Env, companyId: string) => companyDo(env, companyId);

interface EventRow {
  id: string;
  company_id: string;
  mode: StripeMode;
  type: string;
  payload: string;
}
export interface DeliveryRow {
  id: string;
  event_id: string;
  company_id: string;
  app: string;
  env: string;
  type: string;
  manual: number;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_at: string | null;
  created_at: string;
  updated_at: string;
}

/** A first try that hasn't finished by then (the worker was stopped, the
 *  app is slow) is taken over by the cron. */
export const FIRST_TRY_GRACE_MS = 5 * 60_000;

/** A delivery row per app that wants the event (the company DO decides:
 *  test events go to previews, live ones to production). Each row is due
 *  FIRST_TRY_GRACE_MS from now, so the cron sends it if the first try below
 *  never finishes. Run again for an event left half done (cron): rows that
 *  exist aren't made twice. The apps of the company that has the event's
 *  account now: an account that moved with an app (stripe-move.ts) after
 *  the event was stored sends it to where the app is; on a founder's own
 *  account, of the company its object's sales are now (stripe-sharing.ts). */
export async function createDeliveries(env: Env, eventId: string, now = Date.now()): Promise<EventRow | null> {
  const ev = await env.DB.prepare("SELECT id, company_id, sold_by, mode, type, payload FROM stripe_event WHERE id = ?").bind(eventId).first<EventRow & { sold_by: string | null }>();
  if (!ev) return null;
  let account: unknown = null;
  try {
    account = JSON.parse(ev.payload)?.account;
  } catch {}
  const soldBy = ev.sold_by ?? ev.company_id;
  // (The account moved while its company was asked: the other one is)
  for (let i = 0; i < 3; i++) {
    const holder =
      typeof account === "string"
        ? await env.DB.prepare("SELECT company_id FROM stripe_account WHERE account_id = ? AND mode = ?").bind(account, ev.mode).first<{ company_id: string }>()
        : null;
    if (holder?.company_id) ev.company_id = holder.company_id;
    else if (typeof account === "string") {
      const now = await soldNowBy(env.DB, account, soldBy);
      if (!now) throw new Error("it can't be told whose its sales are now");
      ev.company_id = now;
    }
    const res = await companyStub(env, ev.company_id).fetch(
      new Request("https://do/stripe/targets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: ev.mode, type: ev.type }) })
    );
    if (!res.ok) throw new Error(`company answered ${res.status}`);
    const { targets } = (await res.json()) as { targets: { app: string; env: string }[] };
    const at = new Date(now).toISOString();
    const due = new Date(now + FIRST_TRY_GRACE_MS).toISOString();
    // All rows or none, and only while the account is still that company's
    const held = holder?.company_id
      ? { sql: " WHERE EXISTS (SELECT 1 FROM stripe_account WHERE account_id = ? AND company_id = ?)", args: [account as string, ev.company_id] }
      : typeof account === "string"
        ? { sql: ` WHERE ${nowOf("?", "?")} = ?`, args: [soldBy, account, ev.company_id] }
        : { sql: " WHERE true", args: [] };
    const done = await env.DB.batch([
      ...(targets || []).map((t) =>
        env.DB.prepare(
          `INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, manual, status, attempts, next_at, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, 0, 'pending', 0, ?, ?, ?${held.sql} ON CONFLICT DO NOTHING`
        ).bind(crypto.randomUUID(), ev.id, ev.company_id, t.app, t.env, ev.type, due, at, at, ...held.args)
      ),
      env.DB.prepare(`UPDATE stripe_event SET fanned_out = 1${held.sql} AND id = ?`).bind(...held.args, ev.id)
    ]);
    if (done[done.length - 1].meta?.changes) return ev;
  }
  // (The cron asks again: fanned_out is still 0)
  throw new Error("its Stripe account is moving to another company");
}

/** createDeliveries, then a first try of each new row. */
export async function fanOutEvent(env: Env, eventId: string): Promise<void> {
  const ev = await createDeliveries(env, eventId);
  if (!ev) return;
  const { results } = await env.DB.prepare("SELECT * FROM stripe_delivery WHERE event_id = ? AND manual = 0 AND status = 'pending' AND attempts = 0")
    .bind(ev.id)
    .all<DeliveryRow>();
  for (const d of results) if (await claim(env.DB, d)) await attemptDelivery(env, d, ev.payload);
}

/** Take a pending delivery for one try (its next time moved 10 minutes on),
 *  so the cron and a first try never send it both. */
async function claim(db: D1Database, d: DeliveryRow, now = Date.now()): Promise<boolean> {
  const r = await db.prepare("UPDATE stripe_delivery SET next_at = ? WHERE id = ? AND next_at = ? AND status = 'pending'")
    .bind(new Date(now + 10 * 60_000).toISOString(), d.id, d.next_at)
    .run();
  return !!r.meta?.changes;
}

/** One try of one delivery, through the company DO (it signs with the
 *  app's secret and calls the app), and its outcome recorded. */
export async function attemptDelivery(env: Env, d: DeliveryRow, payload: string): Promise<{ status: number; error?: string }> {
  let result: { status: number; error?: string };
  try {
    // Sold by a company whose sales moved here: with this one's tag, as the
    // app reads the object at Stripe (stripe-proxy.ts)
    if (otherTagIn(payload, d.company_id)) payload = withTagOf(payload, d.company_id, await soldFor(env.DB, String(JSON.parse(payload)?.account ?? ""), d.company_id));
    const res = await companyStub(env, d.company_id).fetch(
      new Request("https://do/stripe/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app: d.app, env: d.env, payload })
      })
    );
    result = res.ok ? ((await res.json()) as { status: number; error?: string }) : { status: 0, error: `delivery failed (${res.status})` };
  } catch (e) {
    result = { status: 0, error: String((e as Error)?.message || e).slice(0, 200) };
  }
  await recordAttempt(env.DB, d, result);
  return result;
}

/** A try's outcome: delivered (2xx), or tried again later (RETRY_DELAYS_MS),
 *  or failed for good after MAX_DELIVERY_ATTEMPTS. A test re-send is tried
 *  once. Not for a delivery whose app moved to another company, or back,
 *  during the try (stripe-move.ts): that one is still to be sent there. */
export async function recordAttempt(db: D1Database, d: DeliveryRow, result: { status: number; error?: string }, now = Date.now()): Promise<void> {
  const attempts = d.attempts + 1;
  const ok = result.status >= 200 && result.status < 300;
  const status = ok ? "delivered" : d.manual || attempts >= MAX_DELIVERY_ATTEMPTS ? "failed" : "pending";
  const nextAt = status === "pending" ? new Date(now + RETRY_DELAYS_MS[attempts - 1]).toISOString() : null;
  await db
    .prepare("UPDATE stripe_delivery SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_at = ?, updated_at = ? WHERE id = ? AND company_id = ?")
    .bind(status, attempts, result.status || 0, ok ? null : String(result.error || `HTTP ${result.status}`).slice(0, 300), nextAt, new Date(now).toISOString(), d.id, d.company_id)
    .run();
}

/** A test re-send's row (stripe-apps.ts: sendTestEvent), recorded once
 *  tried. */
export async function recordManualDelivery(
  db: D1Database,
  d: { eventId: string; companyId: string; app: string; env: string; type: string },
  result: { status: number; error?: string }
): Promise<void> {
  const now = new Date().toISOString();
  const row: DeliveryRow = {
    id: crypto.randomUUID(),
    event_id: d.eventId,
    company_id: d.companyId,
    app: d.app,
    env: d.env,
    type: d.type,
    manual: 1,
    status: "pending",
    attempts: 0,
    last_status: null,
    last_error: null,
    next_at: null,
    created_at: now,
    updated_at: now
  };
  await db
    .prepare(
      "INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, manual, status, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 'pending', 0, ?, ?)"
    )
    .bind(row.id, row.event_id, row.company_id, row.app, row.env, row.type, now, now)
    .run();
  await recordAttempt(db, row, result);
}

/** The 15-minute cron: events whose fan-out didn't finish (oldest first),
 *  and deliveries that are due: a retry, or a first try that never
 *  finished. Each is claimed first. */
export async function retryStripeDeliveries(env: Env, now = Date.now()): Promise<void> {
  const { results: stuck } = await env.DB.prepare("SELECT id FROM stripe_event WHERE fanned_out = 0 AND received_at < ? ORDER BY received_at LIMIT 20")
    .bind(new Date(now - 2 * 60_000).toISOString())
    .all<{ id: string }>();
  for (const e of stuck) await createDeliveries(env, e.id, now).catch((err) => console.log("stripe fan-out retry failed", String(err).slice(0, 200)));
  const { results: due } = await env.DB.prepare("SELECT * FROM stripe_delivery WHERE status = 'pending' AND manual = 0 AND next_at <= ? ORDER BY next_at LIMIT 50")
    .bind(new Date(now).toISOString())
    .all<DeliveryRow>();
  for (const d of due) {
    if (!(await claim(env.DB, d, now))) continue;
    const ev = await env.DB.prepare("SELECT payload FROM stripe_event WHERE id = ?").bind(d.event_id).first<{ payload: string }>();
    if (!ev) {
      await recordAttempt(env.DB, { ...d, attempts: MAX_DELIVERY_ATTEMPTS }, { status: 0, error: "the event is no longer kept" }, now);
      continue;
    }
    await attemptDelivery(env, d, ev.payload);
  }
}

/** The company's recent deliveries, newest first (for the AI's tool). */
export async function listDeliveries(db: D1Database, companyId: string, opts: { app?: string; limit?: number } = {}): Promise<DeliveryRow[]> {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit || 20)));
  const q = opts.app
    ? db.prepare("SELECT * FROM stripe_delivery WHERE company_id = ? AND app = ? ORDER BY created_at DESC LIMIT ?").bind(companyId, opts.app, limit)
    : db.prepare("SELECT * FROM stripe_delivery WHERE company_id = ? ORDER BY created_at DESC LIMIT ?").bind(companyId, limit);
  return (await q.all<DeliveryRow>()).results;
}

/** The daily cron: events after 7 days, deliveries after 30, API calls
 *  after 14. */
export async function pruneStripeData(env: Env, now = Date.now()): Promise<void> {
  const ago = (days: number) => new Date(now - days * 86400000).toISOString();
  await env.DB.prepare("DELETE FROM stripe_event WHERE received_at < ?").bind(ago(7)).run();
  await env.DB.prepare("DELETE FROM stripe_delivery WHERE created_at < ?").bind(ago(30)).run();
  await env.DB.prepare("DELETE FROM stripe_api_log WHERE at < ?").bind(ago(14)).run();
}

/** A deleted company: its keys stop working, its test account is deleted
 *  at Stripe, and its rows go. A live account stays at Stripe (its
 *  payments, payouts and Express dashboard are the founder's); without its
 *  row, its events are ignored. */
export async function removeCompanyStripe(env: Env, companyId: string): Promise<void> {
  // Its links on the founder's own account stop first (what Stripe doesn't answer, the cron does)
  await removeCompanySharing(env, companyId).catch((e) => console.error("stripe shared links on company delete failed", String((e as Error)?.message || e).slice(0, 200)));
  await revokeKeys(env.DB, companyId);
  const test = await getAccount(env.DB, companyId, "test");
  if (test) {
    await platformCall(env, "test", "DELETE", `/v1/accounts/${test.account_id}`).catch((e) =>
      console.log("stripe test account delete failed", String((e as Error)?.message || e).slice(0, 200))
    );
  }
  await env.DB.prepare("DELETE FROM stripe_local_method WHERE account_id IN (SELECT account_id FROM stripe_account WHERE company_id = ?)").bind(companyId).run().catch(() => null);
  await env.DB.prepare("DELETE FROM stripe_account WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_account_attempt WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_event WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_delivery WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_api_log WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_charge WHERE company_id = ?").bind(companyId).run();
  await env.DB.prepare("DELETE FROM stripe_app_rule WHERE company_id = ?").bind(companyId).run().catch(() => null);
  await env.DB.prepare("DELETE FROM stripe_app_refusal WHERE company_id = ?").bind(companyId).run().catch(() => null);
  await env.DB.prepare("DELETE FROM stripe_setup_link WHERE company_id = ?").bind(companyId).run().catch(() => null);
}
