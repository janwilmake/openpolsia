// Domains bought here: registered at Cloudflare Registrar (registrar.ts) on
// OpenPolsia's registrar account (CF_REGISTRAR_ACCOUNT_ID, separate from the
// platform's), with the founder as the registrant.
// We are a reseller, never the registrar (Cloudflare, Inc. is
// ICANN-accredited; we are not).
//
// Money moves only by the founder's own clicks:
// 1. checkDomain (name) says whether a name is free and our price, with a
//    link to the purchase page (/dashboard/<company>/domains?buy=<name>):
//    the founder, signed in, picks the years, types the registrant contact
//    (the domain is theirs), accepts Cloudflare's Domain Registration
//    Agreement and pays on Stripe's Checkout page (OpenPolsia's own Stripe
//    account, card only, the card kept for this company only when ticked).
// 2. Only the verified webhook (stripe.ts) marks it paid; then the domain
//    is registered (price checked again first: never more than what was
//    paid for). Registration fails, the name is gone or the price went up:
//    refunded at once (Stripe idempotency key per registration).
// 3. Registered: its zone in the registrar account gets the CNAMEs www and @ to
//    fallback.openpolsia.com (DNS only, as Connect with Cloudflare makes
//    them) and the website (or the app chosen) gets the domain itself, with
//    www.<domain> sent on to it (domain-setup.ts bareIsMain), through the
//    usual custom hostnames (domains.ts): the same path as a founder's own
//    domain on Cloudflare, nothing new to serve.
//    An app that already has a domain keeps it as its main address: the
//    bought one is added next to it and serves the app too (setupDomain
//    primary: true makes it the main one).
// Price: Cloudflare's price + MARGIN a year (USD), charged before we
// register. Renewals: auto-renew is on at Cloudflare, which charges our
// card "up to 30 days before expiry" (the registrations API's auto_renew
// field) / "approximately 30 days before" (Domain Registration Agreement
// §3.4); we charge the founder's saved card RENEW_DAYS (35) days before
// expiry. When that fails, and in any case when it isn't paid with
// AUTO_RENEW_OFF_DAYS (33) left: auto-renew off at once (we never pay for a
// renewal the founder didn't), an email with a link to pay by hand, and an
// alert to the owner; the 15-minute tick retries turning it off.
// Pricing v3 (pricing.ts; Jan, 8 Dec 2026): no card per domain. For a
// domain without a usable card (handed over, imported) now, from
// PRICING_V3_BILLING_FROM (the notice's date) for every domain: the renewal is a debit of the company owner's usage wallet at RENEW_DAYS
// (walletRenewal), recharged from their saved card when short (auto-
// recharge), within their per-purchase and monthly limits (agent-spend.ts;
// above one, the founder pays on the domain page: their own click). Short or
// over a limit: an email, retried daily; with AUTO_RENEW_OFF_DAYS left the
// same failure path. The debit is never below zero: we never pay Cloudflare
// for a renewal the wallet didn't cover.
// The cap (card and wallet alike): 60 days before the end the renewal fee
// is read again from Cloudflare (checkRenewalPrices). Above the confirmed
// fee (the purchase's or the import's, or one the owner paid by hand since)
// + 10%, nothing is charged by itself: the owner is emailed the page that
// renews it at the new price (their click confirms it); not renewed by
// AUTO_RENEW_OFF_DAYS: the same failure path.
// Transfer out: the API has no auth codes yet, so a request on the domain
// page alerts the owner, who sends the code within 5 days (ICANN); not in
// the first 60 days. A renewal paid for a domain that then leaves before
// Cloudflare renewed it is refunded.
// Only the 15-minute cron and the webhook register or refund; the page only
// finishes a registration Cloudflare says succeeded. A refund after a
// registration call first asks Cloudflare whether the domain is in our
// account; the daily reconcile lists the account's registrations against
// our rows and alerts the owner about any mismatch.
// Before all that the registrant's email address is confirmed
// (registrant-email.ts): not yet, then no row, no payment, only a link to
// that address. Renewals, imports and purchases under way don't ask.
// Caps (at payment): BUYS_PER_COMPANY a day per company and
// DAILY_CAPS.domain_buy for all.
// Every company can buy once the registrar is set (CF_REGISTRAR_TOKEN and
// CF_REGISTRAR_ACCOUNT_ID). DOMAIN_SALES_SANDBOX=1: the
// Registrar's sandbox, and the page's button registers without a payment.
// A row remembers which registrar it is on (sandbox): the crons only take
// rows of the mode the worker is in, and never call the other registrar.
import { isTeamCode } from "../../platform/domain-proof";
import { resyncCatchallZone } from "./domain-catchall";
import { pricingV3BillingOn, shownCard } from "../../platform/pricing";
import { companyPath, companySlug } from "../../platform/company-path";
import { reservePurchase, sendReceipt, settleAgentPurchase, spendLimits } from "../payments/agent-spend";
import { notCharged } from "../payments/stripe-tax";
import { invoiceCharge } from "../payments/invoice-charge";
import { chargeWallet } from "../payments/wallet";
import { cardUnusable as walletCardUnusable, rechargeNow, walletStripe } from "../payments/wallet-stripe";
import { walletCard } from "../payments/main-card";
import { parse } from "tldts";
import { DAILY_CAPS, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { brandOf, type Brand } from "../../platform/brand";
import { adminEmails, escapeHtml, type Company, type Env } from "../../platform/types";
import { sendPlatformEmail } from "../email/mail";
import { getStripe } from "../payments/stripe";
import { cardGone, chosenCards, saveOwnCard } from "../payments/company-card";
import { companyCustomer, ownCard } from "../payments/company-stripe";
import { CNAME_TARGET } from "./domain-guide";
import { connectDomain, normalizeHostname, refreshDomain, type CustomDomainRow } from "./domains";
import { addAlias, bareIsMain, checkNow, MAIN_APP, type DomainRow } from "./domain-setup";
import { applyMailRecords } from "./domain-cloudflare";
import { claimsLeft, heldByOther, heldNames, releaseClaims } from "./domain-claims";
import { storedRecords, type MailRecord } from "../email/mail-domain";
import { STATE_HINT, cleanIdentity, completeIdentity, getIdentity, normalizePhone, saveIdentity, type CompanyIdentity } from "../../platform/company-identity";
import { inboundMailboxRefusal, sameMailbox } from "../../platform/client-email";
import { CONFIRM_DAYS, askRegistrant, registrantProof, registrantState, registrarMayEmail, type RegistrantProof } from "./registrant-email";
import { OP_AGREEMENT, OP_ENDINGS, OP_NO_BALANCE, OP_NO_CONTRACT, SIGN_CONTRACT, ZONE_NEW, atOpenprovider, endingOf, holderNumbers, holderProblem, numbersAsked, offSale, opBalance, openproviderOpen, opNotStarted, registrarCompany, registrarOf } from "./openprovider";
import {
  addDns,
  checkDomains,
  deleteDns,
  deleteZone,
  domainRenewalFee,
  getZone,
  holderNeeds,
  holderRefusal,
  getRegistrarDomain,
  updateDns,
  getRegistration,
  listDns,
  listCovers, listRegistrations,
  registerDomain,
  registrarConfigured,
  registrationStatus,
  sandboxOn,
  setAutoRenew,
  zoneFor,
  type DnsRecord,
  type DomainCheck,
  type RegistrantContact,
  type Registration,
  type Workflow
} from "./registrar";

export const DOMAIN_SALES = {
  /** Our margin on Cloudflare's price, in basis points (1000 = 10%, as on
   *  every resold service), rounded up to the cent: one price per ending
   *  per year, for everyone */
  marginBps: 1000,
  /** The margin of domains bought before 2026-12-08 (margin_bps NULL):
   *  Cloudflare's + $3 a year, as agreed then, until legacyUntil; from then
   *  on + marginBps like every domain (the terms of 2027-02-01, §8) */
  legacyMarginCents: 300,
  legacyUntil: "2026-12-21T00:00:00Z",
  maxYears: 10,
  /** We charge the founder this many days before expiry (Cloudflare: about 30) */
  renewDays: 35,
  /** Not paid by this many days before expiry: auto-renew off, whatever
   *  happened (Cloudflare may charge from 30 days before) */
  autoRenewOffDays: 33,
  /** Auto-renew off without the founder choosing it (an import, Cloudflare's
   *  own state): the founder is told this many days before the end, once
   *  (remindAutoRenewOff) */
  offReminderDays: 60,
  /** A failed renewal still unpaid: the owner is reminded this many days
   *  before the end, once each (followFailedRenewals) */
  remindDays: [14, 3],
  /** A renewal failed because the wallet was short is retried by itself
   *  until this many days before the end; later only the owner's Retry
   *  (Cloudflare may not renew when auto-renew goes on that late) */
  retryStopDays: 7,
  /** An import whose own renewal price at Cloudflare is above this (USD
   *  cents a year, a premium name) isn't imported until the admin confirms
   *  it with renewalCostUsd: no surprise charge of hundreds of dollars */
  importPriceCheckCents: 10_000,
  /** A renewal whose Cloudflare fee is above the confirmed one
   *  (confirmedRenewalCost) + this, in basis points, is never charged by
   *  itself: the owner renews it by hand on the domain page (their click
   *  confirms the new price). Below it (a yearly price step): charged as usual */
  renewalCapBps: 1000,
  /** A registration this young is never taken as "not started" */
  followAfterMs: 5 * 60_000,
  /** ICANN: no transfer out in the first 60 days after registration */
  transferLockDays: 60,
  /** ICANN: the auth code within 5 days of the request */
  transferDays: 5,
  /** A transfer out request stops renewals here this long; older (it
   *  stalled): renewed as usual, and the owner alerted once per end date */
  transferOutDays: 30,
  /** Purchases a day per company (UTC), and checks of names */
  buysPerCompany: 3,
  checksPerCompany: 100,
  /** Stripe's Checkout page works this long (Stripe's minimum) */
  checkoutMinutes: 30,
  /** A paid registration that fails to start this many times is refunded */
  maxAttempts: 3
} as const;

/** A renewal payment's settle that still holds its claim after this long
 *  got stuck (the worker died half-way): taken over (settleRenewal) */
export const CLAIM_STALE_MS = 5 * 60_000;

export const PURCHASE_KIND = "domain_purchase";
/** A renewal the founder pays by hand (after a failed charge) */
export const RENEWAL_KIND = "domain_renewal";
/** The off-session renewal charge of the saved card */
export const RENEWAL_CHARGE_KIND = "domain_renewal_charge";
const KINDS = new Set([PURCHASE_KIND, RENEWAL_KIND, RENEWAL_CHARGE_KIND]);

export const DRA_URL = "https://www.cloudflare.com/domain-registration-agreement/";
export const REGISTRANT_RIGHTS_URL = "https://www.icann.org/resources/pages/benefits-2013-09-16-en";
/** What the founder agreed to, stored with the purchase: the DRA's address
 *  (at Openprovider: the registry's terms and its own agreement) and our
 *  purchase page's terms (bump when that text changes) */
export const AGREEMENT_VERSION = `${DRA_URL} + purchase-terms-2026-12-18`;
const agreementOf = (domain: string) => {
  const r = endingOf(domain);
  return r ? `${r.termsUrl} + ${OP_AGREEMENT.url} (${OP_AGREEMENT.changed}) + purchase-terms${r.ending.replace(".", "-")}-2026-12-22` : AGREEMENT_VERSION;
};
const DAY = 86_400_000;

// ---------- Names ----------

/** A name to buy: the registrable domain itself (mybakery.com, no www or
 *  other subdomain), ASCII. Any name that is free may be bought. */
export function cleanBuyName(input: unknown): { domain: string } | { error: string } {
  const n = normalizeHostname(input);
  if ("error" in n) return n;
  const h = n.hostname.replace(/^www\./, "");
  const p = parse(h);
  if (!p.domain || !p.isIcann || p.domain !== h || !p.domainWithoutSuffix) return { error: `Enter the domain itself, e.g. ${p.domain || "mybakery.com"}: no subdomain.` };
  if (h.split(".").some((l) => l.startsWith("xn--"))) return { error: "Only names in plain letters (a to z), digits and hyphens can be bought here." };
  return { domain: h };
}

/** Cents from Cloudflare's decimal string ("8.57"), or null. */
export function toCents(s: unknown): number | null {
  const n = Number(s);
  const c = Number.isFinite(n) ? Math.round(n * 100) : 0;
  return c > 0 ? c : null;
}

/** Cloudflare's standard renewal price of a domain's ending (USD cents a
 *  year): the domain check of a random free name with the same ending, as a
 *  purchase is priced. null when Cloudflare gives none. */
export async function endingRenewalCost(env: Env, sandbox: boolean, domain: string): Promise<{ cents: number; suffix: string } | null> {
  const suffix = parse(domain).publicSuffix;
  if (!suffix) return null;
  const probe = `op${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}.${suffix}`;
  const r = await checkDomains(env, sandbox, [probe]);
  const d = r.ok ? (r.result?.domains || []).find((x) => x.name.toLowerCase() === probe) : undefined;
  const cents = d?.registrable && d.pricing?.currency === "USD" && (!d.tier || d.tier === "standard") ? toCents(d.pricing.renewal_cost) : null;
  return cents ? { cents, suffix } : null;
}

export const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Cloudflare's price + our margin (marginBps of it, rounded up to the cent). */
export const withMargin = (costCents: number, bps: number = DOMAIN_SALES.marginBps) => costCents + Math.ceil((costCents * bps) / 10_000);

/** Cloudflare's price for `years` (conservative: the higher of the
 *  first-year and the renewal price, every year) and ours: one price a
 *  year (Cloudflare's + 10%) times the years. */
export function priceFor(regCents: number, renewCents: number, years: number) {
  const perYear = Math.max(regCents, renewCents);
  return { costCents: perYear * years, priceCents: withMargin(perYear) * years, renewalPriceCents: withMargin(renewCents) };
}

/** What a domain's yearly renewal costs the founder: Cloudflare's renewal
 *  price + the margin it was bought (or imported) with; one bought before
 *  2026-12-08 + $3 until DOMAIN_SALES.legacyUntil, + 10% from then. */
export function renewalPriceCents(r: Pick<RegRow, "renewal_cost_cents" | "margin_bps">, nowMs = Date.now()): number {
  if (r.margin_bps !== null && r.margin_bps !== undefined) return withMargin(r.renewal_cost_cents, r.margin_bps);
  return nowMs < Date.parse(DOMAIN_SALES.legacyUntil) ? r.renewal_cost_cents + DOMAIN_SALES.legacyMarginCents : withMargin(r.renewal_cost_cents);
}

/** The next renewal's price, for the pages and the AI: at the time it is
 *  charged (renewDays before the end), or now if that has passed. */
export function nextRenewalPriceCents(r: Pick<RegRow, "renewal_cost_cents" | "margin_bps" | "expires_at">, nowMs = Date.now()): number {
  const end = r.expires_at ? Date.parse(r.expires_at) : NaN;
  return renewalPriceCents(r, Number.isFinite(end) ? Math.max(nowMs, end - DOMAIN_SALES.renewDays * 86400_000) : nowMs);
}

/** Cloudflare's renewal fee the owner agreed to (USD cents a year): the one
 *  at the purchase or the import, or a higher one they paid by hand since. */
export const confirmedRenewalCost = (r: Pick<RegRow, "renewal_cost_cents" | "renewal_confirmed_cents">): number => r.renewal_confirmed_cents ?? r.renewal_cost_cents;

/** The renewal costs more than the confirmed price + renewalCapBps (a price
 *  increase at Cloudflare, a premium name): never charged without the
 *  owner's own click (checkRenewalPrices, runDomainRenewals). Fees, not our
 *  price: the margin is the same on both sides. */
export const overRenewalCap = (r: Pick<RegRow, "renewal_cost_cents" | "renewal_confirmed_cents">): boolean =>
  r.renewal_cost_cents > withMargin(confirmedRenewalCost(r), DOMAIN_SALES.renewalCapBps);

/** The day (YYYY-MM-DD) a domain's renewal is charged: renewDays before
 *  it ends (the card's charge and the wallet's debit alike). */
export const renewalChargeDay = (expiresAt: string): string => new Date(Date.parse(expiresAt) - DOMAIN_SALES.renewDays * DAY).toISOString().slice(0, 10);

/** The margin in words, for the AI and the pages. */
export const marginText = (domain: string) => `${registrarOf(domain)}'s price + ${DOMAIN_SALES.marginBps / 100}% (rounded up to the cent)`;

/** Why this buyer can't buy that name here whatever its price, or null:
 *  an ending not sold now (`who`: who says so, offSale), one not open to
 *  everyone yet (openproviderOpen), or one whose contract isn't signed. */
export async function notSold(env: Env, domain: string, userEmail: string | null | undefined, who?: string): Promise<string | null> {
  const off = offSale(domain, who);
  if (off) return off;
  if (!atOpenprovider(domain)) return null;
  if (!openproviderOpen(env, userEmail, domain)) return REASONS.extension_not_supported_via_api;
  // Our own people still can: so the owner can try it after signing
  if (!adminEmails(env).includes(String(userEmail || "").toLowerCase()) && (await contractMissing(env.DB, domain))) return REASONS.contract;
  return null;
}

/** Its ending was refused in the last day because our contract for it isn't
 *  signed (OP_NO_CONTRACT), and none of it was registered since: not sold,
 *  or each next buyer is charged and refunded. Openprovider doesn't say when
 *  it is signed, so after a day the next purchase finds out; one of our own
 *  accounts that goes well opens it at once. */
async function contractMissing(db: D1Database, domain: string, now = Date.now()): Promise<boolean> {
  return !!(await db
    .prepare(
      `SELECT 1 AS x FROM domain_registration f WHERE f.domain LIKE '%' || ?1 AND f.state IN ('failed', 'refunded') AND f.registering_at > ?2 AND instr(f.error, ?3) > 0
         AND NOT EXISTS (SELECT 1 FROM domain_registration r WHERE r.domain LIKE '%' || ?1 AND r.state = 'registered' AND r.sandbox = 0 AND r.imported_at IS NULL AND r.registering_at > f.registering_at) LIMIT 1`
    )
    .bind(endingOf(domain)!.ending, nowIso(now - DAY), CONTRACT_WHY)
    .first());
}
/** The most years a name can be bought for at once (Openprovider's endings: one) */
export const maxYears = (domain: string): number => (atOpenprovider(domain) ? 1 : DOMAIN_SALES.maxYears);

const REASONS: Record<string, string> = {
  domain_unavailable: "taken",
  domain_premium: "a premium name (sold at a higher price): not sold here",
  extension_not_supported_via_api: "this ending can't be bought here yet",
  extension_not_supported: "this ending can't be bought here",
  contract: "this ending can't be bought here right now, try again in a day or two",
  extension_disallows_registration: "this ending doesn't allow registration"
};

export type Quote =
  | { ok: true; available: true; domain: string; years: number; regCostCents: number; costCents: number; renewalCostCents: number; priceCents: number; renewalPriceCents: number }
  | { ok: true; available: false; domain: string; reason: string }
  | { ok: false; error: string };

function quoteOf(d: DomainCheck | undefined, domain: string, years: number): Quote {
  if (!d) return { ok: false, error: `${registrarOf(domain)} didn't answer for that name.` };
  if (!d.registrable) return { ok: true, available: false, domain, reason: REASONS[String(d.reason)] || "not available" };
  if (d.tier && d.tier !== "standard") return { ok: true, available: false, domain, reason: REASONS.domain_premium };
  const reg = toCents(d.pricing?.registration_cost);
  const ren = toCents(d.pricing?.renewal_cost);
  if (d.pricing?.currency !== "USD" || reg === null || ren === null) return { ok: true, available: false, domain, reason: "no price in USD for it" };
  const p = priceFor(reg, ren, years);
  return { ok: true, available: true, domain, years, regCostCents: reg, costCents: p.costCents, renewalCostCents: ren, priceCents: p.priceCents, renewalPriceCents: p.renewalPriceCents };
}

/** Availability and price now (domain-check: the registry's own answer). */
export async function quote(env: Env, domain: string, years: number, sandbox: boolean): Promise<Quote> {
  const r = await checkDomains(env, sandbox, [domain]);
  if (!r.ok) return { ok: false, error: r.error?.message || `${registrarOf(domain)} couldn't check that name.` };
  return quoteOf((r.result?.domains || []).find((d) => d.name.toLowerCase() === domain) || r.result?.domains?.[0], domain, years);
}

const ALT_ENDINGS = ["com", "net", "org", "co", "io", "app", "dev", "shop"];

/** Free names with the same label and other endings (one check). */
async function alternatives(env: Env, domain: string, sandbox: boolean): Promise<{ domain: string; priceUsd: number; renewalUsd: number }[]> {
  const label = parse(domain).domainWithoutSuffix;
  if (!label) return [];
  const names = ALT_ENDINGS.map((t) => `${label}.${t}`).filter((n) => n !== domain);
  const r = await checkDomains(env, sandbox, names);
  if (!r.ok) return [];
  return (r.result?.domains || [])
    .map((d) => quoteOf(d, d.name.toLowerCase(), 1))
    .filter((q): q is Extract<Quote, { available: true }> => q.ok && q.available)
    .map((q) => ({ domain: q.domain, priceUsd: q.priceCents / 100, renewalUsd: q.renewalPriceCents / 100 }));
}

// ---------- Rows ----------

export interface RegRow {
  id: string;
  domain: string;
  company_id: string;
  user_id: string;
  app_name: string;
  years: number;
  state: string;
  sandbox: number;
  cost_cents: number;
  renewal_cost_cents: number;
  price_cents: number;
  contact: string;
  agreed_at: string;
  agreed_version: string | null;
  agreed_ip: string | null;
  stripe_customer_id: string | null;
  checkout_session_id: string | null;
  payment_intent_id: string | null;
  payment_method_id: string | null;
  attempts: number;
  paid_at: string | null;
  registering_at: string | null;
  registered_at: string | null;
  expires_at: string | null;
  auto_renew: number | null;
  cf_status: string | null;
  error: string | null;
  refund_id: string | null;
  refunded_at: string | null;
  zone_id: string | null;
  connected_at: string | null;
  connect_error: string | null;
  renewal_paid_for: string | null;
  renewal_paid_pi: string | null;
  renewal_failed_for: string | null;
  checked_at: string | null;
  missing_since: string | null;
  oneclick_at?: string | null;
  card_label?: string | null;
  checkout_url?: string | null;
  card_gone_at?: string | null;
  transfer_requested_at: string | null;
  transfer_state: string | null;
  /** The client as registrant (the purchase page's choice): their email,
   *  lowercase (migration 0073; undefined before it) */
  registrant_email?: string | null;
  /** The proof that the registrant's email address was confirmed before the
   *  purchase (registrant-email.ts, migration 0181; null: bought before it,
   *  or imported): the address, when, and "link" or "sign-in" */
  registrant_confirmed_email?: string | null;
  registrant_confirmed_at?: string | null;
  registrant_confirmed_by?: string | null;
  /** A members transfer handed it over: the owner before (user id), and when */
  handed_over_from?: string | null;
  handed_over_at?: string | null;
  /** Moved into the registrar account and attached by the admin (migration 0093) */
  imported_at?: string | null;
  /** The owner turned auto-renew off (domains tool or page): kept off, never charged, until they turn it on */
  auto_renew_off_at?: string | null;
  /** Our margin in basis points; null: bought before 2026-12-08 (+$3 a year) */
  margin_bps?: number | null;
  /** Cloudflare's renewal fee the owner confirmed; null: renewal_cost_cents (migration 0111; confirmedRenewalCost) */
  renewal_confirmed_cents?: number | null;
  created_at: string;
  updated_at: string;
}

/** A query on migration 0073's columns before it is applied. */
const clientColumnsMissing = (e: unknown) => /no such column: .*(registrant_email|handed_over)/i.test(String((e as Error)?.message ?? e));

/** An INSERT with migration 0181's columns before it is applied. */
const proofColumnsMissing = (e: unknown) => /registrant_confirmed_/i.test(String((e as Error)?.message ?? e)) && /no (such )?column/i.test(String((e as Error)?.message ?? e));

const LIVE = `('checkout', 'paid', 'registering', 'registered')`;
const nowIso = (now = Date.now()) => new Date(now).toISOString();
/** Cloudflare's time in one form (renewals are keyed by the expiry: the
 *  same day must always be the same string), or null. */
export const isoOf = (v: unknown): string | null => {
  const t = typeof v === "string" && v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export async function getReg(db: D1Database, id: string): Promise<RegRow | null> {
  return db.prepare(`SELECT * FROM domain_registration WHERE id = ?`).bind(id).first<RegRow>();
}

/** The live row of a domain (any company), or null. */
export async function liveReg(db: D1Database, domain: string): Promise<RegRow | null> {
  return db.prepare(`SELECT * FROM domain_registration WHERE domain = ? AND state IN ${LIVE}`).bind(domain).first<RegRow>();
}

/** A company's domains bought here (not the checkouts never paid). */
export async function companyRegs(db: D1Database, companyId: string): Promise<RegRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM domain_registration WHERE company_id = ? AND state NOT IN ('checkout', 'expired') ORDER BY created_at DESC, rowid DESC LIMIT 50`)
    .bind(companyId)
    .all<RegRow>();
  return results || [];
}

/** The company's own live row of a domain, or its last one. */
export async function companyReg(db: D1Database, companyId: string, domain: string): Promise<RegRow | null> {
  return db
    .prepare(`SELECT * FROM domain_registration WHERE company_id = ? AND domain = ? AND state NOT IN ('checkout', 'expired') ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .bind(companyId, domain)
    .first<RegRow>();
}

async function addPayment(
  db: D1Database,
  p: { reg: RegRow; kind: "purchase" | "renewal" | "refund"; state: "succeeded" | "failed"; cents: number; cost?: number | null; pi?: string | null; forExpiry?: string | null; note?: string; taxCents?: number | null; payer?: string }
) {
  // Who paid (migration domain_payment_payer): the given payer (the wallet's owner), else
  // the registration's founder now; a refund: its charge's payer, and the VAT in it
  await db
    .prepare(
      `INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, cost_cents, payment_intent_id, for_expiry, note, tax_cents, created_at, user_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
         COALESCE(?10, CASE WHEN ?3 = 'refund' AND ?7 IS NOT NULL THEN (SELECT c.tax_cents FROM domain_payment c WHERE c.payment_intent_id = ?7 AND c.kind != 'refund' LIMIT 1) END), ?11,
         COALESCE(CASE WHEN ?3 = 'refund' AND ?7 IS NOT NULL THEN (SELECT c.user_id FROM domain_payment c WHERE c.payment_intent_id = ?7 AND c.kind != 'refund' AND c.user_id IS NOT NULL LIMIT 1) END, ?12))
       ON CONFLICT DO NOTHING`
    )
    .bind(`dp_${crypto.randomUUID()}`, p.reg.id, p.kind, p.state, p.cents, p.cost ?? null, p.pi ?? null, p.forExpiry ?? null, (p.note || "").slice(0, 200) || null, p.taxCents ?? null, nowIso(), p.payer ?? p.reg.user_id)
    .run();
}

// ---------- Views ----------

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : null);
const plusDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString();

/** A bought domain as the page and the AI show it. */
export function regView(r: RegRow, now = Date.now(), billing = false) {
  // ICANN's lock: not for country endings
  const lockUntil = r.registered_at && !atOpenprovider(r.domain) ? plusDays(r.registered_at, DOMAIN_SALES.transferLockDays) : null;
  const renewalPaid = !!r.expires_at && r.renewal_paid_for === r.expires_at;
  const renewalFailed = !!r.expires_at && r.renewal_failed_for === r.expires_at;
  // No card per domain (pricing v3): without one of its own (handed over,
  // imported, the card gone) the owner's wallet pays the renewal; every
  // domain from v3's billing part on
  const noCard = r.state === "registered" && !r.sandbox && (!r.payment_method_id || !!r.card_gone_at);
  const fromWallet = billing || noCard;
  return {
    domain: r.domain,
    state: r.state,
    sandbox: r.sandbox === 1 || undefined,
    years: r.years,
    ...(r.imported_at ? { imported: day(r.imported_at) } : { paidUsd: r.price_cents / 100 }),
    renewalPerYearUsd: nextRenewalPriceCents(r) / 100,
    // The client as registrant (bought for them): who the domain belongs to
    ...(r.registrant_email ? { registrant: `${r.registrant_email} (the business's owner)` } : {}),
    ...(r.handed_over_at ? { handedOver: day(r.handed_over_at) } : {}),
    registeredAt: day(r.registered_at),
    expiresAt: day(r.expires_at),
    autoRenew: r.auto_renew === null ? null : r.auto_renew === 1,
    cloudflareStatus: r.cf_status && !ownMark(r.cf_status) ? r.cf_status : undefined,
    // Ordered without an answer, its tries used up: not "Registering" for days
    ...(beingChecked(r) ? { checking: CHECKING } : {}),
    renewal:
      r.state !== "registered" || !r.expires_at
        ? undefined
        : renewalPaid
          ? `paid for ${day(r.expires_at)}`
          : renewalFailed
            ? `the charge failed: auto-renew is off, the domain ends ${day(r.expires_at)} unless renewed by hand`
            : transferringOut(r, now)
              ? "not charged: a transfer to another registrar was requested (the new registrar renews it)"
            : r.auto_renew === 1 && overRenewalCap(r)
              ? `${usd(nextRenewalPriceCents(r))}, up from ${usd(nextRenewalPriceCents({ ...r, renewal_cost_cents: confirmedRenewalCost(r) }))}: not charged until renewed by hand on the domain page (by ${day(plusDays(r.expires_at, -DOMAIN_SALES.autoRenewOffDays))}, else auto-renew goes off)`
              : r.auto_renew === 1
                ? `${usd(nextRenewalPriceCents(r))} ${fromWallet ? "paid from the owner's wallet" : "charged"} on ${renewalChargeDay(r.expires_at)}${fromWallet ? " (or the company's own card, if one was chosen)" : ""}`
                : "off",
    transferLockedUntil: lockUntil && Date.parse(lockUntil) > now ? day(lockUntil) : undefined,
    transferOut: r.transfer_state ? `${r.transfer_state} ${day(r.transfer_requested_at) || ""}`.trim() + (r.transfer_state === "requested" && !transferringOut(r, now) ? ": stalled, renews as usual" : "") : undefined,
    // Stalled (transferOutDays): the founder may ask again
    ...(r.state === "registered" && r.transfer_state === "requested" && !transferringOut(r, now) ? { transferStalled: true } : {}),
    connected: r.connected_at ? true : r.state === "registered" ? false : undefined,
    connectProblem: connectProblem(r, now),
    problem: r.state === "failed" || r.state === "refunded" ? failReason(r) : undefined,
    refunded: r.refunded_at ? day(r.refunded_at) : undefined
  };
}

// ---------- The founder's plan ----------

/** The company (every company may buy one: the purchase is paid on its own). */
export async function eligibility(env: Env, companyId: string): Promise<{ ok: true; company: Company } | { ok: false; error: string }> {
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ?`).bind(companyId).first<Company>();
  if (!company) return { ok: false, error: "No such company." };
  return { ok: true, company };
}

// ---------- checkDomain (name) ----------

/** checkDomain with a name: a domain bought here (its status), or whether
 *  it can be bought and our price, with the purchase page's link. */
export async function checkNameForAi(env: Env, o: { companyId: string; name: unknown; years?: number; origin: string; chatgpt?: boolean; owner?: boolean }) {
  const page = pageUrl(env, { slug: await companySlug(env.DB, o.companyId) }, o.origin);
  const raw = String(o.name ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "");
  const mine = raw ? await companyReg(env.DB, o.companyId, raw) : null;
  if (mine) {
    const v = regView(mine, Date.now(), pricingV3BillingOn(env));
    return {
      boughtHere: v,
      // (Its page sells renewals: not from ChatGPT, mcp-chatgpt.ts)
      ...(o.chatgpt ? {} : { page, note: "The founder sees the same on the page: dates, renewal, DNS records, transfer out." })
    };
  }
  if (!registrarConfigured(env)) return { error: "Buying domains isn't available yet." };
  const c = cleanBuyName(o.name);
  if ("error" in c) return { error: c.error };
  const years = Math.min(maxYears(c.domain), Math.max(1, Math.floor(Number(o.years) || 1)));
  const nl = endingOf(c.domain);
  if (nl) {
    const owner = await env.DB.prepare(`SELECT u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ email: string }>();
    const no = await notSold(env, c.domain, owner?.email, "OpenPolsia");
    if (no) return { domain: c.domain, available: false, reason: no };
  }
  const taken = await liveReg(env.DB, c.domain);
  if (taken) return { domain: c.domain, available: false, reason: "taken" };
  if (!(await reserveDailyLimit(env.DB, `domain_check:${o.companyId}`, DOMAIN_SALES.checksPerCompany))) {
    return { error: `Limit: ${DOMAIN_SALES.checksPerCompany} name checks a day. Try again tomorrow (UTC).` };
  }
  const q = await quote(env, c.domain, years, sandboxOn(env));
  if (!q.ok) return { error: q.error };
  if (!q.available) {
    const alts = await alternatives(env, c.domain, sandboxOn(env));
    return { domain: c.domain, available: false, reason: q.reason, ...(alts.length ? { freeAlternatives: alts } : {}) };
  }
  const needs = await holderNeeds(env, sandboxOn(env), c.domain);
  if (needs.extra) return { domain: c.domain, available: false, reason: REASONS.extension_not_supported_via_api };
  const el = await eligibility(env, o.companyId);
  const out = {
    ...(needs.minYears > years ? { minYears: needs.minYears } : {}),
    ...(nl?.companyOnly ? { holder: `sold to companies only${numbersAsked(c.domain) ? `: the page asks ${numbersAsked(c.domain)}` : ""}` } : {}),
    ...(nl?.before ? { registering: nl.before } : {}),
    ...(needs.organization ? { holder: "needs an organization in the holder's details: the company's name, or the holder's own full name" } : {}),
    domain: q.domain,
    available: true,
    years,
    priceUsd: q.priceCents / 100,
    renewalPerYearUsd: q.renewalPriceCents / 100,
    ...(taxOn(env) ? { vat: "Prices are excl. VAT: VAT is added at checkout where due (a business can enter its VAT id: EU reverse charge)." } : {}),
    registrar: `${registrarCompany(c.domain)} (in the registrant's name; OpenPolsia resells it)`
  };
  if (!el.ok) return { ...out, canBuy: false, why: el.error };
  if (o.chatgpt) return { ...out, canBuy: false, why: "Buying a domain isn't offered in ChatGPT." };
  const saved = await completeIdentity(env.DB, o.companyId);
  // Whose details, and the owner's other company: only to the owner (as whoami)
  const sameAs = saved && o.owner && (await getIdentity(env.DB, o.companyId))?.sameAs;
  const email = saved && (await registrantState(env, { userId: el.company.user_id, email: saved.email }));
  // Which card buyDomain would charge: said before the yes, to the owner only
  const card = o.owner && !sandboxOn(env) ? await savedCard(env, el.company.user_id, o.companyId) : null;
  const dead = !card && o.owner && !sandboxOn(env) ? await ownCard(env, el.company.user_id, o.companyId) : null;
  return {
    ...out,
    buyUrl: `${page}?buy=${encodeURIComponent(q.domain)}&years=${years}`,
    ...(dead ? { card: `${el.company.name}'s own card (${shownCard(dead.label) || "saved card"}) can't be charged, and no other card is used instead: they pay on the buyUrl page, or change that card on ${billingUrl(env)}.` } : {}),
    ...(card ? { card: `buyDomain charges ${whichCard(card, el.company.name)}: name it when you ask for their yes. Another card: they pay on the buyUrl page.` } : {}),
    // The registrant: the company's saved details (updateCompany identity), or the form on the page once
    registrant: saved ? `${sameAs ? `the same as ${sameAs}: ${holderName(saved)}` : "saved"}: the page shows them with one Buy button` : "not saved: the founder fills them in once on the page (or tell them to you: updateCompany identity)",
    ...(email ? { registrantEmail: email.confirmed ? "confirmed" : "not confirmed yet: buying first emails a link to the registrant's address, and goes on once it is clicked" } : {}),
    registrantChoice:
      "The page asks whose name it is in: the founder's, or the client's (the business's owner, when the founder builds it for someone: an agency, a friend). In the client's name, the client confirms their email address first (we email them a link when the founder chooses Buy), " + (nl ? "" : "Cloudflare may email them a link of its own after it (if so: click it within 15 days), ") + "and the domain comes along when the company is handed over to them (manageTeam invite with role owner); in the founder's name it stays theirs (a handover waits until support changes the registrant).",
    note:
      `Give the founder buyUrl: on that page (signed in) they ${saved ? "check the saved registrant details" : "enter the registrant's name and address (the domain is theirs)"}, choose whose name it is in, accept ${nl ? `the ${nl.ending} registry's terms` : "Cloudflare's registration agreement"} and pay. An email address not confirmed here before gets a link first. Nothing is bought until they pay. ` +
      `Price: ${marginText(c.domain)}, one price a year; not refundable once registered. Renews yearly: ${pricingV3BillingOn(env) ? "paid from the company owner's wallet (or the company's own card, if they chose one)" : "their card is charged"} ${DOMAIN_SALES.renewDays} days before expiry. After payment it is registered and put on the website by itself.`
  };
}

// ---------- The purchase ----------

/** The registrant contact from the form (or the API's names), or what's
 *  wrong: the company identity's checks (company-identity.ts). */
export function cleanContact(f: Record<string, unknown>): { contact: RegistrantContact } | { error: string } {
  const c = cleanIdentity(f);
  if ("error" in c) return c;
  return { contact: contactOf(c.identity) };
}

const holderName = (i: CompanyIdentity) => [i.name, i.organization].filter(Boolean).join(", ");

/** The registrant contact of a company identity. */
export function contactOf(i: CompanyIdentity): RegistrantContact {
  return { name: i.name, email: i.email, phone: i.phone, street: i.street, city: i.city, postalCode: i.postalCode, countryCode: i.country, state: i.state, ...(i.organization ? { organization: i.organization } : {}) };
}

/** A registrant contact as a company identity (saving it for next time). */
export function identityOf(c: RegistrantContact): CompanyIdentity {
  return { name: c.name, email: c.email, phone: c.phone, street: c.street, city: c.city, postalCode: c.postalCode, country: c.countryCode, state: c.state || "", ...(c.organization ? { organization: c.organization } : {}) };
}

export { STATE_HINT, normalizePhone };

export interface CheckoutInput {
  customer: string;
  cents: number;
  name: string;
  description: string;
  metadata: Record<string, string>;
  successUrl: string;
  cancelUrl: string;
  brand: Brand;
  /** A line above the pay button (e.g. the saved card was declined) */
  note?: string;
  /** Ticked on our page: the card is kept as this company's own (its name). Else it pays only this */
  saveCardFor?: string;
}

/** The Checkout Session of a purchase or a renewal by hand: card only, the
 *  card kept only when that was ticked (saveCardFor), an invoice. With STRIPE_TAX=1, Stripe Tax: the
 *  price excl. VAT (tax_behavior exclusive), automatic tax, the billing
 *  address required and saved on the customer (customer_update: the
 *  company's own, never the account's: company-card.ts), and a VAT id (EU reverse charge). */
export function checkoutParams(env: Pick<Env, "STRIPE_TAX">, o: CheckoutInput) {
  const tax = taxOn(env);
  return {
    mode: "payment" as const,
    customer: o.customer,
    payment_method_types: ["card"],
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: o.cents, product_data: { name: o.name }, ...(tax ? { tax_behavior: "exclusive" as const } : {}) } }],
    ...(tax
      ? {
          automatic_tax: { enabled: true },
          billing_address_collection: "required" as const,
          tax_id_collection: { enabled: true },
          customer_update: { address: "auto" as const, name: "auto" as const }
        }
      : {}),
    // (net_cents: vatOf)
    payment_intent_data: { metadata: tax ? { ...o.metadata, net_cents: String(o.cents) } : o.metadata, description: o.description, ...(o.saveCardFor ? { setup_future_usage: "off_session" as const } : {}) },
    // (save_card: what was ticked, for the same form sent again: sameAgain)
    metadata: { ...o.metadata, save_card: o.saveCardFor ? "1" : "0" },
    invoice_creation: { enabled: true, invoice_data: { description: o.description, metadata: o.metadata } },
    custom_text: { submit: { message: `${o.note ? o.note + " " : ""}Registered at ${registrarOf(o.metadata.domain || "")} in your name ${endingOf(o.metadata.domain || "")?.before ? "once its registry has approved it" : "right after payment"}. Not refundable once registered; refunded at once if registration fails. ${o.saveCardFor ? `This card is saved as ${o.saveCardFor}'s own: its later domains and renewals can be charged to it, never another company's.` : "This card pays only this and isn't saved."}`.slice(0, 1200) } },
    expires_at: Math.floor(Date.now() / 1000) + DOMAIN_SALES.checkoutMinutes * 60 + 60,
    success_url: o.successUrl,
    cancel_url: o.cancelUrl
  };
}

/** What Stripe does for domains, replaced in the checks (no network there). */
export const domainStripe = {
  /** Checkout's customer: the company's own, whose details it may change (company-card.ts) */
  customer: companyCustomer,
  /** A Checkout Session (checkoutParams): id and URL.
   *  With STRIPE_TAX=1, Stripe Tax: the price excl. VAT (tax_behavior
   *  exclusive), the billing address required and saved on the customer
   *  (renewals are taxed from it), a VAT id for EU reverse charge. */
  async checkout(env: Env, o: CheckoutInput): Promise<{ id: string; url: string }> {
    const s = await getStripe(env).checkout.sessions.create(checkoutParams(env, o) as any);
    return { id: s.id, url: s.url! };
  },
  /** An open Checkout as it was made: whether the card was to be kept (null:
   *  not said, a page from before this was written on it) and whether it can still be paid */
  async session(env: Env, sessionId: string): Promise<{ open: boolean; saves: boolean | null }> {
    const s = await getStripe(env).checkout.sessions.retrieve(sessionId);
    return { open: s.status === "open", saves: s.metadata?.save_card ? s.metadata.save_card === "1" : null };
  },
  async expire(env: Env, sessionId: string): Promise<void> {
    await getStripe(env).checkout.sessions.expire(sessionId);
  },
  /** A PaymentIntent as Stripe has it now. */
  async payment(env: Env, id: string): Promise<StripePayment> {
    return (await getStripe(env).paymentIntents.retrieve(id)) as unknown as StripePayment;
  },
  /** A saved card charged: off-session (a renewal, the founder away), or
   *  with the founder on our page (onSession: a one-click purchase; a card
   *  that needs 3D Secure answers requires_action, and Checkout takes over).
   *  vat: by an invoice, VAT on top of cents (invoice-charge.ts; off-session). */
  async charge(env: Env, o: { customer: string; paymentMethod: string; cents: number; description: string; metadata: Record<string, string>; key: string; onSession?: boolean; vat?: boolean }): Promise<StripePayment> {
    if (o.vat) return (await invoiceCharge(getStripe(env), o)) as unknown as StripePayment;
    const pi = await getStripe(env).paymentIntents.create(
      {
        amount: o.cents,
        currency: "usd",
        customer: o.customer,
        payment_method: o.paymentMethod,
        confirm: true,
        description: o.description,
        metadata: o.metadata,
        ...(o.onSession ? { payment_method_types: ["card"] } : { off_session: true })
      },
      { idempotencyKey: o.key }
    );
    return pi as unknown as StripePayment;
  },
  /** A PaymentIntent that won't be completed here (3D Secure needed: Checkout instead). */
  async cancel(env: Env, id: string): Promise<void> {
    await getStripe(env).paymentIntents.cancel(id);
  },
  async refund(env: Env, o: { paymentIntent: string; key: string }): Promise<{ id: string; status: string | null; amount?: number }> {
    const r = await getStripe(env).refunds.create({ payment_intent: o.paymentIntent, metadata: { op_kind: "domain_refund" } }, { idempotencyKey: o.key });
    return { id: r.id, status: r.status, amount: r.amount };
  },
};

/** The VAT in a domain's payment: said by the invoice charge, or what
 *  Checkout added to the price. Null: none known. */
const vatOf = (pi: StripePayment): number | null => {
  const m = pi.metadata || {};
  if (m.tax_cents) return Number(m.tax_cents) || 0;
  return m.net_cents ? Math.max(0, pi.amount_received - Number(m.net_cents)) : null;
};

/** Stripe Tax on domain payments (STRIPE_TAX=1, the same flag as the plans'). */
export function taxOn(env: Pick<Env, "STRIPE_TAX">): boolean {
  return env.STRIPE_TAX === "1";
}

export interface StripePayment {
  id: string;
  status: string;
  amount_received: number;
  currency: string;
  metadata: Record<string, string>;
  customer: string | null;
  payment_method: string | { id: string } | null;
  /** "off_session": the payer chose to keep the card (checkoutParams saveCardFor) */
  setup_future_usage?: string | null;
}

/** The card a payment at Checkout gave to its company: only when that was chosen */
const givenCard = (pi: StripePayment): string | null => (pi.setup_future_usage === "off_session" ? (typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id || null) : null);

/** confirm: nothing was bought, the registrant's address gets a link first (error says so) */
export type PurchaseResult = { ok: true; url: string } | { ok: false; error: string; confirm?: string };

const todayStart = (now = Date.now()) => new Date(now).toISOString().slice(0, 10) + "T00:00:00.000Z";

/** Purchases paid today (UTC): of one company, and of all. The caps count
 *  payments, not checkout pages opened. */
async function paidToday(db: D1Database, companyId: string, exceptId = ""): Promise<{ company: number; all: number }> {
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN company_id = ?1 THEN 1 ELSE 0 END), 0) AS company, COUNT(*) AS all_n FROM domain_registration
       WHERE paid_at >= ?2 AND sandbox = 0 AND id != ?3 AND state NOT IN ('refunded')`
    )
    .bind(companyId, todayStart(), exceptId)
    .first<{ company: number; all_n: number }>();
  return { company: Number(r?.company || 0), all: Number(r?.all_n || 0) };
}

/** A purchase id the page renders into its form: the row's id and the
 *  one-click payment's idempotency key, so a second click of the same form
 *  is the same purchase and the same payment. */
export const newPurchaseId = () => `dr_${crypto.randomUUID()}`;
const PURCHASE_ID = /^dr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A one-click payment started this recently blocks a new purchase of the name */
export const ONE_CLICK_BUSY_MS = 30 * 60_000;

/**
 * The purchase page's form (the founder signed in, the company theirs):
 * checks, caps, the price again (it must still be the price the page
 * showed), the registrant's email address confirmed (else a link to it and
 * nothing more), a row, then Stripe's Checkout page (its URL), or one click with
 * a saved card. The form's purchase id makes a repeated submit the same
 * purchase. Sandbox: no payment, registered at once.
 */
export async function startPurchase(
  env: Env,
  o: { userId: string; userEmail: string; companyId: string; form: Record<string, unknown>; origin: string; brand: Brand; ip?: string | null; agent?: boolean; yes?: boolean }
): Promise<PurchaseResult & { charged?: boolean; fallback?: boolean; spendId?: string; card?: string }> {
  if (!registrarConfigured(env)) return { ok: false, error: "Buying domains isn't available yet." };
  const el = await eligibility(env, o.companyId);
  if (!el.ok) return el;
  const c = cleanBuyName(o.form.domain);
  if ("error" in c) return { ok: false, error: c.error };
  const no = await notSold(env, c.domain, o.userEmail, o.brand.name);
  if (no) return { ok: false, error: `${c.domain} can't be bought: ${no}.` };
  if (o.agent && atOpenprovider(c.domain)) return { ok: false, error: "The founder buys this one on its page: the registry's terms are theirs to accept." };
  // A zone an admin gave another company by hand stays theirs: not sold
  if (atOpenprovider(c.domain) && (await env.DB.prepare(`SELECT 1 AS x FROM owned_zone WHERE zone = ? AND company_id != ? AND source != 'dns-move'`).bind(c.domain, o.companyId).first()))
    return { ok: false, error: `${c.domain} can't be bought: another company here runs its DNS.` };
  const years = Number(o.form.years);
  const most = maxYears(c.domain);
  if (!Number.isInteger(years) || years < 1 || years > most) return { ok: false, error: most === 1 ? `A ${endingOf(c.domain)?.ending} domain is bought for 1 year; it renews every year.` : `Years: 1 to ${most}.` };
  if (o.form.agree !== "1") return { ok: false, error: "Tick the box to accept the registration agreement." };
  const page = pageUrl(env, { slug: await companySlug(env.DB, o.companyId) }, o.origin);
  const doneUrl = (id: string, done = "paid") => `${page}?done=${done}&purchase=${encodeURIComponent(id)}`;
  // The founder's own click on our page: not while Stripe Tax is on (the
  // total would differ from the button). Their agent: also with Stripe Tax,
  // charged by an invoice with the VAT on top (invoice-charge.ts, as renewals)
  const oneClick = ((o.form.pay === "saved" && !taxOn(env)) || !!o.agent) && !sandboxOn(env);

  // Stripe's page for this purchase; the card kept only when its box is ticked
  const saves = o.form.save_card === "1";
  const toCheckout = async (id: string, cents: number, years: number, note?: string): Promise<string> => {
    const customer = await domainStripe.customer(env, { userId: o.userId, email: o.userEmail, companyId: o.companyId, company: el.company.name });
    const s = await domainStripe.checkout(env, {
      customer,
      cents,
      name: `Domain ${c.domain}, ${years} year${years > 1 ? "s" : ""}`,
      description: `Registration of ${c.domain} for ${years} year${years > 1 ? "s" : ""} (registrar: ${registrarCompany(c.domain)})`,
      metadata: purchaseMetadata(id, c.domain, o),
      successUrl: doneUrl(id),
      cancelUrl: `${page}?buy=${encodeURIComponent(c.domain)}&years=${years}`,
      brand: o.brand,
      ...(saves ? { saveCardFor: el.company.name } : {}),
      ...(note ? { note } : {})
    });
    await env.DB.prepare(`UPDATE domain_registration SET checkout_session_id = ?, checkout_url = ?, stripe_customer_id = ?, updated_at = ? WHERE id = ?`).bind(s.id, s.url, customer, nowIso(), id).run();
    return s.url;
  };

  // The same form sent again (a double click, a reload): the same purchase
  const formId = typeof o.form.purchase === "string" && PURCHASE_ID.test(o.form.purchase) ? o.form.purchase : null;
  if (formId) {
    const same = await getReg(env.DB, formId);
    if (same) {
      if (same.company_id !== o.companyId || same.domain !== c.domain) return { ok: false, error: "This purchase form is out of date: open the page again." };
      // A one-click payment of it: asked again with the same key, Stripe answers with the same payment
      if (same.state === "checkout" && same.oneclick_at && oneClick) {
        const card = await savedCard(env, o.userId, o.companyId);
        if (card) {
          const r = (await payWithSavedCard(env, { regId: same.id, card, cents: same.price_cents, metadata: purchaseMetadata(same.id, c.domain, o), domain: c.domain, years: same.years, vat: taxOn(env) })).status;
          if (r !== "fallback") return { ok: true, url: doneUrl(same.id, r === "paid" ? "paid" : "pending") };
        }
      }
      return sameAgain(env, same, doneUrl, { saves, again: () => toCheckout(same.id, same.price_cents, same.years) });
    }
  }

  // The registrant: the company identity saved before (one click), or the form
  let contact: { contact: RegistrantContact } | { error: string };
  if (o.form.use_saved === "1") {
    const saved = await completeIdentity(env.DB, o.companyId);
    contact = saved ? { contact: contactOf(saved) } : { error: "The saved company details are incomplete: fill in the form." };
  } else contact = cleanContact(o.form);
  if ("error" in contact) return { ok: false, error: contact.error };
  // The company's numbers, where the ending asks them: only for this purchase
  contact = { contact: { ...contact.contact, ...holderNumbers(c.domain, contact.contact.countryCode, { registration: o.form.registration_number, vat: o.form.vat_number }) } };
  // What the registry would refuse, before anything is paid
  const refused = atOpenprovider(c.domain)
    ? holderProblem(contact.contact, c.domain)
    : holderRefusal(c.domain, await holderNeeds(env, sandboxOn(env), c.domain), contact.contact, years);
  if (refused) return { ok: false, error: refused };
  // Whose name: the founder's (default), or the client's (the business's
  // owner, for an agency or a friend building it for them): then their email
  // is kept as the registrant's, and a transfer to them takes the domain along
  if (o.form.registrant !== undefined && o.form.registrant !== "self" && o.form.registrant !== "client") return { ok: false, error: "Choose whose name the domain is in: yours or the client's." };
  const registrantEmail = o.form.registrant === "client" ? contact.contact.email.trim().toLowerCase() : null;
  if (registrantEmail) {
    // The client's own address: not the founder's (also not from details
    // saved as the founder's), and not a mailbox whose mail comes into
    // OpenPolsia (the registrar's confirmation must reach the client)
    if (sameMailbox(registrantEmail, o.userEmail)) return { ok: false, error: `${registrantEmail} is your own address: for the client as registrant, use their details and their own email (or choose "Yours").` };
    // An address at the very name being bought: its DNS (and so its mail)
    // would be run here, by whoever runs this company (the purchase row
    // doesn't exist yet, so inboundMailboxRefusal can't see it)
    const at = registrantEmail.slice(registrantEmail.lastIndexOf("@") + 1);
    if (at === c.domain || at.endsWith("." + c.domain)) return { ok: false, error: `${registrantEmail} is at ${c.domain} itself, whose mail would run here: use an address the client reads outside OpenPolsia (their personal or existing work email).` };
    const inbound = await inboundMailboxRefusal(env.DB, registrantEmail, o.companyId);
    if (inbound) return { ok: false, error: inbound };
  }
  // The registrant's address is confirmed before anything is bought or
  // replaced (registrant-email.ts; also in the sandbox). Not known: no purchase
  const proof = await registrantProof(env, { userId: o.userId, email: contact.contact.email });
  if (proof && "error" in proof) return { ok: false, error: proof.error };
  const app = String(o.form.app || MAIN_APP).slice(0, 63);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(app)) return { ok: false, error: "Unknown app." };
  const sandbox = sandboxOn(env);

  // A checkout of this company for this name left open: replaced (and its
  // Stripe page closed, so it can't be paid as well). Not one whose one-click
  // payment is under way: that one may be paying right now
  const live = await liveReg(env.DB, c.domain);
  if (live && !(live.state === "checkout" && live.company_id === o.companyId)) {
    return { ok: false, error: live.company_id === o.companyId ? "This company has this domain already." : `${c.domain} is taken.` };
  }
  if (live?.oneclick_at && Date.now() - Date.parse(live.oneclick_at) < ONE_CLICK_BUSY_MS) {
    return { ok: false, error: `A payment for ${c.domain} is under way: this page shows it in a minute.` };
  }
  if (proof && live && live.id !== formId) await expireCheckout(env, live);

  if (!sandbox) {
    const n = await paidToday(env.DB, o.companyId);
    if (n.company >= DOMAIN_SALES.buysPerCompany) return { ok: false, error: `Limit: ${DOMAIN_SALES.buysPerCompany} domain purchases a day per company. Try again tomorrow (UTC).` };
    if (n.all >= DAILY_CAPS.domain_buy) return { ok: false, error: "Domain purchases are paused for today. Try again tomorrow." };
  }
  // Each opened purchase asks Cloudflare for the price: a limit per company
  if (!(await reserveDailyLimit(env.DB, `domain_checkout:${o.companyId}`, 20))) return { ok: false, error: "Limit: 20 purchase pages a day. Try again tomorrow (UTC)." };

  const q = await quote(env, c.domain, years, sandbox);
  if (!q.ok) return { ok: false, error: q.error };
  if (!q.available) return { ok: false, error: `${c.domain} can't be bought: ${q.reason}.` };
  // The price the page showed (the button said it): changed since, nothing is bought
  const shown = Number(o.form.price);
  if (o.form.price !== undefined && shown !== q.priceCents) return { ok: false, error: `The price of ${c.domain} changed: now ${usd(q.priceCents)} for ${years} year${years > 1 ? "s" : ""}. Check it and buy again.` };
  // Openprovider registers from our balance: too little, and nobody pays for a domain we can't register
  if (atOpenprovider(c.domain)) {
    const balance = await opBalance(env);
    if (balance === null || balance * 100 < q.costCents * 2) {
      if (balance !== null) await alertOwner(env, "openprovider_balance_buy", `Openprovider balance too low to sell ${c.domain}`, `<p>Top it up in the Openprovider control panel: the purchase was refused, nothing was charged.</p>`, 3600_000);
      return { ok: false, error: `${c.domain} can't be registered right now. Nothing was charged: try again later.` };
    }
  }

  let waits: string | null = null;
  if (!proof) {
    const asked = await askRegistrant(env, {
      email: contact.contact.email,
      userId: o.userId,
      company: el.company,
      domain: c.domain,
      years,
      client: !!registrantEmail,
      origin: o.origin,
      brand: o.brand,
      ip: o.agent ? null : o.ip || "unknown"
    });
    if ("error" in asked) return { ok: false, error: asked.error };
    waits = asked.emailed;
  }
  // "Save for next time" (off until they tick it): the company identity, once the
  // purchase is going ahead or waits for the registrant's click (a refused
  // address never replaces the saved details)
  if (o.form.use_saved !== "1" && o.form.save === "1") {
    await saveIdentity(env.DB, o.companyId, identityOf(contact.contact), "purchase").catch((e) => console.log("company identity not saved", String(e).slice(0, 120)));
  }
  if (waits) return { ok: false, error: waits, confirm: contact.contact.email };

  const id = formId || newPurchaseId();
  const now = nowIso();
  const insert = (kept: RegistrantProof | null) =>
    env.DB.prepare(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, agreed_version, agreed_ip, created_at, updated_at, margin_bps${registrantEmail ? ", registrant_email" : ""}${kept ? ", registrant_confirmed_email, registrant_confirmed_at, registrant_confirmed_by" : ""})
       VALUES (?, ?, ?, ?, ?, ?, 'checkout', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${registrantEmail ? ", ?" : ""}${kept ? ", ?, ?, ?" : ""})`
    )
      .bind(
        id,
        c.domain,
        o.companyId,
        o.userId,
        app,
        years,
        sandbox ? 1 : 0,
        q.costCents,
        q.renewalCostCents,
        q.priceCents,
        JSON.stringify(contact.contact),
        now,
        agreementOf(c.domain),
        (o.ip || "").slice(0, 64) || null,
        now,
        now,
        DOMAIN_SALES.marginBps,
        ...(registrantEmail ? [registrantEmail] : []),
        ...(kept ? [kept.email, kept.at, kept.by] : [])
      )
      .run();
  try {
    await insert(proof).catch((e) => {
      // Before migration 0181 only a proven sign-in gets here: bought as before
      if (!proofColumnsMissing(e)) throw e;
      return insert(null);
    });
  } catch (e) {
    // Before migration 0073: only in the founder's own name
    if (registrantEmail && clientColumnsMissing(e)) return { ok: false, error: "Registering in the client's name isn't switched on yet: choose your own name, or try again later." };
    if (/UNIQUE|constraint/i.test(String(e))) {
      // The same form sent twice at once: the other request made the row and goes on with it
      if (formId) {
        const other = await getReg(env.DB, formId);
        if (other?.company_id === o.companyId) {
          // Paying with the saved card: its page shows how it went. Checkout: wait a moment for its page, then go there too
          if (oneClick) return { ok: true, url: doneUrl(formId, "pending") };
          return sameAgain(env, other, doneUrl, { waitForCheckout: true });
        }
      }
      return { ok: false, error: `Someone is buying ${c.domain} right now. Try again in ${DOMAIN_SALES.checkoutMinutes} minutes.` };
    }
    throw e;
  }
  if (sandbox) {
    // The sandbox: the click is the payment (nothing is billed anywhere)
    const row = await env.DB.prepare(`UPDATE domain_registration SET state = 'paid', paid_at = ?1, updated_at = ?1 WHERE id = ?2 AND state = 'checkout' RETURNING *`).bind(nowIso(), id).first<RegRow>();
    if (row) await registerPaid(env, row);
    return { ok: true, url: doneUrl(id, "bought") };
  }
  const metadata = purchaseMetadata(id, c.domain, o);
  // Auto-charge (pricing v3, agent-spend.ts): the founder's agent buys on
  // the saved card off-session, within the founder's limits; above them,
  // or a card the bank refuses, the Checkout page below (a link for the
  // founder) and the answer says why
  let declined = false;
  let limitNote: string | null = null;
  if (o.agent) {
    const r = await reservePurchase(env.DB, { userId: o.userId, companyId: o.companyId, kind: "domain", ref: `domain:${id}`, what: `${c.domain} (${years} year${years > 1 ? "s" : ""})`, cents: q.priceCents, yes: o.yes });
    const card = r.ok ? await savedCard(env, o.userId, o.companyId) : null;
    const which = card ? whichCard(card, el.company.name) : undefined;
    if (r.ok && card) {
      // While Stripe Tax is on: by an invoice, the VAT on top (the limits count the price without it)
      const { status: paid, vatCents, noVat } = await payWithSavedCard(env, { regId: id, card, cents: q.priceCents, metadata, domain: c.domain, years, offSession: true, vat: taxOn(env) });
      if (paid === "paid") {
        await settleAgentPurchase(env.DB, r.id, "charged", { paidWith: "card" });
        await sendReceipt(env, r.id, { card: which, vatCents }).catch((e) => console.error("domain: receipt not sent", String(e).slice(0, 120)));
        return { ok: true, url: doneUrl(id), charged: true, spendId: r.id, card: which };
      }
      // Stripe didn't say: the reservation stays (it counts), the webhook settles the payment
      if (paid === "unknown") return { ok: true, url: doneUrl(id, "pending"), spendId: r.id, card: which };
      if (noVat) {
        // The VAT invoice couldn't be made: nothing charged, the founder pays on Stripe's page (it asks the address); we hear of it
        await settleAgentPurchase(env.DB, r.id, "fallback", { reason: "VAT invoice couldn't be made" });
        limitNote = "The VAT couldn't be worked out for the saved card: the founder pays on this page (Stripe asks the billing address there).";
        await alertOwner(env, `domain_buy_tax:${o.userId}`, `A domain bought by an AI went to Checkout (first: ${c.domain})`, `<p>Its VAT invoice couldn't be made (${escapeHtml(noVat)}); nothing was charged.</p>`, DAY).catch(() => null);
      } else {
        await settleAgentPurchase(env.DB, r.id, "fallback", { reason: "card declined or needs the founder's confirmation" });
        declined = true;
        limitNote = `${which} couldn't be charged (declined, or the bank wants the founder to confirm it). No other card was tried.`;
      }
    } else if (r.ok) {
      await settleAgentPurchase(env.DB, r.id, "fallback", { reason: "no saved card" });
      limitNote = "No card to charge (none saved, or the company's own card stopped working; no other was tried): the founder pays on this page.";
    } else limitNote = r.text;
  }
  // One click with a card saved from an earlier purchase (the founder's
  // click on our page, never a tool call; not while Stripe Tax is on: the
  // total would differ from the button). Declined or 3D Secure: Stripe's
  // Checkout page instead. Any other Stripe trouble: the payment's status
  // is unknown, the webhook settles it (no second payment is started)
  if (oneClick && !o.agent) {
    const card = await savedCard(env, o.userId, o.companyId);
    if (card) {
      const r = (await payWithSavedCard(env, { regId: id, card, cents: q.priceCents, metadata, domain: c.domain, years })).status;
      if (r === "paid") return { ok: true, url: doneUrl(id) };
      if (r === "unknown") return { ok: true, url: doneUrl(id, "pending") };
      declined = true;
    }
  }
  try {
    const url = await toCheckout(id, q.priceCents, years, declined ? "Your saved card couldn't be charged (declined, or it needs your confirmation): pay here." : undefined);
    return { ok: true, url, ...(o.agent ? { fallback: true, ...(limitNote ? { error: limitNote } : {}) } : {}) } as PurchaseResult;
  } catch (e) {
    console.error("domain checkout failed", String((e as Error)?.message || e).slice(0, 200));
    await env.DB.prepare(`UPDATE domain_registration SET state = 'expired', error = 'checkout failed', updated_at = ? WHERE id = ? AND state = 'checkout' AND oneclick_at IS NULL`).bind(nowIso(), id).run();
    return { ok: false, error: "Stripe's payment page couldn't be made. Try again in a minute." };
  }
}

/**
 * Auto-charge (pricing v3): the founder's agent buys a domain itself, on
 * the owner's saved card, in the owner's own name from the company's saved
 * details, within the limits (agent-spend.ts). The answer says plainly
 * whether it was charged, or gives the founder Stripe's page and why.
 * yes: they said yes in the chat to this name, years and price, above
 * their limit for one purchase (confirm-in-chat.ts).
 */
export async function agentBuyDomain(
  env: Env,
  o: { userId: string; userEmail: string; companyId: string; domain: string; years: number; origin: string; brand: Brand; price?: number; yes?: boolean }
): Promise<Record<string, unknown>> {
  // The registry's terms are the holder's own to accept, on the page
  const name = cleanBuyName(o.domain);
  if ("error" in name) return { error: name.error };
  const no = await notSold(env, name.domain, o.userEmail, "OpenPolsia");
  if (no) return { error: `${name.domain} can't be bought: ${no}.` };
  if (atOpenprovider(name.domain)) return { bought: false, url: `${pageUrl(env, { slug: await companySlug(env.DB, o.companyId) }, o.origin)}?buy=${encodeURIComponent(name.domain)}`, why: `A ${endingOf(name.domain)?.ending} domain is bought on its page: the founder accepts the registry's terms there.`, note: "Nothing was charged. Give the founder this link." };
  const saved = await completeIdentity(env.DB, o.companyId);
  const sameAs = saved && (await getIdentity(env.DB, o.companyId))?.sameAs;
  // The owner's details of another company: maybe this one is a client's, and a
  // registered domain is not refundable. Said first; saved here, it buys. (yes: they already said yes to the name, confirm-in-chat.ts)
  if (sameAs && !o.yes)
    return {
      bought: false,
      why: `This company has no details of its own: the domain would be registered to ${holderName(saved)}, the same as ${sameAs}.`,
      note: "Nothing was charged. Ask the founder if that is right (is the company a client's? then in the client's name: the buyUrl page). On their yes: updateCompany identity with those details (whoami companyIdentity) for this company, then buy again.",
      buyUrl: `${pageUrl(env, { slug: await companySlug(env.DB, o.companyId) }, o.origin)}?buy=${encodeURIComponent(name.domain)}&years=${o.years}`
    };
  if (!saved) return { error: "The company's details (registrant: name, address, phone, email) are incomplete: updateCompany identity first, or give the founder buyUrl." };
  const r = await startPurchase(env, {
    userId: o.userId,
    userEmail: o.userEmail,
    companyId: o.companyId,
    form: { domain: o.domain, years: String(o.years), agree: "1", use_saved: "1", ...(o.price !== undefined ? { price: String(o.price) } : {}) },
    origin: o.origin,
    brand: o.brand,
    ip: "agent",
    agent: true,
    yes: o.yes
  });
  if (!r.ok && r.confirm) return { bought: false, waitsForEmail: r.confirm, note: `Nothing was bought or charged. The registrant's address ${r.confirm} must be confirmed first: we emailed a link there (it works ${CONFIRM_DAYS} days). Tell the founder; once it is clicked, buy again the same way. Another address: updateCompany identity.` };
  if (!r.ok) return { error: r.error };
  if (r.charged) return { bought: o.domain, years: o.years, charged: true, status: r.url, card: r.card, note: "Charged to the card named here (tell the founder which); a receipt was emailed. It is registered and put on the website by itself in a few minutes (domainStatus price shows it). " + registrarMayEmail("the registrant") };
  if (r.fallback) return { bought: false, url: r.url, why: (r as { error?: string }).error || "The founder pays on this page.", note: "Nothing was charged. Give the founder this link (Stripe's page) and say why in one line." };
  return { bought: o.domain, charged: "pending", status: r.url, ...(r.card ? { card: r.card } : {}), note: "The payment is being confirmed by Stripe: domainStatus price shows when it is registered." };
}

/** The same purchase form sent again: paid or settled, its page; a
 *  Checkout page still open, back to it (Stripe's page for this purchase:
 *  one Checkout per purchase); a one-click payment, its page ("being
 *  confirmed"); else (timed out) a fresh page is needed. */
async function sameAgain(env: Env, row: RegRow, doneUrl: (id: string, done?: string) => string, o: { waitForCheckout?: boolean; saves?: boolean; again?: () => Promise<string> } = {}): Promise<PurchaseResult> {
  if (row.state !== "checkout" && row.state !== "expired") return { ok: true, url: doneUrl(row.id) };
  if (row.oneclick_at) return { ok: true, url: doneUrl(row.id, "pending") };
  let cur: RegRow | null = row;
  // The other click may still be making its Checkout page: a moment
  for (let i = 0; o.waitForCheckout && cur && !cur.checkout_url && cur.state === "checkout" && i < 10; i++) {
    await new Promise((r) => setTimeout(r, 300));
    cur = await getReg(env.DB, row.id);
  }
  const open = cur && cur.state === "checkout" && cur.checkout_url && Date.now() - Date.parse(cur.created_at) < DOMAIN_SALES.checkoutMinutes * 60_000;
  if (open && o.again) return changedChoice(env, cur!, doneUrl, o.saves === true, o.again);
  if (open) return { ok: true, url: cur!.checkout_url! };
  return { ok: false, error: "This purchase page timed out: nothing was paid. Open the page again to buy." };
}

/** The form of an open Checkout sent again: the same page, unless "save this
 *  card" was changed. Then that page is closed at Stripe first and a new one
 *  made, so one purchase never has two that can be paid. */
async function changedChoice(env: Env, row: RegRow, doneUrl: (id: string, done?: string) => string, saves: boolean, again: () => Promise<string>): Promise<PurchaseResult> {
  const old = row.checkout_session_id!;
  const later = { ok: false as const, error: "Stripe isn't available right now, so your choice about the card couldn't be changed. Nothing was paid. Try again in a minute." };
  let s: { open: boolean; saves: boolean | null };
  try {
    s = await domainStripe.session(env, old);
  } catch {
    return later;
  }
  if (!s.open) return { ok: true, url: doneUrl(row.id) };
  if (s.saves === saves) return { ok: true, url: row.checkout_url! };
  // One request does it (Stripe's "expired" event of the old page no longer finds the purchase by it)
  const mine = await env.DB.prepare(`UPDATE domain_registration SET checkout_session_id = NULL, checkout_url = NULL, updated_at = ? WHERE id = ? AND state = 'checkout' AND checkout_session_id = ? RETURNING id`).bind(nowIso(), row.id, old).first();
  if (!mine) return sameAgain(env, (await getReg(env.DB, row.id)) ?? row, doneUrl, { waitForCheckout: true });
  const back = () => env.DB.prepare(`UPDATE domain_registration SET checkout_session_id = ?, checkout_url = ? WHERE id = ? AND checkout_session_id IS NULL`).bind(old, row.checkout_url!, row.id).run();
  try {
    await domainStripe.expire(env, old);
  } catch {
    // Paid at this very moment, or Stripe didn't answer: the old page stays the purchase's
    await back();
    return (await domainStripe.session(env, old).catch(() => null))?.open === false ? { ok: true, url: doneUrl(row.id) } : later;
  }
  try {
    return { ok: true, url: await again() };
  } catch (e) {
    console.error("domain checkout again failed", String((e as Error)?.message || e).slice(0, 200));
    await env.DB.prepare(`UPDATE domain_registration SET state = 'expired', error = 'checkout failed', updated_at = ? WHERE id = ? AND state = 'checkout'`).bind(nowIso(), row.id).run();
    return { ok: false, error: "Stripe's payment page couldn't be made. Nothing was paid. Open the page again to buy." };
  }
}

function purchaseMetadata(id: string, domain: string, o: { companyId: string; userId: string }) {
  return { op_kind: PURCHASE_KIND, registration_id: id, domain, company_id: o.companyId, user_id: o.userId };
}

export interface SavedCard {
  customer: string;
  paymentMethod: string;
  /** "Visa •••• 4242", or "your saved card" */
  label: string;
  /** The company's own card (given at Checkout for it), else the account's (the wallet's) */
  own: boolean;
}

/** A card as the founder and their AI hear it before a yes: which one, and whose */
export const whichCard = (c: Pick<SavedCard, "label" | "own">, company: string) => (c.own ? `${company}'s own card (${c.label})` : `the account's main card (${c.label})`);

/** The card that pays for this company: its own (company-stripe.ts ownCard), else the
 *  account's main card, the usage wallet's. Never a card given for another
 *  company. Its own card is gone at Stripe: null (Checkout asks), not
 *  another card. */
export async function savedCard(env: Env, userId: string, companyId: string): Promise<SavedCard | null> {
  const own = await ownCard(env, userId, companyId);
  if (own?.gone) return null;
  if (own) {
    let label = shownCard(own.label);
    if (!label) {
      label = await walletStripe.cardLabel(env, own.paymentMethod).catch(() => null);
      if (label) await env.DB.prepare(`UPDATE ${own.chosenAt ? "company_card" : "domain_registration"} SET card_label = ? WHERE payment_method_id = ? AND card_label IS NULL`).bind(label, own.paymentMethod).run();
    }
    return { customer: own.customer, paymentMethod: own.paymentMethod, label: label || "your saved card", own: true };
  }
  const w = await walletCard(env, userId);
  return w && { ...w, label: w.label || "your saved card", own: false };
}

/** Pay a purchase with the saved card, the founder on our page (one
 *  PaymentIntent per purchase: its id is the idempotency key). "paid":
 *  settled at once, as the webhook would; "fallback": the card was declined
 *  or needs 3D Secure, nothing charged (Checkout instead); "unknown": Stripe
 *  didn't say (a timeout, an error of its own): the webhook settles it. */
async function payWithSavedCard(
  env: Env,
  o: { regId: string; card: SavedCard; cents: number; metadata: Record<string, string>; domain: string; years: number; offSession?: boolean; vat?: boolean }
): Promise<{ status: "paid" | "fallback" | "unknown"; vatCents?: number; noVat?: string }> {
  await env.DB.prepare(`UPDATE domain_registration SET stripe_customer_id = ?, oneclick_at = COALESCE(oneclick_at, ?) WHERE id = ?`).bind(o.card.customer, nowIso(), o.regId).run();
  let pi: StripePayment;
  try {
    pi = await domainStripe.charge(env, {
      customer: o.card.customer,
      paymentMethod: o.card.paymentMethod,
      cents: o.cents,
      description: `Registration of ${o.domain} for ${o.years} year${o.years > 1 ? "s" : ""} (registrar: ${registrarCompany(o.domain)})`,
      metadata: o.metadata,
      key: `domain-buy-${o.regId}`,
      onSession: !o.offSession,
      ...(o.vat ? { vat: true } : {})
    });
  } catch (e) {
    const err = e as { type?: string; code?: string; param?: string; message?: string };
    // Only a definite refusal is certain (nothing was charged): the card's own
    // (declined, needs authentication), or a card Stripe can't use (deleted,
    // detached, of another customer: the same test as the wallet's and the renewals')
    const gone = err?.type === "StripeInvalidRequestError" && (err.param === "payment_method" || ["resource_missing", "payment_method_unactivated", "payment_method_not_available"].includes(String(err.code)));
    // The VAT invoice couldn't be made (no address to go by, say): nothing was charged and it is voided
    const noInvoice = !!(e as { notCharged?: boolean })?.notCharged && err?.type !== "StripeIdempotencyError";
    // By an invoice: it was voided on the same test (invoice-charge.ts), nothing charged
    const refusedOnInvoice = !!o.vat && walletCardUnusable(err);
    if (err?.type === "StripeCardError" || gone || noInvoice || refusedOnInvoice) {
      console.log("domain one-click refused, to Checkout", String(err.code || "").slice(0, 60));
      await env.DB.prepare(`UPDATE domain_registration SET oneclick_at = NULL WHERE id = ?`).bind(o.regId).run();
      // A card that's gone isn't offered again
      if (gone) await cardGone(env.DB, o.card.paymentMethod);
      return { status: "fallback", ...(noInvoice && !refusedOnInvoice && !gone && err?.type !== "StripeCardError" ? { noVat: String(err?.code || err?.message || "unknown").slice(0, 120) } : {}) };
    }
    console.error("domain one-click payment status unknown", String(err?.message || e).slice(0, 200));
    return { status: "unknown" };
  }
  if (pi.status === "succeeded") {
    await settlePurchase(env, o.regId, pi.id).catch((e) => console.error("domain purchase paid, settle left to the webhook", String((e as Error)?.message || e).slice(0, 200)));
    const vat = vatOf(pi);
    return { status: "paid", ...(o.vat && vat ? { vatCents: vat } : {}) };
  }
  if (pi.status === "processing") return { status: "unknown" };
  // requires_action (3D Secure) or requires_payment_method: nothing charged; this one is cancelled, Checkout takes over
  await domainStripe.cancel(env, pi.id).catch(() => null);
  await env.DB.prepare(`UPDATE domain_registration SET oneclick_at = NULL WHERE id = ?`).bind(o.regId).run();
  return { status: "fallback" };
}

/** A checkout nobody finished: closed at Stripe (best effort), marked expired. */
async function expireCheckout(env: Env, row: RegRow): Promise<void> {
  if (row.checkout_session_id && !row.sandbox) {
    await domainStripe.expire(env, row.checkout_session_id).catch((e) => console.log("domain checkout expire failed", String(e).slice(0, 120)));
  }
  await env.DB.prepare(`UPDATE domain_registration SET state = 'expired', updated_at = ? WHERE id = ? AND state = 'checkout'`).bind(nowIso(), row.id).run();
}

// ---------- Stripe's webhook ----------

/**
 * The domain events of OpenPolsia's own Stripe webhook (stripe.ts runs this
 * first): true when the event was a domain's (handled).
 */
export async function handleDomainSaleEvent(env: Env, event: { type: string; data: { object: any } }): Promise<boolean> {
  const o = event.data.object || {};
  const kind = String(o.metadata?.op_kind || "");
  if (!registrarConfigured(env)) {
    // Nothing set up (no token or registrar account): every event is someone
    // else's, and the tables may not exist yet. But a domain's own event
    // without the setup (the account id gone, say) must not be acknowledged:
    // thrown, so the webhook answers 500 and Stripe sends it again
    if (!KINDS.has(kind)) return false;
    await alertOwner(
      env,
      "domain_not_configured",
      "Domain payments arrive, but CF_REGISTRAR_TOKEN or CF_REGISTRAR_ACCOUNT_ID is missing",
      `<p>A Stripe event for a domain (${escapeHtml(event.type)}) can't be handled: set CF_REGISTRAR_TOKEN and CF_REGISTRAR_ACCOUNT_ID again. Stripe retries the event for 3 days.</p>`,
      3600_000
    ).catch(() => false);
    throw new Error("domain sales not configured");
  }
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (!KINDS.has(kind)) return false;
      const pi = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
      if (pi && o.payment_status === "paid") {
        if (kind === PURCHASE_KIND) await settlePurchase(env, String(o.metadata.registration_id || ""), pi);
        else if (kind === RENEWAL_KIND) await settleRenewal(env, String(o.metadata.registration_id || ""), pi, String(o.metadata.for_expiry || ""));
      }
      return true;
    }
    case "checkout.session.expired": {
      if (!KINDS.has(kind)) return false;
      if (kind === PURCHASE_KIND) {
        await env.DB.prepare(`UPDATE domain_registration SET state = 'expired', updated_at = ? WHERE id = ? AND state = 'checkout' AND checkout_session_id = ?`)
          .bind(nowIso(), String(o.metadata.registration_id || ""), String(o.id))
          .run();
      }
      return true;
    }
    case "payment_intent.succeeded": {
      if (!KINDS.has(kind)) return false;
      if (kind === PURCHASE_KIND) await settlePurchase(env, String(o.metadata.registration_id || ""), String(o.id));
      else await settleRenewal(env, String(o.metadata.registration_id || ""), String(o.id), String(o.metadata.for_expiry || ""));
      return true;
    }
    case "payment_intent.payment_failed": {
      if (!KINDS.has(kind)) return false;
      if (kind === RENEWAL_CHARGE_KIND) {
        const row = await getReg(env.DB, String(o.metadata.registration_id || ""));
        if (row) await renewalFailed(env, row, String(o.last_payment_error?.code || o.last_payment_error?.decline_code || "declined"));
      } else if (kind === PURCHASE_KIND && o.metadata.registration_id) {
        // An agent purchase whose answer was unknown: failed, so it no
        // longer counts against the founder's monthly limit
        await env.DB.prepare(`UPDATE agent_purchase SET status = 'failed', updated_at = ? WHERE ref = ? AND status = 'pending'`)
          .bind(nowIso(), `domain:${String(o.metadata.registration_id)}`)
          .run()
          .catch(() => null);
      }
      return true;
    }
    case "charge.refunded":
    case "charge.dispute.created": {
      // A refund we didn't make, or a dispute: the domain stays registered
      // (Cloudflare doesn't refund us); the owner decides
      const pi = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
      if (!pi) return false;
      const pay = await env.DB.prepare(`SELECT registration_id FROM domain_payment WHERE payment_intent_id = ? AND kind IN ('purchase', 'renewal') LIMIT 1`)
        .bind(pi)
        .first<{ registration_id: string }>()
        .catch(() => null);
      if (!pay) return false;
      const row = await getReg(env.DB, pay.registration_id);
      const ours = await env.DB.prepare(`SELECT 1 FROM domain_payment WHERE payment_intent_id = ? AND kind = 'refund' LIMIT 1`).bind(pi).first().catch(() => null);
      // Refunded in full by hand while it has no answer: closed, never ordered
      const closed = row && event.type === "charge.refunded" && !ours && o.refunded === true && (await closeRefundedOrder(env, row.id, "refunded by hand in Stripe", { id: String(o.refunds?.data?.[0]?.id || o.id || "manual"), cents: Number(o.amount_refunded) || row.price_cents, pi }));
      if (closed) {
        await alertOwner(
          env,
          `domain_closed:${row.id}`,
          `Domain ${row.domain}: refunded by hand, the order is closed`,
          `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}): ${escapeHtml(pi)} was refunded in Stripe while the order had no answer. It is closed: not looked for, ordered or emailed about any more. If ${registrarOf(row.domain)} lists it later, the daily check names it as a domain without a row here.</p>`,
          60_000
        );
        return true;
      }
      if (row && !(event.type === "charge.refunded" && ours)) {
        await alertOwner(
          env,
          `domain_${event.type}:${row.id}:${pi}`,
          `Domain ${row.domain}: ${event.type === "charge.refunded" ? "a payment was refunded" : "a payment is disputed"}`,
          `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}): ${escapeHtml(event.type)} on ${escapeHtml(pi)}. The domain stays registered; decide whether to turn auto-renew off at ${registrarOf(row.domain)}.</p>`,
          60_000
        );
      }
      return true;
    }
  }
  return false;
}

/** A purchase paid (the PaymentIntent read back from Stripe): marked paid
 *  once, whichever event comes first, then registered. Over the day's caps
 *  (counted at payment): refunded. */
export async function settlePurchase(env: Env, regId: string, paymentIntent: string): Promise<void> {
  const row = await getReg(env.DB, regId);
  if (!row || row.sandbox) return;
  const pi = await domainStripe.payment(env, paymentIntent);
  if (pi.metadata?.registration_id !== row.id || pi.status !== "succeeded" || pi.currency !== "usd" || pi.amount_received < row.price_cents) {
    if (pi.status === "succeeded") await alertOwner(env, `domain_pay_mismatch:${row.id}`, `Domain ${row.domain}: payment doesn't match`, `<p>${escapeHtml(paymentIntent)}: ${pi.amount_received} ${escapeHtml(pi.currency)} for ${row.price_cents} usd cents. Not registered; refund by hand.</p>`, 60_000);
    return;
  }
  // A purchase by the founder's agent whose payment Stripe confirmed only now: charged, its receipt (once)
  const spend = await env.DB.prepare(`UPDATE agent_purchase SET status = 'charged', paid_with = 'card', updated_at = ? WHERE ref = ? AND status = 'pending' RETURNING id`)
    .bind(nowIso(), `domain:${row.id}`)
    .first<{ id: string }>()
    .catch(() => null);
  const pm = typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id || null;
  if (spend) {
    const card = await savedCard(env, row.user_id, row.company_id).catch(() => null);
    const company = card?.paymentMethod === pm ? await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(row.company_id).first<{ name: string }>() : null;
    await sendReceipt(env, spend.id, { vatCents: vatOf(pi) || undefined, card: card && company ? whichCard(card, company.name) : null }).catch(() => false);
  }
  const now = nowIso();
  const day0 = todayStart();
  // Paid today (UTC), this one left out: of this company, and of all (the caps, counted in the claim itself)
  const PAID_TODAY = `SELECT COUNT(*) FROM domain_registration WHERE paid_at >= ?6 AND sandbox = 0 AND state != 'refunded' AND id != ?5`;
  let claimed: RegRow | null = null;
  try {
    // 'expired': a checkout replaced or timed out at our side but paid anyway.
    // The caps are part of the claim (one statement): two payments at once
    // can't both take the last place of the day
    claimed = await env.DB.prepare(
      `UPDATE domain_registration SET state = 'paid', paid_at = ?1, payment_intent_id = ?2, payment_method_id = COALESCE(?3, payment_method_id), stripe_customer_id = COALESCE(?4, stripe_customer_id), updated_at = ?1
       WHERE id = ?5 AND state IN ('checkout', 'expired') AND refund_id IS NULL
         AND (${PAID_TODAY} AND company_id = ?7) < ?8
         AND (${PAID_TODAY}) < ?9
       RETURNING *`
    )
      .bind(now, pi.id, givenCard(pi), pi.customer, row.id, day0, row.company_id, DOMAIN_SALES.buysPerCompany, DAILY_CAPS.domain_buy)
      .first<RegRow>();
  } catch (e) {
    if (!/UNIQUE|constraint/i.test(String(e))) throw e;
    // Paid for a name another checkout holds now: the money goes back. The
    // row is 'failed' with its PaymentIntent, so a refund that fails now is
    // tried again by the tick
    const failed = await env.DB.prepare(`UPDATE domain_registration SET state = 'failed', payment_intent_id = ?1, paid_at = ?2, error = 'paid twice', updated_at = ?2 WHERE id = ?3 AND refund_id IS NULL RETURNING *`)
      .bind(pi.id, now, row.id)
      .first<RegRow>();
    if (failed) await refundPurchase(env, failed, "the domain was being bought in another checkout", { force: true });
    return;
  }
  if (!claimed) {
    // Not claimed while still unpaid at our side: the day's caps were full
    const over = await env.DB.prepare(
      `UPDATE domain_registration SET state = 'failed', payment_intent_id = ?1, paid_at = ?2, updated_at = ?2 WHERE id = ?3 AND state IN ('checkout', 'expired') AND refund_id IS NULL RETURNING *`
    )
      .bind(pi.id, now, row.id)
      .first<RegRow>();
    if (!over) {
      // Paid already with ANOTHER payment (a one-click charge and then its
      // Checkout fallback both went through): this second one goes back,
      // once (keyed by it), and the owner hears of it
      const cur = await getReg(env.DB, row.id);
      if (cur?.payment_intent_id && cur.payment_intent_id !== pi.id) {
        const seen = await env.DB.prepare(`SELECT 1 AS x FROM domain_payment WHERE payment_intent_id = ? AND kind = 'refund' LIMIT 1`).bind(pi.id).first();
        if (seen) return;
        const r = await refundOnce(env, pi.id, `domain-refund-second-${pi.id}`);
        if (r.ok) await addPayment(env.DB, { reg: cur, kind: "refund", state: "succeeded", cents: r.cents ?? pi.amount_received, pi: pi.id, note: "a second payment for the same purchase" });
        await alertOwner(
          env,
          `domain_second_payment:${pi.id}`,
          `Domain ${cur.domain}: a second payment for one purchase ${r.ok ? "was refunded" : "WASN'T refunded: refund it by hand"}`,
          `<p>${escapeHtml(pi.id)} (${pi.amount_received} usd cents) paid the purchase ${escapeHtml(cur.id)} again; it counts with ${escapeHtml(cur.payment_intent_id)}.</p>`,
          60_000
        );
      }
      return;
    }
    const n = await paidToday(env.DB, over.company_id, over.id);
    const why = n.company >= DOMAIN_SALES.buysPerCompany ? `the limit of ${DOMAIN_SALES.buysPerCompany} domains a day per company was reached` : "domain purchases are paused for today";
    await env.DB.prepare(`UPDATE domain_registration SET error = ? WHERE id = ?`).bind(why, over.id).run();
    return refundPurchase(env, { ...over, error: why }, why, { force: true });
  }
  await addPayment(env.DB, { reg: claimed, kind: "purchase", state: "succeeded", cents: pi.amount_received, cost: claimed.cost_cents, pi: pi.id, taxCents: vatOf(pi) });
  // The card they ticked to keep, as this company's own
  const given = givenCard(pi);
  // (a page opened before each company had its own customer: on the account's. Then only the row has it, as one given before)
  const accounts = given && (await env.DB.prepare(`SELECT 1 AS x FROM user_billing WHERE stripe_customer_id = ?`).bind(pi.customer).first());
  if (given && pi.customer && !accounts) await saveOwnCard(env.DB, { companyId: claimed.company_id, userId: claimed.user_id, customer: pi.customer, paymentMethod: given, label: await walletStripe.cardLabel(env, given).catch(() => null) });
  // The plan again, at payment (it may have ended while the page was open)
  const el = await eligibility(env, claimed.company_id);
  if (!el.ok) return refundPurchase(env, claimed, `the company can't buy domains now: ${el.error}`);
  await registerPaid(env, claimed);
}

/** Transient Cloudflare answers: nothing was decided, try again later. */
const transient = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/**
 * Register a paid domain (state paid -> registering, claimed once). The
 * name and price are checked again first: gone, or Cloudflare's price above
 * what was paid for, means a refund. 201: registered; 202: the cron follows.
 * Called by the webhook and the 15-minute tick only.
 */
export async function registerPaid(env: Env, row: RegRow): Promise<void> {
  const now = nowIso();
  const c = await env.DB.prepare(`UPDATE domain_registration SET state = 'registering', registering_at = ?1, attempts = attempts + 1, missing_since = NULL, updated_at = ?1 WHERE id = ?2 AND state = 'paid' RETURNING *`)
    .bind(now, row.id)
    .first<RegRow>();
  if (!c) return;
  const sandbox = c.sandbox === 1;
  // Tried enough (Cloudflare unreachable, or no workflow came of it)
  if (c.attempts > DOMAIN_SALES.maxAttempts) return giveUp(env, c, c.error || `${registrarOf(c.domain)} didn't register it`);
  const later = async (why: string) => {
    // Nothing started at Cloudflare: back to paid, the tick tries again
    await env.DB.prepare(`UPDATE domain_registration SET state = 'paid', error = ?, updated_at = ? WHERE id = ? AND state = 'registering'`).bind(why.slice(0, 300), nowIso(), c.id).run();
  };
  // Paid on a checkout from before its ending went off sale
  const off = offSale(c.domain);
  if (off) return giveUp(env, c, off);
  const q = await quote(env, c.domain, c.years, sandbox);
  if (!q.ok) return later(q.error);
  // Gone or dearer: on a later try it may be gone because an earlier try
  // registered it after all (giveUp asks Cloudflare first)
  if (!q.available) return giveUp(env, c, `${c.domain} is no longer available (${q.reason})`);
  // (a price in euros moves a little with the day's rate: that is ours)
  if (q.costCents > c.cost_cents + (atOpenprovider(c.domain) ? Math.ceil(c.cost_cents * 0.03) : 0)) return giveUp(env, c, `${registrarOf(c.domain)}'s price went up (${usd(q.costCents)} instead of ${usd(c.cost_cents)})`);
  const contact = JSON.parse(c.contact) as RegistrantContact;
  // Paid on a page from before its ending's rules were asked (or they changed)
  const cant = atOpenprovider(c.domain) ? null : holderRefusal(c.domain, await holderNeeds(env, sandbox, c.domain), contact, c.years);
  if (cant) return giveUp(env, c, cant.replace(/\.$/, ""));
  // (a zone made for this purchase: its own to remove when it fails, dropZone)
  const madeZone = (id: string) => env.DB.prepare(`UPDATE domain_registration SET zone_id = ? WHERE id = ?`).bind(id, c.id).run();
  const r = await registerDomain(env, sandbox, { domain: c.domain, years: c.years, contact, madeZone });
  // Since when its zone isn't ready: from the first try that said so, not from
  // the payment (the tries before may have been about something else)
  let zoneSince = c.cf_status?.startsWith(ZONE_SINCE) ? c.cf_status.slice(ZONE_SINCE.length) : null;
  if (r.error?.code === ZONE_NEW && !c.cf_status) {
    zoneSince = now;
    await env.DB.prepare(`UPDATE domain_registration SET cf_status = ? WHERE id = ? AND cf_status IS NULL`).bind(ZONE_SINCE + now, c.id).run();
  } else if (r.error?.code !== ZONE_NEW && zoneSince) {
    await env.DB.prepare(`UPDATE domain_registration SET cf_status = NULL WHERE id = ? AND cf_status = ?`).bind(c.id, c.cf_status).run();
  }
  if (r.ok && r.result) {
    // Registered, so nobody had it: what other companies left on the name
    // goes now. Still busy: not yet, the registry can refuse it (connecting
    // does the same once it is registered)
    if (!sandbox && atOpenprovider(c.domain) && r.result.state === "succeeded") await releaseClaims(env, c, { until: new Date(Date.now() + 3600_000).toISOString(), again: false }).catch((e) => console.log("claims not released yet", String(e).slice(0, 120)));
    return afterWorkflow(env, c, r.result);
  }
  // Its zone is new: nothing was asked yet, so this try doesn't count
  // (after a day it does: the zone can't be made)
  if (r.error?.code === ZONE_NEW && (!c.paid_at || Date.now() - Date.parse(c.paid_at) < DAY)) {
    // (the next try normally finds it: an hour on, something is wrong with it)
    if (zoneSince && Date.now() - Date.parse(zoneSince) > ZONE_LATE_MS)
      await alertOwner(
        env,
        `domain_zone:${c.id}`,
        `Domain ${c.domain}: paid, its DNS zone isn't ready after an hour`,
        `<p>${escapeHtml(c.domain)} (company ${escapeHtml(c.company_id)}) was paid on ${escapeHtml(c.paid_at || "?")}; its zone was first tried on ${escapeHtml(zoneSince)}. Nothing is asked at Openprovider until its zone has an address: ${escapeHtml(r.error.message || "")}</p><p>Look at the zone in the registrar's Cloudflare account, and whether CF_REGISTRAR_TOKEN may still edit DNS. Tried again every 15 minutes; after a day the founder is refunded.</p>`,
        DAY
      );
    await env.DB.prepare(`UPDATE domain_registration SET attempts = attempts - 1 WHERE id = ? AND state = 'registering'`).bind(c.id).run();
    return later(r.error.message || "its DNS zone is new");
  }
  // Unreachable, 5xx, 408, 429: it may have started, or not; the tick reads
  // its status (after followAfterMs) before anything else. Never a refund here.
  if (transient(r.status)) {
    // Closed meanwhile (refunded by hand, closeRefundedOrder): nothing to say or write
    const cur = await env.DB.prepare(`SELECT state FROM domain_registration WHERE id = ?`).bind(c.id).first<{ state: string }>();
    if (cur?.state !== "registering") return;
    if (r.error?.code !== undefined && OP_NO_BALANCE.has(r.error.code))
      await alertOwner(env, "openprovider_balance_buy", `Openprovider balance too low: ${c.domain} is paid, not registered`, `<p>Top it up in the Openprovider control panel. Tried ${DOMAIN_SALES.maxAttempts} times, about 15 minutes apart, then the founder is refunded.</p>`, 3600_000);
    else if (atOpenprovider(c.domain))
      await alertOwner(env, `domain_first_try:${c.id}`, `Domain ${c.domain}: paid, not registered yet`, `<p>${escapeHtml(r.error?.message || "Openprovider gave no answer")}. Looked for and tried again about every 15 minutes, ${DOMAIN_SALES.maxAttempts} times. Then the founder is refunded if the name is still free; if it is taken, or can't be checked, it may be ours: you get another email.</p>`, DAY);
    // A clear no: nothing started there, so no look for it first (followRegistration)
    if (opNotStarted(r.error?.code)) return later(r.error!.message || "not registered yet");
    // No clear answer: it may be registered after all, so its zone stays
    if (r.error?.code === undefined) await env.DB.prepare(`UPDATE domain_registration SET zone_id = NULL WHERE id = ? AND state = 'registering'`).bind(c.id).run();
    await env.DB.prepare(`UPDATE domain_registration SET error = ?, updated_at = ? WHERE id = ? AND state = 'registering'`).bind((r.error?.message || "no answer").slice(0, 300), nowIso(), c.id).run();
    return;
  }
  // Ours to solve, not the founder's: they hear that, the owner what to do
  if (atOpenprovider(c.domain) && r.error?.code === OP_NO_CONTRACT) {
    const { ending } = endingOf(c.domain)!;
    await alertOwner(env, `openprovider_contract:${ending}`, `Openprovider: our contract for ${ending} isn't signed`, `<p>${escapeHtml(c.domain)} (company ${escapeHtml(c.company_id)}) was paid and refused for it, so it is refunded. ${SIGN_CONTRACT} Founders can't buy ${ending} for a day now; then the next one who does is refused the same way, until it is signed. Signed: buy one from an account of ours (ADMIN_EMAILS), that opens it at once.</p>`, DAY);
    return giveUp(env, c, `our own contract for ${ending} domains ${CONTRACT_WHY}`);
  }
  // 409 and other refusals: giveUp asks whether it is ours anyway first
  return giveUp(env, c, r.error?.message || `${registrarOf(c.domain)} refused the registration`);
}

/** Marks of our own in cf_status, of an order at Openprovider before it has a
 *  status there: no clear answer came to it; its zone isn't ready since then. */
const NO_ANSWER = "no_answer";
const ZONE_SINCE = "zone_since:";
const ownMark = (s: string) => s === NO_ANSWER || s.startsWith(ZONE_SINCE);
/** The admin refunds an order that really got no answer (POST
 *  /admin/api/domains/order-close): as an automatic refund (refundPurchase:
 *  Stripe, the founder's email), so it is never closed unpaid. */
export async function refundLostOrder(env: Env, domain: string): Promise<RegRow | null> {
  const row = await env.DB.prepare(`SELECT * FROM domain_registration WHERE domain = ? AND state IN ('paid', 'registering') AND cf_status = ? AND sandbox = 0 ORDER BY created_at DESC LIMIT 1`).bind(domain, NO_ANSWER).first<RegRow>();
  if (!row) return null;
  await refundPurchase(env, row, "we couldn't find out whether the registrar registered it, so we stopped and refunded it");
  return getReg(env.DB, row.id);
}

/** An order without an answer whose tries are used up: we look whether it is
 *  ours (giveUp), so the founder reads that, not "Registering" */
export const beingChecked = (r: Pick<RegRow, "state" | "cf_status" | "attempts">): boolean => (r.state === "paid" || r.state === "registering") && r.cf_status === NO_ANSWER && r.attempts >= DOMAIN_SALES.maxAttempts;
export const CHECKING = "We ordered it and got no clear answer, so we are checking with the registrar whether it was registered. You aren't charged twice: if it isn't yours, your payment is refunded.";

/**
 * An order that really got no answer from the registrar (cf_status
 * no_answer: paid or registering, looked for and not found; beingChecked is
 * one of these), whose founder was refunded in full by hand in Stripe
 * (charge.refunded). Closed: not looked at, alerted or ordered again. Null:
 * no such order (one waiting for our balance, say, isn't closed this way).
 */
export async function closeRefundedOrder(env: Env, rowId: string, how: string, refund: { id: string; cents: number; pi: string }): Promise<RegRow | null> {
  const now = nowIso();
  const closed = await env.DB.prepare(
    `UPDATE domain_registration SET state = 'refunded', error = ?1, refund_id = COALESCE(?2, refund_id), refunded_at = ?3, missing_since = NULL, updated_at = ?3
     WHERE id = ?4 AND state IN ('paid', 'registering') AND cf_status = ?5 RETURNING *`
  )
    .bind(`not registered: ${how}`.slice(0, 300), refund?.id ?? null, now, rowId, NO_ANSWER)
    .first<RegRow>();
  if (closed) await addPayment(env.DB, { reg: closed, kind: "refund", state: "succeeded", cents: refund.cents, pi: refund.pi, note: how });
  return closed;
}

/** In the reason of a purchase that failed on our own contract (failReason, contractMissing) */
export const CONTRACT_WHY = "isn't signed yet: that is our mistake, nothing is wrong with your details";

/**
 * The registration won't happen: but a call was made, so first ask
 * Cloudflare whether the domain is in our account after all (registered by
 * an earlier try): then it is registered, not refunded. When Cloudflare
 * can't say (not exactly a 404), nothing is decided: the tick asks again.
 * At Openprovider, after an order without an answer: a name that is taken
 * now may be ours, only not listed yet. Never refunded then: the owner looks,
 * and the tick goes on looking for it.
 */
async function giveUp(env: Env, row: RegRow, why: string): Promise<void> {
  if (row.attempts >= 1) {
    const g = await getRegistration(env, row.sandbox === 1, row.domain);
    // (asked for, not active yet: the tick follows it)
    if (g.ok && g.result && atOpenprovider(row.domain) && g.result.status === "registration_pending") return;
    if (g.ok && g.result) return onRegistered(env, row, g.result);
    if (g.status !== 404) {
      await env.DB.prepare(`UPDATE domain_registration SET error = ?, updated_at = ? WHERE id = ?`).bind(`${why} (not refunded yet: ${registrarOf(row.domain)} didn't say whether it is registered)`.slice(0, 300), nowIso(), row.id).run();
      return;
    }
    if (atOpenprovider(row.domain) && row.cf_status === NO_ANSWER) {
      const q = await quote(env, row.domain, row.years, row.sandbox === 1);
      if (!q.ok || !q.available) {
        await env.DB.prepare(`UPDATE domain_registration SET error = ?, updated_at = ? WHERE id = ?`).bind(`${why} (not refunded: an order got no answer, so it may be ours)`.slice(0, 300), nowIso(), row.id).run();
        // (one key: at most a day apart, whichever it is)
        await alertOwner(
          env,
          `domain_maybe_ours:${row.id}`,
          q.ok ? `Domain ${row.domain}: paid, taken now, and maybe ours` : `Domain ${row.domain}: paid, maybe ours, and its name can't be checked`,
          `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}): we ordered it at Openprovider and got no answer. ${
            q.ok ? "The name is taken now, and our account doesn't list it." : `Whether the name is free can't be checked now (${escapeHtml(q.error)}), and our account doesn't list it.`
          } So it isn't refunded by itself, and the founder reads that we are checking.</p><p>Look in the Openprovider control panel, or ask their support. Is it ours: nothing to do once the list shows it, we look again about every half hour. Is it someone else's: refund the payment in Stripe${
            row.payment_intent_id ? ` (${escapeHtml(row.payment_intent_id)})` : ""
          } and tell the founder: the refund closes the order, nothing is checked, emailed or ordered for it after that. Or let us refund it the usual way (Stripe, and the founder's email), which closes it too: POST /admin/api/domains/order-close {"domain": "${escapeHtml(row.domain)}"}.</p>`,
          DAY
        );
        return;
      }
    }
  }
  return refundPurchase(env, row, why);
}

async function afterWorkflow(env: Env, row: RegRow, w: Workflow): Promise<void> {
  if (w.state === "succeeded") return onRegistered(env, row, w.context?.registration);
  if (w.state === "failed" || w.state === "blocked") return giveUp(env, row, String(w.error?.message || `registration ${w.state}`));
  // Taken by Openprovider: if it is gone later, the registry refused it
  // (followRegistration), and asking again would pay for it again.
  // 'waiting': it waits for something of ours; 'requested': the registry has
  // it. Never back from that one, so the founder hears it once
  if (atOpenprovider(row.domain)) {
    const asked = w.state === "in_progress";
    const first = await env.DB.prepare(`UPDATE domain_registration SET cf_status = ?1 WHERE id = ?2 AND state = 'registering' AND COALESCE(cf_status, '') NOT IN ('requested', ?1) RETURNING id`)
      .bind(asked ? "requested" : "waiting", row.id)
      .first();
    const before = endingOf(row.domain)?.before;
    // Takes days, or waits for the holder
    if (first && before && asked)
      await emailFounder(env, row, `${row.domain} is being registered`, [`Your payment is in and the registration is asked for at ${registrarCompany(row.domain)}.`, before, `We email you when it is registered. The domain page: ${DOMAIN_PAGE}`], `domain-requested-${row.id}`);
  }
  if (w.state === "action_required") {
    await alertOwner(
      env,
      `domain_action:${row.id}`,
      `Domain ${row.domain}: ${registrarOf(row.domain)} needs an action`,
      `<p>The registration of ${escapeHtml(row.domain)} waits for an action at ${registrarCompany(row.domain)}. ${escapeHtml(w.error?.message || "")}</p><p>Do it, or refund the founder (the purchase stays "registering" until then).</p>`,
      DAY
    );
  }
  // pending, in_progress, action_required: the tick reads the status again
}

/**
 * A registration that is running (the 15-minute tick only): read its
 * workflow. "Not started" only when Cloudflare says exactly 404 for both the
 * workflow and the registration, and the try is older than followAfterMs
 * (a webhook's own call may still be on its way); then it is tried again.
 * Any other answer (5xx, a timeout) decides nothing. At Openprovider it is
 * "not there" only when two runs in a row don't find it (missing_since: the
 * first one; a run that finds it starts over): one it took is refunded then,
 * one whose answer got lost ordered again.
 */
export async function followRegistration(env: Env, row: RegRow, now = Date.now()): Promise<void> {
  if (row.state !== "registering") return;
  const sandbox = row.sandbox === 1;
  const s = await registrationStatus(env, sandbox, row.domain);
  // Nothing final after a day (or the days its registry takes): the owner looks
  const stuck = async () => {
    if (!row.registering_at || now - Date.parse(row.registering_at) <= DAY * (endingOf(row.domain)?.days || 1)) return;
    await alertOwner(env, `domain_stuck:${row.id}`, `Domain ${row.domain}: registration stuck`, `<p>Registering since ${escapeHtml(row.registering_at)}. Check it at ${registrarOf(row.domain)}; refund the founder if it isn't there.</p>`, DAY);
  };
  if (s.ok && s.result) {
    if (row.missing_since) await env.DB.prepare(`UPDATE domain_registration SET missing_since = NULL WHERE id = ? AND state = 'registering'`).bind(row.id).run();
    if (s.result.state === "pending" || s.result.state === "in_progress") await stuck();
    return afterWorkflow(env, row, s.result);
  }
  const old = !!row.registering_at && now - Date.parse(row.registering_at) > DOMAIN_SALES.followAfterMs;
  if (s.status === 404 && old) {
    const g = await getRegistration(env, sandbox, row.domain);
    if (g.ok && g.result) return onRegistered(env, row, g.result);
    if (g.status !== 404) return;
    if (atOpenprovider(row.domain)) {
      if (!row.missing_since) {
        await env.DB.prepare(`UPDATE domain_registration SET missing_since = ? WHERE id = ? AND state = 'registering' AND missing_since IS NULL`).bind(nowIso(now), row.id).run();
        return;
      }
      // (another run at the same moment isn't a second look)
      if (now - Date.parse(row.missing_since) < DOMAIN_SALES.followAfterMs) return;
      if (row.cf_status === "requested" || row.cf_status === "waiting") return refundPurchase(env, row, `${registrarOf(row.domain)} took the request, then the registry didn't register it`);
    }
    // (its order has no outcome we know of, also when we were cut off in the
    // middle: remembered for good, so a name that is taken then isn't refunded
    // blind, giveUp)
    const back = await env.DB.prepare(`UPDATE domain_registration SET state = 'paid', cf_status = COALESCE(?4, cf_status), updated_at = ?1 WHERE id = ?2 AND state = 'registering' AND registering_at = ?3 RETURNING *`)
      .bind(nowIso(now), row.id, row.registering_at, atOpenprovider(row.domain) ? NO_ANSWER : null)
      .first<RegRow>();
    if (back) await registerPaid(env, back);
    return;
  }
  await stuck();
}

/** The domain page: only finishes a registration Cloudflare says succeeded
 *  (never registers, retries or refunds). */
export async function peekRegistration(env: Env, row: RegRow): Promise<void> {
  if (row.state !== "registering") return;
  const s = await registrationStatus(env, row.sandbox === 1, row.domain);
  if (s.ok && s.result?.state === "succeeded") await onRegistered(env, row, s.result.context?.registration);
}

/** Registered: dates, the founder told, then connected to the company.
 *  When the row isn't registering anymore (refunded meanwhile, say), the
 *  domain is on our card without a live purchase: the owner hears of it. */
async function onRegistered(env: Env, row: RegRow, reg?: Partial<Registration>): Promise<void> {
  const sandbox = row.sandbox === 1;
  // (Its date says whether nobody had the name before: asked for when it isn't there)
  const full = reg?.expires_at && isoOf(reg.created_at) ? reg : { ...reg, ...(await getRegistration(env, sandbox, row.domain)).result };
  const now = nowIso();
  // Marked as being connected with the state: cut off after this, the tick goes on.
  // registering_at: until now, so the day connecting is tried again counts from
  // here (a slow ending is registered days after it was paid or asked for)
  const turn = sandbox ? null : newTurn(row.company_id, Date.now());
  const done = await env.DB.prepare(
    `UPDATE domain_registration SET state = 'registered', registered_at = COALESCE(registered_at, ?1), expires_at = ?2, auto_renew = ?3, cf_status = ?4, connect_error = ?6, error = NULL, missing_since = NULL, registering_at = ?7, checked_at = ?1, updated_at = ?1
     WHERE id = ?5 AND state = 'registering' RETURNING *`
  )
    .bind(isoOf(full.created_at) || now, isoOf(full.expires_at), full.auto_renew === false ? 0 : 1, full.status || "active", row.id, turn, now)
    .first<RegRow>();
  if (!done) {
    const cur = await getReg(env.DB, row.id);
    if (cur?.state !== "registered") {
      await alertOwner(
        env,
        `domain_orphan:${row.id}`,
        `Domain ${row.domain} is registered ${atOpenprovider(row.domain) ? "in our Openprovider account" : "on our card"}, but its purchase is ${cur?.state || "gone"}`,
        `<p>${registrarOf(row.domain)} registered ${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}), while our purchase row is "${escapeHtml(cur?.state || "missing")}"${cur?.refund_id ? `, refunded (${escapeHtml(cur.refund_id)})` : ""}. Decide: charge the founder again, or turn auto-renew off at the registrar.</p>`,
        60_000
      );
    }
    return;
  }
  // We asked for auto-renew; if it didn't stick, ask again (renewals are charged before Cloudflare's)
  if (full.auto_renew === false && !sandbox) {
    const a = await setAutoRenew(env, false, done.domain, true);
    if (a.ok) await env.DB.prepare(`UPDATE domain_registration SET auto_renew = 1 WHERE id = ?`).bind(done.id).run();
  }
  const connected = turn ? await connectNew(env, done, turn, full.created_at) : null;
  await emailFounder(
    env,
    done,
    `${done.domain} is yours`,
    [
      // The body doesn't name the domain (the subject does): spam filters
      // read the domains in the body, and one registered minutes ago is on
      // Spamhaus's ZRD list (domain-setup.ts NEW_DOMAIN_QUIET_MS)
      `It is registered in your name at ${registrarCompany(done.domain)} until ${day(done.expires_at) || "next year"}.`,
      atOpenprovider(done.domain) ? endingOf(done.domain)!.after || "" : registrarMayEmail(done.registrant_email ? "the client" : "you"),
      connected?.ok
        ? `It is being put on your ${done.app_name === MAIN_APP ? "website" : `app ${done.app_name}`}${connected.other ? " now, with and without www" : " now"}: that takes ${endingOf(done.domain)?.live || "minutes"}. Your AI can check it (domainStatus).`
        : connected
          ? `It isn't on your website yet: ${connected.error} We try again every 15 minutes for a day. After that, ask your AI to set it up (setupDomain).`
          : "",
      `It renews every year: ${pricingV3BillingOn(env) ? "we take the renewal from your usage wallet (auto-recharge tops it up from your card), or charge this company's own card if you chose one," : "we charge your card"} ${DOMAIN_SALES.renewDays} days before it ends. The domain page: ${DOMAIN_PAGE}`
    ].filter(Boolean),
    `domain-registered-${done.id}`
  );
}

// A purchase being connected, in its connect_error (cleared at the end):
// "connecting <company> <since> <id>" is a turn: one job at a time works on
// a domain, and only who holds the turn writes. "retry <company> <why>": it
// failed, the tick tries again. Both name the company, so neither counts
// once the registration has moved to another one. Any other text is the
// error of a connect that isn't tried again (a move, an import).
const TURN = "connecting ";
const RETRY = "retry ";
/** A turn this old was cut off */
const TURN_STALE_MS = 15 * 60_000;
const newTurn = (companyId: string, now: number) => `${TURN}${companyId} ${nowIso(now)} ${crypto.randomUUID()}`;

/** connect_error in words, for the founder. */
export function connectProblem(r: Pick<RegRow, "company_id" | "connect_error">, now = Date.now()): string | undefined {
  const e = r.connect_error;
  if (!e) return undefined;
  if (e.startsWith(TURN)) {
    const [, company, since] = e.split(" ");
    if (company !== r.company_id) return undefined;
    return now - Date.parse(since) < 2 * TURN_STALE_MS ? "It is being set up now." : "It isn't set up yet.";
  }
  if (!e.startsWith(RETRY)) return e;
  const mine = `${RETRY}${r.company_id} `;
  return e.startsWith(mine) ? e.slice(mine.length) : undefined;
}

/** A job works on its connection right now. */
export const connectRuns = (r: Pick<RegRow, "company_id" | "connect_error" | "connected_at">, now = Date.now()): boolean => {
  const [, company, since] = !r.connected_at && r.connect_error?.startsWith(TURN) ? r.connect_error.split(" ") : [];
  return company === r.company_id && now - Date.parse(since) < TURN_STALE_MS;
};

/** The registration's turn, when it is as it was read (nobody took it, and
 *  it didn't move or get connected meanwhile). */
async function takeTurn(db: D1Database, row: RegRow, now: number): Promise<{ row: RegRow; turn: string } | null> {
  const turn = newTurn(row.company_id, now);
  const r = await db
    .prepare(`UPDATE domain_registration SET connect_error = ?1, updated_at = ?2 WHERE id = ?3 AND company_id = ?4 AND connect_error = ?5 AND connected_at IS NULL AND state = 'registered' RETURNING *`)
    .bind(turn, nowIso(now), row.id, row.company_id, row.connect_error)
    .first<RegRow>();
  return r && { row: r, turn };
}

/** Connect a purchase. Registered for the first time by this purchase
 *  (`createdAt`: Cloudflare's date, not before it was paid), nobody owned
 *  the name until now: what other companies set up on it goes first
 *  (domain-claims.ts). The tick tries one that failed again for a day, from
 *  when we saw it registered (registering_at, onRegistered).
 *  `turn`: this job's (newTurn). */
const CONNECT_RETRY_MS = DAY;
async function connectNew(env: Env, row: RegRow, turn: string, createdAt: string | null | undefined, again = false): Promise<Connected> {
  const created = isoOf(createdAt || undefined);
  const fresh = !!created && !!row.paid_at && !row.imported_at && Date.parse(created) >= Date.parse(row.paid_at) - 5 * 60_000;
  // Until when claims made without a proof go (releaseClaims)
  // (until we saw the registration, nobody here knew it was bought)
  const seen = Math.max(Date.parse(row.registered_at || created || "") || 0, atOpenprovider(row.domain) ? Date.parse(row.registering_at || "") || 0 : 0);
  const until = new Date((again ? seen : Date.now()) + 3600_000);
  const r = await connectBought(env, row, { turn, fresh: fresh ? { until: until.toISOString(), again } : undefined });
  // Theirs from before, where the date didn't say it is a first registration
  const left = r.ok ? await claimsLeft(env.DB, row) : [];
  if (left.length) {
    await alertOwner(
      env,
      `domain_claims_left:${row.id}`,
      `Domain ${row.domain}: another company still has something on it`,
      `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}) is connected. Still set up on it by other companies: ${left.map((l) => `${escapeHtml(l.name)} (company ${escapeHtml(l.company_id)})`).join(", ")}. Check whether it should be released.</p>`,
      DAY
    );
  }
  return r;
}

const alertNotConnected = (env: Env, row: RegRow, why: string) =>
  alertOwner(
    env,
    `domain_connect:${row.id}`,
    `Domain ${row.domain}: registered, not connected`,
    `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}) isn't on its app: ${escapeHtml(why)} A new purchase is tried again every 15 minutes for a day.</p>`,
    DAY
  );

type Connected =
  | {
      ok: true;
      /** The other one of www and the bare domain goes there too */
      other: boolean;
    }
  | { ok: false; error: string };

/** The zone (in the registrar account), the app's address (the domain
 *  itself; www.<domain> for one moved in, or connected on www before) and
 *  the other one of the two sent on to it, as custom hostnames on the
 *  platform's Cloudflare for SaaS zone (the platform token, as for any
 *  founder's domain), then the two CNAMEs
 *  to fallback.openpolsia.com (only once the custom hostname exists, so a
 *  CNAME never points at nothing of ours).
 *  The zones are in different accounts, so a PROXIED CNAME would make it
 *  "O2O" (orange-to-orange: the customer zone's settings run first; "O2O
 *  only applies when the two zones are part of different Cloudflare
 *  accounts", Cloudflare for SaaS: How O2O works). We write them DNS only,
 *  as Connect with Cloudflare does for founders' own zones and as
 *  Cloudflare recommends for customers who don't need their own zone's
 *  features ("it's recommended for those end-customers to not proxy the
 *  hostnames used by the SaaS provider", reference architecture: Extend
 *  Cloudflare's benefits to SaaS providers' end-customers): the platform
 *  zone alone serves them, and HTTP DCV works because the name resolves to
 *  Cloudflare. The apex CNAME is flattened by Cloudflare (DNS only, so to
 *  the fallback's addresses).
 *  Nothing is made while another company holds the domain or its www
 *  (`fresh`: a first registration, theirs are released, see releaseClaims), and a record only
 *  for a name that is this company's by then. `turn`: a purchase's; who
 *  lost it (taken over, or the registration moved) stops and writes nothing. */
export async function connectBought(env: Env, row: RegRow, opts: { turn?: string; fresh?: { until: string; again: boolean } } = {}): Promise<Connected> {
  const turn = opts.turn ?? null;
  const MINE = `id = ?1 AND company_id = ?2 AND (?3 IS NULL OR connect_error = ?3)`;
  const lost = { ok: false as const, error: "It is being set up now." };
  const holds = async () => !turn || !!(await env.DB.prepare(`SELECT 1 AS x FROM domain_registration WHERE ${MINE}`).bind(row.id, row.company_id, turn).first());
  const fail = async (error: string) => {
    const kept = (turn ? `${RETRY}${row.company_id} ` : "") + error.slice(0, 300);
    const w = await env.DB.prepare(`UPDATE domain_registration SET connect_error = ?4, updated_at = ?5 WHERE ${MINE}`).bind(row.id, row.company_id, turn, kept, nowIso()).run();
    if (!w.meta.changes) return lost;
    await alertNotConnected(env, row, error);
    return { ok: false as const, error };
  };
  const names = [row.domain, "www." + row.domain];
  // (No names: this is in the "is yours" email, which doesn't say the domain)
  const inUse = "Another company here still has it set up.";
  const free = async () => (!opts.fresh || (await releaseClaims(env, row, opts.fresh)).ok) && !(await heldByOther(env.DB, names, row.company_id));
  if (!(await free())) return fail(inUse);
  const z = await zoneFor(env, row.domain);
  if (!z.ok) return fail(`Cloudflare didn't make its DNS zone (${z.error}).`);
  await env.DB.prepare(`UPDATE domain_registration SET zone_id = ? WHERE id = ?`).bind(z.id, row.id).run();
  const records = await listDns(env, z.id);
  const existing = records.ok ? records.result || [] : [];
  const missing: string[] = [];
  for (const name of names) {
    const at = existing.filter((r) => r.name.toLowerCase() === name && ["A", "AAAA", "CNAME"].includes(r.type));
    if (at.some((r) => r.type === "CNAME" && r.content.toLowerCase() === CNAME_TARGET)) continue;
    // Something else there (made by hand in the dashboard): left alone
    if (at.length) return fail(`${name} already has a DNS record.`);
    missing.push(name);
  }
  if (!(await holds())) return lost;
  const target = { app: row.app_name, env: "production" as const };
  const address = (await bareIsMain(env.DB, row.company_id, row.domain)) ? row.domain : "www." + row.domain;
  // Added next to an address the app has (that one stays its main address)
  let r = await connectDomain(env, row.company_id, address, target);
  // Claimed at the same moment: once more
  if (!r.ok && r.status === 409 && opts.fresh && (await free())) r = await connectDomain(env, row.company_id, address, target);
  if (!r.ok) return fail(r.error);
  const now = nowIso();
  // Our own zone proves ownership, as Connect with Cloudflare does
  await env.DB.prepare(
    `UPDATE custom_domain SET setup_method = 'cloudflare', zone = ?1, provider = 'cloudflare', verified_at = COALESCE(verified_at, ?2), updated_at = ?2 WHERE hostname = ?3 AND company_id = ?4`
  )
    .bind(row.domain, now, address, row.company_id)
    .run();
  const fresh = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(address).first<CustomDomainRow>();
  let refreshed = fresh ? ((await refreshDomain(env, fresh, true)) as DomainRow | null) : null;
  // Cloudflare didn't make its hostname (a passing error): once more now
  if (refreshed && !refreshed.cf_id) refreshed = (await refreshDomain(env, refreshed, true)) as DomainRow | null;
  // A name of ours whose hostname Cloudflare didn't make gets no record (a
  // CNAME to us without one is error 1014): the purchase isn't connected
  // then, and the tick tries again (each step here is done once)
  const notMade: string[] = refreshed && !refreshed.cf_id ? [address] : [];
  if (refreshed?.cf_id) {
    const add = () => addAlias(env, { ...refreshed!, zone: row.domain } as DomainRow, { verified: true, pointed: true });
    let b = await add();
    if (!b.ok && b.status === 409 && opts.fresh && (await free())) b = await add();
    if (b.ok && b.alias && !b.alias.cf_id) b = await add();
    if (!b.ok) console.log("bought domain: the other one of www and bare skipped", b.status);
    else if (b.alias && !b.alias.cf_id) notMade.push(b.alias.hostname);
  }
  if (await heldByOther(env.DB, names, row.company_id)) return fail(inUse);
  const ours = await heldNames(env.DB, names, row.company_id);
  if (!ours.has(address)) return fail("Its address was removed while it was set up.");
  if (!(await holds())) return lost;
  // Only a name whose custom hostname is made (ours.get: its cf_id): a CNAME
  // to us without one is Cloudflare's error 1014 for every visitor
  const made: string[] = [];
  for (const name of missing.filter((n) => ours.get(n))) {
    const a = await addDns(env, z.id, { type: "CNAME", name, content: CNAME_TARGET, proxied: false, ttl: 1, comment: "OpenPolsia" });
    if (a.ok) {
      made.push(name);
      continue;
    }
    // Made meanwhile, as it should be: done too
    const at = await listDns(env, z.id);
    if (at.ok && (at.result || []).some((r) => r.name.toLowerCase() === name && r.type === "CNAME" && r.content.toLowerCase() === CNAME_TARGET)) continue;
    return fail(`Cloudflare refused the DNS record for ${name} (${a.error?.message || a.status}).`);
  }
  // Cloudflare checked the hostnames before their records were there: now
  await checkNow(env, made).catch((e) => console.log("check after the records failed", String(e).slice(0, 120)));
  if (notMade.length) return fail(`Cloudflare didn't set up ${notMade.join(" and ")} yet.`);
  const w = await env.DB.prepare(`UPDATE domain_registration SET connected_at = ?4, connect_error = NULL, updated_at = ?4 WHERE ${MINE}`).bind(row.id, row.company_id, turn, now).run();
  if (!w.meta.changes) return lost;
  return { ok: true, other: names.every((n) => ours.get(n)) };
}

/** It failed on something of ours, so there is nothing for the founder to fix. */
export const ownFault = (row: Pick<RegRow, "error">): boolean => (row.error || "").includes(CONTRACT_WHY);

/** Why a purchase failed, as the founder reads it: our own reasons as they
 *  are, and Cloudflare's (they name the detail to fix). Openprovider's own
 *  words not: they can be about our account (its balance). */
export function failReason(row: Pick<RegRow, "domain" | "error">): string {
  const why = row.error || "";
  if (/missing required properties: organization/i.test(why)) return `a .${row.domain.slice(row.domain.indexOf(".") + 1)} domain needs an organization in the holder's details: your company's name, or your own full name`;
  if (why && !atOpenprovider(row.domain)) return why;
  if (ownFault(row)) return why;
  return /is no longer available|price went up|another checkout|paid twice|the limit of|paused for today|can't buy domains now|we don't sell \.\w+ domains/.test(why) ? why : `${registrarOf(row.domain)} didn't accept the registration`;
}

/** The zone this purchase made (its zone_id, set then), for a name that
 *  wasn't registered: gone again, or the name's real owner couldn't bring its
 *  DNS here later. Only an empty one that nobody uses. */
async function dropZone(env: Env, row: RegRow): Promise<void> {
  const z = await getZone(env, row.zone_id!);
  if (!z.ok || z.result?.name?.toLowerCase() !== row.domain || z.result.status === "active" || z.result.status === "moved") return;
  const records = await listDns(env, row.zone_id!);
  if (!records.ok || (records.result || []).some((r) => !(r.type === "CNAME" && r.content.toLowerCase() === CNAME_TARGET))) return;
  const used = await env.DB.prepare(
    `SELECT 1 AS x FROM owned_zone WHERE zone = ?1 UNION ALL SELECT 1 FROM dns_move WHERE zone = ?1 UNION ALL SELECT 1 FROM domain_registration WHERE domain = ?1 AND state IN ('checkout', 'paid', 'registering', 'registered') LIMIT 1`
  )
    .bind(row.domain)
    .first();
  if (!used) await deleteZone(env, row.zone_id!);
}

/** Not registered: the payment back at once (one refund per registration:
 *  Stripe's idempotency key), the founder and the owner told. `force`:
 *  a row already 'failed' (paid twice, or a refund that failed before). */
export async function refundPurchase(env: Env, row: RegRow, why: string, opts: { force?: boolean } = {}): Promise<void> {
  const now = nowIso();
  const failed = opts.force
    ? row
    : await env.DB.prepare(`UPDATE domain_registration SET state = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3 AND state IN ('paid', 'registering') RETURNING *`)
        .bind(why.slice(0, 300), now, row.id)
        .first<RegRow>();
  if (!failed) return;
  if (!opts.force && !failed.sandbox && failed.zone_id && atOpenprovider(failed.domain)) await dropZone(env, failed).catch((e) => console.log("zone of a failed purchase stays", String(e).slice(0, 120)));
  let refunded = false;
  let refundedCents = failed.price_cents;
  if (failed.payment_intent_id && !failed.sandbox) {
    const r = await refundOnce(env, failed.payment_intent_id, `domain-refund-${failed.id}`);
    if (r.ok) {
      // What Stripe refunded (the whole payment, VAT included when there was any)
      refundedCents = r.cents ?? failed.price_cents;
      await env.DB.prepare(`UPDATE domain_registration SET state = CASE WHEN state = 'failed' THEN 'refunded' ELSE state END, refund_id = ?1, refunded_at = ?2, updated_at = ?2 WHERE id = ?3`)
        .bind(r.id, now, failed.id)
        .run();
      await addPayment(env.DB, { reg: failed, kind: "refund", state: "succeeded", cents: refundedCents, pi: failed.payment_intent_id, note: why });
      refunded = true;
    }
  }
  const outcome = refunded
    ? `Refunded ${usd(refundedCents)}.`
    : failed.sandbox
      ? "Sandbox: nothing paid."
      : `The refund of ${escapeHtml(failed.payment_intent_id || "?")} failed; it is tried again every 15 minutes. Refund it in Stripe by hand if this alert comes again.`;
  await alertOwner(
    env,
    `domain_failed:${failed.id}`,
    `Domain ${failed.domain}: not registered${refunded ? ", refunded" : failed.sandbox ? " (sandbox)" : ", refund pending"}`,
    `<p>${escapeHtml(failed.domain)} (company ${escapeHtml(failed.company_id)}): ${escapeHtml(why)}.</p><p>${outcome}</p>`,
    refunded || failed.sandbox ? 60_000 : 6 * 3600_000
  );
  // A refund tried again (force) that still fails: the founder heard already
  if (opts.force && !refunded) return;
  await emailFounder(
    env,
    failed,
    `${failed.domain} couldn't be registered`,
    [
      `We couldn't register ${failed.domain}: ${failReason({ domain: failed.domain, error: why })}.`,
      refunded ? `Your payment of ${usd(refundedCents)} is refunded: it shows on your card within a few days.` : failed.sandbox ? "" : "Your payment will be refunded; we'll email you when it is.",
      why.includes(CONTRACT_WHY) ? `Try ${failed.domain} again later, or ask your AI to check another ending (domainStatus price).` : "Ask your AI to check another name (domainStatus price)."
    ].filter(Boolean),
    `domain-failed-${failed.id}${refunded ? "-refunded" : ""}`
  );
}

// ---------- Renewals ----------

/** A transfer to another registrar was requested within transferOutDays:
 *  the new registrar renews it, so nothing renews it here (by hand,
 *  auto-renew, the daily run, the price check and the reminders, the
 *  billing page). An older request stalled: renewed as usual. */
export const transferringOut = (r: Pick<RegRow, "transfer_state" | "transfer_requested_at">, now = Date.now()): boolean =>
  r.transfer_state === "requested" && !!r.transfer_requested_at && Date.parse(r.transfer_requested_at) > now - DOMAIN_SALES.transferOutDays * DAY;
/** The same in SQL on domain_registration r; ? binds transferOutSince */
export const NOT_TRANSFERRING_OUT_SQL = (p: string) => `NOT (COALESCE(r.transfer_state, '') = 'requested' AND COALESCE(r.transfer_requested_at, '') > ${p})`;
export const transferOutSince = (now: number): string => new Date(now - DOMAIN_SALES.transferOutDays * DAY).toISOString();
export const TRANSFERRING_OUT = "A transfer to another registrar was requested: the new registrar renews it.";

/** The founder pays a renewal by hand: only when it is due (within
 *  RENEW_DAYS of the end), its charge failed, or it waits for the owner
 *  above the cap (overRenewalCap: this click confirms the new price), not
 *  paid yet, before the end. A Checkout page for one year. */
export async function startRenewal(env: Env, o: { userId: string; userEmail: string; companyId: string; domain: string; origin: string; brand: Brand }, now = Date.now()): Promise<PurchaseResult> {
  const row = await companyReg(env.DB, o.companyId, o.domain);
  if (!row || row.state !== "registered" || !row.expires_at) return { ok: false, error: "No domain bought here by that name." };
  if (row.sandbox) return { ok: false, error: "Sandbox domains don't renew." };
  if (row.renewal_paid_for === row.expires_at) return { ok: false, error: "This year's renewal is paid already." };
  if (Date.parse(row.expires_at) <= now) return { ok: false, error: "The domain has expired: write to support to get it back." };
  const due = Date.parse(row.expires_at) - now <= DOMAIN_SALES.renewDays * DAY;
  if (!due && row.renewal_failed_for !== row.expires_at && !overRenewalCap(row)) return { ok: false, error: `Nothing to pay yet: the renewal is charged on ${day(plusDays(row.expires_at, -DOMAIN_SALES.renewDays))}.` };
  if (transferringOut(row, now)) return { ok: false, error: TRANSFERRING_OUT };
  const page = pageUrl(env, { slug: await companySlug(env.DB, row.company_id) }, o.origin);
  // Pricing v3: the owner's click pays from their wallet (recharged from
  // their card when short); not possible: Stripe's page below, by card
  // (a company with its own card: never the wallet, the main card's)
  if (walletRenews(env, row, o.userId) && !(await renewalCard(env.DB, o.userId, row.company_id))) {
    const w = await walletRenewal(env, row, { now, founderId: o.userId });
    if (w.ok) return { ok: true, url: `${page}?done=renewed` };
  }
  const cents = renewalPriceCents(row, now);
  const metadata = { op_kind: RENEWAL_KIND, registration_id: row.id, for_expiry: row.expires_at, domain: row.domain, company_id: row.company_id, user_id: o.userId };
  try {
    const el = await eligibility(env, row.company_id);
    if (!el.ok) return el;
    const customer = await domainStripe.customer(env, { userId: o.userId, email: o.userEmail, companyId: row.company_id, company: el.company.name });
    const s = await domainStripe.checkout(env, {
      customer,
      cents,
      name: `Domain ${row.domain}, renewal for 1 year`,
      description: `Renewal of ${row.domain} for 1 year (registrar: ${registrarCompany(row.domain)})`,
      metadata,
      successUrl: `${page}?done=renewed`,
      cancelUrl: page,
      brand: o.brand
    });
    return { ok: true, url: s.url };
  } catch (e) {
    console.error("domain renewal checkout failed", String((e as Error)?.message || e).slice(0, 200));
    return { ok: false, error: "Stripe's payment page couldn't be made. Try again in a minute." };
  }
}

// ---------- A domain handed over ----------

/** The company's registered domains a members transfer just handed from
 *  fromUser to toUser (completeTransfer: in toUser's name, the old card
 *  cleared). [] before migration 0073. */
export async function domainsHandedOver(env: Env, companyId: string, fromUser: string, toUser: string): Promise<RegRow[]> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM domain_registration WHERE company_id = ? AND user_id = ? AND handed_over_from = ? AND state = 'registered' AND sandbox = 0 ORDER BY expires_at`
    )
      .bind(companyId, toUser, fromUser)
      .all<RegRow>();
    return results || [];
  } catch (e) {
    if (clientColumnsMissing(e)) return [];
    throw e;
  }
}

/** The new owner of handed-over domains hears that their renewals are on
 *  them now, and by when to add a card (else the renewal-failure path:
 *  auto-renew off, with its email). */
export async function emailDomainHandover(env: Env, regs: RegRow[], companyName: string): Promise<void> {
  if (!regs.length) return;
  const lines = regs.map((r) => {
    const charge = r.expires_at ? day(plusDays(r.expires_at, -DOMAIN_SALES.renewDays)) : null;
    const paid = !!r.expires_at && r.renewal_paid_for === r.expires_at;
    return `- ${r.domain}: ends ${day(r.expires_at) || "?"}; ${paid ? "this year's renewal is paid already" : `${usd(nextRenewalPriceCents(r))} charged on ${charge || "?"}`}`;
  });
  const first = regs
    .filter((r) => r.expires_at && r.renewal_paid_for !== r.expires_at)
    .map((r) => day(plusDays(r.expires_at!, -DOMAIN_SALES.renewDays))!)
    .sort()[0];
  // No card per domain (pricing v3): the renewals come from the new owner's wallet
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  await emailFounder(
    env,
    regs[0],
    `${companyName}: your domain renewals`,
    [
      `You own ${companyName} now. ${regs.length === 1 ? "This domain is" : "These domains are"} registered in your name and renew every year from your usage wallet:`,
      ...lines.map((l) => l.replace(" charged on ", " from your wallet on ")),
      "",
      `Keep a card with auto-recharge on your billing page${first ? ` before ${first}` : ""}, so the wallet has it: ${base}/billing`,
      "If the wallet can't pay in time, we turn auto-renew off and email you: the domain ends on its date unless you renew it by hand."
    ],
    `domain-handover-${regs[0].company_id}-${regs[0].user_id}-${regs[0].handed_over_at || ""}`
  );
}

/** A renewal payment that can't count (a second one for the same year, an
 *  expiry that moved on, a domain no longer ours): back at once (Stripe
 *  idempotency key per payment), the owner told. A payment that IS the
 *  recorded renewal (domain_payment renewal, succeeded) is never refunded
 *  here, except on purpose (`recorded`: the domain left before Cloudflare
 *  renewed it). Stripe lowers the VAT of a refunded payment itself. */
async function refundRenewal(env: Env, row: RegRow | null, pi: StripePayment, why: string, opts: { recorded?: boolean } = {}): Promise<void> {
  // Counted: succeeded, or still 'claimed' but already the registration's
  // renewal payment (a settle that stopped half-way)
  const counted = await env.DB.prepare(
    `SELECT p.id FROM domain_payment p WHERE p.payment_intent_id = ?1 AND p.kind = 'renewal'
       AND (p.state = 'succeeded' OR (p.state = 'claimed' AND EXISTS (SELECT 1 FROM domain_registration r WHERE r.id = p.registration_id AND r.renewal_paid_pi = ?1))) LIMIT 1`
  )
    .bind(pi.id)
    .first<{ id: string }>();
  if (counted && !opts.recorded) {
    await alertOwner(env, `domain_renew_norefund:${pi.id}`, `Domain ${row?.domain || "?"}: a renewal refund was stopped`, `<p>${escapeHtml(pi.id)} is the recorded renewal payment; it was not refunded (${escapeHtml(why)}).</p>`, 60_000);
    return;
  }
  const r = await refundOnce(env, pi.id, `domain-renew-refund-${pi.id}`);
  if (r.ok && row) await addPayment(env.DB, { reg: row, kind: "refund", state: "succeeded", cents: r.cents ?? pi.amount_received, pi: pi.id, note: why });
  // The claim row of a payment that never counted: refunded
  await env.DB.prepare(`UPDATE domain_payment SET state = ? WHERE payment_intent_id = ? AND kind = 'renewal' AND state = 'claimed'`).bind(r.ok ? "refunded" : "refund_failed", pi.id).run();
  await alertOwner(
    env,
    `domain_renew_refund:${pi.id}`,
    `Domain ${row?.domain || pi.metadata?.domain || "?"}: renewal payment ${r.ok ? "refunded" : "NOT refunded, do it by hand"}`,
    `<p>${escapeHtml(pi.id)} (${r.cents ?? pi.amount_received} usd cents): ${escapeHtml(why)}.</p>`,
    60_000
  );
  if (row && r.ok) await emailFounder(env, row, `${row.domain}: renewal payment refunded`, [`We refunded your renewal payment of ${usd(r.cents ?? pi.amount_received)} for ${row.domain}: ${why}.`], `domain-renew-refund-${pi.id}`);
}

/** One refund of a PaymentIntent (Stripe idempotency key). "Already
 *  refunded" (a retry after Stripe's 24-hour key window) counts as done. */
async function refundOnce(env: Env, paymentIntent: string, key: string): Promise<{ ok: boolean; id?: string; cents?: number }> {
  try {
    const r = await domainStripe.refund(env, { paymentIntent, key });
    return { ok: true, id: r.id, cents: r.amount };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err?.code === "charge_already_refunded") return { ok: true, id: "already_refunded" };
    console.error("domain refund failed", String(err?.message || e).slice(0, 200));
    return { ok: false };
  }
}

/**
 * A renewal paid (the saved card, or by hand). The PaymentIntent is the
 * claim: its domain_payment row (renewal) is inserted first, and a second
 * settle of the same payment (the charge's answer and its webhook, at the
 * same time) stops there. Then it counts once per expiry; auto-renew back on
 * when a failed charge had turned it off. A payment that can't count is
 * refunded (refundRenewal), never the one that counted.
 */
export async function settleRenewal(env: Env, regId: string, paymentIntent: string, forExpiry: string): Promise<void> {
  const pi = await domainStripe.payment(env, paymentIntent);
  if (pi.status !== "succeeded" || pi.currency !== "usd") return;
  const row = await getReg(env.DB, regId);
  const at = nowIso();
  let claim = await env.DB.prepare(
    `INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, cost_cents, payment_intent_id, for_expiry, claimed_at, created_at, user_id)
     VALUES (?, ?, 'renewal', 'claimed', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`
  )
    // The payer (migration domain_payment_payer): who clicked (a renewal by hand), else the registration's founder
    .bind(`dp_${crypto.randomUUID()}`, row?.id || regId || "?", pi.amount_received, row?.renewal_cost_cents ?? null, pi.id, forExpiry || null, at, at, pi.metadata?.user_id || row?.user_id || null)
    .first<{ id: string }>();
  // Settled, or being settled, already: a replay. Unless that settle got
  // stuck (the worker died after claiming): a claim older than
  // CLAIM_STALE_MS is taken over (one statement, so only one takes it) and
  // the rest runs again: the paid update recognizes its own payment, and the
  // refund and emails are keyed by it
  if (!claim) {
    claim = await env.DB.prepare(
      `UPDATE domain_payment SET claimed_at = ?1 WHERE payment_intent_id = ?2 AND kind = 'renewal' AND state = 'claimed' AND COALESCE(claimed_at, created_at) < ?3 RETURNING id`
    )
      .bind(at, pi.id, new Date(Date.now() - CLAIM_STALE_MS).toISOString())
      .first<{ id: string }>();
    if (!claim) return;
  }
  if (!row || pi.metadata?.registration_id !== row.id) return refundRenewal(env, row, pi, "no domain bought here matches it");
  if (pi.amount_received < row.renewal_cost_cents) {
    await env.DB.prepare(`UPDATE domain_payment SET state = 'held' WHERE id = ?`).bind(claim.id).run();
    await alertOwner(env, `domain_renew_mismatch:${row.id}:${pi.id}`, `Domain ${row.domain}: renewal payment too small`, `<p>${escapeHtml(pi.id)}: ${pi.amount_received} usd cents. Not counted as the renewal.</p>`, 60_000);
    return;
  }
  if (row.state !== "registered") return refundRenewal(env, row, pi, `the domain is ${row.state.replace(/_/g, " ")}`);
  if (!forExpiry || forExpiry !== row.expires_at) return refundRenewal(env, row, pi, "it was for an end date that has passed or moved on");
  // The card for next year's renewal: only the domain's own payer's (the
  // owner now). A payment of someone else's (an old owner's renewal page
  // paid after a handover) counts, but their card is never saved here
  const payer = !pi.metadata?.user_id || pi.metadata.user_id === row.user_id;
  const pm = payer ? givenCard(pi) : null;
  const now = nowIso();
  // Counts unless another payment counted for this year (this same payment
  // counting again, after a takeover, is fine); the card with its customer
  const paid = await env.DB.prepare(
    `UPDATE domain_registration SET renewal_paid_for = ?1, renewal_paid_pi = ?5, payment_method_id = COALESCE(?2, payment_method_id),
       stripe_customer_id = CASE WHEN ?2 IS NOT NULL AND ?6 IS NOT NULL THEN ?6 ELSE stripe_customer_id END, updated_at = ?3
     WHERE id = ?4 AND (renewal_paid_for IS NULL OR renewal_paid_for != ?1 OR renewal_paid_pi = ?5) RETURNING *`
  )
    .bind(forExpiry, pm, now, row.id, pi.id, pm ? pi.customer || null : null)
    .first<RegRow>();
  // Another payment counted for this year: this one goes back
  if (!paid) return refundRenewal(env, row, pi, "this year's renewal was paid already");
  // Paid by hand (the page's Stripe page): the owner's click confirmed this price
  if (pi.metadata?.op_kind === RENEWAL_KIND) await confirmRenewalPrice(env.DB, paid.id);
  await env.DB.prepare(`UPDATE domain_payment SET state = 'succeeded', tax_cents = ? WHERE id = ?`)
    .bind(vatOf(pi), claim.id)
    .run();
  if (paid.auto_renew !== 1) {
    const a = await setAutoRenew(env, paid.sandbox === 1, paid.domain, true);
    if (a.ok) await env.DB.prepare(`UPDATE domain_registration SET auto_renew = 1, auto_renew_off_at = NULL WHERE id = ?`).bind(paid.id).run();
    await alertOwner(
      env,
      `domain_renew_manual:${paid.id}:${forExpiry}`,
      `Domain ${paid.domain}: renewal paid by hand`,
      `<p>The founder paid the renewal of ${escapeHtml(paid.domain)} (ends ${escapeHtml(day(forExpiry))}) after a failed charge. Auto-renew ${a.ok ? "is back on" : "couldn't be turned on: turn it on by hand"}; check that ${registrarOf(paid.domain)} renews it.</p>`,
      60_000
    );
  }
  await emailFounder(env, paid, `${paid.domain}: renewal paid`, [`We charged ${usd(pi.amount_received)} to renew ${paid.domain} for a year. It renews at ${registrarOf(paid.domain)} before ${day(forExpiry)}.`], `domain-renewed-${paid.id}-${forExpiry}`);
}

/** The owner paid a renewal by hand, at the price the page showed: that
 *  fee is the confirmed one from now on (overRenewalCap), never lowered.
 *  The payment counted already: a failure here never undoes it (next year
 *  then asks again). */
async function confirmRenewalPrice(db: D1Database, id: string): Promise<void> {
  await db
    .prepare(`UPDATE domain_registration SET renewal_confirmed_cents = MAX(COALESCE(renewal_confirmed_cents, renewal_cost_cents), renewal_cost_cents) WHERE id = ?`)
    .bind(id)
    .run()
    .catch((e) => console.error("domain renewal price not confirmed", id, String((e as Error)?.message || e).slice(0, 200)));
}

/** A renewal that won't be paid: auto-renew off at Cloudflare (we never
 *  pay for it; the tick retries when Cloudflare refused), the founder
 *  emailed (with the link to pay, when that can still help), the owner
 *  alerted. Once per expiry. */
export async function renewalFailed(env: Env, row: RegRow, reason: string, opts: { companyGone?: boolean; /** The company's own card was to pay: its name */ own?: string; /** Failed before for this end date, tried again */ again?: boolean } = {}): Promise<void> {
  if (!row.expires_at) return;
  const claimed = await env.DB.prepare(`UPDATE domain_registration SET renewal_failed_for = ?1, updated_at = ?2 WHERE id = ?3 AND (renewal_failed_for IS NULL OR renewal_failed_for != ?1 OR ?4 = 1) AND (renewal_paid_for IS NULL OR renewal_paid_for != ?1) RETURNING *`)
    .bind(row.expires_at, nowIso(), row.id, opts.again ? 1 : 0)
    .first<RegRow>();
  if (!claimed) return;
  const byCard = !!opts.own && reason !== OVER_LIMIT && reason !== OVER_CAP;
  const off = await setAutoRenew(env, row.sandbox === 1, row.domain, false);
  if (off.ok) await env.DB.prepare(`UPDATE domain_registration SET auto_renew = 0 WHERE id = ?`).bind(row.id).run();
  const cents = renewalPriceCents(row);
  if (!opts.companyGone) await addPayment(env.DB, { reg: row, kind: "renewal", state: "failed", cents, cost: row.renewal_cost_cents, forExpiry: row.expires_at, note: reason });
  await alertOwner(
    env,
    `domain_renew_failed:${row.id}:${row.expires_at}`,
    `Domain ${row.domain}: ${opts.companyGone ? "company deleted, not renewed" : "renewal charge failed"}${off.ok ? "" : ", TURN AUTO-RENEW OFF BY HAND"}`,
    `<p>${escapeHtml(row.domain)} (ends ${escapeHtml(day(row.expires_at))}): ${escapeHtml(reason)}. ${off.ok ? `Auto-renew is off at ${registrarOf(row.domain)}.` : `Auto-renew couldn't be turned off (retried every 15 minutes): do it now in Domain Registration, or ${registrarOf(row.domain)} charges our card.`}</p>`,
    60_000
  );
  const end = `so ${row.domain} ends on ${day(row.expires_at)}: your website and email on it stop then, and after a grace period anyone can register it.`;
  await emailFounder(
    env,
    row,
    opts.companyGone ? `${row.domain} won't renew` : `Action needed: ${row.domain} wasn't renewed`,
    opts.companyGone
      ? [`The company ${row.domain} was bought for was deleted, so we don't renew it: auto-renew is off, ${end}`, "To keep it, or to move it to another registrar, reply to this email."]
      : [
          byCard
            ? `The company's own card (${opts.own}) ${reason === NO_CARD ? "can't be charged any more" : `couldn't be charged (${String(reason).slice(0, 60)})`}, so we didn't renew ${row.domain} (${usd(cents)} a year). No other card was charged.`
            : reason === NO_CARD
            ? `No card is saved to renew ${row.domain} (${usd(cents)} a year), so we couldn't charge it.`
            : reason === WALLET_SHORT
              ? `We couldn't take ${usd(cents)} from your usage wallet to renew ${row.domain}: the wallet is short and your card couldn't top it up.`
              : reason === OVER_LIMIT
                ? `Renewing ${row.domain} (${usd(cents)}) is above your spending limits, and it wasn't paid by hand.`
                : reason === OVER_CAP
                  ? `Renewing ${row.domain} now costs ${usd(cents)} a year, more than the price you agreed to, and you didn't renew it at the new price, so we didn't charge it.`
                  : `We couldn't charge ${usd(cents)} to your card to renew ${row.domain} (${String(reason).slice(0, 60)}).`,
          `Auto-renew is off now, ${end}`,
          ...(byCard ? [`To keep it, change that card under Cards on your billing page: ${billingUrl(env)} We try the new card within a day, until a week before the domain ends. Or click Retry there to pay it yourself.`] : [`To keep it, click Retry next to it on your billing page: ${billingUrl(env)}`]),
          ...(reason === WALLET_SHORT ? [`Or add credit to your usage wallet: we try again by ourselves once a day until a week before it ends.`] : []),
          `Or pay on the domain page: ${DOMAIN_PAGE}?renew=${encodeURIComponent(row.domain)}`,
          LET_IT_END
        ],
    `domain-renew-failed-${row.id}-${row.expires_at}${opts.again ? `-${day(nowIso())}` : ""}`
  );
}

/** renewalFailed's reason when no card is saved (a handed-over domain whose new owner added none) */
const NO_CARD = "no saved card";

function cardUnusable(err: { type?: string; code?: string }): boolean {
  return err?.type === "StripeCardError" || ["authentication_required", "card_declined", "expired_card", "payment_method_unactivated", "resource_missing"].includes(String(err?.code));
}

// ---------- Pricing v3: renewals from the owner's wallet ----------

/** renewalFailed's reasons under pricing v3 */
const WALLET_SHORT = "wallet short";
const OVER_LIMIT = "over the spending limit";
/** renewalFailed's reason: the price went above the confirmed one + the cap and the owner didn't renew it by hand */
const OVER_CAP = "price above the confirmed one";

export type WalletRenewal = { ok: true } | { ok: false; why: "short" | "limit" | "gone" | "later"; text: string };

/** Pricing v3: this domain's renewal comes from the owner's wallet. From
 *  v3's billing part (the notice's date) every domain; before, only one
 *  without a usable card of the owner's own (handed over, imported, the
 *  card gone): a domain with its card keeps being charged on it until then. */
export function walletRenews(env: Env, row: Pick<RegRow, "payment_method_id" | "stripe_customer_id" | "card_gone_at" | "user_id">, ownerId: string | null | undefined): boolean {
  if (pricingV3BillingOn(env)) return true;
  return !row.payment_method_id || !row.stripe_customer_id || !!row.card_gone_at || (!!ownerId && ownerId !== row.user_id);
}

/** The company's own card, when its owner chose one: its renewals are
 *  charged to it, not taken from the wallet. One given at a Checkout before
 *  that choice existed pays no renewals: they were told the wallet does. */
const renewalCard = async (db: D1Database, ownerId: string, companyId: string) => (await chosenCards(db, ownerId)).get(companyId) ?? null;

/**
 * Pricing v3: this year's renewal of a registered domain, debited from the
 * company owner's usage wallet (ledger kind "domain", one ref per expiry,
 * so it is taken once), recharged once from their saved card when short
 * (auto-recharge). Automatic (the cron): within the owner's per-purchase
 * and monthly limits (agent-spend.ts, one reservation per day). `founderId`:
 * the owner's own click on the domain page, no limits (only the owner's
 * click spends the owner's wallet). Never below zero: short is short.
 */
export async function walletRenewal(env: Env, row: RegRow, o: { now?: number; founderId?: string } = {}): Promise<WalletRenewal> {
  const now = o.now ?? Date.now();
  if (!row.expires_at) return { ok: false, why: "gone", text: "no end date" };
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
  if (!owner) return { ok: false, why: "gone", text: "the company was deleted" };
  if (o.founderId !== undefined && o.founderId !== owner.user_id) return { ok: false, why: "short", text: "only the company's owner pays from their wallet" };
  const cents = renewalPriceCents(row, now);
  const ref = `domain:renew:${row.id}:${row.expires_at}`;
  const what = `renewal of ${row.domain} (1 year)`;
  let spend: string | null = null;
  if (o.founderId === undefined) {
    const r = await reservePurchase(env.DB, { userId: owner.user_id, companyId: row.company_id, kind: "domain", ref: `${ref}:${new Date(now).toISOString().slice(0, 10)}`, what, cents, now });
    if (!r.ok && (r.reason === "purchase_limit" || r.reason === "month_limit")) return { ok: false, why: "limit", text: r.text };
    // Another run today has it (or had it): not a failure, tomorrow again
    if (!r.ok && r.reason === "duplicate") return { ok: false, why: "later", text: "tried today already" };
    // Not auto-charge ready: the wallet's balance only, no recharge, and
    // still within the founder's limits (a renewal counts toward the month)
    if (!r.ok && (cents > r.limits.purchaseCents || r.limits.spentCents + cents > r.limits.monthCents)) {
      return { ok: false, why: "limit", text: `${usd(cents)} is above the founder's spending limits` };
    }
    if (r.ok) spend = r.id;
  } else {
    // The owner's click: within the monthly limit (so a renewal never
    // pauses the account); above it Stripe's page, by card
    const l = await spendLimits(env.DB, owner.user_id, now);
    if (l.spentCents + cents > l.monthCents) return { ok: false, why: "limit", text: "above the monthly spending limit" };
  }
  const charge = () => chargeWallet(env.DB, { userId: owner.user_id, companyId: row.company_id, kind: "domain", micros: cents * 10_000, ref, note: what, prepaid: true, now });
  let out = await charge();
  if (out === "short") {
    const rc = await rechargeNow(env, owner.user_id, now, { needCents: cents }).catch(() => "failed" as const);
    if (rc === "charged") out = await charge();
  }
  if (out === "short") {
    if (spend) await settleAgentPurchase(env.DB, spend, "fallback", { reason: "wallet short" });
    return { ok: false, why: "short", text: `the usage wallet doesn't have ${usd(cents)} and the saved card couldn't top it up` };
  }
  // Counts unless another payment (a card on the page) counted for this
  // year, and only for the row as it is (still registered, same end date)
  const at = nowIso();
  const pi = `wallet:${ref}`;
  const paid = await env.DB.prepare(
    // (a transfer out requested in the meantime: not marked, the debit goes back below)
    `UPDATE domain_registration AS r SET renewal_paid_for = ?1, renewal_paid_pi = ?2, updated_at = ?3
      WHERE r.id = ?4 AND r.state = 'registered' AND r.expires_at = ?1 AND (r.renewal_paid_for IS NULL OR r.renewal_paid_for != ?1) AND ${NOT_TRANSFERRING_OUT_SQL("?5")} RETURNING *`
  )
    .bind(row.expires_at, pi, at, row.id, transferOutSince(now))
    .first<RegRow>();
  if (!paid) {
    // This debit counted already (another call for the same debit marked
    // it: that call finishes it), else the year was paid another way or
    // the row changed: the debit (this one, or an earlier one this call
    // found: dup) goes back, once (the :back ref)
    const cur = await getReg(env.DB, row.id);
    if (cur?.renewal_paid_pi === pi) {
      if (spend) await settleAgentPurchase(env.DB, spend, "charged", { paidWith: "wallet" });
      return { ok: true };
    }
    await chargeWallet(env.DB, { userId: owner.user_id, companyId: row.company_id, kind: "domain", micros: -cents * 10_000, ref: `${ref}:back`, note: `${what}: paid already, given back`, prepaid: false, now });
    if (spend) await settleAgentPurchase(env.DB, spend, "refunded", { paidWith: "wallet", reason: "paid already" });
    return cur?.renewal_paid_for === row.expires_at ? { ok: true } : { ok: false, why: "later", text: "the domain changed" };
  }
  if (spend) await settleAgentPurchase(env.DB, spend, "charged", { paidWith: "wallet" });
  // The owner's click on the page: it confirmed this price
  if (o.founderId !== undefined) await confirmRenewalPrice(env.DB, paid.id);
  await addPayment(env.DB, { reg: paid, kind: "renewal", state: "succeeded", cents, cost: row.renewal_cost_cents, pi: `wallet:${ref}`, forExpiry: row.expires_at, payer: owner.user_id });
  if (paid.auto_renew !== 1) {
    const a = await setAutoRenew(env, paid.sandbox === 1, paid.domain, true);
    if (a.ok) await env.DB.prepare(`UPDATE domain_registration SET auto_renew = 1, auto_renew_off_at = NULL WHERE id = ?`).bind(paid.id).run();
    else await alertOwner(env, `domain_renew_manual:${paid.id}:${row.expires_at}`, `Domain ${paid.domain}: renewal paid, auto-renew still off`, `<p>${escapeHtml(paid.domain)} was paid from the wallet, but auto-renew couldn't be turned on: turn it on by hand.</p>`, 60_000);
  }
  await emailFounder(env, { ...paid, user_id: owner.user_id }, `${paid.domain}: renewal paid`, [`We took ${usd(cents)} from your usage wallet to renew ${paid.domain} for a year. It renews at ${registrarOf(paid.domain)} before ${day(row.expires_at)}.`], `domain-renewed-${paid.id}-${row.expires_at}`);
  return { ok: true };
}

/** A renewal the wallet couldn't pay yet (pricing v3): one email per reason
 *  and expiry, with what to do and by when; the cron tries again daily. */
async function walletRenewalNotice(env: Env, row: RegRow, why: "short" | "limit", now: number): Promise<void> {
  if (!row.expires_at) return;
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
  if (!owner) return;
  const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
    .bind(owner.user_id, `domain_renew_${why}`, `${row.id}:${row.expires_at}`, new Date(now).toISOString())
    .run()
    .catch(() => null);
  if (!claimed?.meta?.changes) return;
  const cents = renewalPriceCents(row, now);
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  const by = day(plusDays(row.expires_at, -DOMAIN_SALES.autoRenewOffDays));
  const pay = `${DOMAIN_PAGE}?renew=${encodeURIComponent(row.domain)}`;
  const sent = await emailFounder(
    env,
    { ...row, user_id: owner.user_id },
    `Action needed: renewing ${row.domain}`,
    why === "limit"
      ? [
          `Renewing ${row.domain} (${usd(cents)} for a year) is above your spending limits, so we didn't take it from your wallet by ourselves.`,
          `Pay it with one click on the domain page: ${pay}`,
          `Or raise your limits on your billing page: ${base}/billing?limits=1. Not paid by ${by}: we turn auto-renew off, and ${row.domain} ends on ${day(row.expires_at)}.`
        ]
      : [
          `We couldn't take ${usd(cents)} from your usage wallet to renew ${row.domain}: the wallet is short and your card couldn't top it up.`,
          `Add credit or fix your card on your billing page: ${base}/billing. We try again tomorrow.`,
          `Not paid by ${by}: we turn auto-renew off, and ${row.domain} ends on ${day(row.expires_at)}.`
        ],
    `domain-renew-${why}-${row.id}-${row.expires_at}`
  ).catch(() => false);
  // Not sent (the day's email cap, no address): tomorrow's run tries again
  if (!sent) {
    await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`)
      .bind(owner.user_id, `domain_renew_${why}`, `${row.id}:${row.expires_at}`)
      .run()
      .catch(() => null);
  }
}

/**
 * Daily: domains whose expiry is RENEW_DAYS away or less, auto-renew on,
 * the renewal not paid: the saved card is charged once per expiry (Stripe
 * idempotency key). A card that can't be charged: renewalFailed. Any other
 * error: tomorrow again, but at AUTO_RENEW_OFF_DAYS it counts as failed. A
 * company deleted: auto-renew off, the founder told. Paid but still not
 * renewed at Cloudflare 25 days before: the owner looks. Sandbox rows are
 * never charged; live rows are, whatever DOMAIN_SALES_SANDBOX says (each
 * call goes to the row's own registrar).
 */
export async function runDomainRenewals(env: Env, now = Date.now(), /** Only this registration (moved in just now) */ only?: string, /** It failed before: tried again (followFailedRenewals) */ again = false): Promise<{ charged: number; failed: number }> {
  const until = new Date(now + DOMAIN_SALES.renewDays * DAY).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.id AS company_alive, c.user_id AS company_owner FROM domain_registration r LEFT JOIN "company" c ON c.id = r.company_id
     WHERE r.state = 'registered' AND r.sandbox = 0 AND (r.auto_renew = 1 OR ?4 = 1) AND r.auto_renew_off_at IS NULL AND r.expires_at IS NOT NULL AND r.expires_at > ?1 AND r.expires_at <= ?2 AND (?3 IS NULL OR r.id = ?3) ORDER BY r.expires_at LIMIT 100`
  )
    // Ended already: never charged (Cloudflare renewed it or it lapsed; refreshRegistrations reads which)
    .bind(new Date(now).toISOString(), until, only ?? null, again ? 1 : 0)
    .all<RegRow & { company_alive: string | null; company_owner: string | null }>();
  let charged = 0;
  let ownCardName: string | undefined;
  const fail = (row: RegRow, reason: string, opts: { companyGone?: boolean } = {}) => renewalFailed(env, row, reason, { ...opts, own: ownCardName, again });
  let failed = 0;
  for (const row of results || []) {
    ownCardName = undefined;
    const left = (Date.parse(row.expires_at!) - now) / DAY;
    if (row.renewal_paid_for === row.expires_at) {
      // Cloudflare renews about 30 days before the end; Openprovider when we ask (carryOutRenewals), at the latest on the date
      if (left < (atOpenprovider(row.domain) ? 7 : 25)) {
        await alertOwner(env, `domain_not_renewed:${row.id}:${row.expires_at}`, `Domain ${row.domain}: paid but not renewed`, `<p>The founder paid the renewal of ${escapeHtml(row.domain)}, but ${registrarOf(row.domain)} still shows it ending ${escapeHtml(day(row.expires_at))}. Check the card on the ${registrarOf(row.domain)} account and renew it in Domain Registration.</p>`, DAY);
      }
      continue;
    }
    // Being transferred out: never charged, as the page refuses it (a
    // renewal charged before the request is refunded when it has gone).
    // From AUTO_RENEW_OFF_DAYS on, Cloudflare may renew it on our account:
    // the owner is told, once per end date
    if (transferringOut(row, now)) {
      if (left <= DOMAIN_SALES.autoRenewOffDays) {
        await alertOwner(
          env,
          `domain_transfer_open:${row.id}:${row.expires_at}`,
          `Domain ${row.domain}: transfer out still open, ends ${day(row.expires_at)}`,
          `<p>The founder asked to move ${escapeHtml(row.domain)} to another registrar on ${escapeHtml(day(row.transfer_requested_at))}; it is still in our account and ends ${escapeHtml(day(row.expires_at))}. Its renewal isn't charged to the founder. Check the transfer, or turn auto-renew off at ${registrarOf(row.domain)} so it doesn't renew on our account.</p>`,
          400 * DAY
        );
      }
      continue;
    }
    // A request that stalled (older than transferOutDays): renewed as
    // usual, and the owner told once per end date
    if (row.transfer_state === "requested") {
      await alertOwner(
        env,
        `domain_transfer_stalled:${row.id}:${row.expires_at}`,
        `Domain ${row.domain}: transfer out stalled, renewing as usual`,
        `<p>The founder asked to move ${escapeHtml(row.domain)} to another registrar on ${escapeHtml(day(row.transfer_requested_at))}, more than ${DOMAIN_SALES.transferOutDays} days ago, and it is still in our account. Its renewal is charged as usual (ends ${escapeHtml(day(row.expires_at))}). Check with the founder whether the move is still wanted.</p>`,
        400 * DAY
      );
    }
    if (row.renewal_failed_for === row.expires_at && !again) continue;
    if (!row.company_alive) {
      await fail(row, "the company was deleted", { companyGone: true });
      failed++;
      continue;
    }
    // Above the confirmed price + the cap (checkRenewalPrices emailed the
    // owner): neither the card nor the wallet is charged by itself; the
    // owner's click on the page pays it. Not by AUTO_RENEW_OFF_DAYS: off
    if (overRenewalCap(row)) {
      if (left <= DOMAIN_SALES.autoRenewOffDays) {
        await fail(row, OVER_CAP);
        failed++;
      }
      continue;
    }
    // Pricing v3: the owner's wallet pays, no card per domain (before the
    // notice's date only for a domain without a usable card of its own).
    // One domain's error never stops the others; at the last day it fails
    // A company with its own card: that card, never the wallet or another
    const own = row.company_owner ? await renewalCard(env.DB, row.company_owner, row.company_id) : null;
    if (own) ownCardName = shownCard(own.label) || "saved card";
    if (!own && walletRenews(env, row, row.company_owner)) {
      let w: WalletRenewal;
      try {
        w = await walletRenewal(env, row, { now });
      } catch (e) {
        console.error("domain wallet renewal", row.domain, String((e as Error)?.message || e).slice(0, 200));
        w = { ok: false, why: "later", text: "error" };
        if (left <= DOMAIN_SALES.autoRenewOffDays) w = { ok: false, why: "short", text: "error" };
      }
      if (w.ok) {
        charged++;
        continue;
      }
      if (w.why === "later") continue;
      if (w.why === "gone") {
        await fail(row, "the company was deleted", { companyGone: true });
        failed++;
      } else if (left <= DOMAIN_SALES.autoRenewOffDays) {
        await fail(row, w.why === "limit" ? OVER_LIMIT : WALLET_SHORT);
        failed++;
      } else await walletRenewalNotice(env, row, w.why, now);
      continue;
    }
    const cents = renewalPriceCents(row, now);
    if (own) {
      // Within the owner's spending limits, as from the wallet
      const l = await spendLimits(env.DB, row.company_owner!, now);
      if (cents > l.purchaseCents || l.spentCents + cents > l.monthCents) {
        if (left <= DOMAIN_SALES.autoRenewOffDays) {
          await fail(row, OVER_LIMIT);
          failed++;
        } else await walletRenewalNotice(env, row, "limit", now);
        continue;
      }
    }
    const card = own ? (own.gone ? null : { pm: own.paymentMethod, customer: own.customer }) : row.payment_method_id && row.stripe_customer_id ? { pm: row.payment_method_id, customer: row.stripe_customer_id } : null;
    if (!card || !env.STRIPE_SECRET_KEY) {
      // Handed over (the old owner's card cleared): the new owner may still
      // add theirs until AUTO_RENEW_OFF_DAYS; never anyone else's card
      // Imported (moved in, never bought here): the same grace
      if (!own && (row.handed_over_at || row.imported_at) && env.STRIPE_SECRET_KEY && left > DOMAIN_SALES.autoRenewOffDays) continue;
      await fail(row, NO_CARD);
      failed++;
      continue;
    }
    // Read again right before charging: a handover (members transfer) in the
    // meantime moved the domain and cleared the old owner's card. Anything
    // changed: not now (the next run sees the row as it is)
    const cur = await getReg(env.DB, row.id);
    if (
      !cur ||
      cur.state !== "registered" ||
      cur.user_id !== row.user_id ||
      cur.company_id !== row.company_id ||
      (own ? (await renewalCard(env.DB, row.company_owner!, row.company_id))?.paymentMethod !== card.pm : cur.payment_method_id !== row.payment_method_id || cur.stripe_customer_id !== row.stripe_customer_id) ||
      cur.expires_at !== row.expires_at ||
      cur.renewal_paid_for === cur.expires_at ||
      transferringOut(cur, now) ||
      overRenewalCap(cur)
    )
      continue;
    try {
      const o = {
        customer: card.customer,
        paymentMethod: card.pm,
        cents,
        description: `Renewal of ${row.domain} for 1 year (registrar: ${registrarCompany(row.domain)})`,
        metadata: { op_kind: RENEWAL_CHARGE_KIND, registration_id: row.id, for_expiry: row.expires_at!, domain: row.domain, user_id: row.user_id },
        // The amount in the key: a retry with the same amount is the same
        // charge; another amount is a new one, and a second payment for the
        // year would be refunded (settleRenewal)
        // (a company's own card in it too: another card is another charge)
        key: `domain-renew-${row.id}-${row.expires_at}-${cents}${own ? `-${card.pm}` : ""}`
      };
      // VAT by the customer's address (the purchase's Checkout saved it).
      // The invoice can't be made, whatever the reason: the renewal is still
      // charged, without VAT, and we hear of it (losing the founder's domain
      // over our tax setup would be worse; a second payment for the year is
      // refunded, settleRenewal)
      const pi = await domainStripe.charge(env, { ...o, vat: taxOn(env) }).catch(async (e) => {
        if (!notCharged(e) || cardUnusable(e) || (e as { type?: string })?.type === "StripeIdempotencyError") throw e;
        await alertOwner(env, `domain_tax_calc:${row.id}:${row.expires_at}`, `Domain ${row.domain}: no VAT on its renewal`, `<p>Its invoice couldn't be made (${escapeHtml(String((e as Error)?.message || e).slice(0, 200))}); it is charged without VAT.</p>`, DAY);
        return domainStripe.charge(env, o);
      });
      if (pi.status === "succeeded") {
        charged++;
        // The card was charged: whatever goes wrong settling it now (a Stripe
        // read, D1) is no failed renewal. The webhook (payment_intent.succeeded)
        // or the tick's takeover of a stuck claim finishes it
        await settleRenewal(env, row.id, pi.id, row.expires_at!).catch((e) => console.error("domain renewal charged, settle left to the webhook", String((e as Error)?.message || e).slice(0, 200)));
      } else if (pi.status !== "processing") {
        await fail(row, pi.status);
        failed++;
      }
    } catch (e) {
      const err = e as { type?: string; code?: string; message?: string };
      if (cardUnusable(err) || left <= DOMAIN_SALES.autoRenewOffDays) {
        await fail(row, err.code || (cardUnusable(err) ? "declined" : "couldn't charge in time"));
        failed++;
      } else console.error("domain renewal charge not sent", String(err?.message || e).slice(0, 200));
    }
  }
  return { charged, failed };
}

/** A renewal that failed for this end date and isn't paid since, before
 *  the end, no transfer out: the owner can still pay it (the Retry button on
 *  /billing and the domain page: startRenewal, as the renew link). */
export function failedRenewalOpen(
  r: Pick<RegRow, "state" | "expires_at" | "renewal_failed_for" | "renewal_paid_for" | "transfer_state" | "transfer_requested_at"> & { sandbox?: number | null; auto_renew_off_at?: string | null },
  now = Date.now()
): boolean {
  return (
    r.state === "registered" &&
    !r.sandbox &&
    !r.auto_renew_off_at &&
    !!r.expires_at &&
    r.renewal_failed_for === r.expires_at &&
    r.renewal_paid_for !== r.expires_at &&
    Date.parse(r.expires_at) > now &&
    !transferringOut(r, now)
  );
}

/** The failure email's and the reminders' line for an owner who doesn't want it (the auto-renew-off route: their choice, retries and reminders stop) */
const LET_IT_END = `Don't need it? Click "Let it end" next to Retry, and we stop retrying and reminding you.`;

/**
 * Daily, after runDomainRenewals: renewals that failed for this end date
 * and are still unpaid (auto-renew off since, not by the owner's choice:
 * "Let it end" stops this). Failed because the wallet was short: tried
 * again from the owner's wallet at each daily run (walletRenewal: within
 * their limits, one debit per end date) until retryStopDays before the end;
 * paid: auto-renew on again. Other reasons (the spending limit, a price above the confirmed
 * one, a card) wait for the owner. Unpaid: the owner is reminded
 * remindDays before the end, once each (billing_notice), unless it failed
 * after that day (the failure email said it).
 */
export async function followFailedRenewals(env: Env, now = Date.now()): Promise<{ paid: number; reminded: number }> {
  const failure = (col: string) =>
    `(SELECT p.${col} FROM domain_payment p WHERE p.registration_id = r.id AND p.kind = 'renewal' AND p.state = 'failed' AND p.for_expiry = r.expires_at ORDER BY p.created_at DESC LIMIT 1)`;
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.user_id AS company_owner, ${failure("note")} AS failed_note, ${failure("created_at")} AS failed_at
       FROM domain_registration r JOIN "company" c ON c.id = r.company_id
      WHERE r.state = 'registered' AND r.sandbox = 0 AND r.auto_renew_off_at IS NULL AND r.expires_at IS NOT NULL AND r.expires_at > ?1 AND r.renewal_failed_for = r.expires_at
        AND (r.renewal_paid_for IS NULL OR r.renewal_paid_for != r.expires_at) AND ${NOT_TRANSFERRING_OUT_SQL("?2")}
      ORDER BY r.expires_at LIMIT 100`
  )
    .bind(new Date(now).toISOString(), transferOutSince(now))
    .all<RegRow & { company_owner: string; failed_note: string | null; failed_at: string | null }>();
  let paid = 0;
  let reminded = 0;
  for (const row of results || []) {
    const end = Date.parse(row.expires_at!);
    const retries = row.failed_note === WALLET_SHORT && end - now > DOMAIN_SALES.retryStopDays * DAY;
    // A company with its own card: never the wallet. One given since it failed is tried
    const own = await renewalCard(env.DB, row.company_owner, row.company_id);
    if (own && !own.gone && row.failed_at && own.chosenAt! > row.failed_at && end - now > DOMAIN_SALES.retryStopDays * DAY) {
      const r = await runDomainRenewals(env, now, row.id, true).catch((e) => (console.error("domain renewal retry", row.domain, String((e as Error)?.message || e).slice(0, 200)), null));
      if (r?.charged) paid++;
      if (r?.charged || r?.failed) continue;
    }
    if (!own && retries && walletRenews(env, row, row.company_owner)) {
      const w = await walletRenewal(env, row, { now }).catch((e) => (console.error("domain renewal retry", row.domain, String((e as Error)?.message || e).slice(0, 200)), null));
      if (w?.ok) {
        paid++;
        continue;
      }
    }
    const d = [...DOMAIN_SALES.remindDays].sort((a, b) => a - b).find((n) => end - now <= n * DAY);
    if (d === undefined || (row.failed_at && Date.parse(row.failed_at) > end - d * DAY)) continue;
    const kind = `domain_renew_remind_${d}`;
    const period = `${row.id}:${row.expires_at}`;
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
      .bind(row.company_owner, kind, period, new Date(now).toISOString())
      .run()
      .catch(() => null);
    if (!claimed?.meta?.changes) continue;
    const sent = await emailFounder(
      env,
      { ...row, user_id: row.company_owner },
      `Reminder: ${row.domain} ends on ${day(row.expires_at)}`,
      [
        `The renewal of ${row.domain} (${usd(renewalPriceCents(row, now))} for a year) isn't paid, so it ends on ${day(row.expires_at)}: your website and email on it stop then.`,
        `To keep it, click Retry next to it on your billing page: ${billingUrl(env)}`,
        ...(own ? [`Or change the company's own card under Cards there: we try the new card within a day, until a week before it ends.`] : retries ? [`Or add credit to your usage wallet: we try again by ourselves once a day until a week before it ends.`] : []),
        LET_IT_END
      ],
      `domain-renew-remind-${d}-${row.id}-${row.expires_at}`
    ).catch(() => false);
    if (sent) reminded++;
    // Not sent (the day's email cap, no address): tomorrow's run tries again
    else await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`).bind(row.company_owner, kind, period).run().catch(() => null);
  }
  return { paid, reminded };
}

/**
 * Daily, before the renewals: domains that renew within offReminderDays
 * (auto-renew on, this year neither paid nor failed, no transfer out) read
 * their renewal fee again from Cloudflare (the domain's own; none: the
 * ending's standard price, only when higher than the stored fee; neither:
 * the stored one stays, counted as unpriced), so the renewal is charged at
 * Cloudflare's price now + the margin. A fee above the confirmed one +
 * renewalCapBps (overRenewalCap) is never charged by itself: the company's
 * owner is emailed once per end date with the page that renews it at the
 * new price (their click is the confirm); first seen after the "renew by"
 * date, no such email: the failure email carries it. Not renewed by
 * AUTO_RENEW_OFF_DAYS: runDomainRenewals turns auto-renew off and emails
 * again (renewalFailed). Charges nothing.
 */
export async function checkRenewalPrices(env: Env, now = Date.now()): Promise<{ checked: number; held: number; unpriced: number }> {
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.user_id AS company_owner FROM domain_registration r JOIN "company" c ON c.id = r.company_id
     WHERE r.state = 'registered' AND r.sandbox = 0 AND r.auto_renew = 1 AND r.auto_renew_off_at IS NULL
       AND r.expires_at IS NOT NULL AND r.expires_at > ?1 AND r.expires_at <= ?2
       AND (r.renewal_failed_for IS NULL OR r.renewal_failed_for != r.expires_at)
       AND (r.renewal_paid_for IS NULL OR r.renewal_paid_for != r.expires_at)
       AND ${NOT_TRANSFERRING_OUT_SQL("?3")}
     ORDER BY r.expires_at LIMIT 100`
  )
    .bind(new Date(now).toISOString(), new Date(now + DOMAIN_SALES.offReminderDays * DAY).toISOString(), transferOutSince(now))
    .all<RegRow & { company_owner: string }>();
  let checked = 0;
  let held = 0;
  let unpriced = 0;
  // The ending's price, once per ending a run
  const endings = new Map<string, Promise<{ cents: number; suffix: string } | null>>();
  for (const found of results || []) {
    let row: RegRow = found;
    const g = await getRegistrarDomain(env, false, row.domain).catch(() => null);
    const own = g?.ok ? domainRenewalFee(g.result) : null;
    let fee: { cents: number; field: string } | null = own;
    if (!own) {
      // None of its own (moved-in domains today): the ending's standard
      // price, only to raise the stored fee. Never to lower it: a premium
      // or otherwise priced name (an import's confirmed renewalCostUsd)
      // would then be charged far less than Cloudflare takes
      const suffix = parse(row.domain).publicSuffix || "";
      if (!endings.has(suffix)) endings.set(suffix, endingRenewalCost(env, false, row.domain).catch(() => null));
      const e = await endings.get(suffix)!;
      if (e) fee = { cents: Math.max(e.cents, row.renewal_cost_cents), field: `the .${e.suffix} standard price` };
    }
    if (!fee) unpriced++;
    if (fee) {
      checked++;
      if (fee.cents !== row.renewal_cost_cents) {
        // The first change keeps the fee confirmed before it (NULL: the stored one)
        const changed = await env.DB.prepare(
          `UPDATE domain_registration SET renewal_confirmed_cents = COALESCE(renewal_confirmed_cents, renewal_cost_cents), renewal_cost_cents = ?1, updated_at = ?2
            WHERE id = ?3 AND renewal_cost_cents = ?4 AND (renewal_paid_for IS NULL OR renewal_paid_for != expires_at) RETURNING *`
        )
          .bind(fee.cents, nowIso(now), row.id, row.renewal_cost_cents)
          .first<RegRow>();
        if (changed) {
          console.log("domain renewal price", row.domain, usd(row.renewal_cost_cents), "->", usd(fee.cents), fee.field);
          row = changed;
        }
      }
    }
    if (!overRenewalCap(row)) continue;
    held++;
    const exp = row.expires_at!;
    const by = plusDays(exp, -DOMAIN_SALES.autoRenewOffDays);
    // First seen this late: no "renew by" date that has passed; the
    // failure email (runDomainRenewals, right after) carries the link
    if (Date.parse(by) <= now) continue;
    const kind = "domain_renew_confirm";
    const period = `${row.id}:${row.expires_at}`;
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
      .bind(found.company_owner, kind, period, new Date(now).toISOString())
      .run()
      .catch(() => null);
    if (!claimed?.meta?.changes) continue;
    const ok = await emailFounder(
      env,
      { ...row, user_id: found.company_owner },
      `Action needed: ${row.domain} costs more to renew`,
      [
        `Renewing ${row.domain} now costs ${usd(nextRenewalPriceCents(row, now))} a year, up from the ${usd(nextRenewalPriceCents({ ...row, renewal_cost_cents: confirmedRenewalCost(row) }, now))} you agreed to: ${registrarOf(row.domain)}'s price for it went up. We don't charge more without you.`,
        `To keep it, renew it at the new price on the domain page: ${DOMAIN_PAGE}?renew=${encodeURIComponent(row.domain)}`,
        `Not renewed by ${day(by)}: we turn auto-renew off, and ${row.domain} ends on ${day(exp)}.`
      ],
      `domain-renew-confirm-${row.id}-${exp}`
    ).catch(() => false);
    // Not sent (the day's email cap, no address): tomorrow's run tries again
    if (!ok) await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`).bind(found.company_owner, kind, period).run().catch(() => null);
  }
  return { checked, held, unpriced };
}

/**
 * Daily: domains whose auto-renew is off without the founder choosing it
 * here (imported with Cloudflare's off, or Cloudflare silent; turned off at
 * Cloudflare) and that end within offReminderDays: the company's owner is
 * emailed once per end date, so the domain never lapses unannounced. Also
 * for one imported off (auto_renew_off_at at the import: the setting from
 * before the move, kept off by the refresh). Not for an off the founder
 * chose here (auto_renew_off_at, later), a failed renewal (that
 * email went already), a paid year or a transfer out. Charges nothing.
 */
export async function remindAutoRenewOff(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.user_id AS company_owner FROM domain_registration r JOIN "company" c ON c.id = r.company_id
     WHERE r.state = 'registered' AND r.sandbox = 0 AND COALESCE(r.auto_renew, 0) = 0 AND (r.auto_renew_off_at IS NULL OR r.auto_renew_off_at = r.imported_at)
       AND r.expires_at IS NOT NULL AND r.expires_at > ?1 AND r.expires_at <= ?2
       AND (r.renewal_failed_for IS NULL OR r.renewal_failed_for != r.expires_at)
       AND (r.renewal_paid_for IS NULL OR r.renewal_paid_for != r.expires_at)
       AND ${NOT_TRANSFERRING_OUT_SQL("?3")}
     ORDER BY r.expires_at LIMIT 100`
  )
    .bind(new Date(now).toISOString(), new Date(now + DOMAIN_SALES.offReminderDays * DAY).toISOString(), transferOutSince(now))
    .all<RegRow & { company_owner: string }>();
  let sent = 0;
  for (const row of results || []) {
    const kind = "domain_auto_renew_off";
    const period = `${row.id}:${row.expires_at}`;
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
      .bind(row.company_owner, kind, period, new Date(now).toISOString())
      .run()
      .catch(() => null);
    if (!claimed?.meta?.changes) continue;
    const exp = row.expires_at!;
    const by = plusDays(exp, -DOMAIN_SALES.autoRenewOffDays);
    const page = DOMAIN_PAGE;
    const ok = await emailFounder(
      env,
      { ...row, user_id: row.company_owner },
      `${row.domain} ends on ${day(exp)}: auto-renew is off`,
      [
        `Auto-renew is off for ${row.domain}, so it ends on ${day(exp)}: your website and email on it stop then, and after a grace period anyone can register it.`,
        Date.parse(by) > now
          ? `To keep it, turn auto-renew on on the domains page by ${day(by)}: ${page}. It then renews for ${usd(nextRenewalPriceCents(row, now))} a year.`
          : `To keep it, renew it on the domains page (${usd(nextRenewalPriceCents(row, now))} for a year): ${page}?renew=${encodeURIComponent(row.domain)}`,
        "If you mean to let it go, there is nothing to do."
      ],
      `domain-auto-renew-off-${row.id}-${exp}`
    ).catch(() => false);
    // Not sent (the day's email cap, no address): tomorrow's run tries again
    if (!ok) {
      await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`).bind(row.company_owner, kind, period).run().catch(() => null);
      continue;
    }
    sent++;
  }
  return sent;
}

/** ICANN: a registrant Cloudflare emails a link after a new registration
 *  confirms their address within 15 days, or the domain is suspended. It
 *  "may" send one: contact details verified before need no new check */
export const REGISTRANT_CONFIRM_DAYS = 15;
/** Reminders on these days after the registration */
const CONFIRM_REMIND_DAYS = [7, 12] as const;

/** Where Cloudflare's own link goes, if it sends one: the client's address, else the registrant contact's. */
function registrantAddress(row: Pick<RegRow, "registrant_email" | "contact">): string | null {
  if (row.registrant_email) return row.registrant_email;
  try {
    const c = JSON.parse(row.contact || "{}") as { email?: unknown };
    return typeof c.email === "string" && c.email ? c.email : null;
  } catch {
    return null;
  }
}

/**
 * Daily: a domain bought here at Cloudflare (an ICANN ending) 7 and 12 days
 * after its registration: the company's owner is reminded to click the
 * registrar's own link, if they got one, once per day of the two (the later one only, when
 * the first was missed). The registrar's API doesn't say whether a link
 * was sent or clicked, only that a domain is suspended: the email says so. Not for country endings (Openprovider: each registry's own rule, on the
 * purchase page), a domain moved in, or one Cloudflare already suspended
 * (refreshRegistrations tells of that). Charges nothing.
 */
export async function remindRegistrantConfirm(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.user_id AS company_owner FROM domain_registration r JOIN "company" c ON c.id = r.company_id
     WHERE r.state = 'registered' AND r.sandbox = 0 AND r.imported_at IS NULL AND r.registered_at IS NOT NULL
       AND r.registered_at > ?1 AND r.registered_at <= ?2 AND COALESCE(r.cf_status, '') != 'suspended'
     ORDER BY r.registered_at LIMIT 100`
  )
    .bind(new Date(now - REGISTRANT_CONFIRM_DAYS * DAY).toISOString(), new Date(now - CONFIRM_REMIND_DAYS[0] * DAY).toISOString())
    .all<RegRow & { company_owner: string }>();
  let sent = 0;
  for (const row of results || []) {
    if (atOpenprovider(row.domain)) continue;
    const age = (now - Date.parse(row.registered_at!)) / DAY;
    const remind = [...CONFIRM_REMIND_DAYS].reverse().find((d) => age >= d);
    if (!remind) continue;
    const kind = "domain_registrant_confirm";
    // One per domain and day: the later one also stands for a missed earlier one
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
      .bind(row.company_owner, kind, `${row.id}:${remind}`, new Date(now).toISOString())
      .run()
      .catch(() => null);
    if (!claimed?.meta?.changes) continue;
    const by = new Date(Date.parse(row.registered_at!) + REGISTRANT_CONFIRM_DAYS * DAY).toISOString();
    const to = registrantAddress(row);
    const ok = await emailFounder(
      env,
      { ...row, user_id: row.company_owner },
      `${row.domain}: if Cloudflare emailed a link, click it by ${day(by)}`,
      [
        `When ${row.domain} was registered, Cloudflare (the registrar) may have emailed ${to ? to : "the registrant's address"} a link to confirm that address. If it did and the link isn't clicked by ${day(by)} (15 days, an ICANN rule), Cloudflare suspends the domain, and the website and email on it stop until it is.`,
        `Please look once for an email from Cloudflare about verifying the registrant's contact details${to && row.registrant_email ? " (your client gets it)" : ""}, also in spam, and click the link if it is there.`,
        "No email, also not in spam? Then usually nothing is needed. Already clicked it? Then you're done. We can't see whether Cloudflare sent a link or whether it was clicked, so we remind you anyway. Got the email but lost it? Write to support@firmkit.ai and we have it sent again."
      ],
      `domain-registrant-confirm-${row.id}-${remind}`
    ).catch(() => false);
    // Not sent (the day's email cap, no address): tomorrow's run tries again
    if (!ok) {
      await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`).bind(row.company_owner, kind, `${row.id}:${remind}`).run().catch(() => null);
      continue;
    }
    sent++;
  }
  return sent;
}

/** A domain the registrar reports suspended: the company's owner is told
 *  what it means and what to do, and we hear of it, once per suspension
 *  (billing_notice; claimed, and given back when the email wasn't sent, so
 *  the next read tries again; cleared when it is active again). */
async function toldSuspended(env: Env, row: RegRow, now: number): Promise<void> {
  if (row.sandbox === 1) return;
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(row.company_id).first<{ user_id: string }>();
  if (!owner) return;
  const kind = "domain_suspended";
  const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`)
    .bind(owner.user_id, kind, row.id, nowIso(now))
    .run()
    .catch(() => null);
  if (!claimed?.meta?.changes) return;
  const fresh = !!row.registered_at && now - Date.parse(row.registered_at) < (REGISTRANT_CONFIRM_DAYS + 30) * DAY && !row.imported_at && !atOpenprovider(row.domain);
  await alertOwner(
    env,
    `domain_suspended:${row.id}`,
    `Domain ${row.domain} is suspended at ${registrarOf(row.domain)}`,
    `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}) has status suspended.${fresh ? " Most likely the registrant didn't confirm their address in 15 days: resend the verification email from the registrar's dashboard for this domain." : ""}</p>`,
    DAY
  ).catch(() => null);
  const to = registrantAddress(row);
  const ok = await emailFounder(
    env,
    { ...row, user_id: owner.user_id },
    `${row.domain} is suspended by the registrar`,
    [
      `${registrarOf(row.domain)}, the registrar, has suspended ${row.domain}: the website and email on it don't work until this is solved.`,
      fresh
        ? `Most likely the link in their email to ${to || "the registrant's address"} wasn't clicked within 15 days. If you still have that email, click the link: the domain usually works again within hours. Otherwise write to support@firmkit.ai and we have it sent again.`
        : "Write to support@firmkit.ai and we look into it with the registrar.",
      "Nothing is lost: the domain stays registered to you."
    ],
    `domain-suspended-${row.id}-${nowIso(now).slice(0, 10)}`
  ).catch(() => false);
  // Not sent (the day's email cap, Resend): the next read tries again
  if (!ok) await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = ? AND period = ?`).bind(owner.user_id, kind, row.id).run().catch(() => null);
}

/** An end date this much later is a renewal, less a date that shifted (domain-openprovider.ts) */
export const RENEWED_DAYS = 180;

/** Whether a domain is really gone from the registrar account: not in a
 *  complete list of its registrations, or a second 404 on a later UTC day
 *  (a list that may be cut short proves nothing). */
async function confirmedGone(env: Env, row: RegRow, now: number): Promise<boolean> {
  const list = await listRegistrations(env, row.sandbox === 1);
  const listed = !!list && list.items.some((x) => x.domain_name.toLowerCase() === row.domain);
  if (listed) return false;
  if (list && listCovers(list, row.sandbox === 1, row.domain)) return true;
  return !!row.missing_since && row.missing_since.slice(0, 10) < nowIso(now).slice(0, 10);
}

/**
 * Daily: bought domains read back from Cloudflare (expiry, auto-renew,
 * status), the oldest first, rows of both registrars (each its own). A 404
 * only counts once confirmed (confirmedGone): then, after a transfer
 * request, transferred out (a renewal paid that Cloudflare didn't carry out
 * is refunded); otherwise lapsed, and the owner looks.
 */
export async function refreshRegistrations(env: Env, now = Date.now(), limit = 50): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT * FROM domain_registration WHERE state = 'registered' ORDER BY COALESCE(checked_at, '') LIMIT ?`).bind(limit).all<RegRow>();
  let n = 0;
  for (const row of results || []) {
    const g = await getRegistration(env, row.sandbox === 1, row.domain);
    const at = nowIso(now);
    if (g.ok && g.result) {
      const r = g.result;
      const state = r.status === "pending_delete" ? "lapsed" : "registered";
      await env.DB.prepare(
        // At Openprovider a paid renewal is keyed by the end date we know until
        // it is carried out (a year on): a date a few days off never unpays it
        `UPDATE domain_registration SET expires_at = CASE WHEN ?7 AND renewal_paid_for = expires_at AND julianday(?1) - julianday(expires_at) < ${RENEWED_DAYS} THEN expires_at ELSE COALESCE(?1, expires_at) END, auto_renew = COALESCE(?2, auto_renew), cf_status = ?3, state = ?4, missing_since = NULL, checked_at = ?5, updated_at = ?5 WHERE id = ?6`
      )
        .bind(isoOf(r.expires_at), row.auto_renew_off_at ? 0 : typeof r.auto_renew === "boolean" ? (r.auto_renew ? 1 : 0) : null, r.status || null, state, at, row.id, row.sandbox !== 1 && atOpenprovider(row.domain) ? 1 : 0)
        .run();
      // Suspended: we and the owner hear of it, once per suspension; active again: a later one is told again
      if (r.status === "suspended") await toldSuspended(env, row, now).catch((e) => console.error("domain suspended: not told", String(e).slice(0, 120)));
      else if (r.status && row.cf_status === "suspended") await env.DB.prepare(`DELETE FROM billing_notice WHERE kind = 'domain_suspended' AND period = ?`).bind(row.id).run().catch(() => null);
      // The founder turned auto-renew off, Cloudflare still says on (the
      // change didn't stick): again, until it does; never charged meanwhile
      if (row.auto_renew_off_at && r.auto_renew !== false && state === "registered") await setAutoRenew(env, row.sandbox === 1, row.domain, false);
      n++;
    } else if (g.status === 404) {
      if (!(await confirmedGone(env, row, now))) {
        await env.DB.prepare(`UPDATE domain_registration SET missing_since = COALESCE(missing_since, ?1), checked_at = ?1 WHERE id = ?2`).bind(at, row.id).run();
        continue;
      }
      const out = row.transfer_state === "requested";
      await env.DB.prepare(`UPDATE domain_registration SET state = ?1, transfer_state = CASE WHEN ?2 THEN 'done' ELSE transfer_state END, checked_at = ?3, updated_at = ?3 WHERE id = ?4 AND state = 'registered'`)
        .bind(out ? "transferred_out" : "lapsed", out ? 1 : 0, at, row.id)
        .run();
      // Left with this year's renewal paid but not carried out by Cloudflare: refunded
      if (row.expires_at && row.renewal_paid_for === row.expires_at) {
        // The payment that counted (its settle may have stopped before 'succeeded')
        const pay = row.renewal_paid_pi
          ? { payment_intent_id: row.renewal_paid_pi }
          : await env.DB.prepare(`SELECT payment_intent_id FROM domain_payment WHERE registration_id = ? AND kind = 'renewal' AND state IN ('succeeded', 'claimed') AND for_expiry = ? LIMIT 1`)
              .bind(row.id, row.expires_at)
              .first<{ payment_intent_id: string | null }>();
        if (pay?.payment_intent_id?.startsWith("wallet:")) {
          // Paid from the wallet (pricing v3): credited back, once
          const ref = pay.payment_intent_id.slice("wallet:".length);
          const debit = await env.DB.prepare(`SELECT user_id, company_id, amount_micros FROM wallet_ledger WHERE ref = ?`).bind(ref).first<{ user_id: string; company_id: string; amount_micros: number }>();
          if (debit && debit.amount_micros < 0) {
            await chargeWallet(env.DB, { userId: debit.user_id, companyId: debit.company_id, kind: "domain", micros: debit.amount_micros, ref: `${ref}:back`, note: `${row.domain} left before ${registrarOf(row.domain)} renewed it: renewal given back`, prepaid: false, now });
            await addPayment(env.DB, { reg: row, kind: "refund", state: "succeeded", cents: Math.round(-debit.amount_micros / 10_000), cost: row.renewal_cost_cents, pi: `wallet:${ref}:back`, forExpiry: row.expires_at, note: "to the wallet", payer: debit.user_id });
          }
        } else if (pay?.payment_intent_id) {
          const pi = await domainStripe.payment(env, pay.payment_intent_id).catch(() => null);
          if (pi) {
            const why = out ? `the domain moved to another registrar before ${registrarOf(row.domain)} renewed it` : `the domain left our account before ${registrarOf(row.domain)} renewed it`;
            await refundRenewal(env, { ...row, state: out ? "transferred_out" : "lapsed" }, pi, why, { recorded: true });
          }
        }
      }
      if (!out) await alertOwner(env, `domain_gone:${row.id}`, `Domain ${row.domain} is gone from the ${registrarOf(row.domain)} account`, `<p>${escapeHtml(row.domain)} (company ${escapeHtml(row.company_id)}) isn't in Domain Registration anymore, without a transfer request.</p>`, DAY);
      n++;
    } else {
      await env.DB.prepare(`UPDATE domain_registration SET checked_at = ? WHERE id = ?`).bind(at, row.id).run();
    }
  }
  return n;
}

/**
 * Daily: every registration in the registrar account against our rows, per
 * registrar (live; the sandbox too when it is on or has rows). A domain
 * registered there without a live row of ours (registered on our card for
 * nobody, or refunded while it went through), and a registered row
 * Cloudflare doesn't list (only from a complete list): one owner alert.
 */
export async function reconcileRegistrations(env: Env, now = Date.now()): Promise<{ orphans: string[]; missing: string[]; complete: boolean; unclaimed: number } | null> {
  const box = await sandboxInUse(env);
  const orphans: string[] = [];
  const missing: string[] = [];
  let unclaimed = 0;
  let complete = true;
  let answered = false;
  for (const mode of box ? [0, 1] : [0]) {
    const list = await listRegistrations(env, mode === 1);
    if (!list) continue;
    answered = true;
    const theirs = new Set(list.items.map((r) => r.domain_name.toLowerCase()));
    const ours = await liveRowsByDomain(env, mode);
    const tag = mode ? " (sandbox)" : "";
    // Without a row here: an orphan to look at only when it looks like a
    // purchase of ours gone wrong (registered in the last week), or when
    // Cloudflare will renew it on our card soon (auto-renew on, ending
    // within RENEW_DAYS). Older ones (moved in from another account) are
    // unclaimed: the admin imports them (GET /admin/api/domains/unclaimed)
    for (const r of list.items) {
      const d = r.domain_name.toLowerCase();
      if (ours.has(d)) continue;
      const fresh = !!r.created_at && now - Date.parse(r.created_at) < 7 * DAY;
      // A field Cloudflare left out counts against us: alerted, not just counted
      const renewsSoon = r.auto_renew !== false && (!r.expires_at || !(Date.parse(r.expires_at) - now >= DOMAIN_SALES.renewDays * DAY));
      if (fresh || renewsSoon) orphans.push(d + tag + (renewsSoon && !fresh ? ` (auto-renew on, ends ${day(isoOf(r.expires_at))})` : ""));
      else unclaimed++;
    }
    // "Not listed" only from a list whose count matches Cloudflare's total
    missing.push(...[...ours].filter(([d, st]) => st === "registered" && !theirs.has(d) && listCovers(list, mode === 1, d)).map(([d]) => d + tag));
    if (!list.complete || list.opComplete === false) complete = false;
  }
  if (!answered) return null;
  orphans.sort();
  missing.sort();
  if (orphans.length || missing.length) {
    // Each with its registrar: both are in the lists
    const at = (s: string) => escapeHtml(s.replace(/^\S+/, (d) => `${d} (${registrarOf(d)})`));
    await alertOwner(
      env,
      "domain_reconcile",
      `Domains: ${orphans.length} at the registrar without a row here, ${missing.length} purchases not at their registrar`,
      `${orphans.length ? `<p>At the registrar (Cloudflare's Domain Registration, or Openprovider) with no row here, registered this week or renewing on our account soon: ${orphans.map(at).join(", ")}. Import it (POST /admin/api/domains/import) or turn auto-renew off.</p>` : ""}${
        missing.length ? `<p>Registered here, not listed by their registrar: ${missing.map(at).join(", ")}</p>` : ""
      }${complete ? "" : "<p>A registrar's list didn't give a matching total, so purchases missing from it aren't checked.</p>"}${unclaimed ? `<p>${unclaimed} more unclaimed (moved in): GET /admin/api/domains/unclaimed.</p>` : ""}`,
      20 * 3600_000
    );
  }
  return { orphans, missing, complete, unclaimed };
}

/** The sandbox registrar is in use: the worker is in sandbox mode, or has sandbox rows. */
export async function sandboxInUse(env: Env): Promise<boolean> {
  return sandboxOn(env) || !!(await env.DB.prepare(`SELECT 1 AS x FROM domain_registration WHERE sandbox = 1 LIMIT 1`).first().catch(() => null));
}

/** Our live rows of one registrar (domain -> state). */
async function liveRowsByDomain(env: Env, sandbox: number): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare(`SELECT domain, state FROM domain_registration WHERE sandbox = ? AND state IN ('paid', 'registering', 'registered')`)
    .bind(sandbox)
    .all<{ domain: string; state: string }>();
  return new Map((results || []).map((r) => [r.domain, r.state]));
}

/** Registrations in the registrar account with no live row here (moved in
 *  from another Cloudflare account, or a purchase gone wrong), per
 *  registrar: what the admin can import. null when Cloudflare didn't answer. */
export async function unclaimedRegistrations(env: Env): Promise<{ sandbox: boolean; domain: string; status: string | null; createdAt: string | null; expiresAt: string | null; autoRenew: boolean | null }[] | null> {
  const out: { sandbox: boolean; domain: string; status: string | null; createdAt: string | null; expiresAt: string | null; autoRenew: boolean | null }[] = [];
  let answered = false;
  for (const mode of (await sandboxInUse(env)) ? [0, 1] : [0]) {
    const list = await listRegistrations(env, mode === 1);
    if (!list) continue;
    answered = true;
    const ours = await liveRowsByDomain(env, mode);
    for (const r of list.items) {
      const d = r.domain_name.toLowerCase();
      if (!ours.has(d)) out.push({ sandbox: mode === 1, domain: d, status: r.status || null, createdAt: day(isoOf(r.created_at)), expiresAt: day(isoOf(r.expires_at)), autoRenew: typeof r.auto_renew === "boolean" ? r.auto_renew : null });
    }
  }
  if (!answered) return null;
  return out.sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
}

/** Every 15 minutes (rows of both registrars, each call to the row's own):
 *  registrations still running followed; paid ones that never started (the
 *  webhook ended early) registered; new ones that aren't connected tried again; refunds that failed tried again;
 *  auto-renew turned off where a failed renewal couldn't; checkouts past
 *  their time expired. */
export async function domainSalesTick(env: Env, now = Date.now()): Promise<void> {
  const db = env.DB;
  const old = new Date(now - DOMAIN_SALES.followAfterMs).toISOString();
  // The longest unchecked first: some take days, and they don't hold up the
  // others (checked_at; marked before the call, so one that fails moves on too)
  const { results: running } = await db.prepare(`SELECT * FROM domain_registration WHERE state = 'registering' AND registering_at < ? ORDER BY COALESCE(checked_at, ''), registering_at LIMIT 20`).bind(old).all<RegRow>();
  for (const r of running || []) {
    await db.prepare(`UPDATE domain_registration SET checked_at = ? WHERE id = ? AND state = 'registering'`).bind(nowIso(now), r.id).run();
    await followRegistration(env, r, now);
  }
  const { results: paid } = await db.prepare(`SELECT * FROM domain_registration WHERE state = 'paid' AND updated_at < ? ORDER BY updated_at LIMIT 20`).bind(old).all<RegRow>();
  for (const r of paid || []) await registerPaid(env, r);
  // Registered less than a day ago as we saw it (registering_at), not connected or cut off: again (connectNew),
  // for the company that bought it only
  const { results: loose } = await db
    .prepare(
      `SELECT * FROM domain_registration WHERE state = 'registered' AND sandbox = 0 AND imported_at IS NULL AND paid_at IS NOT NULL AND MAX(paid_at, COALESCE(registering_at, '')) > ?1 AND connected_at IS NULL
         AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = domain_registration.company_id)
         AND ((instr(connect_error, '${RETRY}' || company_id || ' ') = 1 AND updated_at < ?2)
           OR (instr(connect_error, '${TURN}' || company_id || ' ') = 1 AND substr(connect_error, length('${TURN}' || company_id || ' ') + 1, 24) <= ?3))
       ORDER BY updated_at LIMIT 5`
    )
    .bind(nowIso(now - CONNECT_RETRY_MS), old, nowIso(now - TURN_STALE_MS))
    .all<RegRow>();
  for (const r of loose || []) {
    const t = await takeTurn(db, r, now);
    if (!t) continue;
    const g = await getRegistration(env, false, r.domain);
    if (g.ok && isoOf(g.result?.created_at)) await connectNew(env, t.row, t.turn, g.result!.created_at, true);
    else {
      // Not known whether it is a first registration: nothing done, next time again
      const why = `${RETRY}${r.company_id} ${r.connect_error!.startsWith(RETRY) ? connectProblem(r) : "Cloudflare didn't answer."}`;
      await db.prepare(`UPDATE domain_registration SET connect_error = ? WHERE id = ? AND connect_error = ?`).bind(why, r.id, t.turn).run();
      await alertNotConnected(env, r, "its registration couldn't be read at Cloudflare.");
    }
  }
  await pendingZones(env, now);
  const { results: unrefunded } = await db
    .prepare(`SELECT * FROM domain_registration WHERE state = 'failed' AND sandbox = 0 AND payment_intent_id IS NOT NULL AND refund_id IS NULL AND updated_at < ? LIMIT 20`)
    .bind(old)
    .all<RegRow>();
  for (const r of unrefunded || []) await refundPurchase(env, r, r.error || "not registered", { force: true });
  // A failed renewal whose auto-renew-off Cloudflare refused: again, until
  // it sticks. Paid since (a retry, the owner's click): it stays on
  const { results: stillOn } = await db
    .prepare(
      `SELECT * FROM domain_registration WHERE state = 'registered' AND auto_renew = 1 AND expires_at IS NOT NULL AND renewal_failed_for = expires_at AND (renewal_paid_for IS NULL OR renewal_paid_for != expires_at) LIMIT 20`
    )
    .all<RegRow>();
  for (const r of stillOn || []) {
    const off = await setAutoRenew(env, r.sandbox === 1, r.domain, false);
    if (off.ok) await db.prepare(`UPDATE domain_registration SET auto_renew = 0, updated_at = ? WHERE id = ?`).bind(nowIso(now), r.id).run();
  }
  // The other way: a failed renewal paid since whose auto-renew is off (an
  // earlier tick turned it off, or the failure landed after the payment),
  // not the owner's choice, no transfer out, not ended: on again
  const { results: paidOff } = await db
    .prepare(
      `SELECT r.* FROM domain_registration r WHERE r.state = 'registered' AND COALESCE(r.auto_renew, 0) = 0 AND r.auto_renew_off_at IS NULL AND r.expires_at IS NOT NULL AND r.expires_at > ?1
         AND r.renewal_failed_for = r.expires_at AND r.renewal_paid_for = r.expires_at AND ${NOT_TRANSFERRING_OUT_SQL("?2")} LIMIT 20`
    )
    .bind(nowIso(now), transferOutSince(now))
    .all<RegRow>();
  for (const r of paidOff || []) {
    const on = await setAutoRenew(env, r.sandbox === 1, r.domain, true);
    if (on.ok) await db.prepare(`UPDATE domain_registration SET auto_renew = 1, updated_at = ? WHERE id = ? AND auto_renew_off_at IS NULL`).bind(nowIso(now), r.id).run();
  }
  // Renewal payments whose settle got stuck (claimed, never finished): taken
  // over and finished here; still stuck after an hour, the owner looks
  const { results: stuck } = await db
    .prepare(`SELECT id, registration_id, payment_intent_id, for_expiry, COALESCE(claimed_at, created_at) AS since FROM domain_payment WHERE kind = 'renewal' AND state = 'claimed' AND COALESCE(claimed_at, created_at) < ? LIMIT 20`)
    .bind(new Date(now - CLAIM_STALE_MS).toISOString())
    .all<{ id: string; registration_id: string; payment_intent_id: string; for_expiry: string | null; since: string }>();
  for (const p of stuck || []) {
    await settleRenewal(env, p.registration_id, p.payment_intent_id, p.for_expiry || "").catch((e) => console.log("domain renewal takeover failed", String(e).slice(0, 120)));
    const still = await db.prepare(`SELECT 1 AS x FROM domain_payment WHERE id = ? AND state = 'claimed'`).bind(p.id).first();
    if (still && now - Date.parse(p.since) > 3600_000) {
      await alertOwner(env, `domain_claim_stuck:${p.id}`, `Domain renewal payment stuck: ${p.payment_intent_id}`, `<p>The renewal payment ${escapeHtml(p.payment_intent_id)} (registration ${escapeHtml(p.registration_id)}) has been half-settled since ${escapeHtml(p.since)}. Check whether it counts (renewal_paid_pi) or refund it.</p>`, DAY);
    }
  }
  const stale = new Date(now - (DOMAIN_SALES.checkoutMinutes + 30) * 60_000).toISOString();
  await db.prepare(`UPDATE domain_registration SET state = 'expired', updated_at = ? WHERE state = 'checkout' AND created_at < ?`).bind(nowIso(now), stale).run();
}

/** "About an hour" (the tick runs every 15 minutes) */
const ZONE_LATE_MS = 55 * 60_000;
/** Longer once it is registered: SIDN publishes its zone about every hour,
 *  so a .nl that goes well takes up to an hour too */
const ZONE_PENDING_MS = 90 * 60_000;

/** Registered at Openprovider in the last day, its zone first tried an hour
 *  and a half ago or more, and Cloudflare still doesn't see the domain use
 *  it: the website and email don't work, while the founder reads that it is
 *  theirs. The owner hears it once. The first try: the zone's own date, not
 *  before the payment. An ending whose registration takes days (Ending.days)
 *  counts from the registration: the registry publishes the zone after that.
 *  (The newest first: each is looked at around then.) */
async function pendingZones(env: Env, now: number): Promise<void> {
  const endings = [...OP_ENDINGS].map((e) => `domain LIKE '%.${e}'`).join(" OR ");
  const { results } = await env.DB.prepare(
    `SELECT * FROM domain_registration WHERE state = 'registered' AND sandbox = 0 AND imported_at IS NULL AND zone_id IS NOT NULL AND (${endings}) AND registering_at > ?2 AND (paid_at < ?1 OR registering_at < ?1) ORDER BY registering_at DESC LIMIT 20`
  )
    .bind(nowIso(now - ZONE_PENDING_MS), nowIso(now - DAY))
    .all<RegRow>();
  const late = (iso: string | null | undefined) => !!iso && now - Date.parse(iso) >= ZONE_PENDING_MS;
  for (const r of results || []) {
    const slow = !!endingOf(r.domain)?.days;
    if (!late(slow ? r.registering_at : r.paid_at || r.registering_at)) continue;
    const z = await getZone(env, r.zone_id!);
    const made = z.ok ? isoOf(z.result?.created_on) : null;
    if (!slow && made && r.paid_at && made > r.paid_at && !late(made)) continue;
    // (no answer says nothing; gone is worse than pending)
    if (z.ok ? z.result?.status === "active" : z.status !== 404) continue;
    const ns = z.result?.name_servers?.join(", ");
    await alertOwner(
      env,
      `domain_zone_pending:${r.id}`,
      `Domain ${r.domain}: registered, its DNS doesn't work an hour and a half after its zone was made`,
      `<p>${escapeHtml(r.domain)} (company ${escapeHtml(r.company_id)}) is registered, and its zone at Cloudflare is ${z.ok ? `"${escapeHtml(z.result?.status || "unknown")}"` : "gone"}: the website and email on it don't work yet.</p><p>In the Openprovider control panel, compare the domain's nameservers with the zone's${ns ? ` (${escapeHtml(ns)})` : ""}, and see whether the registry waits for something.</p>`,
      2 * DAY
    );
  }
}

// ---------- Transfer out ----------

/** The founder asks for the auth code (the API can't give it yet): the
 *  owner gets the steps, with ICANN's 5 days. Not in the first 60 days.
 *  note: what the founder does instead, where the registry gives the code to
 *  the holder only (Ending.code.holder). */
export async function requestTransferOut(env: Env, o: { companyId: string; domain: string; userEmail: string }, now = Date.now()): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const row = await companyReg(env.DB, o.companyId, o.domain);
  if (!row || row.state !== "registered") return { ok: false, error: "No domain bought here by that name." };
  if (row.sandbox) return { ok: false, error: "Sandbox domains can't be transferred." };
  const lock = row.registered_at && !atOpenprovider(row.domain) ? Date.parse(row.registered_at) + DOMAIN_SALES.transferLockDays * DAY : 0;
  if (lock > now) return { ok: false, error: `New domains can't move to another registrar for 60 days (ICANN): from ${new Date(lock).toISOString().slice(0, 10)}.` };
  const holder = endingOf(row.domain)?.code?.holder;
  // A request that stalled (transferOutDays): asking again starts it anew
  if (transferringOut(row, now)) return { ok: true, ...(holder ? { note: holder } : {}) };
  await env.DB.prepare(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = ?1, updated_at = ?1 WHERE id = ?2`).bind(nowIso(now), row.id).run();
  const due = new Date(now + DOMAIN_SALES.transferDays * DAY).toISOString().slice(0, 10);
  const contact = JSON.parse(row.contact) as RegistrantContact;
  // Where the code comes from something else than a click in the control panel
  const rules = endingOf(row.domain);
  // Only its registry gives the code, to the holder: nothing for the owner to send
  if (holder) {
    await emailFounder(env, row, `${row.domain}: transfer requested`, [`We got your request to move ${row.domain} to another registrar. ${holder}`, "Until it has moved, nothing changes."], `domain-transfer-${row.id}-${now}`);
    return { ok: true, note: holder };
  }
  await alertOwner(
    env,
    `domain_transfer:${row.id}:${now}`,
    `Transfer out: ${row.domain} (send the code by ${due})`,
    `<p>The founder asked to move ${escapeHtml(row.domain)} to another registrar. Send the authorization code within 5 days (by ${escapeHtml(due)}).</p>
<ol><li>${
      atOpenprovider(row.domain)
        ? `Openprovider control panel → Domains → ${escapeHtml(row.domain)}: ${escapeHtml(rules?.code?.step || "request the authorization code.")}${rules?.code?.note ? ` (The founder reads: "${escapeHtml(rules.code.note)}")` : ""}`
        : `dash.cloudflare.com → Domain Registration → Manage domains → ${escapeHtml(row.domain)} → Configuration: unlock the domain, copy the authorization code.`
    }</li>
<li>Email it to the registrant, ${escapeHtml(contact.email)} (account: ${escapeHtml(o.userEmail)}).</li></ol>
<p>When it has left our account, the daily check marks it transferred out (renewals stop; a renewal paid but not carried out is refunded).</p>`,
    60_000
  );
  // A bare address needs more of the next DNS than www does (a CNAME isn't enough)
  const bare = await env.DB.prepare(`SELECT 1 AS x FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(row.domain, row.company_id).first();
  await emailFounder(
    env,
    row,
    `${row.domain}: transfer requested`,
    [
      `We got your request to move ${row.domain} to another registrar. You get its authorization code by email by ${due}.${rules?.code?.note ? ` ${rules.code.note}` : ""} Until it has moved, nothing changes.`,
      ...(bare ? [`Your app is at ${row.domain}, without www. Pick DNS that can point that to us: Cloudflare, or a provider with ALIAS records.`] : [])
    ],
    `domain-transfer-${row.id}-${now}`
  );
  return { ok: true };
}

// ---------- DNS records (the domain page) ----------

const DNS_TYPES = new Set(["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "CAA"]);
const PROXIABLE = new Set(["A", "AAAA", "CNAME"]);
/** Records Cloudflare keeps as fields (data), not one value */
const DATA_TYPES = new Set(["SRV", "CAA"]);

/** What the DNS tools need of a domain: a registration here, or a zone
 *  moved here by Use Firmkit DNS (domain-dns-move.ts; state 'registered'
 *  while it is the company's) */
export type DnsRow = Pick<RegRow, "domain" | "zone_id" | "state" | "sandbox" | "company_id">;

/** A TXT value as one string: quotes and the split into 255-character
 *  strings ("a" "b") taken away, so ours match however Cloudflare shows them. */
export const txtText = (v: string) => {
  const s = String(v || "").trim();
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  return (s.match(/"((?:[^"\\]|\\.)*)"/g) || []).map((p) => p.slice(1, -1)).join("");
};

/** What of a domain the platform itself uses: the addresses on apps (any
 *  company's custom hostnames, bare domains and "*" under it) and the
 *  email records of its email domain (Resend's DKIM, SPF and MX). */
async function platformUse(env: Env, row: Pick<RegRow, "domain" | "company_id">): Promise<{ hosts: Set<string>; mail: MailRecord[]; catchall?: string }> {
  const domain = row.domain;
  const like = "%." + domain;
  // Only the companies of the domain's owner: another account's claim (an
  // unproven "*", say) never locks the owner's records
  const mine = `company_id IN (SELECT id FROM "company" WHERE user_id = (SELECT user_id FROM "company" WHERE id = ?3))`;
  const rows = async (sql: string) => ((await env.DB.prepare(sql).bind(domain, like, row.company_id).all<{ h: string }>().catch(() => null))?.results || []).map((r) => String(r.h).toLowerCase());
  const hosts = new Set([
    ...(await rows(`SELECT hostname AS h FROM custom_domain WHERE (hostname = ?1 OR hostname LIKE ?2) AND ${mine}`)),
    ...(await rows(`SELECT hostname AS h FROM domain_alias WHERE (hostname = ?1 OR hostname LIKE ?2) AND ${mine}`)),
    ...(await rows(`SELECT '*.' || zone AS h FROM domain_wildcard WHERE (zone = ?1 OR zone LIKE ?2) AND ${mine}`))
  ]);
  const { results } = await env.DB.prepare(`SELECT records FROM mail_domain WHERE domain = ? AND status != 'failed' AND ${mine.replace("?3", "?2")}`)
    .bind(domain, row.company_id)
    .all<{ records: string | null }>()
    .catch(() => ({ results: [] as { records: string | null }[] }));
  // The catch-all's "*" record (domain-catchall.ts): the one we made or turned proxied
  const c = await env.DB.prepare(`SELECT dns_record_id, dns_proxied_id FROM domain_catchall WHERE zone = ?1 AND ${mine.replace("?3", "?2")} AND state != 'removing'`)
    .bind(domain, row.company_id)
    .first<{ dns_record_id: string | null; dns_proxied_id: string | null }>()
    .catch(() => null);
  return { hosts, mail: (results || []).flatMap((r) => storedRecords(r)), ...(c ? { catchall: c.dns_record_id || c.dns_proxied_id || `*.${domain}` } : {}) };
}

/** Why the platform needs a record (it is never changed or deleted
 *  here), or null. */
function neededFor(rec: Pick<DnsRecord, "type" | "name" | "content"> & { id?: string; proxied?: boolean }, use: { hosts: Set<string>; mail: MailRecord[]; catchall?: string }): string | null {
  const name = rec.name.toLowerCase();
  if (use.catchall && name.startsWith("*.") && (rec.id === use.catchall || (use.catchall === name && rec.proxied))) return "sends every subdomain to its app (the catch-all: setupDomain remove *." + name.slice(2) + " stops it)";
  if (rec.type === "CNAME" && rec.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET && use.hosts.has(name)) return `keeps ${name} on its app`;
  if (rec.type === "TXT" && /^_(openpolsia|cf-custom-hostname)\./.test(name) && use.hosts.size) return "proves the domain for its app addresses";
  const m = use.mail.find((w) => w.type === rec.type && w.fqdn.toLowerCase() === name && (rec.type === "TXT" ? txtText(rec.content) === txtText(w.value) : rec.content.toLowerCase().replace(/\.$/, "") === w.value.toLowerCase().replace(/\.$/, "")));
  return m ? `the company's email (${m.purpose})` : null;
}

export type ShownRecord = DnsRecord & { ours: boolean; neededFor?: string };

/** The records of a domain's zone here: those the platform needs marked
 *  (ours, with why). */
export async function dnsOf(env: Env, row: DnsRow): Promise<{ records: ShownRecord[] } | { error: string }> {
  if (!row.zone_id) return { error: row.sandbox ? "Sandbox domains have no DNS." : "Its DNS zone isn't made yet." };
  const r = await listDns(env, row.zone_id);
  if (!r.ok) return { error: "Cloudflare didn't list the records. Try again in a minute." };
  const use = await platformUse(env, row);
  return {
    records: (r.result || []).map((x) => {
      const why = neededFor(x, use);
      return { ...x, ours: !!why, ...(why ? { neededFor: why } : {}) };
    })
  };
}

/** A record from the page's form or the AI's call, checked: type (A, AAAA,
 *  CNAME, TXT, MX, SRV, CAA), name (@, a label, or the full name under the
 *  domain), value, MX priority, proxied (A, AAAA, CNAME; off by default).
 *  SRV's value: "priority weight port target"; CAA's: 'flags tag "value"'. */
function cleanRecord(row: Pick<DnsRow, "domain">, f: Record<string, unknown>): { rec: Omit<DnsRecord, "id"> } | { error: string } {
  const type = String(f.type || "").toUpperCase();
  if (!DNS_TYPES.has(type)) return { error: "Type: A, AAAA, CNAME, TXT, MX, SRV or CAA." };
  const short = String(f.name ?? "").trim().toLowerCase().replace(/\.$/, "");
  const name = !short || short === "@" ? row.domain : short === row.domain || short.endsWith("." + row.domain) ? short : `${short}.${row.domain}`;
  if (name.length > 253 || !/^(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9-]+\.[a-z0-9-]+$/.test(name)) return { error: "That name doesn't look right." };
  const content = String(f.content ?? "").trim().slice(0, 2048);
  if (!content) return { error: "Enter the value." };
  if (type === "A" && !/^\d{1,3}(\.\d{1,3}){3}$/.test(content)) return { error: "An A record's value is an IPv4 address." };
  if (type === "AAAA" && !/^[0-9a-f:]+$/i.test(content)) return { error: "An AAAA record's value is an IPv6 address." };
  if ((type === "CNAME" || type === "MX") && !/^[a-z0-9._-]+\.[a-z0-9-]+\.?$/i.test(content)) return { error: "The value is a host name." };
  if (type === "SRV") {
    const m = content.match(/^(\d{1,5})\s+(\d{1,5})\s+(\d{1,5})\s+([a-z0-9._-]+\.[a-z0-9-]+|\.)\.?$/i);
    if (!m || [m[1], m[2], m[3]].some((n) => Number(n) > 65535)) return { error: 'An SRV record\'s value is "priority weight port target", e.g. 10 5 5060 sip.example.com.' };
    if (!/^_[a-z0-9-]+\._(tcp|udp|tls)\./.test(name)) return { error: "An SRV record's name is _service._protocol, e.g. _sip._tcp." };
    return { rec: { type, name, content, ttl: 1, data: { priority: Number(m[1]), weight: Number(m[2]), port: Number(m[3]), target: m[4].toLowerCase() } } };
  }
  if (type === "CAA") {
    const m = content.match(/^(\d{1,3})\s+(issue|issuewild|iodef)\s+"?([^"\s]{1,255})"?$/i);
    if (!m || Number(m[1]) > 255) return { error: 'A CAA record\'s value is \'flags tag "value"\', e.g. 0 issue "letsencrypt.org".' };
    return { rec: { type, name, content, ttl: 1, data: { flags: Number(m[1]), tag: m[2].toLowerCase(), value: m[3] } } };
  }
  const priority = type === "MX" ? Math.min(65535, Math.max(0, Math.floor(Number(f.priority) || 10))) : undefined;
  const proxied = PROXIABLE.has(type) && (f.proxied === true || f.proxied === "1" || f.proxied === "true");
  return { rec: { type, name, content, ttl: 1, proxied, ...(priority !== undefined ? { priority } : {}) } };
}

/** A record as the company's activity shows it: what was really written or
 *  was there (cleaned), not what the call sent. */
export interface DnsLine {
  type: string;
  name: string;
  content: string;
  priority?: number;
  proxied?: boolean;
}
const lineOf = (r: Pick<DnsRecord, "type" | "name" | "content"> & { priority?: number; proxied?: boolean }): DnsLine => ({
  type: r.type,
  name: r.name,
  content: String(r.content ?? "").slice(0, 120),
  ...(r.type === "MX" && r.priority !== undefined ? { priority: r.priority } : {}),
  ...(r.proxied ? { proxied: true } : {})
});

/** The TXT that lets a Claude organisation's people in (domain-proof.ts):
 *  who gets into a company is the owner's, so an admin never adds, changes
 *  or deletes one. */
const teamProof = (r: Pick<DnsRecord, "type" | "content">) => r.type === "TXT" && isTeamCode(txtText(r.content));
const TEAM_PROOF = "That record lets a Claude organisation's people into a company: only the owner of the domain's company adds, changes or deletes it.";

/** Who changes a record: an admin of the company, or (without it) its owner */
export interface DnsBy {
  admin?: boolean;
}

const NO_DNS = "This domain has no DNS here.";
const refused = (r: { error?: { message: string }; status: number }) => ({ ok: false as const, error: `Cloudflare refused: ${r.error?.message || r.status}` });

/** Add a record (A, AAAA, CNAME, TXT, MX) to a domain's zone here. */
export async function addRecord(env: Env, row: DnsRow, f: Record<string, unknown>, by: DnsBy = {}): Promise<{ ok: true; id?: string; now: DnsLine } | { ok: false; error: string; now?: DnsLine }> {
  if (!row.zone_id || row.state !== "registered") return { ok: false, error: NO_DNS };
  const c = cleanRecord(row, f);
  if ("error" in c) return { ok: false, error: c.error };
  const now = lineOf(c.rec);
  if (by.admin && teamProof(c.rec)) return { ok: false, error: TEAM_PROOF, now };
  const { content: _value, ...fields } = c.rec;
  const r = await addDns(env, row.zone_id, (DATA_TYPES.has(c.rec.type) ? fields : c.rec) as Omit<DnsRecord, "id">);
  if (r.ok && c.rec.proxied) await resyncCatchallZone(env, row.domain);
  return r.ok ? { ok: true, id: r.result?.id, now } : { ...refused(r), now };
}

/** A record change for the company's activity (audit.ts). */
export const dnsDetail = (domain: string, r: { error?: string; was?: DnsLine; now?: DnsLine }): string =>
  JSON.stringify({ domain, ...(r.was ? { was: r.was } : {}), ...(r.now ? { now: r.now } : {}), ...(r.error ? { error: r.error.slice(0, 120) } : {}) });

/** The record `id` of the zone, if the platform doesn't need it. */
async function changeable(env: Env, row: DnsRow, id: string, by: DnsBy): Promise<{ rec: ShownRecord } | { error: string }> {
  // Only while it is ours (a domain transferred out or lapsed keeps its zone, not to be touched)
  if (row.state !== "registered" || !row.zone_id) return { error: NO_DNS };
  const list = await dnsOf(env, row);
  if ("error" in list) return list;
  const rec = list.records.find((r) => r.id === id);
  if (!rec) return { error: "No such record (dns lists them with their id)." };
  if (rec.neededFor) return { error: `That record is needed: it ${rec.neededFor}. Remove that use first (setupDomain remove, setupEmail removeDomain), then the record.` };
  if (by.admin && teamProof(rec)) return { error: TEAM_PROOF };
  if (rec.meta?.read_only) return { error: "Cloudflare keeps that record itself (read-only)." };
  return { rec };
}

/** Change a record (any of type, name, value, priority, proxied; the rest
 *  as it was), unless the platform needs it. */
export async function updateRecord(env: Env, row: DnsRow, id: string, f: Record<string, unknown>, by: DnsBy = {}): Promise<{ ok: true; was: DnsLine; now: DnsLine } | { ok: false; error: string; was?: DnsLine; now?: DnsLine }> {
  const c0 = await changeable(env, row, id, by);
  if ("error" in c0) return { ok: false, error: c0.error };
  const old = c0.rec;
  if (DATA_TYPES.has(old.type) || DATA_TYPES.has(String(f.type || "").toUpperCase())) return { ok: false, error: "SRV and CAA records aren't changed in place: delete it and add it again." };
  const merged = {
    type: f.type ?? old.type,
    name: f.name ?? old.name,
    content: f.content ?? old.content,
    priority: f.priority ?? old.priority,
    proxied: f.proxied ?? (old.proxied ? "1" : "")
  };
  const c = cleanRecord(row, merged);
  if ("error" in c) return { ok: false, error: c.error };
  const lines = { was: lineOf(old), now: lineOf(c.rec) };
  if (by.admin && teamProof(c.rec)) return { ok: false, error: TEAM_PROOF, ...lines };
  const r = await updateDns(env, row.zone_id!, id, c.rec);
  // A proxied record now or before: the catch-all's routes follow (domain-catchall.ts)
  if (r.ok && (c.rec.proxied || old.proxied)) await resyncCatchallZone(env, row.domain);
  return r.ok ? { ok: true, ...lines } : { ...refused(r), ...lines };
}

/** Delete a record, unless the platform needs it (the app's CNAMEs while
 *  an app is on it, the email records while email runs on it). */
export async function removeRecord(env: Env, row: DnsRow, id: string, by: DnsBy = {}): Promise<{ ok: true; was: DnsLine } | { ok: false; error: string; was?: DnsLine }> {
  const c = await changeable(env, row, id, by);
  if ("error" in c) return { ok: false, error: c.error };
  const r = await deleteDns(env, row.zone_id!, id);
  if (r.ok && c.rec.proxied) await resyncCatchallZone(env, row.domain);
  return r.ok ? { ok: true, was: lineOf(c.rec) } : { ...refused(r), was: lineOf(c.rec) };
}

/** Email on a domain bought here (setupMailDomain): its zone is ours, so
 *  the records are made at once, as Connect with Cloudflare would. Null
 *  when the domain isn't one of the company's bought here. */
export async function mailRecordsForBought(env: Env, companyId: string, domain: string): Promise<{ done: boolean; left: number; error?: string } | null> {
  if (!registrarConfigured(env)) return null;
  const row = await companyReg(env.DB, companyId, domain).catch(() => null);
  if (!row || row.state !== "registered" || row.sandbox || !row.zone_id) return null;
  const r = await applyMailRecords(env, env.CF_REGISTRAR_TOKEN!, companyId, domain);
  return { done: r.code === "done", left: r.left, ...(r.error ? { error: r.error } : {}) };
}

// ---------- Emails ----------

const billingUrl = (env: Env) => `${(env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing`;

function pageUrl(env: Env, company: { slug: string }, origin?: string): string {
  return (origin || env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "") + companyPath(company, "domains");
}
/** The domain page's address in an emailFounder line: filled in there,
 *  under the company's slug, read with the founder's address (company-path.ts) */
const DOMAIN_PAGE = "\u0000domain-page\u0000";

export async function emailFounder(env: Env, row: Pick<RegRow, "domain" | "company_id" | "user_id">, subject: string, lines: string[], key: string): Promise<boolean> {
  const u = await env.DB.prepare(`SELECT email, brand, (SELECT slug FROM "company" WHERE id = ?2) AS slug FROM "user" WHERE id = ?1`)
    .bind(row.user_id, row.company_id)
    .first<{ email: string | null; brand: string | null; slug: string | null }>();
  if (!u?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "domain_email"))) return false;
  const page = pageUrl(env, { slug: u.slug || row.company_id }),
    renew = `${page}?renew=${encodeURIComponent(row.domain)}`;
  const links = [
    { url: billingUrl(env), button: "Open billing" },
    { url: `${billingUrl(env)}?limits=1`, button: "Change limits", words: "raise your limits on your billing page" },
    { url: renew, button: "Open the domain page", words: "pay on the domain page" },
    { url: page, button: "The domain page" }
  ];
  return sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject, text: ["Hi,", "", ...lines.map((l) => l.split(DOMAIN_PAGE).join(page)), "", "OpenPolsia"].join("\n"), look: { links }, brand: brandOf(u.brand) }, key);
}
