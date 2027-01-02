// The founder's whole account, self-serve (GDPR art. 15, 17 and 20;
// Firmkit company files: research/promises-check.md): a copy of their data, and deleting it.
//
// Export. The signed-in founder (the account page's "Export my data") or their
// agent (exportAccount, mcp-account.ts) asks; the worker builds one JSON
// file (buildExport) and puts it in R2 (FILES, account-exports/...: always
// the EU bucket, region-files.ts); a link
// to it (/account/export/<token>, only the token's SHA-256 stored) goes by
// email to the account's own address, never to the agent, and opens only
// signed in as that account. The link works
// EXPORT_TTL_MS, at most EXPORT_DOWNLOADS times; then the file goes (daily
// prune), and with the account. EXPORTS_PER_DAY per account. In it: the
// account, its sign-ins, its choice about emails, connections and their tool-call log, the plan, the
// wallet and its ledger, the invoices, and each company the founder owns
// (its row, settings, domains, members and invites, files index, apps,
// repos, documents, email metadata, cards, activity, ads, phone); for
// others' companies only the membership. Left out: secrets and tokens
// (values and hashes), email bodies, list subscribers (a count only),
// registrant contacts, sanctions screening.
//
// Deletion. Asked the same two ways, but what comes back is never a link:
// a confirm link (/account/delete/<token>, one use, DELETE_LINK_TTL_MS) goes
// to the account's own address only, and works only signed in as that
// account (the founder's browser session), so an
// agent (or whoever holds its token, or reads the founder's mail) can't
// delete the account. The page shows what goes and what blocks it; the
// founder types their email address and clicks (a same-origin POST,
// worker.ts). Blocked (deletionPlan) while something can't be settled by
// itself: a running ad campaign, a wallet below
// zero, frozen ads, a recharge or domain purchase in flight, an
// admin account. Then deleteAccount, in this order (each step can run
// again: a cut-off run is finished by the hourly cron):
//  1. subscriptions at Stripe end: the monthly top-up at once, an old
//     plan's at the end of its paid period (a Stripe refusal on the first run stops everything: nothing was deleted);
//  2. the wallet's auto-recharge off and its card forgotten;
//  3. every connection revoked (agents stop at once);
//     their own social accounts disconnected everywhere (social/personal.ts);
//  4. others' companies left as the members tool's remove does (their
//     social accounts disconnected, a note to the team), invites to them gone;
//  5. each own company deleted for good (companies.ts), those in the trash
//     (company-trash.ts) too, its
//     phone closed first so its last calls are charged before the refund;
//  6. their email in others' companies' activity replaced by "deleted account";
//  7. the rows about them (tool-call log, sessions, sign-in, signup source,
//     activity days, links, exports) and the user row; a last email.
// Kept: the account_deletion row (the log; no email), and the bookkeeping
// keyed by the bare user id (invoices, revenue, wallet and ad ledgers,
// domain purchases, ad KYC and sanctions records), as the law asks.
// The wallet's unused credit (not credit we gave) is refunded to its
// payments two days later, newest first (refundClosedWallets: one try, a
// failure alerts the owner; again when credit comes back from ads later); what its ads didn't use by the ads' own rule once the
// company's ads ended (ads-balance.ts returnUnused).
import { teamLinksOff, teamShrank } from "./team-shrank";
import { reserveDailyLimit } from "./caps";
import { fileIndex } from "../capabilities/files/file-index";
import { b64url, sha256Hex } from "./encode";
import { issueToken, oneTimeHash, peekToken, releaseToken, takeToken } from "./one-time";
import { alertOwner } from "./owner-alert";
import { brandOf, type Brand } from "./brand";
import { deleteCompanyEverything } from "./companies";
import { detachCard } from "../capabilities/payments/company-stripe";
import { forgetPerson, removeFromTeam } from "./claude-org";
import { personKey } from "./team-block";
import { wholeAddress } from "./company-log";
import { adminEmails, escapeHtml, type Env } from "./types";
import { sendPlatformEmail, undeliverable } from "../capabilities/email/mail";
import { revokeGrant } from "../mcp/mcp-oauth";
import { openCreditBlock } from "../mcp/delete-company";
import { forgetCalendars } from "../capabilities/calendar/calendars";
import { companyAccounts, disconnectTheirAccounts, forgetPersonalAccounts } from "../capabilities/social/social";
import { personalPosts, personalScope } from "../capabilities/social/personal";
import { closePhone, phoneConfigured } from "../capabilities/phone/phone";
import { getStripe } from "../capabilities/payments/stripe";
import { companyCardRow } from "../capabilities/payments/company-card";
import { MICROS, debitRefund, money, walletNumbers } from "../capabilities/payments/wallet";
import { endPayer, paysFor } from "../capabilities/payments/payer";
import { PAYER_GRACE_DAYS } from "../capabilities/payments/payer-of";
import { WALLET_REFUND_DELAY_MS, expiryRule, lotsOf, refundableOf } from "../capabilities/payments/credit-lots";
import { CLOSED_NAME } from "./ai-access-text";
import { companyDo } from "./company-region";
import { exportsBucket, filesEverywhere } from "./region-files";

export const EXPORT_PATH = "/account/export/";
export const DELETE_PATH = "/account/delete/";
export const EXPORT_TTL_MS = 3 * 86400_000;
export const DELETE_LINK_TTL_MS = 30 * 60_000;
export const EXPORTS_PER_DAY = 3;
export const DELETE_LINKS_PER_DAY = 5;
export const EXPORT_DOWNLOADS = 10;
/** Emails of either kind, platform-wide, a day */
const ACCOUNT_EMAILS_PER_DAY = 500;
/** Document text in an export: per company, and in all */
const DOC_CHARS_PER_COMPANY = 5_000_000;
const DOC_CHARS_TOTAL = 20_000_000;
/** The tool-call log rows in an export (30 days are kept) */
const CALLS_MAX = 5000;
/** A deletion cut off is finished by the hourly cron after this long, at most this many tries */
const RESUME_AFTER_MS = 15 * 60_000;
const RESUME_MAX = 6;
/** Ad campaigns in these states still spend or wait for their final numbers */
const OPEN_CAMPAIGN = "('launching', 'active', 'paused', 'stopped', 'approved')";
const EXPORT_TOKEN = /^opex_[A-Za-z0-9_-]{43}$/;
const DELETE_TOKEN = /^opad_[A-Za-z0-9_-]{43}$/;
const CENT = 10_000;
const SUPPORT = "support@firmkit.ai";

const nowIso = (now = Date.now()) => new Date(now).toISOString();
const hashOf = (kind: string, s: string) => sha256Hex(`account-${kind}:` + s);
const randomToken = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));
const missing = (e: unknown) => /no such (table|column)/i.test(String((e as Error)?.message ?? e));

/** Rows, or [] when the table isn't there (a database without that migration). */
async function rows<T = Record<string, unknown>>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> {
  try {
    return ((await db.prepare(sql).bind(...args).all<T>()).results ?? []) as T[];
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
}
async function one<T = Record<string, unknown>>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  return (await rows<T>(db, sql, ...args))[0] ?? null;
}
/** A statement that may meet a missing table: run, its failure logged, never thrown. */
async function tryRun(db: D1Database, sql: string, ...args: unknown[]): Promise<void> {
  await db
    .prepare(sql)
    .bind(...args)
    .run()
    .catch((e) => {
      if (!missing(e)) console.log("account: statement failed", sql.slice(0, 60), String(e).slice(0, 120));
    });
}

/** Columns never in an export: secrets, tokens, keys and their hashes. */
const SECRET_COLUMN = /(token|secret|password|_enc$|sealed|hash|api_?key|signing|credential|private|verifier|challenge)/i;
function clean(r: Record<string, unknown>, drop: string[] = []): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET_COLUMN.test(k) && !drop.includes(k)));
}
const cleanAll = (list: Record<string, unknown>[], drop: string[] = []) => list.map((r) => clean(r, drop));

interface UserRow {
  id: string;
  email: string;
  name: string | null;
  brand: string | null;
}
async function userOf(db: D1Database, userId: string): Promise<UserRow | null> {
  const u = await db.prepare(`SELECT * FROM "user" WHERE id = ?`).bind(userId).first<UserRow>();
  return u && u.email ? u : null;
}

/** Who may use these: a person's own account (not an agent trial's or an
 *  eval's placeholder, whose addresses are .invalid). */
const personal = (u: UserRow) => !undeliverable(u.email);

// ---------- Stripe (replaced in the checks) ----------

export const accountStripe = {
  /** The customer's subscriptions end: the monthly top-up at once; any
   *  other (an old plan's) at the end of its period (no refund of a started
   *  period, terms), one that never started at once, and one whose payment
   *  failed throws. A short line of what happened. */
  async endPlan(env: Env, customer: string): Promise<string> {
    const stripe = getStripe(env);
    const subs = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    const out: string[] = [];
    for (const s of subs.data) {
      if (s.status === "canceled" || s.status === "incomplete_expired") continue;
      // The monthly top-up (monthly-topup.ts): stopped at once, never a
      // blocker (an unpaid invoice of it is only credit not bought)
      if (s.metadata?.op_kind === "wallet_monthly") {
        await stripe.subscriptions.cancel(s.id, { invoice_now: false, prorate: false });
        continue;
      }
      if (s.status === "past_due" || s.status === "unpaid") throw new Error("A plan payment is due.");
      if (s.status === "active" || s.status === "trialing") {
        const u = s.cancel_at_period_end ? s : await stripe.subscriptions.update(s.id, { cancel_at_period_end: true });
        const at = Number((u as any).cancel_at || (u as any).current_period_end || (u as any).items?.data?.[0]?.current_period_end) || 0;
        out.push(`ends ${at ? new Date(at * 1000).toISOString().slice(0, 10) : "at the end of its period"}`);
      } else {
        await stripe.subscriptions.cancel(s.id);
        out.push("cancelled");
      }
    }
    return out.length ? out.join(", ") : "none";
  },
  /** The customer's invoices (newest 100) with Stripe's own links. */
  async invoices(env: Env, customer: string): Promise<Record<string, unknown>[]> {
    const list = await getStripe(env).invoices.list({ customer, limit: 100 });
    return list.data.map((i) => ({
      number: i.number,
      created: new Date(i.created * 1000).toISOString(),
      status: i.status,
      currency: i.currency,
      total: (Number(i.total) || 0) / 100,
      hostedInvoiceUrl: i.hosted_invoice_url ?? null,
      pdf: i.invoice_pdf ?? null
    }));
  },
  /** A wallet payment as Stripe has it: what was received and refunded (cents). */
  async walletPayment(env: Env, paymentIntent: string): Promise<{ received: number; refunded: number; charge?: string | null }> {
    const pi = (await getStripe(env).paymentIntents.retrieve(paymentIntent, { expand: ["latest_charge"] })) as any;
    const charge = typeof pi.latest_charge === "object" && pi.latest_charge ? pi.latest_charge : null;
    return { received: Number(pi.amount_received) || 0, refunded: Number(charge?.amount_refunded) || 0, charge: charge?.id ? String(charge.id) : null };
  },
  /** A refund of a wallet payment (the webhook's charge.refunded debits the ledger). */
  async refund(env: Env, paymentIntent: string, cents: number, key: string, userId: string): Promise<string> {
    const r = await getStripe(env).refunds.create(
      { payment_intent: paymentIntent, amount: cents, reason: "requested_by_customer", metadata: { op_kind: "wallet_close", user_id: userId } },
      { idempotencyKey: key }
    );
    return r.id;
  }
};

// ---------- What a deletion does, and what blocks it ----------

export interface DeletionPlan {
  email: string;
  brand: Brand;
  /** Own companies: deleted */
  companies: { id: string; name: string }[];
  /** Others' companies: left */
  teams: { id: string; name: string; role: string }[];
  /** Why it can't be deleted now, each with what to do */
  blockers: string[];
  /** What happens to money and domains */
  notices: string[];
}

/** The user's own companies, those in the trash too (company-trash.ts) */
const OWN = `(SELECT id, name, created_at FROM "company" WHERE user_id = ?1 UNION ALL SELECT company_id, name, deleted_at FROM company_trash WHERE user_id = ?1)`;

export async function deletionPlan(env: Env, userId: string, closed?: ReadonlySet<string>): Promise<DeletionPlan | null> {
  const db = env.DB;
  const u = await userOf(db, userId);
  if (!u) return null;
  const brand = brandOf(u.brand);
  const companies = await rows<{ id: string; name: string }>(db, `SELECT id, name FROM ${OWN} ORDER BY created_at`, userId);
  const teams = await rows<{ id: string; name: string; role: string }>(
    db,
    `SELECT c.id, c.name, m.role FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.user_id = ?1 AND c.user_id != ?1 ORDER BY c.name`,
    userId
  );
  const blockers: string[] = [];
  const notices: string[] = [];
  const nameOf = (id: string) => closed?.has(id) ? CLOSED_NAME : companies.find((c) => c.id === id)?.name || "a company";

  if (adminEmails(env).includes(u.email.toLowerCase())) blockers.push("This is an admin account: take it off ADMIN_EMAILS first.");
  if (env.ADS_SHARED_ACCOUNT_COMPANY && companies.some((c) => c.id === env.ADS_SHARED_ACCOUNT_COMPANY)) blockers.push("You own the company whose ads run on the shared ad accounts: hand it over first.");

  for (const c of await paysFor(env, userId).catch(() => [])) notices.push(`You pay for ${c.name}: that stops. It runs on its owner's wallet for ${PAYER_GRACE_DAYS} days.`);

  const w = await walletNumbers(db, userId).catch(() => ({ balance: 0, reserved: 0, available: 0 }));
  if (w.balance < 0) blockers.push(`Your usage wallet is ${money(-w.balance / MICROS)} below zero: top it up first (ask your AI: walletSettings topUp).`);
  else if (w.balance >= CENT) {
    const back = (await walletRefundPlan(db, userId, env).catch(() => ({ micros: 0 }))).micros;
    notices.push(
      back >= CENT
        ? `Unused wallet credit you bought (now ${money(back / MICROS)}) goes back to your card within a few days. Credit we gave you isn't paid out.`
        : "Your wallet holds only credit we gave you: it isn't paid out."
    );
  }
  const inflight = await one<{ recharge_inflight: string | null }>(db, `SELECT recharge_inflight FROM wallet WHERE user_id = ?`, userId);
  if (inflight?.recharge_inflight) blockers.push("A wallet recharge is being charged: try again in an hour.");

  for (const r of await rows<{ company_id: string; n: number }>(
    db,
    `SELECT company_id, COUNT(*) AS n FROM ad_campaign WHERE company_id IN (SELECT id FROM ${OWN}) AND status IN ${OPEN_CAMPAIGN} GROUP BY company_id`,
    userId
  )) {
    blockers.push(`${nameOf(r.company_id)}: ${r.n} ad campaign${r.n === 1 ? " is" : "s are"} still running or waiting for final numbers. Stop ${r.n === 1 ? "it" : "them"} (ask your AI) and wait until closed, about a day.`);
  }
  for (const r of await rows<{ company_id: string }>(db, `SELECT company_id FROM ad_profile WHERE frozen_at IS NOT NULL AND company_id IN (SELECT id FROM ${OWN})`, userId)) {
    blockers.push(`${nameOf(r.company_id)}: its ads are frozen while a check runs. Email ${SUPPORT}.`);
  }
  if (await one(db, `SELECT 1 AS x FROM ad_sanction_hit WHERE user_id = ? AND status IN ('open', 'confirmed') LIMIT 1`, userId)) {
    blockers.push(`A check on your ads account is open. Email ${SUPPORT}.`);
  }
  for (const r of await rows<{ company_id: string; n: number }>(
    db,
    `SELECT company_id, SUM(amount_micros) AS n FROM ad_balance_ledger WHERE user_id = ? GROUP BY company_id`,
    userId
  )) {
    if (Number(r.n) < 0) blockers.push(`${nameOf(r.company_id)}: what was set aside for its ads is below zero. Email ${SUPPORT}.`);
    else if (Number(r.n) >= CENT) notices.push(`${nameOf(r.company_id)}: what its ads didn't use goes back to your card once they have closed.`);
  }

  for (const r of await rows<{ domain: string; state: string; expires_at: string | null }>(
    db,
    // (a checkout still open could be paid after the account is gone: Stripe's page lives about half an hour)
    `SELECT domain, state, expires_at FROM domain_registration WHERE user_id = ?1 AND (state IN ('paid', 'registering', 'registered') OR (state = 'checkout' AND created_at > ?2))`,
    userId,
    nowIso(Date.now() - 2 * 3600_000)
  )) {
    if (r.state === "registered") notices.push(`${r.domain} stays registered until ${String(r.expires_at || "").slice(0, 10) || "it ends"} and isn't renewed. To keep it, ask your AI for its transfer code first.`);
    else if (r.state === "checkout") blockers.push(`A checkout for ${r.domain} is open: pay it or wait an hour.`);
    else blockers.push(`${r.domain} is being registered: try again in an hour.`);
  }
  for (const r of await rows<{ domain: string }>(db, `SELECT domain FROM domain_transfer_in WHERE user_id = ? AND state IN ('started', 'requested')`, userId)) blockers.push(`${r.domain} is moving here from another registrar: try again when it is here.`);
  // Callers' credit and orders that aren't settled (Open Access), as for one company
  for (const c of companies) {
    const left = await openCreditBlock(env, c.id);
    if (left) blockers.push(`${nameOf(c.id)}: ${left.replace(/^Not deleted: /, "")}`);
  }
  if (companies.length) notices.push("To keep a company, hand it over to someone first (ask your AI: manageTeam invite with role owner).");
  return { email: u.email, brand, companies, teams, blockers, notices };
}

// ---------- The export ----------

/** A company's stored files (key, size, updated_at), from its index
 *  (file-index.ts), page by page. */
async function exportFiles(env: Env, companyId: string): Promise<{ key: string; size: number; updated_at: string }[]> {
  const index = fileIndex(env, companyId);
  const out: { key: string; size: number; updated_at: string }[] = [];
  for (let after: string | undefined; ; ) {
    const page = await index.range(`${companyId}/`, `${companyId}0`, EXPORT_FILES_PAGE, after);
    for (const r of page) out.push({ key: r.key, size: r.size, updated_at: r.updated_at });
    if (page.length < EXPORT_FILES_PAGE) return out;
    after = page[page.length - 1].key;
  }
}
const EXPORT_FILES_PAGE = 5000;

/** The invoices on a company's own billing details (company-card.ts) */
async function companyInvoices(env: Env, companyId: string, userId: string): Promise<unknown> {
  const own = env.STRIPE_SECRET_KEY ? await companyCardRow(env.DB, companyId, userId) : null;
  return own ? accountStripe.invoices(env, own.stripe_customer_id).catch(() => "Not available now: the billing page (/billing) has them.") : [];
}

/** The file: everything about the account and its own companies (see the top). */
export async function buildExport(env: Env, userId: string, now = Date.now()): Promise<Record<string, unknown>> {
  const db = env.DB;
  const u = await userOf(db, userId);
  if (!u) throw new Error("no such account");
  const grants = await rows<Record<string, unknown>>(db, `SELECT id, client_name, preset, created_at, last_used_at, revoked_at FROM mcp_grant WHERE user_id = ? ORDER BY created_at`, userId);
  const billing = await one<Record<string, unknown>>(db, `SELECT * FROM user_billing WHERE user_id = ?`, userId);
  const customer = typeof billing?.stripe_customer_id === "string" ? billing.stripe_customer_id : null;
  let invoices: unknown = [];
  if (customer && env.STRIPE_SECRET_KEY) {
    invoices = await accountStripe.invoices(env, customer).catch(() => "Not available now: the billing page (/billing) has them.");
  }

  let docsLeft = DOC_CHARS_TOTAL;
  const companies: Record<string, unknown>[] = [];
  for (const c of await rows<Record<string, unknown>>(db, `SELECT * FROM "company" WHERE user_id = ? ORDER BY created_at`, userId)) {
    const id = String(c.id);
    const by = (table: string, order = "", drop: string[] = []) => rows<Record<string, unknown>>(db, `SELECT * FROM ${table} WHERE company_id = ? ${order}`, id).then((l) => cleanAll(l, drop));
    let data: Record<string, unknown> = {};
    try {
      const stub = companyDo(env, id) as unknown as { accountExport(budget: number): Promise<Record<string, unknown>> };
      data = await stub.accountExport(Math.min(DOC_CHARS_PER_COMPANY, docsLeft));
      for (const d of (data.documents as { content?: string | null }[] | undefined) ?? []) docsLeft -= d.content ? d.content.length : 0;
    } catch (e) {
      data = { error: "This company's documents, email and cards couldn't be read now: export again later." };
      console.log("account export: company data failed", String(e).slice(0, 120));
    }
    // Who in the team paid for it, never their card or wallet (payer.ts)
    const payers = await rows(db, `SELECT u.email, p.accepted_at, p.ended_at, p.end_reason FROM company_payer p LEFT JOIN "user" u ON u.id = p.user_id WHERE p.company_id = ? AND p.owner_id = ? ORDER BY p.accepted_at`, id, userId);
    companies.push({
      company: clean(c),
      identity: await by("company_identity"),
      // Its own billing at our Stripe account (company-card.ts), and the invoices made out to it
      card: await by("company_card", "", ["payment_method_id"]),
      invoices: await companyInvoices(env, id, userId),
      members: await rows(db, `SELECT u.email, m.role, m.created_at FROM company_member m LEFT JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?`, id),
      invites: await rows(db, `SELECT email, role, why, task, created_at, accepted_at, revoked_at FROM company_invite WHERE company_id = ?`, id),
      files: await exportFiles(env, id),
      usage: await by("company_usage"),
      usageDays: await by("company_usage_day", "ORDER BY day"),
      domains: await by("custom_domain"),
      mailDomains: await by("mail_domain"),
      mailRoutes: await by("mail_route"),
      mailDays: await by("mail_record_day", "ORDER BY day"),
      domainsBought: await by("domain_registration", "", ["contact", "registrant_email", "registrant_confirmed_email", "agreed_ip", "payment_method_id"]),
      domainsMovedIn: await by("domain_transfer_in", "", ["agreed_ip"]),
      stripe: await by("stripe_account", "", ["created_for_email", "onboarding_for_email", "onboarded_by_email"]),
      stripeRules: await by("stripe_app_rule"),
      stripeOnYourAccount: { company: await by("stripe_shared_company"), links: await by("stripe_shared_link"), payments: await by("stripe_shared_charge") },
      social: await by("social_account", "", ["owner_email", "owner_id", "connected_by"]),
      socialInbox: await by("social_inbox", "", ["hook_id", "hook_secret_hash"]),
      socialXChats: await by("social_x_chat", "", ["page"]),
      // (the older weekly review, ended 24 Dec 2026: what is still stored)
      weeklyReview: await by("weekly_review"),
      businessFit: await by("business_fit"),
      // How its setup plan went: each item, when planned, done or dropped (setup-measure.ts)
      setupItems: await by("setup_item", "ORDER BY planned_at"),
      walletCap: await by("wallet_company"),
      // (a month someone in the team paid: what it was, not whose account)
      walletMonths: (await by("wallet_month")).map((m) => (m.user_id === userId ? m : { ...m, user_id: null })),
      ...(payers.length ? { payers } : {}),
      ads: {
        profile: await by("ad_profile"),
        campaigns: await by("ad_campaign"),
        balance: await by("ad_balance_ledger", "ORDER BY id"),
        topUps: await by("ad_topup"),
        invoices: await by("ad_invoice")
      },
      phone: {
        account: await by("phone_account"),
        numbers: await by("phone_number"),
        days: await by("phone_usage_day"),
        // Registered for US texting (texting.ts); the facts themselves are at Twilio
        texting: await by("phone_texting", "", ["facts_sealed", "lease", "data"]),
        // Calls an AI had (phone-ai.ts): how long, how it ended, what it cost
        ai: await by("phone_ai_session", "ORDER BY created_at", ["id", "settings"]),
        // Each yes of its owner to AI on the phone (phone-ai-optin.ts)
        aiTurnedOn: (await by("phone_ai_optin", "ORDER BY id")).map((r) => ({ ...r, on_by: r.on_by === userId ? userId : null, off_by: [userId, "handover", "moved"].includes(String(r.off_by)) ? r.off_by : null })),
        // WhatsApp (whatsapp.ts): the sender, and when each contact last wrote
        whatsapp: await by("whatsapp_sender", "", ["signup_nonce", "otp_sealed"]),
        whatsappContacts: await by("whatsapp_window", "ORDER BY last_inbound_at")
      },
      // signed_in: how that session signed in, as we checked it (audit.ts); via is the name the AI app gave itself
      activity: (await by("company_audit", "ORDER BY id")).map((r) => ({ ...r, signed_in: r.signed_in ?? "unknown" })),
      // The Claude organisations let in for its people (claude-org.ts)
      autoConnect: await by("claude_org_trust", "ORDER BY created_at", ["set_by", "off_by"]),
      // The DPA accepted for it (company-dpa.ts)
      dpa: await by("company_dpa", "ORDER BY id"),
      // Told that its website's old forms save, or said no (18-24 Dec 2026; unused since)
      oldForms: await by("old_form_company", "", ["told_mail"]),
      ...data
    });
  }

  // Others' companies they accepted to pay for (payer.ts)
  const paidFor = await rows(
    db,
    `SELECT c.name AS company, p.limit_cents, p.accepted_at, p.accepted_text, p.ended_at, p.end_reason FROM company_payer p LEFT JOIN "company" c ON c.id = p.company_id WHERE p.user_id = ? ORDER BY p.accepted_at`,
    userId
  );
  // Their word that their AI account had a DPA with a company (customer-data.ts)
  const attested = await rows(db, `SELECT c.name AS company, a.at, a.client_name, a.text, a.via FROM ai_attestation a LEFT JOIN "company" c ON c.id = a.company_id WHERE a.user_id = ? ORDER BY a.at`, userId);
  return {
    format: "openpolsia-account-export",
    version: 1,
    createdAt: nowIso(now),
    about:
      "Your account and the companies you own. Left out: secret values and tokens, email bodies (listMail with an id has them), who is on a newsletter list (a count only), registrant contacts. Download files with listFiles path and repos with listRepos clone. Invoices: the links in invoices.",
    account: {
      user: clean(u as unknown as Record<string, unknown>),
      signIns: await rows(db, `SELECT "providerId" AS provider, "createdAt" AS created_at FROM "account" WHERE "userId" = ?`, userId),
      sessions: await rows(db, `SELECT "createdAt" AS created_at, "expiresAt" AS expires_at, "ipAddress" AS ip, "userAgent" AS browser FROM "session" WHERE "userId" = ? ORDER BY "createdAt"`, userId),
      signupSource: cleanAll(await rows(db, `SELECT * FROM signup_source WHERE user_id = ?`, userId)),
      funnel: cleanAll(await rows(db, `SELECT * FROM funnel_event WHERE user_id = ?`, userId)),
      start: cleanAll(await rows(db, `SELECT * FROM start_flow WHERE user_id = ?`, userId)),
      // The step they are on and when they did what first (founder-step.ts)
      step: cleanAll(await rows(db, `SELECT * FROM founder_step WHERE user_id = ?`, userId)),
      activityDays: cleanAll(await rows(db, `SELECT * FROM founder_activity_day WHERE user_id = ? ORDER BY day`, userId)),
      adsIdentity: cleanAll(await rows(db, `SELECT * FROM ad_kyc WHERE user_id = ?`, userId), ["session_id"]),
      // Which terms they accepted, and the notices we emailed them (notices.ts)
      terms: cleanAll(await rows(db, `SELECT * FROM user_terms WHERE user_id = ? ORDER BY at`, userId)),
      // The emails with their next step: what they chose (at sign-up, 16-18 Dec, or on /account), when, the line as they saw it (migration 0167; nothing asks or reads it since 24 Dec)
      mailSteps: cleanAll(await rows(db, `SELECT choice, at, text, lang, via, asked_at FROM mail_steps WHERE user_id = ?`, userId)),
      notices: cleanAll(await rows(db, `SELECT notice_id, email, variant, status, at, event_at FROM notice_send WHERE user_id = ? ORDER BY at`, userId)),
      // Who they are, as they told us (founder-intro.ts)
      intro: cleanAll(await rows(db, `SELECT intro, links, updated_at, skipped_at, asked_at FROM founder_intro WHERE user_id = ?`, userId)),
      // What we noted about them from public sources (pages/admin-onboarding.ts)
      profile: cleanAll(await rows(db, `SELECT headline, business, niche, fit, finding, next, links, photo, photo_source, updated_at FROM founder_profile WHERE user_id = ?`, userId)),
      // The plan and summary they pasted after the interview (first-run.ts)
      firstPlan: cleanAll(await rows(db, `SELECT summary, plan, source, created_at, updated_at FROM first_plan WHERE user_id = ?`, userId)),
      planMailCode: cleanAll(await rows(db, `SELECT code, lang, created_at FROM plan_mail_code WHERE user_id = ?`, userId)),
      // The emails about connecting: the welcome after the first connection, the one reminder (connect-welcome.ts, connect-reminder.ts)
      connectWelcome: cleanAll(await rows(db, `SELECT sent_at FROM connect_welcome WHERE user_id = ?`, userId)),
      connectReminder: cleanAll(await rows(db, `SELECT ai, sent_at FROM connect_reminder WHERE user_id = ?`, userId)),
      // Their own social accounts (social/personal.ts), and what was posted from them
      socials: cleanAll((await companyAccounts(db, personalScope(userId))) as unknown as Record<string, unknown>[], ["owner_email", "owner_id", "connected_by", "company_id", "grant_id"]),
      // Their calendars (calendar/calendars.ts): the sign-in left out; appointments aren't kept
      calendars: cleanAll(await rows(db, `SELECT provider, label, tz, calendars, write_to, connected_at FROM calendar_account WHERE user_id = ? ORDER BY connected_at`, userId)),
      calendarShares: await rows(db, `SELECT company_id, level, updated_at FROM calendar_share WHERE user_id = ?`, userId),
      socialPosts: await personalPosts(db, userId, 10_000).catch(() => []),
      // Email addresses confirmed for buying domains (registrant-email.ts): which address is a registrant contact, left out
      domainConfirms: cleanAll(await rows(db, `SELECT domain, created_at, sent_at, confirmed_at FROM registrant_email_link WHERE user_id = ? ORDER BY created_at`, userId)),
      // The waiting list: the number they left for a call, Jan's welcome (waitlist.ts)
      waitlist: cleanAll(await rows(db, `SELECT phone, phone_at, consented_at, consent_text, welcome_at, notified_at, links_at, links_noted_at, signup_noted_at FROM waitlist_contact WHERE user_id = ?`, userId)),
      // The daily ideas (ideas/): the days it ran, the emails, the ideas, their answers to them
      dailyIdeas: {
        runs: cleanAll(await rows(db, `SELECT day, asked, at FROM ideas_run WHERE user_id = ? ORDER BY day`, userId)),
        emails: cleanAll(await rows(db, `SELECT at, subject FROM ideas_email WHERE user_id = ? ORDER BY at`, userId)),
        ideas: cleanAll(await rows(db, `SELECT company_id, code, kind, title, pitch, prompt, sent_at, clicked_at, clicks, started_at, result FROM idea WHERE user_id = ? ORDER BY sent_at`, userId)),
        done: cleanAll(await rows(db, `SELECT company_id, day, facts FROM ideas_fact WHERE user_id = ? ORDER BY day`, userId)),
        replies: cleanAll(await rows(db, `SELECT at, text FROM ideas_reply WHERE user_id = ? ORDER BY at`, userId)),
        settings: cleanAll(await rows(db, `SELECT stopped_at, skip_until, skip_reason, learned, lang, offered_at FROM ideas_state WHERE user_id = ?`, userId)),
        planned: cleanAll(await rows(db, `SELECT send_at, email FROM ideas_taste WHERE user_id = ?`, userId))
      },
      // The account's own secrets (secrets.ts): names and dates, never a value
      secrets: await rows(db, `SELECT name, created_at, updated_at FROM account_secret WHERE user_id = ? ORDER BY name`, userId)
    },
    plan: billing ? clean(billing) : null,
    invoices,
    payments: cleanAll(await rows(db, `SELECT * FROM revenue_event WHERE user_id = ? ORDER BY created_at`, userId)),
    wallet: {
      settings: cleanAll(await rows(db, `SELECT * FROM wallet WHERE user_id = ?`, userId), ["payment_method_id"]),
      ledger: cleanAll(await rows(db, `SELECT * FROM wallet_ledger WHERE user_id = ? ORDER BY id`, userId))
    },
    // Agents buying (agent-mandate.ts): what they agreed to, when, on which page
    agentsBuying: cleanAll(await rows(db, `SELECT month_max_cents, consent_text, consent_version, consent_page, card_label, consented_at, revoked_at FROM agent_mandate WHERE user_id = ?`, userId)),
    connections: grants.map((g) => clean(g)),
    // With the name the AI sent, when it was another (migration 0202; before it: without)
    toolCalls: await db
      .prepare(`SELECT at, company_id, client_name, tool, asked, args, ok, ms, error FROM mcp_call WHERE grant_id IN (SELECT id FROM mcp_grant WHERE user_id = ?) ORDER BY id DESC LIMIT ${CALLS_MAX}`)
      .bind(userId)
      .all()
      .then(
        (r) => r.results ?? [],
        (e) => {
          if (!/no such column: asked|has no column named asked/i.test(String((e as Error)?.message ?? e))) throw e;
          return rows(db, `SELECT at, company_id, client_name, tool, args, ok, ms, error FROM mcp_call WHERE grant_id IN (SELECT id FROM mcp_grant WHERE user_id = ?) ORDER BY id DESC LIMIT ${CALLS_MAX}`, userId);
        }
      ),
    // "Confirm in the chat" (confirm-switch.ts): when it was on, what they
    // agreed to, and what they were asked (no codes; a secret by its name)
    confirmInChat: {
      on: await rows(db, `SELECT on_at, off_at, agreed FROM confirm_in_chat WHERE user_id = ? ORDER BY id`, userId),
      asked: await rows(db, `SELECT created_at, shown, used_at FROM confirm_chat_code WHERE user_id = ? ORDER BY created_at`, userId)
    },
    // Their one-time links and sign-in states (one-time.ts): what each was for, never its hash
    oneTimeLinks: await rows(db, `SELECT kind, company_id, payload, created_at, expires_at, used_at FROM one_time WHERE user_id = ? ORDER BY created_at`, userId),
    companies,
    // Deleted in the last 7 days: restore one to have its data here (company-trash.ts)
    deletedCompanies: await rows(db, `SELECT name, deleted_at, purge_at FROM company_trash WHERE user_id = ? ORDER BY deleted_at`, userId),
    memberships: await rows(
      db,
      `SELECT c.name AS company, m.role, m.created_at FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.user_id = ?1 AND c.user_id != ?1`,
      userId
    ),
    // Came in through a company's Claude organisation (claude-org.ts)
    autoConnect: await rows(db, `SELECT c.name AS company, t.issuer, p.first_at, p.last_at FROM claude_org_person p JOIN claude_org_trust t ON t.id = p.trust_id LEFT JOIN "company" c ON c.id = p.company_id WHERE p.user_id = ? ORDER BY p.first_at`, userId),
    ...(paidFor.length ? { paidForOthers: paidFor } : {}),
    ...(attested.length ? { aiAttestations: attested } : {})
  };
}

type Answer = { ok: true; email: string; note: string } | { ok: false; error: string };

/** Where a user's export files are in R2 (a hash: no user id in the key). */
export const exportPrefix = async (userId: string) => `account-exports/${(await sha256Hex("user:" + userId)).slice(0, 32)}/`;

/** Build the export, store it, email the link to the account's address. */
export async function requestExport(env: Env, userId: string, origin: string, now = Date.now()): Promise<Answer> {
  const db = env.DB;
  const u = await userOf(db, userId);
  if (!u || !personal(u)) return { ok: false, error: "This account has no email address to send the export to." };
  if (!env.FILES || !env.RESEND_API_KEY) return { ok: false, error: "Exports aren't available right now. Try again later." };
  if (!(await reserveDailyLimit(db, `account_export:${userId}`, EXPORTS_PER_DAY))) return { ok: false, error: `Limit: ${EXPORTS_PER_DAY} exports a day. Try again tomorrow (UTC).` };
  if (!(await reserveDailyLimit(db, "account_email", ACCOUNT_EMAILS_PER_DAY))) return { ok: false, error: "Too many exports today. Try again tomorrow." };
  const json = JSON.stringify(await buildExport(env, userId, now), null, 1);
  const token = randomToken("opex_");
  const key = `${await exportPrefix(userId)}${crypto.randomUUID()}.json`;
  // (always in the EU bucket: region-files.ts)
  await exportsBucket(env.FILES).put(key, json, { httpMetadata: { contentType: "application/json" } });
  const hash = await hashOf("export", token);
  await db
    .prepare(`INSERT INTO account_export (token_hash, user_id, r2_key, bytes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(hash, userId, key, json.length, nowIso(now), now + EXPORT_TTL_MS)
    .run();
  const brand = brandOf(u.brand);
  const days = EXPORT_TTL_MS / 86400_000;
  const sent = await sendPlatformEmail(env.RESEND_API_KEY, {
    to: u.email,
    subject: `Your ${brand.name} data export`,
    text: `Here is the copy of your ${brand.name} account's data you asked for (one JSON file):\n\n${origin}${EXPORT_PATH}${token}\n\nThe link works ${days} days, opened signed in as ${u.email}.\n\nDidn't ask for it? Check the agents connected to your account (${origin}/account#agents).`,
    look: {
      links: [
        { url: `${origin}${EXPORT_PATH}${token}`, button: "Download your data" },
        { url: `${origin}/account#agents`, words: "Check the agents connected to your account" }
      ]
    },
    brand,
    textIsData: true
  });
  if (!sent) {
    // The file first; its row stays (expired, for the prune) if R2 refuses
    const gone = await exportsBucket(env.FILES).delete(key).then(() => true, () => false);
    await db.prepare(gone ? `DELETE FROM account_export WHERE token_hash = ?` : `UPDATE account_export SET expires_at = 0 WHERE token_hash = ?`).bind(hash).run();
    return { ok: false, error: "The email didn't go out. Try again in a few minutes." };
  }
  return { ok: true, email: u.email, note: `Emailed a download link to ${u.email}: it works ${days} days.` };
}

/** GET /account/export/<token>: the file, for the signed-in account it was made for. */
export async function handleExportDownload(request: Request, env: Env, url: URL, userId: string): Promise<Response> {
  const text = (status: number, body: string) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  if (request.method !== "GET") return text(405, "Open the link in your browser.");
  const token = url.pathname.slice(EXPORT_PATH.length);
  if (!EXPORT_TOKEN.test(token)) return text(404, "This link doesn't exist.");
  const now = Date.now();
  const row = await env.DB.prepare(
    `UPDATE account_export SET downloads = downloads + 1 WHERE token_hash = ? AND user_id = ? AND expires_at > ? AND downloads < ${EXPORT_DOWNLOADS} RETURNING r2_key, created_at`
  )
    .bind(await hashOf("export", token), userId, now)
    .first<{ r2_key: string; created_at: string }>();
  if (!row) return text(410, "This link expired, was used too often or is for another account. Ask for a new export.");
  // (one from before 24 Dec 2026 is in the default bucket until it expires)
  const obj = env.FILES ? ((await exportsBucket(env.FILES).get(row.r2_key)) ?? (await env.FILES.get(row.r2_key))) : null;
  if (!obj) return text(410, "This export is gone. Ask for a new one.");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="account-export-${row.created_at.slice(0, 10)}.json"`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

/** Expired exports: gone, their files first (daily). */
export async function pruneAccountLinks(env: Env, now = Date.now()): Promise<number> {
  const old = await rows<{ token_hash: string; r2_key: string }>(env.DB, `SELECT token_hash, r2_key FROM account_export WHERE expires_at <= ? LIMIT 200`, now);
  for (const r of old) {
    // The row goes only with its file (else the next run tries again), in
    // every bucket (the EU one; the default for one from before)
    if (env.FILES && !(await Promise.all(filesEverywhere(env.FILES).map((b) => b.delete(r.r2_key))).then(() => true, () => false))) continue;
    await env.DB.prepare(`DELETE FROM account_export WHERE token_hash = ?`).bind(r.token_hash).run();
  }
  return old.length;
}

// ---------- The delete link ----------

/** Email the confirm link to the account's own address (never answered to
 *  the caller). closed: companies the asking connection may not hear of
 *  (ai-access.ts closedFor): the blockers don't name them. */
export async function requestDeleteLink(env: Env, userId: string, origin: string, now = Date.now(), closed?: ReadonlySet<string>): Promise<Answer & { blockers?: string[] }> {
  const db = env.DB;
  const u = await userOf(db, userId);
  if (!u || !personal(u)) return { ok: false, error: "This account can't be deleted this way." };
  if (!env.RESEND_API_KEY) return { ok: false, error: "Email isn't available right now. Try again later." };
  if (!(await reserveDailyLimit(db, `account_delete_link:${userId}`, DELETE_LINKS_PER_DAY))) return { ok: false, error: `Limit: ${DELETE_LINKS_PER_DAY} delete links a day. Try again tomorrow (UTC).` };
  if (!(await reserveDailyLimit(db, "account_email", ACCOUNT_EMAILS_PER_DAY))) return { ok: false, error: "Too many requests today. Try again tomorrow." };
  const token = await issueToken(db, "account-delete", { user: userId }, DELETE_LINK_TTL_MS, "opad_", now);
  const brand = brandOf(u.brand);
  const minutes = DELETE_LINK_TTL_MS / 60_000;
  const sent = await sendPlatformEmail(env.RESEND_API_KEY, {
    to: u.email,
    subject: `Confirm: delete your ${brand.name} account`,
    text: `You (or your AI) asked to delete your ${brand.name} account, ${u.email}, with every company you own.\n\nTo go on, open this link within ${minutes} minutes, type your email address and click Delete:\n\n${origin}${DELETE_PATH}${token}\n\nDidn't ask for it? Ignore this email: nothing changes.`,
    look: { links: [{ url: `${origin}${DELETE_PATH}${token}`, button: "Open the delete page", full: true }] },
    brand,
    textIsData: true
  });
  // (a link that didn't go out: nobody has it, it ends on its own)
  if (!sent) return { ok: false, error: "The email didn't go out. Try again in a few minutes." };
  const plan = await deletionPlan(env, userId, closed);
  return {
    ok: true,
    email: u.email,
    note: `Emailed a confirm link to ${u.email} (${minutes} minutes). Nothing is deleted until they open it, type their email address and click Delete.`,
    blockers: plan?.blockers ?? []
  };
}

/** The link if it is live for this user (theirs, not used, not expired). */
export async function liveDeleteLink(db: D1Database, token: string, userId: string, now: number): Promise<boolean> {
  return DELETE_TOKEN.test(token) && !!(await peekToken(db, "account-delete", await oneTimeHash("account-delete", token), { user: userId }, now));
}

/** Uses the link (once): true when this call took it. */
export async function useDeleteLink(db: D1Database, token: string, userId: string, now: number): Promise<boolean> {
  return !!(await takeToken(db, "account-delete", await oneTimeHash("account-delete", token), { user: userId }, now));
}

export const sameEmail = (typed: string, email: string) => typed.trim().toLowerCase() === email.trim().toLowerCase();

/** A used link back to usable (the deletion changed nothing: Stripe didn't answer). */
export async function releaseDeleteLink(db: D1Database, token: string, userId: string): Promise<void> {
  await releaseToken(db, "account-delete", await oneTimeHash("account-delete", token), userId);
}

// ---------- Deleting ----------

export interface DeletionResult {
  ok: boolean;
  /** Not deleted (nothing changed), or cut off half-way (the cron goes on) */
  error?: string;
  partial?: boolean;
  companies?: number;
  teams?: number;
  plan?: string;
  walletUsd?: number;
}

const teamNote = async (env: Env, companyId: string, text: string) => {
  const stub = companyDo(env, companyId) as unknown as { teamNote(t: string): Promise<void> };
  await stub.teamNote(text).catch((e: unknown) => console.log("account: team note failed", String(e).slice(0, 120)));
};

/** Others' companies this person was in, or was invited to, and isn't in any
 *  more, as far as our rows say: their activity, the teams they are
 *  kept out of, and their invites */
async function companiesBefore(db: D1Database, userId: string, email: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const [sql, ...args] of [
    [`SELECT DISTINCT company_id AS id FROM company_audit WHERE actor_id = ?`, userId],
    [`SELECT DISTINCT company_id AS id FROM company_invite WHERE accepted_by = ?1 OR invited_by = ?1 OR lower(email) = ?2`, userId, email],
    [`SELECT company_id AS id FROM team_block WHERE person = ?`, personKey(email)],
    [`SELECT company_id AS id FROM claude_org_person WHERE user_id = ?`, userId]
  ])
    for (const r of await rows<{ id: string }>(db, sql, ...args)) ids.add(r.id);
  const own = new Set((await rows<{ id: string }>(db, `SELECT id FROM ${OWN}`, userId)).map((r) => r.id));
  const there: string[] = [];
  for (const id of ids) if (!own.has(id) && (await one(db, `SELECT id FROM "company" WHERE id = ?1 UNION ALL SELECT company_id FROM company_trash WHERE company_id = ?1`, id))) there.push(id);
  return there;
}

/**
 * Delete the account (the caller checked the link and deletionPlan's
 * blockers; resume: the cron finishing a run that was cut off). Every step
 * can run again.
 */
export async function deleteAccount(env: Env, userId: string, waitUntil: (p: Promise<unknown>) => void, resume = false, now = Date.now()): Promise<DeletionResult> {
  const db = env.DB;
  const u = await userOf(db, userId);
  const had = await one<{ done_at: string | null }>(db, `SELECT done_at FROM account_deletion WHERE user_id = ?`, userId);
  if (!u) {
    if (had && !had.done_at) await db.prepare(`UPDATE account_deletion SET done_at = ? WHERE user_id = ? AND done_at IS NULL`).bind(nowIso(now), userId).run();
    return { ok: false, error: "This account is gone already." };
  }
  if (had?.done_at) return { ok: false, error: "This account is gone already." };
  // Started already (a click while it runs, or a run cut off): the cron finishes it
  if (had && !resume) return { ok: false, partial: true, error: "Your account is being deleted already. We finish within the hour and email you." };
  const brand = brandOf(u.brand);

  // 1. The plan ends at the end of its period. The first run stops on a refusal: nothing changed yet
  let plan = "none";
  const billing = await one<{ stripe_customer_id: string | null }>(db, `SELECT stripe_customer_id FROM user_billing WHERE user_id = ?`, userId);
  if (billing?.stripe_customer_id && env.STRIPE_SECRET_KEY) {
    try {
      plan = await accountStripe.endPlan(env, billing.stripe_customer_id);
    } catch (e) {
      console.error("account deletion: plan not ended", String((e as Error)?.message || e).slice(0, 200));
      if (!resume) return { ok: false, error: /payment is due/.test(String(e)) ? "Your last plan payment failed: pay it or cancel the plan on the billing page first. Nothing was deleted." : "Stripe didn't answer, so nothing was deleted. Try again in a few minutes." };
      plan = "NOT ENDED: check Stripe";
      await alertOwner(env, `account_plan:${userId}`, "Account deleted: plan not ended at Stripe", `<p>An account (${escapeHtml(userId)}) is being deleted, but its subscription couldn't be ended at Stripe (customer ${escapeHtml(billing.stripe_customer_id)}). Set it to cancel at the period's end by hand.</p>`, 86400_000).catch(() => false);
    }
  }
  if (!had) {
    const claimed = await db
      .prepare(`INSERT INTO account_deletion (user_id, brand, started_at, plan) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING RETURNING user_id`)
      .bind(userId, brand.id, nowIso(now), plan)
      .first();
    if (!claimed) return { ok: false, error: "This account is being deleted already." };
  } else {
    await db.prepare(`UPDATE account_deletion SET attempts = attempts + 1, plan = CASE WHEN ? = 'none' THEN plan ELSE ? END WHERE user_id = ?`).bind(plan, plan, userId).run();
  }

  // 2. The wallet: no recharge any more, the saved card forgotten
  const main = await one<{ pm: string | null }>(db, `SELECT payment_method_id AS pm FROM wallet WHERE user_id = ?`, userId);
  if (main?.pm && env.STRIPE_SECRET_KEY) await detachCard(env, main.pm);
  await tryRun(db, `UPDATE wallet SET auto_on = 0, payment_method_id = NULL, card_label = NULL, updated_at = ? WHERE user_id = ?`, nowIso(now), userId);

  // 3. Every connection: agents stop now
  for (const g of await rows<{ id: string }>(db, `SELECT id FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL`, userId)) await revokeGrant(db, g.id);

  // Their own social accounts (social/personal.ts), while their companies are
  // still known: scheduled posts there are cancelled, the tokens revoked
  await forgetPersonalAccounts(env, userId);
  // ... and their calendars' (calendar/calendars.ts)
  await forgetCalendars(env, userId);

  // 4. Others' companies: left, as the members tool's remove (their social accounts go); those in the trash too
  const teams = await rows<{ id: string }>(db, `SELECT company_id AS id FROM company_member WHERE user_id = ?1 AND company_id NOT IN (SELECT id FROM ${OWN})`, userId);
  const email = u.email.toLowerCase();
  for (const t of teams) {
    await disconnectTheirAccounts(env, t.id, userId).catch(() => 0);
    // They paid for it: it ends now (booked to their wallet, both told), the
    // owner's days start (payer.ts)
    await endPayer(env, t.id, "account", { userId, signedIn: "website" });
  }
  // Then, before they leave (a run cut off here sees the membership again):
  // the cards they proposed or decided, the notes about the team and the
  // activity details name them no more, here and in every company they were
  // in before (a failure throws: the cron tries again)
  const exact = wholeAddress(email);
  for (const c of new Set([...teams.map((t) => t.id), ...(await companiesBefore(db, userId, email))])) {
    await (companyDo(env, c) as unknown as { forgetPerson(e: string): Promise<number> }).forgetPerson(u.email);
    for (const r of await rows<{ id: number; detail: string }>(db, `SELECT id, detail FROM company_audit WHERE company_id = ? AND instr(lower(detail), ?) > 0`, c, email)) {
      const detail = String(r.detail).replace(exact, "deleted account");
      if (detail !== r.detail) await db.prepare(`UPDATE company_audit SET detail = ? WHERE id = ?`).bind(detail, r.id).run();
    }
  }
  for (const t of teams) {
    // (auto-connect doesn't bring them back: claude-org.ts)
    await removeFromTeam(db, t.id, userId, { hidden: true });
    await teamShrank(env, t.id);
    // Their repo links and the preview addresses they knew (best effort: the account is gone)
    await teamLinksOff(env, t.id, true);
    await teamNote(env, t.id, "Someone left the company: they deleted their account.");
  }
  await tryRun(db, `DELETE FROM company_invite WHERE email = ? AND accepted_at IS NULL`, u.email.toLowerCase());
  // The ones they accepted stay, for who was in the company when, without
  // the person: no address, nor what they were invited for
  await tryRun(db, `UPDATE company_invite SET email = '' WHERE accepted_by = ?`, userId);
  await tryRun(db, `UPDATE company_invite SET why = NULL, task = NULL WHERE accepted_by = ?`, userId);
  await tryRun(db, `DELETE FROM company_transfer WHERE to_user = ?`, userId);
  // Teams they had left before: kept out of auto-connect still, without the address
  await forgetPerson(db, userId, email);

  // 5. Own companies, for good, those in the trash too; the phone closed first (its last calls charged)
  const owned = await rows<{ id: string }>(db, `SELECT id FROM ${OWN}`, userId);
  const failed: string[] = [];
  let deleted = 0;
  for (const c of owned) {
    try {
      if (phoneConfigured(env)) {
        const p = await one<{ status: string }>(db, `SELECT status FROM phone_account WHERE company_id = ?`, c.id);
        if (p && p.status !== "closed") await closePhone(env, c.id, "account deleted", now).catch((e) => console.log("account deletion: phone not closed", String(e).slice(0, 120)));
      }
      await deleteCompanyEverything(env, waitUntil, c, userId);
      deleted++;
    } catch (e) {
      failed.push(c.id);
      console.error("account deletion: company not deleted", c.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  const prior = (await one<{ companies: number | null; teams: number | null }>(db, `SELECT companies, teams FROM account_deletion WHERE user_id = ?`, userId)) ?? { companies: 0, teams: 0 };
  const companies = (Number(prior.companies) || 0) + deleted;
  const teamCount = (Number(prior.teams) || 0) + teams.length;
  if (failed.length) {
    await db.prepare(`UPDATE account_deletion SET companies = ?, teams = ?, last_error = ? WHERE user_id = ?`).bind(companies, teamCount, `${failed.length} companies not deleted yet`, userId).run();
    return { ok: false, partial: true, error: "Your account is being deleted: a few companies are still going. We finish within the hour and email you." };
  }

  // 6. Others' companies' activity names them no more as who did it (the
  // details and cards of the companies they were in: step 4)
  await tryRun(db, `UPDATE company_audit SET actor_label = 'deleted account' WHERE actor_id = ?`, userId);

  // 7. The rows about them
  const grantsOf = `(SELECT id FROM mcp_grant WHERE user_id = ?)`;
  for (const sql of [
    `DELETE FROM mcp_call WHERE grant_id IN ${grantsOf}`,
    `DELETE FROM mcp_skill_use WHERE grant_id IN ${grantsOf}`,
    `DELETE FROM mcp_session WHERE grant_id IN ${grantsOf}`,
    `DELETE FROM mcp_token WHERE grant_id IN ${grantsOf}`,
    `DELETE FROM mcp_secret_link_instructions WHERE token_hash IN (SELECT token_hash FROM mcp_secret_link WHERE grant_id IN ${grantsOf})`,
    `DELETE FROM mcp_secret_link WHERE grant_id IN ${grantsOf}`,
    `DELETE FROM mcp_code WHERE user_id = ?`,
    `DELETE FROM company_delete_code WHERE user_id = ?`,
    // Their one-time links and sign-in states (one-time.ts)
    `DELETE FROM one_time WHERE user_id = ?`,
    // ... and those the code before one_time wrote (until the drop migration)
    ...["wallet_confirm_link", "account_delete_link", "mcp_token_link", "ad_oauth_state"].map((t) => `DELETE FROM ${t} WHERE user_id = ?`),
    // (that they had the free allowance's email: company-do.ts budgetAlert)
    `DELETE FROM alert_log WHERE kind LIKE 'free_used:' || ? || ':%'`,
    `DELETE FROM stripe_approval_link WHERE user_id = ?`,
    `DELETE FROM confirm_chat_code WHERE user_id = ?`,
    `DELETE FROM confirm_in_chat WHERE user_id = ?`,
    `DELETE FROM confirmation WHERE user_id = ?`,
    `DELETE FROM account_passkey WHERE user_id = ?`,
    `DELETE FROM account_passkey_challenge WHERE user_id = ?`,
    `DELETE FROM account_passkey_hold WHERE user_id = ?`,
    `DELETE FROM mcp_grant WHERE user_id = ?`,
    `DELETE FROM founder_activity_day WHERE user_id = ?`,
    `DELETE FROM signup_source WHERE user_id = ?`,
    `DELETE FROM funnel_event WHERE user_id = ?`,
    `DELETE FROM start_flow WHERE user_id = ?`,
    `DELETE FROM founder_step WHERE user_id = ?`,
    `DELETE FROM founder_intro WHERE user_id = ?`,
    `DELETE FROM founder_profile WHERE user_id = ?`,
    `DELETE FROM waitlist_contact WHERE user_id = ?`,
    `DELETE FROM first_plan WHERE user_id = ?`,
    `DELETE FROM plan_mail_code WHERE user_id = ?`,
    `DELETE FROM mail_steps WHERE user_id = ?`,
    `DELETE FROM connect_welcome WHERE user_id = ?`,
    `DELETE FROM connect_reminder WHERE user_id = ?`,
    // (the proof of each registration stays with it: domain_registration)
    `DELETE FROM registrant_email_link WHERE user_id = ?`,
    // (a domain that moved in has the agreement on its domain_registration)
    `DELETE FROM domain_transfer_in WHERE user_id = ?`,
    `DELETE FROM weekly_review_stop WHERE user_id = ?`,
    ...["ideas_run", "ideas_email", "idea", "ideas_fact", "ideas_reply", "ideas_state", "ideas_taste"].map((t) => `DELETE FROM ${t} WHERE user_id = ?`),
    `DELETE FROM outreach_block WHERE user_id = ?`,
    // How their companies' email arrived (mail-record.ts), also deleted companies'
    `DELETE FROM mail_record_day WHERE user_id = ?`,
    `DELETE FROM mail_record_step WHERE user_id = ?`,
    `DELETE FROM outreach_first WHERE user_id = ?`,
    `DELETE FROM social_oauth_state WHERE user_id = ?`,
    `DELETE FROM social_page_choice WHERE user_id = ?`,
    // Their social links (social-link.ts): a dead grant stops them already
    `DELETE FROM social_link WHERE user_id = ?`,
    // Posts from somebody else's personal account stay on their list, not who asked or approved
    `UPDATE social_personal_post SET asked_by = NULL WHERE asked_by = ?`,
    `UPDATE social_personal_post SET approved_by = NULL WHERE approved_by = ?`,
    `DELETE FROM domain_oauth_state WHERE user_id = ?`,
    `DELETE FROM wallet WHERE user_id = ?`,
    // Agents buying (agent-mandate.ts): no card, no mandate
    `DELETE FROM agent_mandate WHERE user_id = ?`,
    `DELETE FROM company_card WHERE user_id = ?`,
    `DELETE FROM account_secret WHERE user_id = ?`,
    `DELETE FROM account_secret_retired WHERE user_id = ?`,
    // Where they placed companies (company-tree.ts): their own structure
    `DELETE FROM company_parent WHERE user_id = ?`,
    // What they paid for others' companies stays with those (payer.ts), not who
    `UPDATE company_payer SET user_id = '' WHERE user_id = ?`,
    // Their word that their AI account had a DPA with a company (customer-data.ts) stays with it, not who
    `UPDATE ai_attestation SET user_id = '' WHERE user_id = ?`,
    // A DPA they accepted for a company stays with it (company-dpa.ts), not who
    `UPDATE company_dpa SET accepted_by = '', accepted_by_email = NULL WHERE accepted_by = ?`,
    // So does a yes to AI on the phone (phone-ai-optin.ts)
    `UPDATE phone_ai_optin SET on_by = CASE WHEN on_by = ?1 THEN '' ELSE on_by END, off_by = CASE WHEN off_by = ?1 THEN '' ELSE off_by END, off_at = COALESCE(off_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE ?1 IN (on_by, off_by)`,
    // That a company's old forms may not save stays with it (old_form_company), not who
    `UPDATE old_form_company SET no_by = '' WHERE no_by = ?`,
    `UPDATE old_form_company SET told_user = '' WHERE told_user = ?`,
    // Notices we sent stay (proof a contractual notice went out), without the
    // address; which terms they accepted (user_terms) stays as it is
    `UPDATE notice_send SET email = 'deleted account' WHERE user_id = ?`
  ]) {
    await tryRun(db, sql, userId);
  }
  // Their exports: every file under their prefix, in every bucket (the EU
  // one, and the default for those from before: region-files.ts; a failed
  // delete throws: the cron tries again)
  if (env.FILES) {
    const prefix = await exportPrefix(userId);
    // (deleted as listed: each page starts again at the prefix; at most 50 pages a run)
    for (const files of filesEverywhere(env.FILES))
      for (let page = 0; page < 50; page++) {
        const list = await files.list({ prefix, limit: 1000 });
        if (list.objects.length) await files.delete(list.objects.map((o) => o.key));
        if (!list.truncated || !list.objects.length) break;
      }
  }
  await tryRun(db, `DELETE FROM account_export WHERE user_id = ?`, userId);

  // The wallet's unused bought credit: refunded later (refundClosedWallets),
  // always scheduled: it reads the balance then (a top-up paid after this)
  const refund = await walletRefundPlan(db, userId, env).catch(() => ({ micros: 0 }));
  const refundAfter = nowIso(now + WALLET_REFUND_DELAY_MS);
  const w = { balance: refund.micros };
  // What its ads hold and didn't use (back to the balance once they closed, then refunded as the rest)
  const adsLeft = Number((await one<{ n: number }>(db, `SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE user_id = ?`, userId))?.n) || 0;

  // The last email, while we still have the address; then the sign-in and the user
  const lines = [
    `Your ${brand.name} account, ${u.email}, was deleted${companies ? `, with ${companies} compan${companies === 1 ? "y" : "ies"} and everything in ${companies === 1 ? "it" : "them"}` : ""}.`,
    ...(plan !== "none" && !plan.startsWith("NOT") ? ["Your plan ends at the end of the period you paid for. No more charges."] : []),
    ...(w.balance >= CENT ? [`Your unused wallet credit (${money(w.balance / MICROS)}) goes back to your card within a few days.`] : []),
    ...(adsLeft >= CENT ? [`What your ads didn't use (${money(adsLeft / MICROS)}) goes back to your card once they have closed.`] : []),
    "We keep invoices and payment records for 7 years, as Dutch tax law requires. Everything else is gone.",
    `Questions: ${SUPPORT}`
  ];
  await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `Your ${brand.name} account was deleted`, text: lines.join("\n\n"), brand, textIsData: true }, `account-deleted:${userId}`).catch(() => false);
  await db.batch([
    db.prepare(`DELETE FROM "session" WHERE "userId" = ?`).bind(userId),
    db.prepare(`DELETE FROM "account" WHERE "userId" = ?`).bind(userId),
    db.prepare(`DELETE FROM "user" WHERE id = ?`).bind(userId),
    db
      .prepare(`UPDATE account_deletion SET done_at = ?, companies = ?, teams = ?, last_error = NULL, wallet_refund_after = ? WHERE user_id = ?`)
      .bind(nowIso(now), companies, teamCount, refundAfter, userId)
  ]);
  // Their own Stripe account stays at Stripe, theirs (stripe-owner.ts); before migration 0115: none
  await db.prepare(`DELETE FROM stripe_owner_account WHERE user_id = ?`).bind(userId).run().catch(() => null);
  console.log(JSON.stringify({ account: "deleted", companies, teams: teamCount, walletRefund: w.balance / MICROS }));
  await alertOwner(
    env,
    `account_deleted:${userId}`,
    "An account was deleted",
    `<p>Account ${escapeHtml(userId)} deleted itself: ${companies} companies, ${teamCount} teams left, plan: ${escapeHtml(plan)}${w.balance >= CENT ? `, wallet refund ${escapeHtml(money(w.balance / MICROS))} due ${escapeHtml(refundAfter.slice(0, 16))}` : ""}.</p>`,
    60_000
  ).catch(() => false);
  return { ok: true, companies, teams: teamCount, plan, walletUsd: w.balance / MICROS };
}

// ---------- The wallet refund ----------

/**
 * What of the wallet's balance is unused bought credit, per payment
 * (credit-lots.ts): spending, expiry and open holds take the oldest credit
 * first; what is left of each paid lot (top-ups, recharges, monthly
 * top-ups, less what was refunded or disputed of them) and not expired is
 * refundable, newest payment first. Credit we gave (the card bonus, the
 * old subscribers' credit, adjustments) and the earned builder share are
 * never refunded to a card.
 */
export async function walletRefundPlan(
  db: D1Database,
  userId: string,
  env?: { PRICING_V3_BILLING_FROM?: string },
  now = Date.now()
): Promise<{ micros: number; payments: { stripe_id: string; credit: number; micros: number }[] }> {
  const payments = refundableOf(await lotsOf(db, userId, expiryRule(env, now)), now).filter((p) => p.micros >= CENT);
  return { micros: payments.reduce((a, p) => a + p.micros, 0), payments };
}

/** The unused bought credit of a deleted account back to its payments
 *  (walletRefundPlan). With VAT on top, its share of the payment. The
 *  ledger is debited by Stripe's charge.refunded (wallet-stripe.ts). Cents
 *  refunded. The key has what the payment refunded before: a second run
 *  (below) is another refund, the same try twice isn't. A refund Stripe has and the
 *  ledger doesn't (a late webhook) is booked first, as the webhook books it
 *  (the same ref, so once), or it would count as unused and go back twice. */
export async function refundWallet(env: Env, userId: string): Promise<number> {
  let total = 0;
  let plan = await walletRefundPlan(env.DB, userId, env);
  const pays = new Map<string, Awaited<ReturnType<typeof accountStripe.walletPayment>>>();
  for (const p of plan.payments) {
    const pay = await accountStripe.walletPayment(env, p.stripe_id);
    pays.set(p.stripe_id, pay);
    if (pay.charge && pay.refunded > 0) await debitRefund(env.DB, { paymentIntent: p.stripe_id, charge: pay.charge, refundedCents: pay.refunded, paidCents: pay.received });
  }
  // Read again, also when nothing was booked here: the webhook may have booked it meanwhile
  plan = await walletRefundPlan(env.DB, userId, env);
  for (const p of plan.payments) {
    const wantCents = Math.floor(p.micros / CENT);
    if (wantCents < 1) continue;
    const pay = pays.get(p.stripe_id) ?? (await accountStripe.walletPayment(env, p.stripe_id));
    const creditCents = Math.floor(p.credit / CENT);
    let cents = pay.received > creditCents && creditCents > 0 ? Math.floor((wantCents * pay.received) / creditCents) : wantCents;
    cents = Math.min(cents, pay.received - pay.refunded);
    if (cents < 1) continue;
    await accountStripe.refund(env, p.stripe_id, cents, `wallet-close:${userId}:${p.stripe_id}:${pay.refunded}`, userId);
    total += cents;
  }
  return total;
}

/** Deleted accounts whose wallet refund is due: one try each (claimed
 *  first, so two runs never refund twice); a failure alerts the owner. Due
 *  again when credit came back from ads after it (ads-balance.ts returnToWallet). */
export async function refundClosedWallets(env: Env, now = Date.now()): Promise<number> {
  const due = await rows<{ user_id: string }>(
    env.DB,
    `SELECT user_id FROM account_deletion WHERE done_at IS NOT NULL AND wallet_refund_after IS NOT NULL AND wallet_refund_after <= ? AND wallet_refund_at IS NULL LIMIT 20`,
    nowIso(now)
  );
  let n = 0;
  for (const { user_id } of due) {
    const claimed = await env.DB.prepare(`UPDATE account_deletion SET wallet_refund_at = ? WHERE user_id = ? AND wallet_refund_at IS NULL RETURNING user_id`).bind(nowIso(now), user_id).first();
    if (!claimed) continue;
    try {
      const cents = env.STRIPE_SECRET_KEY ? await refundWallet(env, user_id) : 0;
      await env.DB.prepare(`UPDATE account_deletion SET wallet_refund_cents = COALESCE(wallet_refund_cents, 0) + ?, wallet_refund_note = ? WHERE user_id = ?`).bind(cents, env.STRIPE_SECRET_KEY ? "refunded" : "no Stripe key", user_id).run();
      n++;
    } catch (e) {
      const msg = String((e as Error)?.message || e).slice(0, 300);
      await env.DB.prepare(`UPDATE account_deletion SET wallet_refund_note = ? WHERE user_id = ?`).bind(`failed: ${msg}`, user_id).run();
      await alertOwner(env, `account_wallet_refund:${user_id}`, "Deleted account: wallet refund failed", `<p>The wallet refund of deleted account ${escapeHtml(user_id)} failed: ${escapeHtml(msg)}. Part may have gone through: check its wallet_ledger and Stripe, then refund the rest by hand.</p>`, 86400_000).catch(() => false);
    }
  }
  return n;
}

/** Hourly: deletions cut off half-way are finished; wallet refunds that are due. */
export async function finishAccountDeletions(env: Env, waitUntil: (p: Promise<unknown>) => void, now = Date.now()): Promise<number> {
  const open = await rows<{ user_id: string; attempts: number }>(
    env.DB,
    `SELECT user_id, attempts FROM account_deletion WHERE done_at IS NULL AND started_at < ? ORDER BY started_at LIMIT 5`,
    nowIso(now - RESUME_AFTER_MS)
  );
  let n = 0;
  for (const r of open) {
    if (Number(r.attempts) >= RESUME_MAX) {
      await alertOwner(env, `account_stuck:${r.user_id}`, "Account deletion stuck", `<p>Deleting account ${escapeHtml(r.user_id)} failed ${r.attempts} times. See account_deletion.last_error and the logs.</p>`, 86400_000).catch(() => false);
      continue;
    }
    // (each run counts a try: deleteAccount's resume)
    const res = await deleteAccount(env, r.user_id, waitUntil, true, now).catch(async (e) => {
      const msg = String((e as Error)?.message || e).slice(0, 200);
      console.error("account deletion: resume failed", msg);
      await tryRun(env.DB, `UPDATE account_deletion SET last_error = ? WHERE user_id = ? AND done_at IS NULL`, msg, r.user_id);
      return { ok: false } as DeletionResult;
    });
    if (res.ok) n++;
  }
  await refundClosedWallets(env, now);
  return n;
}
