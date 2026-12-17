// The founder's own Stripe account, for all companies only they are in
// (research/stripe-once-per-founder.md; Jan, 11 and 17 Dec 2026). A new idea
// takes real money with no Stripe form. Behind the SHARED_STRIPE var
// (sharedOn).
//
// The account belongs to the founder, to no company (stripe_owner_account).
// A company that qualifies uses it in live mode as if it were its own
// connected account: the whole proxy (stripe-proxy.ts, the same allowlist,
// approvals, refund caps, limits and log), for the AI's keys and its apps'
// (sharedRoute). Test mode stays the company's own test account. A company
// qualifies while sharing is on for it, its owner has such an account,
// nobody but its owner is or was in it (the rule of account secrets,
// secrets.ts, without its override), nobody is invited or handed it, it
// isn't set up for a client, it has no rate of its own, and it has no live
// account of its own in use (ownWay). The founder's solo companies can see
// each other's data there: it is all theirs (Jan, 17 Dec 2026). The launch
// skill asks each company's AI to keep to its own.
//
// Every create through it carries metadata[openpolsia_company], set here
// (tagCreate), and where Stripe passes metadata on (a checkout's payment or
// subscription, a payment link's), there too; a caller can't set, change or
// remove it (protectTag). An event of the account is a company's only by
// that tag, on the object or its parent (sharedEventCompany); untagged, it
// is nobody's and the founder hears about money.
//
// A company shares (stripe_shared_company) from its first live write there
// (beginSharing), not before: until then it can get members or change hands
// freely. While it shares nobody can join and it can't change hands
// (migration 0115's triggers); an invite waits (mcp-members.ts
// sendHeldInvites). The way out: its own account (setupPayments with own).
// Once Stripe verified it, its keys reach that one (sharedRoute), the
// payment links made the old way (before 17 Dec: one-time, in euros, by
// confirm page) are made again there and the old ones stop, sharing ends and
// the invite goes out (giveOwnAccounts, the 15-minute cron). What was sold
// before stays on the founder's account (customers, subscriptions, coupons:
// Stripe doesn't move them), with its refunds and disputes, also after a
// handover; its events never reach anyone who joined since. While it is still
// only its founder's, a request for one of those objects by id still goes
// there (oldObjectRoute); after someone joined, the founder manages them in
// Stripe.
import { reserveDailyCap } from "../../platform/caps";
import { accountSecretsFor } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { sendPlatformEmail } from "../email/mail";
import { moneyText } from "./money";
import { accountStatus, getAccount, platformCall, StripeApiError, type StripeAccountRow } from "./stripe-connect";
import { isSharing, sharedRead } from "./stripe-sharing";
export { sharedRead };

/** Sharing for this company: SHARED_STRIPE is "on" (every company) or a
 *  list of company ids (only those: a test). Off: a company that shares
 *  already goes on. */
export function sharedOn(env: Pick<Env, "SHARED_STRIPE"> | undefined, companyId: string): boolean {
  const v = String(env?.SHARED_STRIPE || "").trim();
  return v === "on" || (!!companyId && v.split(",").some((id) => id.trim() === companyId));
}

export interface OwnerAccountRow {
  account_id: string;
  user_id: string;
  seller: string;
  first_company_id: string;
  charges_enabled: number;
  payouts_enabled: number;
  details_submitted: number;
  requirements_due: string | null;
  disabled_reason: string | null;
}
/** A payment link made the old way (before 17 Dec 2026) */
export interface SharedLinkRow {
  ref: string;
  company_id: string;
  account_id: string;
  link_id: string | null;
  url: string | null;
  name: string;
  amount: number;
  max_sales: number;
  params: string;
  state: "making" | "on" | "closing" | "off";
  moved_to?: string | null;
  moved_url?: string | null;
  move_error?: string | null;
  sold: number;
}

export const ownerAccountOf = (db: D1Database, userId: string) =>
  sharedRead(() => db.prepare(`SELECT * FROM stripe_owner_account WHERE user_id = ?`).bind(userId).first<OwnerAccountRow>(), null);
export const ownerAccountById = (db: D1Database, accountId: string) =>
  sharedRead(() => db.prepare(`SELECT * FROM stripe_owner_account WHERE account_id = ?`).bind(accountId).first<OwnerAccountRow>(), null);
/** The owner's account, for one of their companies. */
export const ownerAccountFor = (db: D1Database, companyId: string) =>
  sharedRead(() => db.prepare(`SELECT a.* FROM stripe_owner_account a JOIN "company" c ON c.user_id = a.user_id WHERE c.id = ?`).bind(companyId).first<OwnerAccountRow>(), null);

/** SQL: what link l sold (refunded sales count: they were sales) */
const SOLD = `(SELECT COALESCE(SUM(s.captured), 0) FROM stripe_shared_charge h JOIN stripe_charge s ON s.charge_id = h.charge_id WHERE h.ref = l.ref)`;

export const sharedLinks = (db: D1Database, companyId: string) =>
  sharedRead(
    async () => (await db.prepare(`SELECT l.*, ${SOLD} AS sold FROM stripe_shared_link l WHERE l.company_id = ? ORDER BY l.created_at`).bind(companyId).all<SharedLinkRow>()).results || [],
    [] as SharedLinkRow[]
  );
const euros = (cents: number) => moneyText(cents, "eur");

// ---------- Who uses it ----------

/** Only its owner is and ever was in the company: the rule of account
 *  secrets, never its "turn it on anyway". A failed read: no. */
export async function onlyItsOwner(db: D1Database, sql: any, companyId: string): Promise<boolean> {
  const s = await accountSecretsFor(db, sql, companyId);
  return !!s.ownerId && !s.failed && !s.shared;
}

/** Its own live account is the company's way to get paid, also while Stripe
 *  paused it (its payments and refunds are there). One still being verified
 *  isn't yet for a company that shares. */
const ownWay = (own: StripeAccountRow | null, sharing: boolean): boolean =>
  !!own &&
  !!(own.charges_enabled || own.created_for_email || own.onboarding_for_email || own.onboarded_by_email || (own.details_submitted && !sharing) || own.disabled_reason?.startsWith("rejected"));

/** SQL (?1 the company as c, ?2 now in ms): as far as the database knows,
 *  nobody but its owner is or was in it (a member, an accepted invite, an
 *  agent's trial, someone who left a Claude team: team_block), nobody is
 *  invited or handed it, it
 *  isn't set up for a client, it has no rate of its own (Stripe takes the
 *  fee per account), and no live account of its own is in use. */
const MAY_SHARE = `c.fee_bps IS NULL
  AND NOT EXISTS (SELECT 1 FROM company_member WHERE company_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?1 AND (accepted_at IS NOT NULL OR (revoked_at IS NULL AND expires_at > ?2)))
  AND NOT EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?1 AND expires_at > ?2)
  AND NOT EXISTS (SELECT 1 FROM agent_trial WHERE company_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM team_block WHERE company_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM stripe_setup_link WHERE company_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?1 AND mode = 'live'
    AND (charges_enabled = 1 OR details_submitted = 1 OR created_for_email IS NOT NULL OR onboarding_for_email IS NOT NULL OR onboarded_by_email IS NOT NULL OR disabled_reason LIKE 'rejected%'))`;

export interface SharedRoute {
  account: OwnerAccountRow;
  /** It shares already (its first live write is behind it) */
  sharing: boolean;
  /** It shares but may send nothing new there: why, in words */
  refused?: string;
}

/** A company that shares and got a rate of its own since: Stripe takes our
 *  fee per account, so new requests wait for its own account. */
const OWN_RATE = "This company has a fee of its own now, which needs its own Stripe account: setupPayments with own. Until Stripe verified it, live requests are refused.";

/** Where a company's live mode goes when that is the founder's own account:
 *  null when it is its own (or none). `alone`: the company's own record of
 *  who was ever in it (onlyItsOwner, in the company's object), asked only
 *  when it doesn't share yet: while it shares nobody can get in. */
export async function sharedRoute(env: Pick<Env, "DB" | "SHARED_STRIPE">, companyId: string, alone: () => Promise<boolean>, now = Date.now()): Promise<SharedRoute | null> {
  const db = env.DB;
  const [own, on] = await Promise.all([
    getAccount(db, companyId, "live"),
    sharedRead(() => db.prepare(`SELECT account_id FROM stripe_shared_company WHERE company_id = ? AND ended_at IS NULL`).bind(companyId).first<{ account_id: string }>(), null)
  ]);
  if (ownWay(own, !!on)) return null;
  if (on) {
    const account = await ownerAccountById(db, on.account_id);
    if (!account) return null;
    const rate = await db.prepare(`SELECT fee_bps FROM "company" WHERE id = ?`).bind(companyId).first<{ fee_bps: number | null }>();
    return rate?.fee_bps != null ? { account, sharing: true, refused: OWN_RATE } : { account, sharing: true };
  }
  if (!sharedOn(env, companyId)) return null;
  const account = await sharedRead(
    () => db.prepare(`SELECT a.* FROM stripe_owner_account a JOIN "company" c ON c.user_id = a.user_id WHERE c.id = ?1 AND ${MAY_SHARE}`).bind(companyId, now).first<OwnerAccountRow>(),
    null
  );
  if (!account || !(await alone().catch(() => false))) return null;
  return { account, sharing: false };
}

/** onlyItsOwner from the company's own object, for a caller outside it (an
 *  app's request, AppGateway) */
export const aloneInObject = (env: Pick<Env, "COMPANY_DO">, companyId: string) => () =>
  (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { onlyItsOwner(): Promise<boolean> }).onlyItsOwner();

/** The live account a company's requests reach (its own, or the founder's
 *  through sharedRoute), for reading what a held request names. */
export async function liveAccountIdOf(env: Pick<Env, "DB" | "SHARED_STRIPE">, companyId: string, alone: () => Promise<boolean>): Promise<string | null> {
  const r = await sharedRoute(env, companyId, alone);
  return r ? r.account.account_id : ((await getAccount(env.DB, companyId, "live"))?.account_id ?? null);
}

/** The company shares from now on: one statement with every condition, so
 *  an invite accepted at the same moment can't slip by (and the triggers
 *  stop one after it). false: something doesn't hold. */
export async function startSharing(db: D1Database, o: { companyId: string; userId: string; accountId: string; text?: string }, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, confirmed_text)
       SELECT c.id, a.account_id, c.user_id, ?5, ?6 FROM "company" c JOIN stripe_owner_account a ON a.user_id = c.user_id
       WHERE c.id = ?1 AND c.user_id = ?3 AND a.account_id = ?4 AND a.charges_enabled = 1 AND ${MAY_SHARE}
       ON CONFLICT(company_id) DO UPDATE SET account_id = excluded.account_id, user_id = excluded.user_id, ended_at = NULL
         WHERE stripe_shared_company.ended_at IS NOT NULL`
    )
    .bind(o.companyId, now, o.userId, o.accountId, new Date(now).toISOString(), o.text ?? "first live write")
    .run();
  return Number(r.meta?.changes) > 0;
}

/** Before a live write reaches the founder's account: the company shares
 *  from then on. The error, in words, when it can't any more. */
export async function beginSharing(db: D1Database, companyId: string, r: SharedRoute, now = Date.now()): Promise<string | null> {
  if (r.sharing) return null;
  if (await startSharing(db, { companyId, userId: r.account.user_id, accountId: r.account.account_id }, now)) return null;
  if (await isSharing(db, companyId)) return null;
  return r.account.charges_enabled
    ? "Somebody is invited to this company or was in it, so its live payments need its own Stripe account: setupPayments with own."
    : `Stripe paused payments on the founder's own Stripe account: it may need details. They sign in at ${EXPRESS_LOGIN}.`;
}

/** Sharing ends once no old payment link can sell any more. true: it
 *  doesn't share now. */
export async function endIdleSharing(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  await db
    .prepare(
      `UPDATE stripe_shared_company SET ended_at = ?2 WHERE company_id = ?1 AND ended_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM stripe_shared_link WHERE company_id = ?1 AND state != 'off')`
    )
    .bind(companyId, new Date(now).toISOString())
    .run();
  return !(await isSharing(db, companyId));
}

// ---------- The founder's account ----------

/** Who sells, for the account and the confirm pages: one line of text. */
export function sellerError(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (s.length < 2 || s.length > 80 || /[\u0000-\u001f<>]/.test(s) || !/\p{L}/u.test(s)) return 'seller: your own full name or your company\'s registered name, like "Wilmake B.V.".';
  return null;
}
/** The support phone customers see, as Stripe takes it; "" when it isn't one. */
export function supportPhoneOf(v: unknown): string {
  const s = String(v ?? "").replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : "";
}
/** What a bank statement takes of a name. */
const statementText = (s: string, max: number) =>
  s
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9 .&-]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, max)
    .trim();
/** The owner's short name on card statements (the idea's follows it) */
const PREFIX = 10;

/** Why this company's account can't become the founder's, or null with the
 *  account: verified in the founder's name, and never used. Our own records
 *  first, then read fresh at Stripe. */
export async function ownerAccountCandidate(env: Env, companyId: string, opts: { fresh: boolean }): Promise<{ accountId: string; userId: string } | { error: string }> {
  const c = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (!c) return { error: "This company isn't known here." };
  const have = await ownerAccountOf(env.DB, c.user_id);
  if (have) return { error: `You have an account for all your companies already (sold by ${have.seller}).` };
  const row = await getAccount(env.DB, companyId, "live");
  if (!row?.charges_enabled || !row.details_submitted) return { error: "This company has no Stripe account that takes real payments yet: setupPayments first (a few minutes), then this." };
  if (row.created_for_email || row.onboarding_for_email || row.onboarded_by_email) return { error: "This company's Stripe account is in a client's name." };
  const other = "Use a new company's account instead: setupPayments there (Stripe offers your earlier details, a few minutes), then this.";
  const sales = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM stripe_charge WHERE company_id = ? AND mode = 'live'`).bind(companyId).first<{ n: number }>())?.n) || 0;
  if (sales) return { error: `This company's Stripe account has ${sales} live payment${sales === 1 ? "" : "s"}, so it stays this company's own. ${other}` };
  const { results: keys } = await env.DB.prepare(`SELECT DISTINCT holder FROM stripe_key WHERE company_id = ? AND mode = 'live' AND revoked_at IS NULL AND holder LIKE 'app:%'`).bind(companyId).all<{ holder: string }>();
  if (keys?.length) return { error: `${keys.map((k) => k.holder.split(":")[1]).join(", ")} can take live payments with this company's Stripe account, so it stays this company's own. ${other}` };
  if (opts.fresh) {
    const account = row.account_id;
    try {
      const a = await platformCall(env, "live", "GET", `/v1/accounts/${account}`);
      if (!a?.charges_enabled) return { error: "Stripe doesn't let this account take payments now (stripeStatus says what it needs)." };
      for (const [path, what] of [
        ["charges", "payments"],
        ["customers", "customers"],
        ["subscriptions", "subscriptions"],
        ["payment_links", "payment links"],
        ["products", "products"],
        ["checkout/sessions", "open checkouts"]
      ]) {
        const only = path === "payment_links" || path === "products" ? { active: true } : path === "checkout/sessions" ? { status: "open" } : path === "subscriptions" ? { status: "all" } : {};
        const list = await platformCall(env, "live", "GET", `/v1/${path}`, { limit: 1, ...only }, { account });
        if (!Array.isArray(list?.data)) return { error: "Stripe didn't answer as expected. Try again in a minute." };
        if (list.data.length) return { error: `This company's Stripe account has ${what} already, so it stays this company's own. ${other}` };
      }
    } catch (e) {
      console.error("stripe owner account: not checked", String((e as Error)?.message || e).slice(0, 200));
      return { error: "Stripe couldn't be asked just now. Try again in a minute." };
    }
  }
  return { accountId: row.account_id, userId: c.user_id };
}

/** The founder confirmed: this company's unused account becomes theirs, for
 *  all companies only they are in. First its public details at Stripe (the
 *  founder's name, no company's help page or look; the phone stays unless
 *  another is given: Stripe asks for one), then our rows, in one
 *  transaction. The company itself has no account of its own afterwards. */
export async function makeOwnerAccount(env: Env, o: { companyId: string; userId: string; seller: string; supportEmail: string; supportPhone?: string | null }, now = Date.now()): Promise<{ ok: true; phone: string | null } | { error: string }> {
  if (!sharedOn(env, o.companyId)) return { error: "This isn't available yet." };
  const bad = sellerError(o.seller);
  if (bad) return { error: bad };
  const seller = o.seller.trim();
  let phone: string | null = null;
  const c = await ownerAccountCandidate(env, o.companyId, { fresh: true });
  if ("error" in c) return c;
  if (c.userId !== o.userId) return { error: "This company isn't yours any more." };
  const full = statementText(seller, 22);
  const prefix = statementText(seller, PREFIX);
  const letters = (s: string) => /[A-Za-z]/.test(s);
  try {
    const a = await platformCall(env, "live", "POST", `/v1/accounts/${c.accountId}`, {
      business_profile: { name: seller, support_email: o.supportEmail, support_url: "", ...(o.supportPhone ? { support_phone: o.supportPhone } : {}) },
      ...(full.length >= 5 && letters(full) ? { settings: { payments: { statement_descriptor: full }, ...(prefix.length >= 2 && letters(prefix) ? { card_payments: { statement_descriptor_prefix: prefix } } : {}) } } : {}),
      // Never found again as this company's account (findAccountAtStripe)
      metadata: { openpolsia_company: "", openpolsia_owner: o.userId }
    });
    phone = a?.business_profile?.support_phone || null;
    if (a?.business_profile?.name !== seller) return { error: "Stripe didn't take the seller's name. Nothing changed for your companies; try again in a minute." };
  } catch (e) {
    return { error: `Stripe refused it: ${String((e as Error)?.message || e).slice(0, 200)}` };
  }
  // Another company's logo and colours: not on every company's checkout (best effort)
  await platformCall(env, "live", "POST", `/v1/accounts/${c.accountId}`, { settings: { branding: { icon: "", logo: "" } } }).catch((e) => console.log("stripe owner account: look not cleared", String((e as Error)?.message || e).slice(0, 160)));
  const at = new Date(now).toISOString();
  const [made] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, payouts_enabled, details_submitted, requirements_due, disabled_reason, created_at, updated_at)
       SELECT a.account_id, c.user_id, ?4, a.company_id, a.charges_enabled, a.payouts_enabled, a.details_submitted, a.requirements_due, a.disabled_reason, ?5, ?5
       FROM stripe_account a JOIN "company" c ON c.id = a.company_id
       WHERE a.company_id = ?1 AND a.mode = 'live' AND a.account_id = ?2 AND c.user_id = ?3 AND a.charges_enabled = 1
         AND a.created_for_email IS NULL AND a.onboarding_for_email IS NULL AND a.onboarded_by_email IS NULL
         AND NOT EXISTS (SELECT 1 FROM stripe_charge WHERE company_id = ?1 AND mode = 'live')
       ON CONFLICT DO NOTHING`
    ).bind(o.companyId, c.accountId, o.userId, seller, at),
    env.DB.prepare(`DELETE FROM stripe_account WHERE company_id = ?1 AND mode = 'live' AND account_id = ?2 AND EXISTS (SELECT 1 FROM stripe_owner_account WHERE account_id = ?2)`).bind(o.companyId, c.accountId)
  ]);
  if (!made?.meta?.changes) {
    // Still this company's: findable as its account again
    await platformCall(env, "live", "POST", `/v1/accounts/${c.accountId}`, { metadata: { openpolsia_company: o.companyId, openpolsia_owner: "" } }).catch(() => null);
    return { error: "Something changed in the meantime: try again." };
  }
  return { ok: true, phone };
}

/** Status columns from a Stripe Account object (account.updated). */
export async function saveOwnerAccountStatus(db: D1Database, accountId: string, account: any): Promise<void> {
  const s = accountStatus(account);
  await db
    .prepare(`UPDATE stripe_owner_account SET charges_enabled = ?, payouts_enabled = ?, details_submitted = ?, requirements_due = ?, disabled_reason = ?, updated_at = ? WHERE account_id = ?`)
    .bind(s.charges_enabled, s.payouts_enabled, s.details_submitted, s.requirements_due, s.disabled_reason, new Date().toISOString(), accountId)
    .run();
}

// ---------- The company's tag ----------

/** Whose an object on a founder's account is: set by us on every create,
 *  never by a caller. */
export const TAG = "openpolsia_company";
/** The old links' own reference, as protected as the tag */
const REF = "openpolsia_ref";

const nameParts = (name: string) =>
  name
    .split(/[[\]]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

/** The tag taken out of what a caller sends through a founder's account: set
 *  or unset at any depth (metadata[openpolsia_company],
 *  payment_intent_data[metadata][openpolsia_company], ...), and every
 *  "unset all metadata" (metadata=), which would drop it. The names taken
 *  out. */
export function protectTag(list: URLSearchParams): string[] {
  const out: string[] = [];
  for (const name of [...list.keys()]) {
    const p = nameParts(name);
    const m = p.indexOf("metadata");
    if (m < 0 || (m < p.length - 1 && p[m + 1] !== TAG && p[m + 1] !== REF)) continue;
    list.delete(name);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Stripe's creates that take metadata, and so the tag. */
const TAGGED =
  /^\/v1\/(products|prices|customers|checkout\/sessions|payment_links|payment_intents|setup_intents|payment_methods|subscriptions|subscription_items|subscription_schedules|invoices|invoiceitems|coupons|promotion_codes|refunds|tax_rates|billing_portal\/configurations|customers\/[^/]+\/(balance_transactions|sources))$/;

/** A payment link sells a subscription (a recurring price in it): true or
 *  false, null when a price couldn't be read. */
async function linkRecurring(env: Env, accountId: string, form: URLSearchParams): Promise<boolean | null> {
  const items = new Map<string, { price?: string; recurring?: boolean }>();
  for (const [k, v] of form) {
    const p = nameParts(k);
    if (p[0] !== "line_items" || p.length < 3) continue;
    const it = items.get(p[1]) || {};
    if (p[2] === "price" && p.length === 3) it.price = v;
    if (p[2] === "price_data" && p[3] === "recurring") it.recurring = true;
    items.set(p[1], it);
  }
  let any = false;
  if (items.size > 20) return null;
  for (const it of items.values()) {
    if (it.recurring) any = true;
    else if (it.price !== undefined) {
      if (!/^[A-Za-z0-9_]{3,100}$/.test(it.price)) return null;
      const price = await platformCall(env, "live", "GET", `/v1/prices/${it.price}`, undefined, { account: accountId }).catch(() => null);
      if (!price) return null;
      if (price.recurring) any = true;
    }
  }
  return any;
}

/** The tag on a create through a founder's account, also where Stripe passes
 *  metadata on: a checkout's payment, subscription or setup, a payment
 *  link's, a price's new product, a schedule's phases (its subscription).
 *  And the company's name after the founder's on card statements, unless
 *  the caller gave a statement text. */
export async function tagCreate(env: Env, path: string, body: URLSearchParams, o: { companyId: string; accountId: string }): Promise<void> {
  if (!TAGGED.test(path)) return;
  const set = (at: string) => body.set(`${at}[${TAG}]`, o.companyId);
  // A product made inline (line_items[0][price_data][product_data]): its own
  for (const k of [...body.keys()]) {
    const parts = k.split(/[[\]]+/).map((t) => t.trim()).filter(Boolean);
    const at = parts.findIndex((t) => t.toLowerCase() === "product_data");
    if (at > 0 && !parts.slice(0, at).some((t) => t.toLowerCase() === "metadata")) set(parts[0] + parts.slice(1, at + 1).map((t) => `[${t}]`).join("") + "[metadata]");
  }
  const has = (test: (p: string[]) => boolean) => [...body.keys()].some((k) => test(nameParts(k)));
  const suffix = async (at: string | null) => {
    const own = (p: string[]) => (at ? p[0] === at && p.length === 2 : p.length === 1) && /^statement_descriptor(_suffix)?$/.test(p[p.length - 1]);
    if (has(own)) return;
    const co = await env.DB.prepare(`SELECT name, slug FROM "company" WHERE id = ?`).bind(o.companyId).first<{ name: string | null; slug: string }>();
    const text = statementText(co?.name || co?.slug || "", 22 - 2 - PREFIX);
    if (/[A-Za-z]/.test(text)) body.set(at ? `${at}[statement_descriptor_suffix]` : "statement_descriptor_suffix", text);
  };
  set("metadata");
  if (path === "/v1/checkout/sessions") {
    const mode = body.get("mode");
    if (mode === "payment") {
      set("payment_intent_data[metadata]");
      await suffix("payment_intent_data");
    } else if (mode === "subscription") set("subscription_data[metadata]");
    else if (mode === "setup") set("setup_intent_data[metadata]");
  } else if (path === "/v1/payment_links") {
    const recurring = await linkRecurring(env, o.accountId, body);
    // Not knowing whether it sells a subscription: no link without its tag
    if (recurring === null) throw new Error("a payment link's price couldn't be read");
    if (recurring === false) {
      set("payment_intent_data[metadata]");
      await suffix("payment_intent_data");
    } else if (recurring) set("subscription_data[metadata]");
  } else if (path === "/v1/payment_intents") await suffix(null);
  else if (path === "/v1/prices" && has((p) => p[0] === "product_data")) set("product_data[metadata]");
  else if (path === "/v1/subscription_schedules") {
    const phases = new Set<string>();
    for (const k of body.keys()) {
      const p = nameParts(k);
      if (p[0] === "phases" && /^\d{1,3}$/.test(p[1] || "")) phases.add(p[1]);
    }
    for (const i of phases) set(`phases[${i}][metadata]`);
  }
}

// ---------- Payment links made the old way ----------

const formOf = (s: string): Record<string, string> => Object.fromEntries(new URLSearchParams(s));

/** Find the link made for a ref whose answer was lost (a few pages). */
async function findLink(env: Env, l: SharedLinkRow): Promise<string | null> {
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const list = await platformCall(env, "live", "GET", "/v1/payment_links", { limit: 100, ...(after ? { starting_after: after } : {}) }, { account: l.account_id });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    const hit = data.find((x) => x?.metadata?.openpolsia_ref === l.ref);
    if (hit) return String(hit.id);
    if (!list?.has_more || !data.length) return null;
    after = data[data.length - 1].id;
  }
  throw new Error("too many payment links to look through");
}

/** How many checkouts of a link were paid, as Stripe counts them: also one
 *  still clearing (SEPA), or whose event never came. */
async function salesAtStripe(env: Env, account: string, linkId: string): Promise<number> {
  let n = 0;
  let after: string | undefined;
  for (let i = 0; i < 25; i++) {
    const list = await platformCall(env, "live", "GET", "/v1/checkout/sessions", { payment_link: linkId, status: "complete", limit: 100, ...(after ? { starting_after: after } : {}) }, { account });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    n += data.length;
    if (!list?.has_more || !data.length) return n;
    after = data[data.length - 1].id;
  }
  throw new Error("too many checkouts to count");
}

/** Switch one old link off at Stripe, with the checkouts still open on it.
 *  A failure leaves it "closing" for the cron. true: it is off. */
export async function switchOff(env: Env, l: SharedLinkRow, now = Date.now()): Promise<boolean> {
  const message = l.moved_url ? { inactive_message: `You can pay here now: ${l.moved_url}` } : {};
  const db = env.DB;
  await db.prepare(`UPDATE stripe_shared_link SET state = 'closing' WHERE ref = ? AND state != 'off'`).bind(l.ref).run();
  let sales = 0;
  try {
    const id = l.link_id || (await findLink(env, l));
    if (id) {
      await platformCall(env, "live", "POST", `/v1/payment_links/${id}`, { active: false, ...message }, { account: l.account_id });
      const open = await platformCall(env, "live", "GET", "/v1/checkout/sessions", { payment_link: id, status: "open", limit: 100 }, { account: l.account_id });
      // One paid or expired in the meantime is refused: fine
      for (const s of Array.isArray(open?.data) ? open.data : []) await platformCall(env, "live", "POST", `/v1/checkout/sessions/${s.id}/expire`, {}, { account: l.account_id }).catch((e) => { if (!(e instanceof StripeApiError) || e.status >= 500 || e.status === 429) throw e; });
      if (open?.has_more) throw new Error("more open checkouts");
      sales = await salesAtStripe(env, l.account_id, id);
    }
    await db.prepare(`UPDATE stripe_shared_link SET state = 'off', off_at = ?, link_id = COALESCE(link_id, ?), max_sales = ? WHERE ref = ?`).bind(new Date(now).toISOString(), id, sales, l.ref).run();
    return true;
  } catch (e) {
    console.error("stripe shared link not off yet", l.ref, String((e as Error)?.message || e).slice(0, 160));
    return false;
  }
}

/** After a payment: an old link that sold its last one goes off, with the
 *  checkouts other customers still have open on it. */
export async function closeSoldOut(env: Env, companyId: string, ref: string): Promise<void> {
  const l = (await sharedLinks(env.DB, companyId)).find((x) => x.ref === ref);
  if (l?.state === "on" && l.sold >= l.amount * l.max_sales) await switchOff(env, l);
}

/** The 15-minute cron: old links that should be off and aren't (Stripe
 *  didn't answer; one whose making was cut off; a deleted company's). */
export async function settleSharedLinks(env: Env, now = Date.now()): Promise<void> {
  const rows = await sharedRead(
    async () =>
      (
        await env.DB.prepare(
          `SELECT l.*, 0 AS sold FROM stripe_shared_link l
           WHERE (l.state = 'closing' AND l.link_id IS NOT NULL) OR (l.state IN ('making', 'closing') AND l.created_at < ?) OR (l.state != 'off' AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = l.company_id)) LIMIT 25`
        )
          .bind(new Date(now - 10 * 60_000).toISOString())
          .all<SharedLinkRow>()
      ).results || [],
    [] as SharedLinkRow[]
  );
  for (const l of rows) await switchOff(env, l, now);
}

/** The company's own account is verified: its keys reach it already
 *  (sharedRoute). Its old links are made again there and the old ones off,
 *  sharing ends, and the founder hears what stays on their account. What
 *  Stripe doesn't answer is tried again; what it refuses stays on as it
 *  was, and the founder hears once. */
async function giveOwnAccount(env: Env, companyId: string, now: number): Promise<void> {
  const db = env.DB;
  const own = await getAccount(db, companyId, "live");
  if (!own?.charges_enabled || own.created_for_email || own.onboarding_for_email || own.onboarded_by_email) return;
  for (const l of await sharedLinks(db, companyId)) {
    if (l.state !== "on") continue;
    if (!l.moved_to) {
      // Switched off at Stripe since (by the company's own key): not made again
      const at = l.link_id ? await platformCall(env, "live", "GET", `/v1/payment_links/${l.link_id}`, undefined, { account: l.account_id }) : null;
      // Counted at Stripe too: an event may be missing, a SEPA payment still clearing
      const left = at && at.active === false ? 0 : l.max_sales - Math.max(Math.ceil(l.sold / l.amount), l.link_id ? await salesAtStripe(env, l.account_id, l.link_id) : 0);
      if (left > 0) try {
        const made = await platformCall(env, "live", "POST", "/v1/payment_links", { ...formOf(l.params), "restrictions[completed_sessions][limit]": String(left) }, { account: own.account_id, idempotencyKey: `openpolsia-move-${l.ref}-${own.account_id}-${left}` });
        l.moved_to = String(made.id);
        l.moved_url = String(made.url);
        await db.prepare(`UPDATE stripe_shared_link SET moved_to = ?, moved_url = ?, move_error = NULL WHERE ref = ?`).bind(l.moved_to, l.moved_url, l.ref).run();
      } catch (e) {
        if (!(e instanceof StripeApiError) || e.status >= 500 || e.status === 409 || e.status === 429) throw e;
        if (l.move_error) continue;
        const why = String(e.message).slice(0, 200);
        await db.prepare(`UPDATE stripe_shared_link SET move_error = ? WHERE ref = ?`).bind(why, l.ref).run();
        await tellAboutMove(env, companyId, `stripe-not-moved-${l.ref}`, "a payment link couldn't move", [`The payment link for ${l.name} couldn't be made on the company's own Stripe account: ${why}`, "", `It still works on your own account, so nobody can join yet. Ask your agent to switch it off (stripeWrite live: POST /v1/payment_links/${l.link_id} with active false), and to make it again if you need it.`]);
        continue;
      }
    }
    await switchOff(env, l, now);
  }
  // The payment links it made there: made again on its own account, the old
  // ones off. One Stripe won't make again keeps sharing (nobody joins) until
  // it is off
  const founders = (await sharedRead(() => db.prepare(`SELECT account_id FROM stripe_shared_company WHERE company_id = ?`).bind(companyId).first<{ account_id: string }>(), null))?.account_id;
  const links = founders ? await moveTaggedLinks(env, companyId, founders, own.account_id) : { moved: [], stuck: 0 };
  if (links.stuck || !(await endIdleSharing(db, companyId, now))) return;
  const moved = [
    ...(await sharedLinks(db, companyId)).filter((l) => l.moved_url).map((l) => ({ name: `${l.name} (${euros(l.amount)})`, old: l.url, now: l.moved_url })),
    ...links.moved
  ];
  const running = founders ? await stillRunning(env, companyId, founders) : { subscriptions: 0, invoices: 0 };
  await tellAboutMove(env, companyId, `stripe-own-${companyId}-${own.account_id}`, "it has its own Stripe account now", [
    "Everything its agent and apps make from now on (payments, products, prices, links, subscriptions) goes to its own account.",
    ...(moved.length ? ["", "Its payment links are made again there, at the same prices, and the old ones are off (they show where to pay now). Ask your agent to put the new ones where the old ones were:"] : []),
    ...moved.flatMap((l) => ["", l.name, `old: ${l.old}`, `new: ${l.now}`]),
    "",
    "What was sold before stays on your own Stripe account, with its refunds and disputes, and so do its customers and coupons: Stripe doesn't move them between accounts.",
    ...(running.subscriptions || running.invoices
      ? [
          "",
          `Still running on your own account: ${[running.subscriptions ? `${running.subscriptions} subscription${running.subscriptions === 1 ? " that keeps" : "s that keep"} charging there` : "", running.invoices ? `${running.invoices} open invoice${running.invoices === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")}. Their events still reach the company's apps. To move one, ask your agent to sell it again on the company's own account (a new checkout or invoice for that customer) and cancel the old one.`
        ]
      : []),
    "",
    MANAGE_OLD
  ]);
}

/** How what stays on the founder's account is changed: their Stripe
 *  dashboard (Express) only shows it */
const MANAGE_OLD =
  "The company's agent reaches what stays on your account by its id (cancel a subscription, refund a payment) while nobody else is in the company. After that, ask the agent of any of your companies that still uses your own Stripe account (stripeWrite live), or Stripe support: your Stripe dashboard shows them but can't change them.";

/** The company's objects on the founder's account (by its tag, or for an
 *  invoice its subscription's), all pages */
async function taggedOn(env: Env, account: string, companyId: string, path: string, params: Record<string, unknown> = {}): Promise<any[]> {
  const out: any[] = [];
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const list = await platformCall(env, "live", "GET", path, { limit: 100, ...params, ...(after ? { starting_after: after } : {}) }, { account });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    out.push(...data.filter((x) => (tagIn(x?.metadata) ?? tagIn((x?.parent?.subscription_details ?? x?.subscription_details)?.metadata)) === companyId));
    if (!list?.has_more || !data.length) return out;
    after = data[data.length - 1].id;
  }
  throw new Error("too many to look through");
}

/** What keeps running there after the move */
async function stillRunning(env: Env, companyId: string, account: string): Promise<{ subscriptions: number; invoices: number }> {
  const subs = await taggedOn(env, account, companyId, "/v1/subscriptions", { status: "all" });
  return {
    subscriptions: subs.filter((x) => ["active", "trialing", "past_due", "unpaid"].includes(x.status)).length,
    invoices: (await taggedOn(env, account, companyId, "/v1/invoices", { status: "open" })).length
  };
}

const LINK_SETTINGS = ["allow_promotion_codes", "billing_address_collection", "customer_creation", "submit_type"];

/** The company's active payment links on the founder's account, made again
 *  on its own account (prices and products too: they don't move) and the old
 *  ones switched off, pointing to the new one. Each step is idempotent, so
 *  the cron can go on where it stopped. One Stripe refuses (or a price it
 *  can't copy): the founder hears once, and it counts as stuck. */
async function moveTaggedLinks(env: Env, companyId: string, from: string, to: string): Promise<{ moved: { name: string; old: string; now: string }[]; stuck: number }> {
  // (the ones of before 17 Dec 2026 carry a ref: stripe_shared_link moves them)
  const all = (await taggedOn(env, from, companyId, "/v1/payment_links")).filter((l) => !l.metadata?.[REF]);
  const moved = all.filter((l) => !l.active && typeof l.metadata?.openpolsia_moved_to === "string").map((l) => ({ name: String(l.metadata?.openpolsia_name || l.id), old: String(l.url), now: String(l.metadata.openpolsia_moved_to) }));
  let stuck = 0;
  for (const l of all.filter((x) => x.active)) {
    const key = (what: string) => ({ account: to, idempotencyKey: `openpolsia-move-${what}-${l.id}-${to}` });
    try {
      const done = l.restrictions?.completed_sessions;
      const left = done ? Number(done.limit) - Number(done.count) : null;
      let url = "";
      let name = "";
      if (left === null || left > 0) {
        const items = await platformCall(env, "live", "GET", `/v1/payment_links/${l.id}/line_items`, { limit: 20, expand: ["data.price.product"] }, { account: from });
        const params: Record<string, any> = { line_items: [] };
        for (const [i, it] of (Array.isArray(items?.data) ? items.data : []).entries()) {
          const p = it.price;
          if (!p || typeof p.unit_amount !== "number" || p.billing_scheme === "tiered" || p.custom_unit_amount) throw new StripeApiError(400, { error: { message: "a price Stripe can't copy (tiered, or the customer picks the amount): make it again by hand" } });
          name ||= String(p.product?.name || "");
          const price = await platformCall(env, "live", "POST", "/v1/prices", {
            currency: p.currency,
            unit_amount: p.unit_amount,
            ...(p.recurring ? { recurring: { interval: p.recurring.interval, interval_count: p.recurring.interval_count || 1 } } : {}),
            product_data: { name: String(p.product?.name || it.description || "Item").slice(0, 250) }
          }, key(`price-${i}`));
          params.line_items.push({ price: price.id, quantity: it.quantity || 1 });
        }
        for (const k of LINK_SETTINGS) if (l[k] != null) params[k] = l[k];
        if (l.phone_number_collection?.enabled) params.phone_number_collection = { enabled: true };
        const ac = l.after_completion;
        if (ac?.type === "redirect" && ac.redirect?.url) params.after_completion = { type: "redirect", redirect: { url: ac.redirect.url } };
        else if (ac?.type === "hosted_confirmation" && ac.hosted_confirmation?.custom_message) params.after_completion = { type: "hosted_confirmation", hosted_confirmation: { custom_message: ac.hosted_confirmation.custom_message } };
        if (left !== null) params.restrictions = { completed_sessions: { limit: left } };
        const made = await platformCall(env, "live", "POST", "/v1/payment_links", params, key("link"));
        url = String(made.url);
      }
      await platformCall(env, "live", "POST", `/v1/payment_links/${l.id}`, { active: false, ...(url ? { inactive_message: `You can pay here now: ${url}`.slice(0, 500), metadata: { openpolsia_moved_to: url, openpolsia_name: name.slice(0, 200) } } : {}) }, { account: from });
      if (url) moved.push({ name: name || l.id, old: String(l.url), now: url });
    } catch (e) {
      if (!(e instanceof StripeApiError) || e.status >= 500 || e.status === 409 || e.status === 429) throw e;
      stuck++;
      if (l.metadata?.openpolsia_move_error) continue;
      const why = String(e.message).slice(0, 200);
      await platformCall(env, "live", "POST", `/v1/payment_links/${l.id}`, { metadata: { openpolsia_move_error: why } }, { account: from }).catch(() => null);
      await tellAboutMove(env, companyId, `stripe-not-moved-${l.id}`, "a payment link couldn't move", [
        `The payment link ${l.url} couldn't be made on the company's own Stripe account: ${why}`,
        "",
        `It still sells on your own account, so nobody can join yet. Ask your agent to make it again and switch the old one off (stripeWrite live: POST /v1/payment_links/${l.id} with active false).`
      ]);
    }
  }
  return { moved, stuck };
}

/** The 15-minute cron: companies whose own account is ready. */
export async function giveOwnAccounts(env: Env, now = Date.now()): Promise<void> {
  const rows = await sharedRead(
    async () =>
      (
        await env.DB.prepare(
          `SELECT s.company_id FROM stripe_shared_company s JOIN stripe_account a ON a.company_id = s.company_id AND a.mode = 'live' AND a.charges_enabled = 1 JOIN "company" c ON c.id = s.company_id WHERE s.ended_at IS NULL LIMIT 25`
        ).all<{ company_id: string }>()
      ).results || [],
    [] as { company_id: string }[]
  );
  for (const r of rows) await giveOwnAccount(env, r.company_id, now).catch((e) => console.error("stripe own account not taken over yet", r.company_id, String((e as Error)?.message || e).slice(0, 160)));
}

async function tellAboutMove(env: Env, companyId: string, key: string, subject: string, lines: string[], links: { url: string; words: string }[] = []): Promise<void> {
  const u = await env.DB.prepare(`SELECT u.email, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string }>();
  if (!u?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "payment_email"))) return;
  await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `${u.name}: ${subject}`, text: [...lines, "", "OpenPolsia"].join("\n"), ...(links.length ? { look: { links } } : {}) }, key).catch((e) => console.log("stripe move email failed", String(e).slice(0, 160)));
}

/** A company is deleted: its old links stop (what fails, the cron does),
 *  and it shares no more. Its payments stay the founder's, on their account
 *  (its row stays, ended: a later refund still finds whose it was). */
export async function removeCompanySharing(env: Env, companyId: string): Promise<void> {
  for (const l of await sharedLinks(env.DB, companyId)) if (l.state !== "off") await switchOff(env, l);
  await sharedRead(
    () =>
      env.DB.batch([
        env.DB.prepare(`UPDATE stripe_shared_company SET ended_at = ? WHERE company_id = ? AND ended_at IS NULL`).bind(new Date().toISOString(), companyId),
        env.DB.prepare(`DELETE FROM stripe_held_invite WHERE company_id = ?`).bind(companyId)
      ]),
    null as any
  );
}

// ---------- stripeStatus and setupPayments ----------

const linkView = (l: SharedLinkRow) => ({
  id: l.link_id,
  object: "payment_link",
  active: l.state === "on",
  url: l.url,
  name: l.name,
  amount: l.amount,
  currency: "eur",
  max_sales: l.max_sales,
  sold: l.sold,
  ...(l.moved_url ? { moved_to: l.moved_to, new_url: l.moved_url } : {}),
  ...(l.move_error ? { not_moved: l.move_error } : {})
});

/** For stripeStatus and the setup tool: how live payments stand on the
 *  founder's account; null when the company doesn't use it (and has no old
 *  links there). */
export async function sharedView(env: Env, sql: any, companyId: string): Promise<{ sharing: boolean; text: string; links: unknown[] } | null> {
  const links = (await sharedLinks(env.DB, companyId)).map(linkView);
  const r = await sharedRoute(env, companyId, () => onlyItsOwner(env.DB, sql, companyId));
  if (!r) return links.length ? { sharing: false, text: "", links } : null;
  const seller = `the founder's own Stripe account (sold by ${r.account.seller})`;
  const text = r.refused
    ? `stopped on ${seller}: ${r.refused}`
    : !r.account.charges_enabled
    ? `paused by Stripe on ${seller}: it may need details (${EXPRESS_LOGIN})`
    : r.sharing
      ? `taking real payments through ${seller}, the whole Stripe API as if it were its own. Before someone joins it needs its own account (setupPayments with own); new payments go there once Stripe verified it, and what was sold stays on the founder's`
      : `ready, nothing to set up: live mode is ${seller}, the whole Stripe API as if it were its own, tagged per company. Not for a client's company: that needs setupPayments with for`;
  return { sharing: r.sharing, text, links };
}

// ---------- Events ----------

const ID = /^[A-Za-z0-9_]{3,100}$/;
export interface SharedEventCompany {
  company_id: string;
  ref: string;
  /** The account holder's company, still only theirs ('theirs'); handed
   *  over or someone else joined since ('former'); deleted ('gone') */
  whose: "theirs" | "former" | "gone";
}

/** A company id as we make them (a UUID) */
const COMPANY_ID = /^[A-Za-z0-9_-]{2,100}$/;
const tagIn = (m: any): string | null => (m && typeof m[TAG] === "string" && COMPANY_ID.test(m[TAG]) ? m[TAG] : null);
const idOf = (v: unknown): string | null => (typeof v === "string" && ID.test(v) ? v : v && typeof v === "object" && typeof (v as any).id === "string" && ID.test((v as any).id) ? (v as any).id : null);

/** The company tag on an object of a founder's account, or on its parent:
 *  a charge's payment, a payment's invoice or checkout, an invoice's
 *  subscription, a checkout's payment or subscription. Reads Stripe for a
 *  parent (throws when it can't). */
async function tagOf(env: Env, account: string, o: any, depth = 0): Promise<{ company: string; ref: string } | null> {
  if (!o || typeof o !== "object") return null;
  const own = tagIn(o.metadata);
  if (own) return { company: own, ref: typeof o.metadata[REF] === "string" ? o.metadata[REF] : "" };
  if (depth > 3) return null;
  const get = (path: string, params?: Record<string, unknown>) => platformCall(env, "live", "GET", path, params, { account });
  const up = async (path: string, id: string | null) => (id ? tagOf(env, account, await get(`${path}/${id}`), depth + 1) : null);
  switch (o.object) {
    case "charge":
      return up("/v1/payment_intents", idOf(o.payment_intent));
    case "invoice": {
      const sd = o.parent?.subscription_details ?? o.subscription_details;
      const t = tagIn(sd?.metadata);
      if (t) return { company: t, ref: "" };
      return up("/v1/subscriptions", idOf(sd?.subscription) ?? idOf(o.subscription));
    }
    case "checkout.session":
      return (await up("/v1/payment_intents", idOf(o.payment_intent))) ?? up("/v1/subscriptions", idOf(o.subscription));
    case "payment_intent": {
      if (!idOf(o.id)) return null;
      // An invoice's payment (a subscription's), else a checkout's
      const paid = await get("/v1/invoice_payments", { payment: { type: "payment_intent", payment_intent: o.id }, limit: 1 });
      const invoice = idOf(paid?.data?.[0]?.invoice);
      if (invoice) return up("/v1/invoices", invoice);
      const s = await get("/v1/checkout/sessions", { payment_intent: o.id, limit: 1 });
      const t = tagIn(s?.data?.[0]?.metadata);
      return t ? { company: t, ref: "" } : null;
    }
    case "subscription_item":
      return up("/v1/subscriptions", idOf(o.subscription));
    case "invoiceitem":
      return up("/v1/invoices", idOf(o.invoice));
    default:
      return null;
  }
}

/** A company that had its own account verified after sharing: a request for
 *  one of its objects still on the founder's account (by id: `objectPath`,
 *  like /v1/subscriptions/sub_1) goes there, while the company is still only
 *  its founder's. Someone else is in it: refused, the founder manages them
 *  in Stripe. null: not such an object (its own account takes it). */
export async function oldObjectRoute(env: Env, companyId: string, ownAccount: string, objectPath: string | null): Promise<{ account: string } | { error: string } | null> {
  if (!objectPath) return null;
  const row = await sharedRead(() => env.DB.prepare(`SELECT account_id FROM stripe_shared_company WHERE company_id = ?`).bind(companyId).first<{ account_id: string }>(), null);
  if (!row || row.account_id === ownAccount) return null;
  const o = await platformCall(env, "live", "GET", objectPath, undefined, { account: row.account_id }).catch(() => null);
  if (!o || (await tagOf(env, row.account_id, o).catch(() => null))?.company !== companyId) return null;
  if (!(await stillTheirs(env.DB, row.account_id, companyId)))
    return { error: "This is on the founder's own Stripe account, where the company sold before it had its own, and someone else is in the company now: the founder changes it through the agent of any of their companies that still uses their own Stripe account (stripeWrite live), or Stripe support." };
  return { account: row.account_id };
}

/** A checkout on a founder's account made a customer (Stripe puts no
 *  metadata on it): tagged with the checkout's company, so it is known whose
 *  (an app's portal, the move). One that has a tag keeps it. */
export async function tagCheckoutCustomer(env: Env, account: string, companyId: string, customerId: unknown): Promise<void> {
  const id = idOf(customerId);
  if (!id) return;
  const c = await platformCall(env, "live", "GET", `/v1/customers/${id}`, undefined, { account });
  if (c?.deleted || tagIn(c?.metadata)) return;
  await platformCall(env, "live", "POST", `/v1/customers/${id}`, { metadata: { [TAG]: companyId } }, { account });
}

/** Whose a tagged company is now, for this account: only a company that
 *  shared through it (or had a link made there the old way) counts. */
async function whoseIs(db: D1Database, accountId: string, companyId: string, ref: string): Promise<SharedEventCompany | null> {
  return db
    .prepare(
      `SELECT ?2 AS company_id, ?3 AS ref,
         CASE WHEN c.id IS NULL THEN 'gone'
           WHEN c.user_id != a.user_id
             OR EXISTS (SELECT 1 FROM company_member WHERE company_id = ?2)
             OR EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?2 AND accepted_at IS NOT NULL)
             OR EXISTS (SELECT 1 FROM agent_trial WHERE company_id = ?2)
             OR EXISTS (SELECT 1 FROM team_block WHERE company_id = ?2) THEN 'former'
           ELSE 'theirs' END AS whose
       FROM stripe_owner_account a LEFT JOIN "company" c ON c.id = ?2
       WHERE a.account_id = ?1
         AND (EXISTS (SELECT 1 FROM stripe_shared_company WHERE company_id = ?2 AND account_id = ?1) OR EXISTS (SELECT 1 FROM stripe_shared_link WHERE company_id = ?2 AND account_id = ?1))`
    )
    .bind(accountId, companyId, ref)
    .first<SharedEventCompany>();
}

/** Whose an event on a founder's account is: by the tag on its object or a
 *  parent's; a refund or dispute by its charge, known once placed. null: no
 *  company's. Throws when Stripe or the database can't be read (Stripe then
 *  sends it again). */
export async function sharedEventCompany(env: Env, accountId: string, event: any): Promise<SharedEventCompany | null> {
  const db = env.DB;
  const o = event?.data?.object;
  if (!o || typeof o !== "object") return null;
  const chargeId = o.object === "charge" ? idOf(o.id) : idOf(o.charge);
  if (!chargeId) {
    const t = await tagOf(env, accountId, o);
    return t ? whoseIs(db, accountId, t.company, t.ref) : null;
  }
  const known = await db.prepare(`SELECT company_id, ref FROM stripe_shared_charge WHERE charge_id = ? AND account_id = ?`).bind(chargeId, accountId).first<{ company_id: string; ref: string }>();
  if (known) return whoseIs(db, accountId, known.company_id, known.ref);
  const ch = o.object === "charge" ? o : await platformCall(env, "live", "GET", `/v1/charges/${chargeId}`, undefined, { account: accountId });
  const t = await tagOf(env, accountId, ch);
  const of = t ? await whoseIs(db, accountId, t.company, t.ref) : null;
  if (!of) return null;
  await db
    .prepare(`INSERT INTO stripe_shared_charge (charge_id, payment_intent, company_id, account_id, ref, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(charge_id) DO NOTHING`)
    .bind(chargeId, idOf(ch.payment_intent), of.company_id, accountId, of.ref, new Date().toISOString())
    .run();
  return of;
}

/** Still only its owner's (a request by id for an object left on the
 *  founder's account: oldObjectRoute). */
export async function stillTheirs(db: D1Database, accountId: string, companyId: string): Promise<boolean> {
  return (await whoseIs(db, accountId, companyId, ""))?.whose === "theirs";
}

/** For the monthly fee check (stripe-fee-rebates.ts) and stripeStatus'
 *  reading of payments: the founders' accounts a company sold through
 *  before `end` (unix seconds), and which payments there are its own: its
 *  tag, or placed as its own by an event. */
export async function sharedChargesOf(db: D1Database, companyId: string, end: number): Promise<{ account: string; its: (ch: any) => boolean }[]> {
  const before = new Date(end * 1000).toISOString();
  const rows = await sharedRead(
    async () =>
      (
        await db
          .prepare(
            `SELECT account_id FROM stripe_shared_company WHERE company_id = ?1 AND confirmed_at < ?2
             UNION SELECT account_id FROM stripe_shared_link WHERE company_id = ?1 AND link_id IS NOT NULL AND created_at < ?2`
          )
          .bind(companyId, before)
          .all<{ account_id: string }>()
      ).results || [],
    [] as { account_id: string }[]
  );
  const out: { account: string; its: (ch: any) => boolean }[] = [];
  for (const account of new Set(rows.map((r) => r.account_id))) {
    const placed = new Set(
      ((await db.prepare(`SELECT charge_id FROM stripe_shared_charge WHERE company_id = ? AND account_id = ?`).bind(companyId, account).all<{ charge_id: string }>()).results || []).map((r) => r.charge_id)
    );
    out.push({ account, its: (ch: any) => tagIn(ch?.metadata) === companyId || placed.has(ch?.id) });
  }
  return out;
}

const EXPRESS_LOGIN = "https://connect.stripe.com/express_login";
/** Money on the founder's account that is no company's here: they hear
 *  about it, no company and no app does. */
export async function tellOwner(env: Env, owner: OwnerAccountRow, event: any, of: SharedEventCompany | null = null): Promise<void> {
  if (!/^charge\.(succeeded|refunded|dispute\.(created|closed))$/.test(event.type) || !env.RESEND_API_KEY) return;
  const u = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(owner.user_id).first<{ email: string | null }>();
  if (!u?.email || !(await reserveDailyCap(env.DB, "payment_email"))) return;
  const o = event.data?.object || {};
  const what = event.type === "charge.succeeded" ? "A payment" : event.type === "charge.refunded" ? "A refund" : "A dispute";
  const name = of?.whose === "former" ? ((await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(of.company_id).first<{ name: string | null }>())?.name ?? null) : null;
  // A company that moved on (someone joined, its own account, handed over), deleted, or none
  const whose = name
    ? [`for ${name}`, `is from ${name}, sold there before it had its own Stripe account: it stays on your account`]
    : of?.whose === "gone"
      ? ["from a deleted company", "is from a company you deleted: it stays on your account"]
      : ["belongs to no company", "isn't from any of your companies here"];
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: u.email,
      subject: `${what} on your Stripe account ${whose[0]}`,
      text: [`${what} of ${moneyText(Number(o.amount) || 0, String(o.currency || ""))} on your own Stripe account (${owner.seller}) ${whose[1]}. See it in your Stripe dashboard: ${EXPRESS_LOGIN}`, "", "OpenPolsia"].join("\n"),
      look: { links: [{ url: EXPRESS_LOGIN, words: "See it in your Stripe dashboard" }] }
    },
    `stripe-${event.id}`
  );
}
