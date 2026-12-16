// The founder's own Stripe account, for all companies only they are in
// (research/stripe-once-per-founder.md; Jan, 11 Dec 2026). A new idea takes
// real money with no Stripe form. Behind the SHARED_STRIPE var (sharedOn).
//
// The account belongs to the founder, to no company (stripe_owner_account):
// a company's own key is open (it lists everything on its account), so a
// shared account must never be one. Here the only things that reach it:
// - payment links, one-time, in euros, made by the founder's confirm link
//   (stripe-approval-link.ts); the price inside, so product, price and link
//   are one click. Parameters by an allowlist, everything else refused;
// - a company's own links read and switched off, by our own table: another
//   company's id is "not found".
// Every link and payment carries the company's id and our ref in its
// metadata, set here only. An event is a company's only when both match a
// link we made for it (sharedEventCompany).
//
// A company shares only while nobody but its owner can act in it (the rule
// of account secrets, secrets.ts, without its override) and never for a
// client: the owner says so per company, on the first link's confirm page.
// While it shares, nobody can join and it can't change hands (migration
// 0115's triggers). All its links together never sell for more than
// SHARED_LIMIT_CENTS. It ends when its last link is off.
//
// The way out, before someone joins: the company's own account (setupPayments
// with own). Once Stripe verified it, its links are made again there at the
// same price and the old ones stop (giveOwnAccounts, the 15-minute cron);
// an invite made meanwhile waits and then goes out by itself
// (mcp-members.ts sendHeldInvites). What was sold before stays on the
// founder's account: its refunds and disputes are theirs, also after a
// handover (sharedEventCompany).
import { reserveDailyCap } from "../../platform/caps";
import { accountSecretsFor } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { sendPlatformEmail } from "../email/mail";
import { moneyText } from "./money";
import { accountStatus, getAccount, platformCall, StripeApiError, type StripeAccountRow } from "./stripe-connect";
import { requestLocalMethods } from "./stripe-local-methods";
import { isSharing, sharedRead } from "./stripe-sharing";
export { sharedRead };

/** The most one company sells through its owner's account, in total (euro
 *  cents). Ours, not Stripe's: above it an idea is a business of its own. */
export const SHARED_LIMIT_CENTS = 1_000_00;
/** Stripe's least card payment in euros */
const MIN_CENTS = 50;

/** New links and new sharing, for this company: SHARED_STRIPE is "on" (every
 *  company) or a list of company ids (only those: a test). Off: what runs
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
/** SQL: what company ?1 sold and can still sell through its links (a link
 *  that is off has the sales Stripe counted as its max_sales: switchOff) */
const USED = `(SELECT COALESCE(SUM(MAX(l.amount * l.max_sales, ${SOLD})), 0) FROM stripe_shared_link l WHERE l.company_id = ?1)`;

export const sharedLinks = (db: D1Database, companyId: string) =>
  sharedRead(
    async () => (await db.prepare(`SELECT l.*, ${SOLD} AS sold FROM stripe_shared_link l WHERE l.company_id = ? ORDER BY l.created_at`).bind(companyId).all<SharedLinkRow>()).results || [],
    [] as SharedLinkRow[]
  );
async function usedCents(db: D1Database, companyId: string): Promise<number> {
  return Number((await db.prepare(`SELECT ${USED} AS n`).bind(companyId).first<{ n: number }>())?.n) || 0;
}
const euros = (cents: number) => moneyText(cents, "eur");

// ---------- Who may share ----------

/** Only its owner is and ever was in the company: the rule of account
 *  secrets, never its "turn it on anyway". A failed read: no. */
export async function onlyItsOwner(db: D1Database, sql: any, companyId: string): Promise<boolean> {
  const s = await accountSecretsFor(db, sql, companyId);
  return !!s.ownerId && !s.failed && !s.shared;
}

/** Its own live account is the company's way to get paid, also while Stripe
 *  paused it (its payments and refunds are there). One still being verified
 *  isn't yet for a company that sells through the founder's account. */
const ownWay = (own: StripeAccountRow | null, sharing: boolean): boolean =>
  !!own &&
  !!(own.charges_enabled || own.created_for_email || own.onboarding_for_email || own.onboarded_by_email || (own.details_submitted && !sharing) || own.disabled_reason?.startsWith("rejected"));

/** What the owner ticks on a company's first link; stored with the confirm. */
export const confirmText = (companyName: string, seller: string): string => `${companyName} is mine: ${seller} sells it, not a client.`;

/** The owner said "sold by X, not for a client": the company shares from
 *  now on. One statement with every condition, so an invite accepted at the
 *  same moment can't slip by (and the triggers stop one after it). false:
 *  something doesn't hold. */
export async function startSharing(db: D1Database, o: { companyId: string; userId: string; accountId: string; text?: string }, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, confirmed_text)
       SELECT c.id, a.account_id, c.user_id, ?4, ?6 FROM "company" c JOIN stripe_owner_account a ON a.user_id = c.user_id
       WHERE c.id = ?1 AND c.user_id = ?2 AND a.account_id = ?3 AND a.charges_enabled = 1 AND c.fee_bps IS NULL
         AND NOT EXISTS (SELECT 1 FROM company_member WHERE company_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?1 AND (accepted_at IS NOT NULL OR (revoked_at IS NULL AND expires_at > ?5)))
         AND NOT EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?1 AND expires_at > ?5)
         AND NOT EXISTS (SELECT 1 FROM agent_trial WHERE company_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM stripe_setup_link WHERE company_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?1 AND mode = 'live'
           AND (charges_enabled = 1 OR details_submitted = 1 OR created_for_email IS NOT NULL OR onboarding_for_email IS NOT NULL OR onboarded_by_email IS NOT NULL))
       ON CONFLICT(company_id) DO UPDATE SET account_id = excluded.account_id, user_id = excluded.user_id, confirmed_at = excluded.confirmed_at, confirmed_text = excluded.confirmed_text, ended_at = NULL
         WHERE stripe_shared_company.ended_at IS NOT NULL`
    )
    .bind(o.companyId, o.userId, o.accountId, new Date(now).toISOString(), now, o.text ?? null)
    .run();
  return Number(r.meta?.changes) > 0;
}

/** Sharing ends once no link can sell any more. true: it doesn't share now. */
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

// ---------- Payment links ----------

const PRICE = "line_items[0][price_data]";
/** What a link may carry. Everything else is refused by name. */
const LINK_PARAMS: [RegExp, (v: string) => boolean][] = [
  [/^line_items\[0\]\[price_data\]\[currency\]$/, (v) => v.toLowerCase() === "eur"],
  [/^line_items\[0\]\[price_data\]\[unit_amount\]$/, (v) => /^\d{1,9}$/.test(v)],
  [/^line_items\[0\]\[price_data\]\[product_data\]\[name\]$/, (v) => v.trim().length > 0 && v.length <= 200],
  [/^line_items\[0\]\[price_data\]\[product_data\]\[description\]$/, (v) => v.length <= 1000],
  [/^line_items\[0\]\[price_data\]\[product_data\]\[images\]\[[0-7]\]$/, (v) => /^https:\/\/[^\s]{1,1900}$/.test(v)],
  [/^line_items\[0\]\[quantity\]$/, (v) => v === "1"],
  [/^restrictions\[completed_sessions\]\[limit\]$/, (v) => /^[1-9]\d{0,5}$/.test(v)],
  [/^after_completion\[type\]$/, (v) => v === "redirect" || v === "hosted_confirmation"],
  [/^after_completion\[redirect\]\[url\]$/, (v) => /^https:\/\/[^\s]{1,1900}$/.test(v)],
  [/^after_completion\[hosted_confirmation\]\[custom_message\]$/, (v) => v.length <= 500],
  [/^billing_address_collection$/, (v) => v === "auto" || v === "required"],
  [/^phone_number_collection\[enabled\]$/, (v) => v === "true" || v === "false"],
  [/^shipping_address_collection\[allowed_countries\]\[\d{1,3}\]$/, (v) => /^[A-Z]{2}$/.test(v)],
  [/^submit_type$/, (v) => ["auto", "book", "pay"].includes(v)],
  [/^inactive_message$/, (v) => v.length <= 500]
];

/** The form as Stripe reads it, with "[]" lists numbered. */
function numbered(form: URLSearchParams): [string, string][] {
  const n = new Map<string, number>();
  return [...form].map(([k, v]) => {
    const list = k.match(/^(.*)\[\s*\]$/);
    if (!list) return [k, v];
    const i = n.get(list[1]) || 0;
    n.set(list[1], i + 1);
    return [`${list[1]}[${i}]`, v];
  });
}

export interface LinkAsked {
  form: string;
  name: string;
  amount: number;
  maxSales: number;
}

/** The link a caller asks for, checked; without a most number of sales it
 *  gets what fits in `room`. */
export function checkLink(form: URLSearchParams, room: number): LinkAsked | { error: string } {
  const out = new URLSearchParams();
  for (const [k, v] of numbered(form)) {
    const rule = LINK_PARAMS.find(([re]) => re.test(k));
    if (!rule) return { error: `${k.slice(0, 100)} isn't possible here: a link through the founder's account is one product at a one-time price in euros, with its price inside (line_items[0][price_data]). For more, this company needs its own Stripe account: setupPayments with own.` };
    if (!rule[1](v)) return { error: `${k} can't be "${v.slice(0, 60)}" here.` };
    if (out.has(k)) return { error: `${k} is sent more than once; send it once.` };
    out.set(k, v);
  }
  const amount = Number(out.get(`${PRICE}[unit_amount]`));
  const name = (out.get(`${PRICE}[product_data][name]`) || "").trim();
  if (!out.has(`${PRICE}[currency]`) || !name || !amount) return { error: `Give ${PRICE} with currency eur, unit_amount (cents) and product_data[name].` };
  if (amount < MIN_CENTS) return { error: `The least price is ${euros(MIN_CENTS)}.` };
  const limit = `A company sells at most ${euros(SHARED_LIMIT_CENTS)} in total through the founder's account; ${euros(Math.max(0, room))} is left.`;
  const own = "For more it needs its own Stripe account: setupPayments with own.";
  if (amount > room) return { error: `${limit} ${own}` };
  out.set("line_items[0][quantity]", "1");
  const key = "restrictions[completed_sessions][limit]";
  if (!out.has(key)) out.set(key, String(Math.floor(room / amount)));
  const maxSales = Number(out.get(key));
  if (amount * maxSales > room) return { error: `${maxSales} sales of ${euros(amount)} don't fit. ${limit} Ask for at most ${Math.floor(room / amount)}, or switch an old link off. ${own}` };
  return { form: out.toString(), name, amount, maxSales };
}

/** What we add to every link: whose it is, who sells, and the idea's name
 *  after the owner's on card statements. */
function ownParams(o: { companyId: string; companyName: string; seller: string; ref: string; name: string }): Record<string, unknown> {
  const tag = { openpolsia_company: o.companyId, openpolsia_ref: o.ref };
  const suffix = statementText(o.companyName, 22 - 2 - PREFIX);
  return {
    metadata: tag,
    payment_intent_data: {
      metadata: tag,
      description: `${o.name} (${o.companyName})`.slice(0, 200),
      ...(/[A-Za-z]/.test(suffix) ? { statement_descriptor_suffix: suffix } : {})
    },
    custom_text: { submit: { message: `${o.seller} sells ${o.companyName.slice(0, 100)}.` } }
  };
}

const formOf = (s: string): Record<string, string> => Object.fromEntries(new URLSearchParams(s));

/** Make the link the founder confirmed. Its place under the limit is taken
 *  first, in one statement; the same ref never makes two. */
export async function createSharedLink(env: Env, o: { companyId: string; ref: string; form: string }, now = Date.now()): Promise<{ id: string; url: string } | { error: string }> {
  const db = env.DB;
  const acct = await ownerAccountFor(db, o.companyId);
  if (!sharedOn(env, o.companyId) || !acct?.charges_enabled || !(await isSharing(db, o.companyId))) return { error: "This company can't sell through the founder's Stripe account now (stripeStatus says why)." };
  const co = await db.prepare(`SELECT name, slug FROM "company" WHERE id = ?`).bind(o.companyId).first<{ name: string | null; slug: string }>();
  const asked = checkLink(new URLSearchParams(o.form), SHARED_LIMIT_CENTS - (await usedCents(db, o.companyId)));
  if ("error" in asked) return asked;
  const took = await db
    .prepare(
      `INSERT INTO stripe_shared_link (ref, company_id, account_id, name, amount, max_sales, params, state, created_at)
       SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?7, 'making', ?8 WHERE ${USED} + ?5 * ?6 <= ${SHARED_LIMIT_CENTS}
         AND EXISTS (SELECT 1 FROM stripe_shared_company WHERE company_id = ?1 AND account_id = ?3 AND ended_at IS NULL)
       ON CONFLICT(ref) DO NOTHING`
    )
    .bind(o.companyId, o.ref, acct.account_id, asked.name, asked.amount, asked.maxSales, asked.form, new Date(now).toISOString())
    .run();
  if (!took.meta?.changes) return { error: "It doesn't fit under the limit any more. stripeStatus shows what is left." };
  let link: any;
  try {
    link = await platformCall(
      env,
      "live",
      "POST",
      "/v1/payment_links",
      { ...formOf(asked.form), ...ownParams({ companyId: o.companyId, companyName: co?.name || co?.slug || "This product", seller: acct.seller, ref: o.ref, name: asked.name }) },
      { account: acct.account_id, idempotencyKey: `openpolsia-link-${o.ref}` }
    );
  } catch (e) {
    // Refused: nothing was made. No answer, or an error of Stripe's: it may
    // exist, so it keeps its place and the cron looks for it (settleSharedLinks)
    const refused = e instanceof StripeApiError && e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 429;
    if (refused) await db.prepare(`DELETE FROM stripe_shared_link WHERE ref = ? AND state = 'making'`).bind(o.ref).run();
    else await db.prepare(`UPDATE stripe_shared_link SET state = 'closing' WHERE ref = ? AND state = 'making'`).bind(o.ref).run();
    return { error: refused ? `Stripe refused it: ${String((e as Error).message).slice(0, 200)}` : "Stripe didn't answer. If the link was made, we switch it off; ask for it again." };
  }
  const id = String(link?.id || "");
  const url = String(link?.url || "");
  await db.prepare(`UPDATE stripe_shared_link SET link_id = ?, url = ?, state = 'on' WHERE ref = ?`).bind(id, url, o.ref).run();
  // A link shows what the account can take when it is opened: iDEAL and the like too
  // (in the background: it never throws, and the founder has their link)
  void requestLocalMethods(env, "live", acct.account_id);
  return { id, url };
}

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

/** Switch one link off at Stripe, with the checkouts still open on it.
 *  A failure leaves it "closing" for the cron. true: it is off. A payment
 *  already under way still counts for the company. */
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
    // What it sold is what it keeps of the company's limit (USED)
    await db.prepare(`UPDATE stripe_shared_link SET state = 'off', off_at = ?, link_id = COALESCE(link_id, ?), max_sales = ? WHERE ref = ?`).bind(new Date(now).toISOString(), id, sales, l.ref).run();
    return true;
  } catch (e) {
    console.error("stripe shared link not off yet", l.ref, String((e as Error)?.message || e).slice(0, 160));
    return false;
  }
}

/** After a payment: a link that sold its last one goes off, with the
 *  checkouts other customers still have open on it. */
export async function closeSoldOut(env: Env, companyId: string, ref: string): Promise<void> {
  const l = (await sharedLinks(env.DB, companyId)).find((x) => x.ref === ref);
  if (l?.state === "on" && l.sold >= l.amount * l.max_sales && (await switchOff(env, l))) await endIdleSharing(env.DB, companyId);
}

/** The 15-minute cron: links that should be off and aren't (Stripe didn't
 *  answer; a link whose making was cut off; a deleted company's), and
 *  sharing that never got a link (its confirm was cut off). */
export async function settleSharedLinks(env: Env, now = Date.now()): Promise<void> {
  await sharedRead(
    () =>
      env.DB.prepare(
        `UPDATE stripe_shared_company SET ended_at = ?1 WHERE ended_at IS NULL AND confirmed_at < ?2
           AND NOT EXISTS (SELECT 1 FROM stripe_shared_link l WHERE l.company_id = stripe_shared_company.company_id AND l.state != 'off')`
      )
        .bind(new Date(now).toISOString(), new Date(now - 10 * 60_000).toISOString())
        .run(),
    null as any
  );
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
  for (const l of rows) if (await switchOff(env, l, now)) await endIdleSharing(env.DB, l.company_id, now);
}

/** A company's links made again on its own account, the old ones off, and
 *  sharing ended. The founder confirmed each link, and the move when they
 *  set the account up. What Stripe doesn't answer is tried again; what it
 *  refuses stays on as it was, and the founder hears once. */
async function giveOwnAccount(env: Env, companyId: string, now: number): Promise<void> {
  const db = env.DB;
  const own = await getAccount(db, companyId, "live");
  if (!own?.charges_enabled || own.created_for_email || own.onboarding_for_email || own.onboarded_by_email) return;
  for (const l of await sharedLinks(db, companyId)) {
    if (l.state !== "on") continue;
    if (!l.moved_to) {
      // Counted at Stripe too: an event may be missing, a SEPA payment still clearing
      const left = l.max_sales - Math.max(Math.ceil(l.sold / l.amount), l.link_id ? await salesAtStripe(env, l.account_id, l.link_id) : 0);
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
        await tellAboutMove(env, companyId, `stripe-not-moved-${l.ref}`, "a payment link couldn't move", [`The payment link for ${l.name} couldn't be made on the company's own Stripe account: ${why}`, "", "It still works on your own account, so nobody can join yet. Ask your agent to switch it off, and to make it again if you need it."]);
        continue;
      }
    }
    await switchOff(env, l, now);
  }
  if (!(await endIdleSharing(db, companyId, now))) return;
  const moved = (await sharedLinks(db, companyId)).filter((l) => l.moved_url);
  await tellAboutMove(env, companyId, `stripe-own-${companyId}-${own.account_id}`, "it has its own Stripe account now", [
    moved.length ? "Its payment links are made again there, at the same prices. The old ones are off. Ask your agent to put the new ones where the old ones were:" : "New payment links go there by themselves.",
    ...moved.flatMap((l) => ["", `${l.name} (${euros(l.amount)})`, `old: ${l.url}`, `new: ${l.moved_url}`]),
    "",
    "What was sold before stays on your own Stripe account, with its refunds."
  ]);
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
  for (const r of rows) await giveOwnAccount(env, r.company_id, now).catch((e) => console.error("stripe links not moved yet", r.company_id, String((e as Error)?.message || e).slice(0, 160)));
}

async function tellAboutMove(env: Env, companyId: string, key: string, subject: string, lines: string[]): Promise<void> {
  const u = await env.DB.prepare(`SELECT u.email, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string }>();
  if (!u?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "payment_email"))) return;
  await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `${u.name}: ${subject}`, text: [...lines, "", "OpenPolsia"].join("\n") }, key).catch((e) => console.log("stripe move email failed", String(e).slice(0, 160)));
}

/** A company is deleted: its links stop (what fails, the cron does). Its
 *  payments stay the founder's, on their account. */
export async function removeCompanySharing(env: Env, companyId: string): Promise<void> {
  for (const l of await sharedLinks(env.DB, companyId)) if (l.state !== "off") await switchOff(env, l);
  await sharedRead(() => env.DB.batch(["stripe_shared_company", "stripe_held_invite"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE company_id = ?`).bind(companyId))), null as any);
}

// ---------- stripeRead and stripeWrite ----------

export type SharedAnswer =
  /** Not this path: the company's own account answers (or says it has none) */
  | null
  | { error: string }
  | { status: number; body: unknown }
  /** A live write for the founder's confirm link */
  | { hold: { form: string; what: string[]; link?: string } };

/** A live request of a company that has no account of its own: what it may
 *  do through its owner's. Also its old links once it has one. */
export async function sharedRequest(env: Env, sql: any, companyId: string, r: { method: string; path: string; form: string }): Promise<SharedAnswer> {
  const db = env.DB;
  const path = r.path.split("?")[0];
  const id = path.match(/^\/v1\/payment_links\/(plink_[A-Za-z0-9]+)$/)?.[1];
  if (id) {
    const l = (await sharedLinks(db, companyId)).find((x) => x.link_id === id);
    if (l && r.method === "GET") return { status: 200, body: linkView(l) };
    if (l) {
      if (r.method !== "POST" || new URLSearchParams(r.form).toString() !== "active=false") return { error: "A link through the founder's account can only be switched off (active: false). Make a new one for another price or text." };
      if (l.state === "off") return { error: "That link is off already." };
      return { hold: { form: "active=false", what: [`Switches off the payment link for ${l.name} (${euros(l.amount)}): nobody can pay through it any more.`], link: id } };
    }
  }
  const own = await getAccount(db, companyId, "live");
  // Its own account, or one for a client (theirs, done or not)
  if (!sharedOn(env, companyId) || ownWay(own, await isSharing(db, companyId))) return null;
  const acct = await ownerAccountFor(db, companyId);
  if (!acct || !(await onlyItsOwner(db, sql, companyId))) return null;
  if (id) return { error: "No such payment link." };
  if (!acct.charges_enabled) return { error: "Stripe paused payments on the founder's account: it may need details. They sign in at connect.stripe.com/express_login." };
  if (path === "/v1/payment_links" && r.method === "GET") return { status: 200, body: { object: "list", data: (await sharedLinks(db, companyId)).map(linkView), has_more: false } };
  if (path === "/v1/refunds" && r.method === "POST") return { error: "A payment on the founder's own Stripe account is refunded by the founder, in Stripe: connect.stripe.com/express_login. It shows here by itself." };
  if (path !== "/v1/payment_links" || r.method !== "POST" || r.path !== path)
    return { error: `This company sells through the founder's own Stripe account (sold by ${acct.seller}): there it makes payment links, POST /v1/payment_links with the price inside (line_items[0][price_data]), one-time and in euros. For anything else it needs its own account: setupPayments with own.` };
  const asked = checkLink(new URLSearchParams(r.form), SHARED_LIMIT_CENTS - (await usedCents(db, companyId)));
  if ("error" in asked) return asked;
  return {
    hold: {
      form: asked.form,
      what: [`A payment link for ${asked.name}: ${euros(asked.amount)}, at most ${asked.maxSales} sale${asked.maxSales === 1 ? "" : "s"} (${euros(asked.amount * asked.maxSales)} in all).`, `Sold by ${acct.seller}, paid out to you.`, ...otherParams(asked.form)]
    }
  };
}

/** The rest of what a link gets (where a buyer goes next, texts, images),
 *  for the confirm page: it shows all that is sent. */
const otherParams = (form: string): string[] =>
  [...new URLSearchParams(form)]
    .filter(([k]) => !["currency", "unit_amount", "product_data][name"].some((x) => k === `${PRICE}[${x}]`) && k !== "line_items[0][quantity]" && k !== "restrictions[completed_sessions][limit]")
    .map(([k, v]) => `${k.replace(`${PRICE}[product_data]`, "product")}: ${v}`);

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

/** The confirmed request, sent once (the card's ref). */
export async function runSharedRequest(env: Env, sql: any, companyId: string, p: { path: string; form: string; ref: string }): Promise<{ result: string } | { error: string }> {
  const id = p.path.match(/^\/v1\/payment_links\/(plink_[A-Za-z0-9]+)$/)?.[1];
  if (id) {
    const l = (await sharedLinks(env.DB, companyId)).find((x) => x.link_id === id);
    if (!l) return { error: "No such payment link." };
    const off = await switchOff(env, l);
    const ended = await endIdleSharing(env.DB, companyId);
    return { result: off ? `The link is off.${ended ? " This company no longer sells through your own Stripe account." : ""}` : "Stripe didn't answer: we keep trying to switch the link off." };
  }
  // Again, where the company's own records are: somebody may have been in it
  if (!(await onlyItsOwner(env.DB, sql, companyId))) {
    await endIdleSharing(env.DB, companyId);
    return { error: "Somebody else is or was in this company, so it needs its own Stripe account (setupPayments)." };
  }
  const r = await createSharedLink(env, { companyId, ref: p.ref, form: p.form });
  if ("error" in r) {
    await endIdleSharing(env.DB, companyId);
    return r;
  }
  return { result: `Done in live mode: payment link ${r.id}, ${r.url}` };
}

/** For stripeStatus and the setup tool: how live payments stand without an
 *  account of the company's own; null when the founder has none to share. */
export async function sharedView(env: Env, sql: any, companyId: string): Promise<{ sharing: boolean; text: string; links: unknown[] } | null> {
  const links = await sharedLinks(env.DB, companyId);
  const sharing = await isSharing(env.DB, companyId);
  const acct = await ownerAccountFor(env.DB, companyId);
  if (!acct) return null;
  if (!sharing && (!sharedOn(env, companyId) || ownWay(await getAccount(env.DB, companyId, "live"), false) || !(await onlyItsOwner(env.DB, sql, companyId)))) return links.length ? { sharing, text: "", links: links.map(linkView) } : null;
  const left = Math.max(0, SHARED_LIMIT_CENTS - (await usedCents(env.DB, companyId)));
  const text = !acct.charges_enabled
    ? "paused by Stripe on the founder's own account: it may need details (connect.stripe.com/express_login)"
    : sharing
      ? `taking real payments through the founder's own Stripe account (sold by ${acct.seller}), by payment link only. ${euros(SHARED_LIMIT_CENTS)} in total per company, ${euros(left)} left for new links. Its own account (setupPayments with own) takes its links over once Stripe verified it; then people can join`
      : `ready, nothing to set up: a payment link (stripeWrite live, POST /v1/payment_links with line_items[0][price_data]) goes through the founder's own Stripe account (sold by ${acct.seller}), up to ${euros(SHARED_LIMIT_CENTS)} in total. Not for a client's company: that needs setupPayments with for`;
  return { sharing, text, links: links.map(linkView) };
}

// ---------- Events ----------

const ID = /^[A-Za-z0-9_]{3,100}$/;
/** SQL: whose row l's company is now: the account holder's ('theirs'),
 *  someone else's after a handover ('former'), or deleted ('gone') */
const WHOSE = `(SELECT CASE WHEN c.id IS NULL THEN 'gone' WHEN c.user_id = a.user_id THEN 'theirs' ELSE 'former' END FROM stripe_owner_account a LEFT JOIN "company" c ON c.id = l.company_id WHERE a.account_id = l.account_id)`;
export interface SharedEventCompany {
  company_id: string;
  ref: string;
  whose: "theirs" | "former" | "gone";
}

/** A charge's company by the tag we put on its payment, checked against the
 *  link it names. */
async function companyOfTag(db: D1Database, accountId: string, metadata: any): Promise<SharedEventCompany | null> {
  const company = metadata?.openpolsia_company;
  const ref = metadata?.openpolsia_ref;
  if (typeof company !== "string" || typeof ref !== "string") return null;
  return db.prepare(`SELECT l.company_id, l.ref, ${WHOSE} AS whose FROM stripe_shared_link l WHERE l.ref = ? AND l.company_id = ? AND l.account_id = ?`).bind(ref, company, accountId).first<SharedEventCompany>();
}

/** Whose event on a founder's account this is: by the tag on the object, or
 *  for a refund or dispute by its charge. null: no company's. Throws when
 *  Stripe or the database can't be read (Stripe then sends it again). */
export async function sharedEventCompany(env: Env, accountId: string, event: any): Promise<SharedEventCompany | null> {
  const db = env.DB;
  const o = event?.data?.object;
  if (!o || typeof o !== "object") return null;
  const chargeId = o.object === "charge" ? o.id : typeof o.charge === "string" ? o.charge : null;
  if (!chargeId || !ID.test(chargeId)) return companyOfTag(db, accountId, o.metadata);
  const known = await db.prepare(`SELECT l.company_id, l.ref, ${WHOSE} AS whose FROM stripe_shared_charge l WHERE l.charge_id = ? AND l.account_id = ?`).bind(chargeId, accountId).first<SharedEventCompany>();
  if (known) return known;
  const ch = o.object === "charge" ? o : await platformCall(env, "live", "GET", `/v1/charges/${chargeId}`, undefined, { account: accountId });
  const tag = await companyOfTag(db, accountId, ch?.metadata);
  if (!tag) return null;
  await db
    .prepare(`INSERT INTO stripe_shared_charge (charge_id, payment_intent, company_id, account_id, ref, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(charge_id) DO NOTHING`)
    .bind(chargeId, typeof ch.payment_intent === "string" ? ch.payment_intent : null, tag.company_id, accountId, tag.ref, new Date().toISOString())
    .run();
  return tag;
}

/** For the monthly fee check (stripe-fee-rebates.ts): the founders' accounts
 *  a company sold through before `end` (unix seconds), and which payments
 *  there are its own: its tag, on a link made for it. */
export async function sharedChargesOf(db: D1Database, companyId: string, end: number): Promise<{ account: string; its: (ch: any) => boolean }[]> {
  const rows = await sharedRead(
    async () => (await db.prepare(`SELECT account_id, ref FROM stripe_shared_link WHERE company_id = ? AND link_id IS NOT NULL AND created_at < ?`).bind(companyId, new Date(end * 1000).toISOString()).all<{ account_id: string; ref: string }>()).results || [],
    [] as { account_id: string; ref: string }[]
  );
  return [...new Set(rows.map((r) => r.account_id))].map((account) => {
    const refs = new Set(rows.filter((r) => r.account_id === account).map((r) => r.ref));
    return { account, its: (ch: any) => ch?.metadata?.openpolsia_company === companyId && refs.has(ch?.metadata?.openpolsia_ref) };
  });
}

/** After a payment: once a company sold half of what it can here, its
 *  founder hears, once, that it needs its own account. */
export async function warnHalfway(env: Env, companyId: string, now = Date.now()): Promise<void> {
  const sold = (await sharedLinks(env.DB, companyId)).reduce((n, l) => n + l.sold, 0);
  if (sold < SHARED_LIMIT_CENTS / 2) return;
  const first = await env.DB.prepare(`UPDATE stripe_shared_company SET warned_at = ? WHERE company_id = ? AND ended_at IS NULL AND warned_at IS NULL`).bind(new Date(now).toISOString(), companyId).run();
  if (!first.meta?.changes) return;
  await tellAboutMove(env, companyId, `stripe-halfway-${companyId}`, "time for its own Stripe account", [
    `It sold ${euros(sold)} of the ${euros(SHARED_LIMIT_CENTS)} it can sell through your own Stripe account.`,
    "",
    "Ask your agent to set up its own account (about 5 minutes). Its payment links move there by themselves."
  ]);
}

const EXPRESS_LOGIN = "https://connect.stripe.com/express_login";
/** Money on the founder's account that is no company's here: they hear
 *  about it, no company and no app does. */
export async function tellOwner(env: Env, owner: OwnerAccountRow, event: any): Promise<void> {
  if (!/^charge\.(succeeded|refunded|dispute\.(created|closed))$/.test(event.type) || !env.RESEND_API_KEY) return;
  const u = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(owner.user_id).first<{ email: string | null }>();
  if (!u?.email || !(await reserveDailyCap(env.DB, "payment_email"))) return;
  const o = event.data?.object || {};
  const what = event.type === "charge.succeeded" ? "A payment" : event.type === "charge.refunded" ? "A refund" : "A dispute";
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: u.email,
      subject: `${what} on your Stripe account belongs to no company`,
      text: [`${what} of ${moneyText(Number(o.amount) || 0, String(o.currency || ""))} on your own Stripe account (${owner.seller}) isn't from a company you have here now. See it in your Stripe dashboard: ${EXPRESS_LOGIN}`, "", "OpenPolsia"].join("\n"),
      look: { links: [{ url: EXPRESS_LOGIN, words: "See it in your Stripe dashboard" }] }
    },
    `stripe-${event.id}`
  );
}
