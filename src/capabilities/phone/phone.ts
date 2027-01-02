// Phone for companies (research/phone.md), on Twilio, resold: one Twilio
// subaccount per company, made through the API (no browser step per
// company); everything bills to our main account, and we charge the
// company's usage wallet (wallet.ts chargeWallet).
//
// - Turning phone on (the owner passes the gate, enough in the wallet):
//   the subaccount (our Main API key), then with the subaccount's own
//   credentials: voice dialing permissions (inheritance off; our low-risk
//   countries on, everything else and every high-risk range off), the
//   apps' restricted API key (PHONE_KEY_POLICY: calls, conferences,
//   recordings, transcriptions, messages, lookup; never numbers, dialing
//   permissions, accounts, keys, Trust Hub or regulatory), and a daily
//   usage trigger at the company's spend cap. Each step is kept, so a
//   retry continues where it stopped.
// - SMS geo permissions can't be set through the API: subaccounts inherit
//   ours (set once in Twilio's console; research/phone.md).
// - Numbers: search (with our price), buy (the first month charged before
//   buying, given back when Twilio refuses), point at an app, release. The
//   monthly fee is charged again when the month is up (phoneTick).
// - Usage: Twilio's usage records per subaccount and UTC day (less the
//   numbers' fees), charged daily for the last PHONE.meterDays days as a
//   compare-and-set (phone_usage_day), at Twilio's price + 10%
//   (PHONE_MARKUP_BPS; the daily cap and the wallet checks count the same).
//   WhatsApp (whatsapp.ts) is in the same usage: Meta's and Twilio's
//   per-message fees land in the subaccount's totalprice.
// - Stops: today's spend at the daily cap (the usage trigger's callback and
//   the 15-minute check), or the wallet empty: the subaccount is suspended
//   (calls and texts stop; numbers stay) and the founder gets an email.
//   The cap: back the next UTC day. The wallet: back once there is credit
//   again; still empty after PHONE.graceDays, the subaccount is closed
//   (Twilio releases its numbers). A company that left the plan: the same
//   as an empty wallet; a deleted company: closed at once.
import { requireDpa, subprocessor } from "../../platform/subprocessors";
import { noBlockColumn, outsideEuRefusal, outsideEuState } from "../../platform/outside-eu";
import { escapeHtml, type Env } from "../../platform/types";
import { getPlan, passesGate } from "../../platform/plan";
import { CARD_GATE, GATE_GRACE_DAYS } from "../../platform/pricing";
import { seal, open } from "../../platform/secrets";
import { reserveDailyLimit, reserveDailyCap } from "../../platform/caps";
import { companyBrand, brandOf, ALL_BRANDS } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import type { EmailLink } from "../../platform/email-layout";
import { chargeWallet, companyCap, walletNumbers, MICROS, money } from "../payments/wallet";
import { rechargeNow, walletCheck } from "../payments/wallet-stripe";
import { reservePurchase, sendReceipt, settleAgentPurchase } from "../payments/agent-spend";
import { accountsCreds, mainCreds, noNumbers, twilio, twilioList, TwilioError, TWILIO_HOSTS, type TwilioCreds } from "./twilio";
import { dropBrowserKey } from "./phone-browser-key";
import { PHONE_AUTH_NAME, PHONE_KEY_NAME, phoneHookBase, phoneOrigin } from "./phone-keys";
import type { PhoneAppSettings } from "./phone-settings";
import { forgetSocialAccountData } from "../social/social-retention";
import { companyDo } from "../../platform/company-region";
import { alertOwner } from "../../platform/owner-alert";
import { textingLine } from "./texting-line";
import { BUSY, accountPlaces, irelandCreds, wantsIreland, withNumber } from "./phone-region";
import { NO_US_TEXTS, finishNumberRegions, prepareIreland, setNumberRegion } from "./phone-ireland";

/** Our mark-up on Twilio's prices, in basis points: 1000 = 10% (Jan, 7 Dec
 *  2026: every third-party service resold through the platform carries a
 *  default 10%, as our share on Stripe payments). On everything phone
 *  charges: numbers' monthly fees, usage (calls, texts, recordings, and
 *  Twilio's A2P and compliance fees, which come with the usage). Change it
 *  here only. */
export const PHONE_MARKUP_BPS = 1000;

export const PHONE = {
  /** The daily spend cap (USD cents) without a setting, and its bounds */
  dailyCapDefaultCents: 1000,
  dailyCapMinCents: 100,
  dailyCapMaxCents: 20000,
  /** The wallet must have this much available (USD) to turn phone on, buy
   *  a number, or come back after a stop: usage is charged after it happened */
  minWalletUsd: 10,
  maxNumbers: 5,
  buysPerDay: 3,
  searchesPerDay: 200,
  /** Unpaid (wallet empty, plan left) this long: the subaccount is closed */
  graceDays: GATE_GRACE_DAYS,
  /** Usage records read again for this many past days (Twilio's numbers settle late) */
  meterDays: 3,
  /** ... and this many for a company registered for US texting (texting.ts):
   *  the carriers' registration and per-text fees can come later than that */
  textingMeterDays: 35,
  /** Accounts checked per 15-minute tick (today's spend) */
  checksPerTick: 500,
  /** Calls still running aren't in Twilio's usage until they end: each
   *  counts at this much a minute (USD, above Twilio's dearest ordinary
   *  rates in our countries) against the cap and the wallet */
  inFlightUsdPerMinute: 0.25,
  /** A call running longer than this is ended (minutes) */
  maxCallMinutes: 120,
  /** More calls at once than this: phone stops for the day (cap) */
  maxConcurrentCalls: 20
} as const;

/** Voice: countries whose ordinary numbers a subaccount may call (Twilio's
 *  low-risk ranges); every other country and every high-risk range off. */
export const PHONE_DIAL_COUNTRIES = ["US", "CA", "GB", "IE", "NL", "BE", "LU", "DE", "AT", "CH", "FR", "ES", "PT", "IT", "DK", "SE", "NO", "FI", "AU", "NZ"];

/**
 * What the apps' restricted key may do (Twilio's permission names; at
 * most 100). Allowed: calls, recordings, conferences, queues,
 * transcriptions and Conversation Intelligence, call insights, messages,
 * Lookup, usage and alerts (read). Left out, so refused: phone numbers
 * (search, buy, update, release; also sip.emergency-addresses, which
 * releases numbers), outgoing caller IDs beyond reading, SIP and trunks,
 * messaging services and A2P, accounts, API keys, webhooks settings,
 * dialing permissions and Trust Hub (no permission names exist for these).
 * Twilio refused calls.notifications, intelligence.operators-results and
 * intelligence.operators.prebuilt live (7 Dec 2026), so they aren't here;
 * createAppKey keeps every group Twilio takes should another one go.
 */
export const PHONE_KEY_POLICY: string[] = [
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/voice/calls/${v}`),
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/voice/calls.recordings/${v}`),
  "/twilio/voice/request-inspector/read",
  ...["read", "list", "update"].map((v) => `/twilio/voice/conferences/${v}`),
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/voice/conferences.participants/${v}`),
  ...["list", "update"].map((v) => `/twilio/voice/conferences.recordings/${v}`),
  ...["read", "list", "delete"].map((v) => `/twilio/voice/recordings/${v}`),
  ...["read", "list", "delete"].map((v) => `/twilio/voice/transcriptions/${v}`),
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/voice/queues/${v}`),
  ...["read", "list", "update"].map((v) => `/twilio/voice/queues.member/${v}`),
  "/twilio/voice/twiml.apps/read",
  ...["read", "list"].map((v) => `/twilio/voice/outgoing-caller-ids/${v}`),
  ...["create", "read", "list", "delete"].map((v) => `/twilio/voice/intelligence.transcripts/${v}`),
  "/twilio/voice/intelligence.transcript-sentences/read",
  "/twilio/voice/intelligence.transcript-media/read",
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/voice/intelligence.services/${v}`),
  ...["read", "list"].map((v) => `/twilio/voice/intelligence.operators/${v}`),
  ...["read", "list"].map((v) => `/twilio/voice/insights.call.summaries/${v}`),
  "/twilio/voice/insights.call.events/list",
  "/twilio/voice/insights.call.metrics/list",
  ...["create", "read", "list", "update", "delete"].map((v) => `/twilio/messaging/messages/${v}`),
  ...["list", "read", "delete"].map((v) => `/twilio/messaging/messages.media/${v}`),
  "/twilio/messaging/messages.feedback/create",
  "/twilio/lookup/phone-numbers/read",
  "/twilio/billing/usage/read",
  ...["read", "list"].map((v) => `/twilio/monitor/alerts/${v}`)
];
/** When Twilio refuses a name of the full policy: the core (calls,
 *  recordings, conferences, messages, lookup), names confirmed in Twilio's
 *  own examples and lists. */
export const PHONE_KEY_POLICY_CORE: string[] = PHONE_KEY_POLICY.filter((p) => /\/(calls|calls\.recordings|conferences|conferences\.participants|recordings|transcriptions|messages|messages\.media)\/|\/lookup\//.test(p));

export const DAY_MS = 86_400_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Twilio's price (USD, a string or number) with our mark-up, in micro-dollars. */
export function priceMicros(usd: unknown): number {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round((n * MICROS * (10_000 + PHONE_MARKUP_BPS)) / 10_000);
}

/** Twilio's price (USD) with our mark-up (USD): what the company pays. */
export const withMarkup = (usd: number): number => (usd * (10_000 + PHONE_MARKUP_BPS)) / 10_000;

// ---------- Setup ----------

export type PhoneEnv = Pick<
  Env,
  "DB" | "COMPANY_DO" | "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL" | "LOCAL_DEV" | "RESEND_API_KEY" | "ADMIN_EMAILS" | "TWILIO_ACCOUNT_SID" | "TWILIO_API_KEY_SID" | "TWILIO_API_KEY_SECRET" | "TWILIO_AUTH_TOKEN" | "TWILIO_IE1_AUTH_TOKEN" | "TWILIO_PRIMARY_PROFILE_SID"
> &
  Partial<Env>;

export interface PhoneAccountRow {
  company_id: string;
  user_id: string;
  account_sid: string | null;
  auth_token_sealed: string | null;
  key_sid: string | null;
  key_secret_sealed: string | null;
  trigger_sid: string | null;
  dialing_set: number;
  status: "setup" | "active" | "suspended" | "closed";
  suspend_reason: string | null;
  suspended_at: string | null;
  /** Paused by the rule before the block, while another reason is in suspend_reason (migration 0218): pausedByOldRule */
  eu_paused_at?: string | null;
  daily_cap_cents: number;
  warned_at: string | null;
  checked_at: string | null;
  /** phone_account.user_id as stored (user_id is the company's owner now) */
  paid_by?: string;
  created_at: string;
  updated_at: string;
}

export interface PhoneNumberRow {
  sid: string;
  company_id: string;
  number: string;
  country: string;
  type: string;
  app: string | null;
  monthly_micros: number;
  paid_until: string;
  release_after: string | null;
  released_at: string | null;
  /** Where its calls and texts are handled: null (the US) or Ireland, since
   *  region_at; region_due: a move not finished (phone-ireland.ts) */
  voice_region?: "ie1" | null;
  text_region?: "ie1" | null;
  region_at?: string | null;
  region_due?: "ie1" | "us1" | null;
  text_choice?: "ie1" | "us1" | null;
  /** What the founder calls it (phone-name.ts) */
  name?: string | null;
  created_at: string;
  updated_at: string;
}

/** Phone is set up on the platform (our Twilio key). */
export function phoneConfigured(env: PhoneEnv): boolean {
  return !!mainCreds(env);
}

/** phone_account's columns, with user_id the company's owner now: after an
 *  ownership transfer (members.ts) the new owner's wallet pays, never the
 *  one who turned phone on. */
const ACCOUNT_COLS = `a.*, a.user_id AS paid_by, COALESCE((SELECT c.user_id FROM "company" c WHERE c.id = a.company_id), a.user_id) AS user_id`;

export async function phoneAccount(db: D1Database, companyId: string): Promise<PhoneAccountRow | null> {
  return db.prepare(`SELECT ${ACCOUNT_COLS} FROM phone_account a WHERE a.company_id = ?`).bind(companyId).first<PhoneAccountRow>();
}

/** The open account with this SID, whichever company has it (a request that
 *  still names the company it moved from: phone-hook.ts). */
export async function phoneAccountBySid(db: D1Database, sid: string): Promise<PhoneAccountRow | null> {
  return db.prepare(`SELECT ${ACCOUNT_COLS} FROM phone_account a WHERE a.account_sid = ? AND a.status != 'closed'`).bind(sid).first<PhoneAccountRow>();
}

export async function liveNumbers(db: D1Database, companyId: string): Promise<PhoneNumberRow[]> {
  const { results } = await db.prepare(`SELECT * FROM phone_number WHERE company_id = ? AND released_at IS NULL ORDER BY created_at`).bind(companyId).all<PhoneNumberRow>();
  return results ?? [];
}

/** The subaccount's own credentials (its SID and auth token), or null. The US
 *  ones: for the account, its numbers, usage and registrations, which all
 *  regions share, and for WhatsApp. Calls and texts: phone-region.ts too. */
export async function subCreds(env: PhoneEnv, row: PhoneAccountRow): Promise<TwilioCreds | null> {
  if (!row.account_sid || !row.auth_token_sealed) return null;
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, PHONE_AUTH_NAME, row.auth_token_sealed);
  return token ? { user: row.account_sid, pass: token } : null;
}

/** The subaccount's auth token (webhook signatures), or null. */
export async function subAuthToken(env: PhoneEnv, row: PhoneAccountRow): Promise<string | null> {
  return (await subCreds(env, row))?.pass ?? null;
}

const acct = (sid: string) => `${TWILIO_HOSTS.api}/Accounts/${sid}`;

/** The company's owner passes the gate (pricing.ts). */
async function eligible(env: PhoneEnv, companyId: string): Promise<{ ok: true; company: { id: string; user_id: string; name: string } } | { ok: false; error: string }> {
  const company = await env.DB.prepare(`SELECT id, user_id, name FROM "company" WHERE id = ?`)
    .bind(companyId)
    .first<{ id: string; user_id: string; name: string }>();
  if (!company) return { ok: false, error: "No such company." };
  if (!passesGate(await getPlan(env as Env, company.user_id))) return { ok: false, error: `Phone needs ${CARD_GATE}.` };
  return { ok: true, company };
}

export async function availableUsd(db: D1Database, userId: string): Promise<number> {
  return (await walletNumbers(db, userId)).available / MICROS;
}

const walletShort = (have: number, need: number) =>
  `The usage wallet has ${money(Math.max(0, have))} available; phone needs at least ${money(need)} there (calls and texts are charged after they happen). Add credit with walletSettings topUp (or walletSettings autoRecharge), then try again.`;

/** Tell the company DO that its phone key changed (apps.ts phoneChanged). */
export async function notifyPhoneChanged(env: PhoneEnv, companyId: string): Promise<void> {
  try {
    await companyDo(env, companyId).fetch(new Request("https://do/phone/changed", { method: "POST" }));
  } catch (e) {
    console.error("phone: company not told", String(e).slice(0, 200));
  }
}

async function update(db: D1Database, companyId: string, sets: Record<string, unknown>, now = Date.now()): Promise<void> {
  const keys = Object.keys(sets);
  await db
    .prepare(`UPDATE phone_account SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE company_id = ?`)
    .bind(...keys.map((k) => sets[k] ?? null), nowIso(now), companyId)
    .run();
}

/** The same by the account, for what waits on Twilio in between: it may
 *  move to another company meanwhile (phone-move.ts). Nothing sealed here:
 *  that is for one company (rotateAppKey). Answers the company it is in
 *  now (null: the row is gone). */
async function updateAccount(db: D1Database, row: PhoneAccountRow, sets: Record<string, unknown>, now = Date.now()): Promise<string | null> {
  const keys = Object.keys(sets);
  const r = await db
    .prepare(`UPDATE phone_account SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE ${row.account_sid ? "account_sid" : "company_id"} = ? RETURNING company_id`)
    .bind(...keys.map((k) => sets[k] ?? null), nowIso(now), row.account_sid ?? row.company_id)
    .first<{ company_id: string }>();
  return r?.company_id ?? null;
}

/** Paused by the rule before 28 Dec 2026 ("eu", never set anymore), also
 *  while its wallet or card is what stops it now: only turning phone on again
 *  starts it (enablePhone), never a top-up, a card or a release. */
export const pausedByOldRule = (row: PhoneAccountRow | null | undefined): boolean => row?.status === "suspended" && row.suspend_reason !== "admin" && (row.suspend_reason === "eu" || !!row.eu_paused_at);

/** An account's live numbers, wherever it is now */
const NUMBERS_OF = `company_id = (SELECT company_id FROM phone_account WHERE account_sid = ?) AND released_at IS NULL`;

/**
 * Turn phone on for a company, or finish a setup that stopped half-way:
 * each step is skipped when it was done before. Answers the account's
 * status, or an error.
 */
export async function enablePhone(env: PhoneEnv, companyId: string, now = Date.now()): Promise<{ ok: true; row: PhoneAccountRow } | { ok: false; error: string }> {
  const main = mainCreds(env);
  // The Accounts resource: the main account's own token when set (only it
  // gets a subaccount's auth token back), else the Main key
  const owner = accountsCreds(env);
  if (!main || !owner) return { ok: false, error: "Phone isn't available yet." };
  // A company that holds customer data: Twilio only with a DPA (subprocessors.ts)
  const noDpa = await requireDpa(env.DB, companyId, "twilio");
  if (noDpa) return { ok: false, error: noDpa };
  // An EU company whose owner blocks phone (outside-eu.ts)
  const outside = await outsideEuRefusal(env.DB, companyId, "phone");
  if (outside) return { ok: false, error: outside };
  const el = await eligible(env, companyId);
  if (!el.ok) return el;
  let row = await phoneAccount(env.DB, companyId);
  // Paused by the rule before the block: on again by this call only. A short
  // wallet is said and changes nothing (no countdown to the numbers' release starts)
  const paused = pausedByOldRule(row);
  if (!row || paused || row.status === "setup" || row.status === "closed") {
    const have = await availableUsd(env.DB, el.company.user_id);
    if (have < PHONE.minWalletUsd) return { ok: false, error: walletShort(have, PHONE.minWalletUsd) };
  }
  if (row?.status === "closed" && row.suspend_reason === "admin") return { ok: false, error: "Phone was stopped by OpenPolsia support for this company. Ask support to open it again." };
  if (row?.status === "closed") {
    // Closed before (by the founder, or unpaid past the grace: its email
    // says "turn phone on again"): a new subaccount, from the start. The
    // old one's last days were charged when it closed; its day rows go, so
    // the new subaccount's days are charged from zero (the ledger's refs
    // carry the subaccount, so they don't meet the old ones)
    // One batch: the day rows go only with the reset (and never half)
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM phone_usage_day WHERE company_id = ? AND EXISTS (SELECT 1 FROM phone_account WHERE company_id = ? AND status = 'closed' AND COALESCE(suspend_reason, '') != 'admin')`).bind(companyId, companyId),
      env.DB.prepare(
        `UPDATE phone_account SET account_sid = NULL, auth_token_sealed = NULL, key_sid = NULL, key_secret_sealed = NULL, trigger_sid = NULL, dialing_set = 0,
           status = 'setup', suspend_reason = NULL, suspended_at = NULL, warned_at = NULL, checked_at = NULL, user_id = ?2, updated_at = ?3
         WHERE company_id = ?1 AND status = 'closed' AND COALESCE(suspend_reason, '') != 'admin'`
      ).bind(companyId, el.company.user_id, nowIso(now))
    ]);
    row = await phoneAccount(env.DB, companyId);
    if (!row || row.status === "closed") return { ok: false, error: "Phone is being set up already; try again in a few minutes." };
  }
  if (!row) {
    await env.DB.prepare(`INSERT OR IGNORE INTO phone_account (company_id, user_id, status, daily_cap_cents, created_at, updated_at) VALUES (?, ?, 'setup', ?, ?, ?)`)
      .bind(companyId, el.company.user_id, PHONE.dailyCapDefaultCents, nowIso(now), nowIso(now))
      .run();
    row = (await phoneAccount(env.DB, companyId))!;
  }
  try {
    // 1. The subaccount, and its auth token
    if (!row.account_sid || row.account_sid.startsWith("pending:")) {
      // One maker at a time (two calls at once would make two
      // subaccounts): a claim on the row, taken over after 5 minutes
      const claim = await env.DB.prepare(
        `UPDATE phone_account SET account_sid = 'pending:' || company_id, updated_at = ?2
          WHERE company_id = ?1 AND (account_sid IS NULL OR (account_sid = 'pending:' || company_id AND updated_at < ?3))`
      )
        .bind(companyId, nowIso(now), nowIso(now - 5 * 60_000))
        .run();
      if (!claim.meta?.changes) return { ok: false, error: "Phone is being set up already; try again in a few minutes." };
      let a: any;
      try {
        // One made before whose answer was lost: found by its name (under
        // either brand: a company's brand may differ from when it was made),
        // not made twice
        const name = await subaccountName(env, companyId);
        a = await findSubaccount(owner, companyId);
        // (one that moved to another company may still have this one's name)
        if (a && (await env.DB.prepare(`SELECT 1 AS x FROM phone_account WHERE account_sid = ?`).bind(a.sid).first())) a = null;
        if (!a) a = await twilio(owner, "POST", `${TWILIO_HOSTS.api}/Accounts.json`, { FriendlyName: name });
        if (!/^AC[0-9a-f]{32}$/.test(String(a?.sid))) throw new TwilioError(500, null, "Twilio made no subaccount.");
      } catch (e) {
        await env.DB.prepare(`UPDATE phone_account SET account_sid = NULL WHERE company_id = ? AND account_sid = 'pending:' || company_id`).bind(companyId).run();
        throw e;
      }
      // Its SID kept at once; its token too when Twilio gave it (never to an API key)
      await update(env.DB, companyId, { account_sid: a.sid, auth_token_sealed: a.auth_token ? await seal(env.BETTER_AUTH_SECRET, companyId, PHONE_AUTH_NAME, a.auth_token) : null }, now);
      row = (await phoneAccount(env.DB, companyId))!;
    }
    let creds = await subCreds(env, row);
    if (!creds) {
      // No token yet, or it can't be opened after a rotated platform
      // secret: the account read again (Twilio blanks the token for API keys)
      const a = await twilio(owner, "GET", `${acct(row.account_sid!)}.json`);
      if (!a?.auth_token) {
        console.error("phone: no subaccount auth token", companyId, env.TWILIO_AUTH_TOKEN ? "with the main token" : "TWILIO_AUTH_TOKEN unset");
        throw new TwilioError(500, null, "Twilio gave no auth token for the subaccount (the platform needs the main account's auth token).");
      }
      await update(env.DB, companyId, { auth_token_sealed: await seal(env.BETTER_AUTH_SECRET, companyId, PHONE_AUTH_NAME, a.auth_token) }, now);
      row = (await phoneAccount(env.DB, companyId))!;
      creds = (await subCreds(env, row))!;
    }
    // 2. Voice dialing permissions: its own, ours only
    if (!row.dialing_set) {
      await setDialingPermissions(creds);
      await update(env.DB, companyId, { dialing_set: 1 }, now);
    }
    // ... and an EU company's account in Ireland, with the same ones (a paused
    // one's own token is refused: its next number does it, prepareIreland)
    if (row.status !== "suspended" && (await wantsIreland(env, companyId))) await prepareIreland(env, creds);
    // 3. The apps' restricted key
    if (!row.key_sid) {
      const key = await createAppKey(creds, companyId);
      await update(env.DB, companyId, { key_sid: key.sid, key_secret_sealed: await seal(env.BETTER_AUTH_SECRET, companyId, PHONE_KEY_NAME, key.secret) }, now);
      await notifyPhoneChanged(env, companyId);
    }
    // 4. The daily spend cap's usage trigger
    if (!row.trigger_sid) {
      const sid = await createCapTrigger(env, creds, companyId, row.daily_cap_cents);
      await update(env.DB, companyId, { trigger_sid: sid }, now);
    }
    if (row.status === "setup") await update(env.DB, companyId, { status: "active" }, now);
  } catch (e) {
    console.error("phone: setup stopped", companyId, String((e as Error)?.message || e).slice(0, 300));
    return { ok: false, error: `Setting up phone stopped: ${String((e as Error)?.message || e).slice(0, 300)} Try again; it continues where it stopped.` };
  }
  if (paused) {
    // Asked for now: from here as a phone whose block was just lifted
    await updateAccount(env.DB, row, { suspend_reason: "block", ...(row.eu_paused_at ? { eu_paused_at: null } : {}) }, now);
    // Another limit (the day's, the month's) is on the row and in the view then
    if (!(await resumeForEu(env, companyId, now)) && (await phoneAccount(env.DB, companyId))?.suspend_reason === "block") return { ok: false, error: "Phone didn't start yet: Twilio didn't answer. It's tried again within 15 minutes." };
  }
  return { ok: true, row: (await phoneAccount(env.DB, companyId))! };
}

const subaccountName = async (env: PhoneEnv, companyId: string) => `${(await companyBrand(env.DB, companyId)).name} company ${companyId}`.slice(0, 64);

/** The subaccount's name at Twilio, as the company that has it now (a move). */
export async function nameSubaccount(env: PhoneEnv, companyId: string): Promise<void> {
  const owner = accountsCreds(env);
  const row = await phoneAccount(env.DB, companyId);
  if (owner && row?.account_sid) await twilio(owner, "POST", `${acct(row.account_sid)}.json`, { FriendlyName: await subaccountName(env, companyId) });
}

/** The company's subaccount at Twilio (not closed), by its SID or by the
 *  name it was made with under any brand ("<brand> company <id>"); the
 *  list's entries carry the auth token. */
async function findSubaccount(main: TwilioCreds, companyId: string, sid?: string): Promise<any | null> {
  let found: any = null;
  for (const brand of ALL_BRANDS) {
    const name = `${brand.name} company ${companyId}`.slice(0, 64);
    const list = await twilioList(main, `${TWILIO_HOSTS.api}/Accounts.json`, "accounts", { FriendlyName: name, PageSize: 20 }, 20);
    const hit = list.find((x) => x?.status !== "closed" && (sid ? x?.sid === sid : x?.friendly_name === name));
    if (hit?.sid) {
      found = hit;
      break;
    }
  }
  return found;
}

/** Inheritance off; our countries' ordinary numbers on, every high-risk
 *  range off; every other country that has anything on: off. */
export async function setDialingPermissions(creds: TwilioCreds): Promise<void> {
  await twilio(creds, "POST", `${TWILIO_HOSTS.voice}/Settings`, { DialingPermissionsInheritance: false });
  // Every country Twilio lists (one entry can stand for several: the US
  // entry covers Canada too, under +1, and Twilio has no CA entry): ours
  // on for ordinary numbers, the rest and every high-risk range off; only
  // the entries that need a change
  const ours = new Set(PHONE_DIAL_COUNTRIES);
  const all = await twilioList(creds, `${TWILIO_HOSTS.voice}/DialingPermissions/Countries`, "content", { PageSize: 250 }, 1000);
  const updates: { iso_code: string; low_risk_numbers_enabled: boolean; high_risk_special_numbers_enabled: boolean; high_risk_tollfraud_numbers_enabled: boolean }[] = [];
  for (const c of all) {
    const iso = String(c?.iso_code || "").toUpperCase();
    if (!iso) continue;
    const want = ours.has(iso);
    if (c.low_risk_numbers_enabled === want && !c.high_risk_special_numbers_enabled && !c.high_risk_tollfraud_numbers_enabled) continue;
    updates.push({ iso_code: iso, low_risk_numbers_enabled: want, high_risk_special_numbers_enabled: false, high_risk_tollfraud_numbers_enabled: false });
  }
  for (let i = 0; i < updates.length; i += 50) {
    await twilio(creds, "POST", `${TWILIO_HOSTS.voice}/DialingPermissions/BulkCountryUpdates`, { UpdateRequest: JSON.stringify(updates.slice(i, i + 50)) });
  }
}

/** The apps' restricted key in the subaccount (its own credentials). A
 *  policy Twilio refuses (a permission name it doesn't know) falls back
 *  to the core list. */
export async function createAppKey(creds: TwilioCreds, companyId: string): Promise<{ sid: string; secret: string; policy: "full" | "core" }> {
  const make = (allow: string[]) =>
    twilio(creds, "POST", `${TWILIO_HOSTS.iam}/Keys`, { AccountSid: creds.user, FriendlyName: `apps ${companyId}`.slice(0, 64), KeyType: "restricted", Policy: JSON.stringify({ allow }) });
  let policy: "full" | "core" = "full";
  let k: any;
  try {
    k = await make(PHONE_KEY_POLICY);
  } catch (e) {
    if (!(e instanceof TwilioError) || e.status !== 400) throw e;
    // Twilio may have made the key before refusing its policy: deleted
    const half = /SK[0-9a-f]{32}/.exec(e.message)?.[0];
    if (half) await twilio(creds, "DELETE", `${TWILIO_HOSTS.iam}/Keys/${half}`).catch(() => {});
    policy = "core";
    k = await make(PHONE_KEY_POLICY_CORE);
    // Then each group of the rest added on its own: what Twilio takes stays
    let allow = [...PHONE_KEY_POLICY_CORE];
    const groups = new Map<string, string[]>();
    for (const p of PHONE_KEY_POLICY.filter((p) => !allow.includes(p))) {
      const g = p.split("/").slice(0, 4).join("/");
      groups.set(g, [...(groups.get(g) || []), p]);
    }
    const refused: string[] = [];
    let lastOk = true;
    for (const [g, list] of groups) {
      try {
        await twilio(creds, "POST", `${TWILIO_HOSTS.iam}/Keys/${k.sid}`, { Policy: JSON.stringify({ allow: [...allow, ...list] }) });
        allow = [...allow, ...list];
        lastOk = true;
      } catch (err) {
        if (!(err instanceof TwilioError) || err.status !== 400) throw err;
        refused.push(g);
        lastOk = false;
      }
    }
    // A refused update may have left the key as it was or not: set what holds
    if (!lastOk) await twilio(creds, "POST", `${TWILIO_HOSTS.iam}/Keys/${k.sid}`, { Policy: JSON.stringify({ allow }) });
    console.error("phone: key policy refused by Twilio for", refused.join(" "));
  }
  if (!k?.sid || !k?.secret) throw new TwilioError(500, null, "Twilio made no key.");
  return { sid: k.sid, secret: k.secret, policy };
}

/** A new restricted key for the apps (a leaked one): the new one made and
 *  given to the apps first, then the old one deleted at Twilio. Sealed for
 *  the company the account is in when it is saved; not saved: the new one
 *  is deleted and the old one stays. The key for calls in the browser
 *  ends with it; not ok when that failed, though the apps' key is new. */
export async function rotateAppKey(env: PhoneEnv, companyId: string, now = Date.now()): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status !== "active" || !row.key_sid) return { ok: false, error: "Phone isn't on (and active) for this company." };
  const creds = await subCreds(env, row);
  if (!creds) return { ok: false, error: "Phone's credentials couldn't be read." };
  try {
    const key = await createAppKey(creds, companyId);
    let at: string | null = null;
    for (let i = 0; i < 3 && !at; i++) {
      const co = (await phoneAccountBySid(env.DB, creds.user))?.company_id;
      if (!co) break;
      const r = await env.DB.prepare(`UPDATE phone_account SET key_sid = ?1, key_secret_sealed = ?2, updated_at = ?3 WHERE account_sid = ?4 AND company_id = ?5 AND key_sid = ?6`)
        .bind(key.sid, await seal(env.BETTER_AUTH_SECRET, co, PHONE_KEY_NAME, key.secret), nowIso(now), creds.user, co, row.key_sid)
        .run();
      if (r.meta?.changes) at = co;
    }
    if (!at) {
      await twilio(creds, "DELETE", `${TWILIO_HOSTS.iam}/Keys/${key.sid}`).catch((e) => console.error("phone: new key not deleted", String(e).slice(0, 200)));
      return { ok: false, error: "Phone changed meanwhile: the old key stays. Try again." };
    }
    await notifyPhoneChanged(env, at);
    await twilio(creds, "DELETE", `${TWILIO_HOSTS.iam}/Keys/${row.key_sid}`).catch((e) => console.error("phone: old key not deleted", String(e).slice(0, 200)));
    // Calls in the browser: their tokens end too
    const ie = await irelandCreds(env, creds.user).catch(() => undefined);
    if (![await dropBrowserKey(env, creds), ie === null || (!!ie && (await dropBrowserKey(env, ie)))].every(Boolean)) return { ok: false, error: "The apps have a new phone key, but the key for calls in the browser couldn't be ended: pages that are open on /call may still call. Rotate again in a minute." };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e).slice(0, 300) };
  }
  return { ok: true };
}

/** The switch "Only use providers with a data processing agreement" was turned on
 *  (customer-data.ts) while Twilio has no DPA with us: the apps' key is
 *  replaced at Twilio, so one an app kept (a warm sandbox, its own storage)
 *  stops working; the new one reaches no app while the switch is on
 *  (apps.ts phoneKey). No phone, or no key: nothing to do. */
export async function phoneOffForCustomerData(env: PhoneEnv, companyId: string): Promise<{ rotated: boolean; error?: string }> {
  if (subprocessor("twilio").dpa) return { rotated: false };
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status !== "active" || !row.key_sid) return { rotated: false };
  const r = await rotateAppKey(env, companyId);
  if (!r.ok) console.error("phone: key not rotated for customer data", companyId, r.error.slice(0, 200));
  return r.ok ? { rotated: true } : { rotated: false, error: r.error };
}

const triggerUrl = async (env: PhoneEnv, companyId: string) => `${await phoneOrigin(env, companyId)}/api/phone/${encodeURIComponent(companyId)}/_trigger`;

/** The daily usage trigger at the cap: Twilio calls us when today's spend
 *  reaches it (phone-hook.ts suspends after checking). Twilio counts its
 *  own prices, the cap ours (with the mark-up): the trigger at the cap less
 *  the mark-up, rounded up to the cent, so a trigger that fires always
 *  finds our spend at the cap (at most about a cent past it). */
async function createCapTrigger(env: PhoneEnv, creds: TwilioCreds, companyId: string, capCents: number): Promise<string> {
  const t = await twilio(creds, "POST", `${acct(creds.user)}/Usage/Triggers.json`, {
    UsageCategory: "totalprice",
    TriggerBy: "price",
    TriggerValue: (Math.ceil((capCents * 10_000) / (10_000 + PHONE_MARKUP_BPS)) / 100).toFixed(2),
    Recurring: "daily",
    CallbackUrl: await triggerUrl(env, companyId),
    CallbackMethod: "POST",
    FriendlyName: "daily spend cap"
  });
  if (!t?.sid) throw new TwilioError(500, null, "Twilio made no usage trigger.");
  return t.sid;
}

/** A new daily cap (cents): the row, and the trigger made again (a
 *  trigger's value can't be changed). Lower or higher at once. */
export async function setDailyCap(env: PhoneEnv, companyId: string, cents: number, now = Date.now()): Promise<{ ok: true; capUsd: number } | { ok: false; error: string }> {
  if (!Number.isInteger(cents) || cents < PHONE.dailyCapMinCents || cents > PHONE.dailyCapMaxCents) {
    return { ok: false, error: `The daily cap is ${money(PHONE.dailyCapMinCents / 100)} to ${money(PHONE.dailyCapMaxCents / 100)}.` };
  }
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status === "closed") return { ok: false, error: "Phone isn't on for this company." };
  // Never above the company's monthly wallet cap, which only the founder's
  // own click raises (setWalletCap): an agent can't lift phone's spending alone
  const monthCap = await companyCap(env.DB, companyId);
  if (cents > Math.round(monthCap * 100)) {
    return { ok: false, error: `The daily cap can't be above the company's monthly wallet cap (${money(monthCap)}): raise that first with walletSettings limits (a confirm link for the founder).` };
  }
  await updateAccount(env.DB, row, { daily_cap_cents: cents }, now);
  const creds = await subCreds(env, row);
  if (creds && row.trigger_sid) {
    try {
      await twilio(creds, "DELETE", `${acct(creds.user)}/Usage/Triggers/${row.trigger_sid}.json`);
    } catch (e) {
      if (!(e instanceof TwilioError && e.status === 404)) console.error("phone: old trigger not deleted", String(e).slice(0, 200));
    }
    const at = (await updateAccount(env.DB, row, { trigger_sid: null }, now)) ?? companyId;
    try {
      await updateAccount(env.DB, row, { trigger_sid: await createCapTrigger(env, creds, at, cents) }, now);
    } catch (e) {
      // The 15-minute check still holds the cap; enablePhone makes it again
      console.error("phone: trigger not made", String(e).slice(0, 200));
    }
  }
  return { ok: true, capUsd: cents / 100 };
}

// ---------- Suspend, resume, close ----------

async function ownerOf(db: D1Database, userId: string): Promise<{ email: string; brand: ReturnType<typeof brandOf> } | null> {
  const u = await db.prepare(`SELECT email, brand FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null; brand: string | null }>();
  return u?.email ? { email: u.email, brand: brandOf(u.brand) } : null;
}

/** False: it didn't go out (today's emails are used up, or the sender failed), so another time can. */
export async function emailOwner(env: PhoneEnv, row: Pick<PhoneAccountRow, "user_id" | "company_id">, subject: string, lines: string[], key: string, links?: EmailLink[]): Promise<boolean> {
  const to = await ownerOf(env.DB, row.user_id);
  if (!to || !env.RESEND_API_KEY) return true; // nobody to mail
  if (!(await reserveDailyCap(env.DB, "usage_email"))) return false;
  const company = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(row.company_id).first<{ name: string }>();
  return sendPlatformEmail(
    env.RESEND_API_KEY,
    { to: to.email, subject: `${subject}${company?.name ? ` (${company.name})` : ""}`, text: ["Hi,", "", ...lines, "", "OpenPolsia"].join("\n"), brand: to.brand, ...(links ? { look: { links } } : {}) },
    key
  );
}

/** Suspend the subaccount (calls and texts stop at once; calls in
 *  progress are ended), and tell the founder. A stop for the wallet or the
 *  plan starts the grace period: the numbers are released after it. */
export async function suspendPhone(env: PhoneEnv, companyId: string, reason: "cap" | "month" | "block" | "wallet" | "plan" | "admin", now = Date.now()): Promise<boolean> {
  const main = mainCreds(env);
  const row = await phoneAccount(env.DB, companyId);
  if (!main || !row?.account_sid || row.status === "closed") return false;
  // A setup not finished (enablePhone): not stopped for the EU switch, so
  // lifting it can't make it active without the rest of the setup
  if (reason === "block" && row.status === "setup") return false;
  // A stronger reason replaces a weaker one (cap < month < block < wallet < plan < admin).
  // block: an EU company whose owner blocks AI and phone outside the EU
  // (outside-eu.ts): back once they lift the block (checkAccount, resumeForEu).
  // eu: paused by the rule before 28 Dec 2026, never set anymore: only turning
  // phone on again ends it (enablePhone), so that release starts no phone by
  // itself. Another reason keeps it next to it (eu_paused_at, pausedByOldRule).
  // Any other reason replaces these two, as a first stop (its grace from now):
  // every way back checks the switch again before it resumes
  const rank = { cap: 1, month: 2, eu: 3, block: 3, wallet: 4, plan: 5, admin: 6 } as Record<string, number>;
  const wasEu = row.status === "suspended" && (row.suspend_reason === "eu" || row.suspend_reason === "block");
  if (row.status === "suspended" && !wasEu && (rank[row.suspend_reason || ""] || 0) >= rank[reason]) return false;
  if (wasEu && reason === "block") return false;
  const firstStop = row.status !== "suspended" || wasEu;
  const old = pausedByOldRule(row) && reason !== "admin";
  const record = async (): Promise<string> => {
    // (Its own write: before migration 0218 the stop itself still counts)
    if (old && !row.eu_paused_at) {
      await updateAccount(env.DB, row, { eu_paused_at: nowIso(now) }, now).catch((e) => {
        if (!noBlockColumn(e)) throw e;
      });
    }
    const at = (await updateAccount(env.DB, row, { status: "suspended", suspend_reason: reason, suspended_at: firstStop ? nowIso(now) : row.suspended_at }, now)) ?? companyId;
    if (reason === "wallet" || reason === "plan") {
      await env.DB.prepare(`UPDATE phone_number SET release_after = COALESCE(release_after, ?), updated_at = ? WHERE ${NUMBERS_OF}`)
        .bind(nowIso(now + PHONE.graceDays * DAY_MS), nowIso(now), row.account_sid)
        .run();
    }
    return at;
  };
  let at: string;
  if (await inIreland(env, row.account_sid)) {
    // Our record first: from then on its apps' requests are refused
    // (phoneApi) and its calls hung up (phone-hook.ts), so nothing new begins
    // while its calls are ended, and none needs ending once Twilio refuses its
    // own token. What Twilio doesn't do now, the next check does (settlePhones)
    at = await record();
    await settleStatus(env, row, now).catch((e) => console.error("phone: suspend failed", companyId, noNumbers(e)));
    if (row.status === "suspended") await endCalls(env, row); // paused already: one that came through before
  } else {
    // Calls still running go on after a suspension: end them first (and
    // once more after, for any that started in between)
    const creds = await subCreds(env, row);
    if (creds) await endCalls(env, row);
    try {
      await twilio(accountsCreds(env) || main, "POST", `${acct(row.account_sid)}.json`, { Status: "suspended" });
    } catch (e) {
      console.error("phone: suspend failed", companyId, String(e).slice(0, 200));
      return false;
    }
    if (creds) await endCalls(env, row);
    at = await record();
  }
  const releaseDay = dayOf(now + PHONE.graceDays * DAY_MS);
  const lines =
    old && (reason === "wallet" || reason === "plan")
      ? [
          `Your company's phone is off already, since an earlier setting. Its numbers still cost a monthly fee, and ${reason === "wallet" ? "your usage wallet is empty" : "there is no saved card with a monthly top-up or auto-recharge anymore"}.`,
          `${reason === "wallet" ? "Add credit (ask your AI for a top-up link, or turn on auto-recharge)" : "Add one on the billing page"} to keep the numbers: else they are released on ${releaseDay} and can't be got back. This doesn't start the phone: for that, ask your AI to turn it on (setupPhone on).`
        ]
    : reason === "block"
      ? [
          "Calls, texts and WhatsApp of your company's phone stopped: AI and phone services outside the EU are blocked for it.",
          "They start again within 15 minutes once you turn the block off on the company's page (Stricter privacy). The numbers stay, and their monthly fees go on."
        ]
      : reason === "cap"
      ? [`Calls and texts of your company's phone stopped for today: it reached its daily spend cap (${money(row.daily_cap_cents / 100)}). They start again tomorrow (UTC) by themselves.`, "To change the cap, ask your AI (setupPhone cap)."]
      : reason === "month"
        ? ["Calls and texts of your company's phone stopped for this month: they reached the company's monthly wallet cap.", "They start again next month, or within 15 minutes once you raise the cap (ask your AI: walletSettings limits gives you a confirm link)."]
      : reason === "wallet"
        ? [
            "Calls and texts of your company's phone stopped: your usage wallet is empty.",
            `Add credit (ask your AI for a top-up link, or turn on auto-recharge) and they start again within 15 minutes. If the wallet is still empty on ${releaseDay}, the company's phone numbers are released and can't be got back.`
          ]
        : reason === "plan"
          ? [
              "Calls and texts of your company's phone stopped: there is no saved card with a monthly top-up or auto-recharge anymore.",
              `Add one on the billing page and they start again within 15 minutes. Otherwise the company's phone numbers are released on ${releaseDay}.`
            ]
          : ["Calls and texts of your company's phone were stopped by OpenPolsia support. Reply to this email to ask why."];
  await emailOwner(env, { ...row, company_id: at }, "Your company's phone is paused", lines, `phone-stop-${at}-${reason}-${dayOf(now)}`);
  await updateAccount(env.DB, row, { warned_at: nowIso(now) }, now);
  return true;
}

/** Ireland hanging must not hold up the other accounts' limits (20 seconds a request) */
const IE_TIMEOUT_MS = 8_000;
const patience = (c: TwilioCreds) => (c.region ? { timeoutMs: IE_TIMEOUT_MS } : {});

/** The calls of an account that are ringing or running (every page), in the
 *  region of the credentials. */
async function runningCalls(creds: TwilioCreds, accountSid: string): Promise<any[]> {
  const out: any[] = [];
  for (const status of ["in-progress", "ringing", "queued"]) {
    out.push(...(await twilioList(creds, `${acct(accountSid)}/Calls.json`, "calls", { Status: status, PageSize: 1000 }, 5000, patience(creds))));
  }
  return out;
}

// ---------- Paused or active: our record and Twilio's (accounts in Ireland) ----------

/** Can the account have calls in Ireland. Not known: yes */
export const inIreland = (env: PhoneEnv, accountSid: string | null): Promise<boolean> => irelandCreds(env, accountSid).then((c) => !!c, () => true);

/** Noted before Twilio's status is changed: until it is known to be what our
 *  record says, the 15-minute check looks at it (settlePhones) */
export const noteStatus = (env: PhoneEnv, accountSid: string, now: number) =>
  env.DB.prepare(`UPDATE phone_region SET status_at = ? WHERE account_sid = ?`).bind(nowIso(now), accountSid).run();

/** Twilio's status made what our record says, both read again until they
 *  agree: so a lost answer, or a pause and a resume at once, end well. Before
 *  a pause its calls are ended until none is found, and once more after it.
 *  Throws when they still differ. */
export async function settleStatus(env: PhoneEnv, row: PhoneAccountRow, now = Date.now()): Promise<void> {
  const [creds, url] = [(accountsCreds(env) || mainCreds(env))!, `${acct(row.account_sid!)}.json`];
  let done: string | null = null; // what Twilio took last
  let why: unknown = null;
  for (let i = 0; i < 3; i++) {
    const ours = (await phoneAccountBySid(env.DB, row.account_sid!))?.status;
    if (ours !== "active" && ours !== "suspended") return;
    const is = await twilio(creds, "GET", url, {}, { timeoutMs: IE_TIMEOUT_MS }).then((a) => a?.status, () => done);
    if (is === ours || is === "closed") return;
    await noteStatus(env, row.account_sid!, now).catch(() => {}); // (a pause doesn't wait for it)
    if (ours === "suspended") for (let j = 0; j < 3 && (await endCalls(env, row)); j++);
    try {
      await twilio(creds, "POST", url, { Status: ours });
      done = ours;
    } catch (e) {
      why = e;
      done = null;
    }
    if (ours === "suspended") await endCalls(env, row);
  }
  const last = (await phoneAccountBySid(env.DB, row.account_sid!))?.status;
  if (done !== last) throw why ?? new Error("Twilio's status isn't what our record says");
}

const WOKEN = "|woken";
/** An account that is active here and that we were changing: paused at Twilio,
 *  it is made active, once. Noted before it is asked, so never twice */
async function wakeOnce(env: PhoneEnv, row: PhoneAccountRow & { status_at: string | null }, now: number): Promise<void> {
  const [creds, url] = [(accountsCreds(env) || mainCreds(env))!, `${acct(row.account_sid!)}.json`];
  if ((await twilio(creds, "GET", url, {}, { timeoutMs: IE_TIMEOUT_MS }))?.status !== "suspended") return;
  if (row.status_at!.endsWith(WOKEN)) {
    await alertOwner(env, `phone_left_paused:${row.account_sid}`, "Phone: paused at Twilio, active here", `<p>Company ${escapeHtml(row.company_id)}: its phone is active in our record and paused at Twilio, also after we made it active once. We leave it paused. If it should run, make it active in Twilio's console; if not, nothing is needed.</p>`, 0);
    return;
  }
  // (paused here, or changed, since the list was read: not now)
  const mine = await env.DB.prepare(`UPDATE phone_region SET status_at = ?1 WHERE account_sid = ?2 AND status_at = ?3 AND EXISTS (SELECT 1 FROM phone_account a WHERE a.account_sid = ?2 AND a.status = 'active')`)
    .bind(nowIso(now) + WOKEN, row.account_sid, row.status_at)
    .run();
  if (!mine.meta.changes) return;
  // No answer: the next check sees what it did, and doesn't ask again
  await twilio(creds, "POST", url, { Status: "active" }).catch((e) => console.error("phone: not made active", row.company_id, noNumbers(e)));
  // Paused here meanwhile: paused there too
  if ((await phoneAccountBySid(env.DB, row.account_sid!))?.status === "suspended") await settleStatus(env, row, now);
}

/** Every 15 minutes: the paused accounts, and those whose status we were
 *  changing. Not one changed in the last 3 minutes: a move of a paused
 *  phone's number may be at work. An active account that Twilio has paused is
 *  made active once at most, and only after a change of ours: it can also be
 *  someone in Twilio's console. Paused again: it stays so, and we hear it. */
async function settlePhones(env: PhoneEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT ${ACCOUNT_COLS}, r.status_at FROM phone_account a JOIN phone_region r ON r.account_sid = a.account_sid
      WHERE (a.status = 'suspended' OR (a.status = 'active' AND r.status_at IS NOT NULL)) AND (r.status_at IS NULL OR r.status_at <= ?) ORDER BY r.status_at IS NULL, r.status_at LIMIT ?`
  )
    .bind(nowIso(now - 3 * 60_000), PHONE.checksPerTick)
    .all<PhoneAccountRow & { status_at: string | null }>()
    .catch((e) => {
      // Before migration 0219
      if (/no such (table|column)/i.test(String((e as Error)?.message ?? e))) return { results: [] };
      throw e;
    });
  const list = results ?? [];
  for (let i = 0; i < list.length; i += 10) {
    await Promise.all(
      list.slice(i, i + 10).map(async (row) => {
        try {
          await (row.status === "active" ? wakeOnce(env, row, now) : settleStatus(env, row, now));
          // (one changed just now is looked at once more, the next time)
          await env.DB.prepare(`UPDATE phone_region SET status_at = NULL WHERE account_sid = ? AND status_at < ?`).bind(row.account_sid, nowIso(now)).run();
        } catch (e) {
          console.error("phone: status not settled", row.company_id, noNumbers(e));
          const want = row.status === "suspended" ? "paused" : "active";
          await alertOwner(env, `phone_status:${row.account_sid}`, `Phone: an account isn't ${want} at Twilio`, `<p>Company ${escapeHtml(row.company_id)}: its phone is ${want} in our record, and Twilio doesn't follow (${escapeHtml(noNumbers(e))}). Tried again every 15 minutes; if this goes on, set it in Twilio's console.</p>`);
        }
      })
    );
  }
}

/** ... in every region it can have calls in, each with who may end it there.
 *  A region that shows none to anyone is said, in Ireland also to us: calls
 *  that aren't seen can't be stopped by the limits. */
async function allRunningCalls(env: PhoneEnv, row: PhoneAccountRow): Promise<{ calls: { call: any; region: string; who: TwilioCreds[] }[]; unseen: boolean }> {
  let unseen = false;
  const places = await accountPlaces(env, row, await subCreds(env, row), accountsCreds(env));
  const seen = await Promise.all(
    places.map(async ({ region, who }) => {
      let why = "no credentials";
      for (const [i, c] of who.entries()) {
        try {
          return (await runningCalls(c, row.account_sid!)).map((call) => ({ call, region, who: who.slice(i) }));
        } catch (e) {
          why = noNumbers(e);
          // It hangs: it would for the next credentials too
          if (region === "ie1" && e instanceof TwilioError && e.status === 0) break;
        }
      }
      console.error("phone: running calls not seen", row.company_id, region, why);
      if (region === "ie1") unseen = true;
      if (region === "ie1") await alertOwner(env, `phone_calls_unseen:${row.company_id}`, "Phone: running calls in Ireland can't be read", `<p>Company ${escapeHtml(row.company_id)}: Twilio didn't list its running calls in Ireland (${escapeHtml(why)}). Until it does, a long or dear call there isn't ended by us; its cost still counts once it ends.</p>`);
      return [];
    })
  );
  return { calls: seen.flat(), unseen };
}

/** End every call of an account that is ringing or running (or those
 *  `only` picks), in every region. How many there were; null: Ireland's
 *  couldn't be seen, or one there didn't end (we are told of both). */
export async function endCalls(env: PhoneEnv, row: PhoneAccountRow, only?: (c: any) => boolean): Promise<number | null> {
  const { calls, unseen } = await allRunningCalls(env, row);
  let n = 0;
  let stuck = "";
  for (const { call, region, who } of calls) {
    if (!call?.sid || (only && !only(call))) continue;
    n++;
    let why = "";
    for (const c of who) {
      // (gone or over meanwhile is ended too: 404, 21220)
      why = await twilio(c, "POST", `${acct(row.account_sid!)}/Calls/${call.sid}.json`, { Status: "completed" }, patience(c)).then(
        () => "",
        (e) => (e instanceof TwilioError && (e.status === 404 || e.code === 21220) ? "" : noNumbers(e))
      );
      if (!why) break;
    }
    if (why && region === "ie1") stuck = why;
  }
  if (stuck) await alertOwner(env, `phone_calls_stuck:${row.company_id}`, "Phone: a running call in Ireland doesn't end", `<p>Company ${escapeHtml(row.company_id)}: Twilio doesn't end a call that a limit or a stop ends (${escapeHtml(stuck)}). End it in Twilio's console (region Ireland).</p>`);
  return unseen || stuck ? null : n;
}

/** The subaccount active again; numbers no longer up for release. */
export async function resumePhone(env: PhoneEnv, companyId: string, now = Date.now()): Promise<boolean> {
  const main = mainCreds(env);
  const row = await phoneAccount(env.DB, companyId);
  if (!main || !row?.account_sid || row.status !== "suspended") return false;
  try {
    await twilio(accountsCreds(env) || main, "POST", `${acct(row.account_sid)}.json`, { Status: "active" });
  } catch (e) {
    console.error("phone: resume failed", companyId, String(e).slice(0, 200));
    return false;
  }
  await updateAccount(env.DB, row, { status: "active", suspend_reason: null, suspended_at: null, ...(row.eu_paused_at ? { eu_paused_at: null } : {}) }, now);
  await env.DB.prepare(`UPDATE phone_number SET release_after = NULL, updated_at = ? WHERE ${NUMBERS_OF}`).bind(nowIso(now), row.account_sid).run();
  return true;
}

/** The company's WhatsApp sender (whatsapp.ts) deleted at Twilio, which
 *  takes it off Meta too: before its number goes. Kept here, not in
 *  whatsapp.ts, so phone.ts imports nothing of WhatsApp's. */
export async function dropWhatsAppSender(env: PhoneEnv, companyId: string, creds: TwilioCreds, now = Date.now()): Promise<boolean> {
  const s = await env.DB.prepare(`SELECT sender_sid FROM whatsapp_sender WHERE company_id = ? AND sender_sid IS NOT NULL AND status != 'closed'`)
    .bind(companyId)
    .first<{ sender_sid: string }>()
    .catch(() => null);
  if (!s?.sender_sid) return true;
  try {
    await twilio(creds, "DELETE", `${TWILIO_HOSTS.messagingV2}/Channels/Senders/${s.sender_sid}`);
  } catch (e) {
    if (!(e instanceof TwilioError && e.status === 404)) {
      console.error("whatsapp: sender not deleted", companyId, String((e as Error)?.message || e).slice(0, 200));
      return false;
    }
  }
  await env.DB.prepare(`UPDATE whatsapp_sender SET status = 'closed', sender_sid = NULL, signup_nonce = NULL, otp_sealed = NULL, updated_at = ? WHERE company_id = ?`)
    .bind(nowIso(now), companyId)
    .run();
  return true;
}

/** Close the subaccount for good: Twilio releases every number. The row
 *  stays (closed), for the records. */
export async function closePhone(env: PhoneEnv, companyId: string, why: string, now = Date.now(), onlySid?: string | null): Promise<boolean> {
  const main = mainCreds(env);
  const row = await phoneAccount(env.DB, companyId);
  if (!main || !row || row.status === "closed") return false;
  // The caller's row was of another subaccount (closed and opened again since): not this one
  if (onlySid !== undefined && row.account_sid !== onlySid) return false;
  if (row.account_sid?.startsWith("AC")) {
    // No call left running, then its usage charged (today and the last
    // days). Twilio shows a subaccount's usage only while it isn't closed
    // (a closed one answers 404, seen live), and a suspended one refuses its
    // own credentials: a suspended account is made active for these
    // seconds first. Usage Twilio records after the close is not charged
    // (at most part of a day, within the daily cap)
    if (row.status === "suspended") {
      if (await inIreland(env, row.account_sid)) await noteStatus(env, row.account_sid, now).catch(() => {});
      await twilio(accountsCreds(env) || main, "POST", `${acct(row.account_sid)}.json`, { Status: "active" }).catch((e) =>
        console.error("phone: not made active to close", companyId, String((e as Error)?.message || e).slice(0, 200))
      );
    }
    const creds = await subCreds(env, row);
    if (creds) {
      // Its WhatsApp sender off at Twilio and Meta first (the number goes)
      await dropWhatsAppSender(env, row.company_id, creds);
      await endCalls(env, row);
      try {
        for (let i = PHONE.meterDays; i >= 0; i--) await chargeDay(env, row, creds, dayOf(now - i * DAY_MS), now);
        await chargeLate(env, row, creds, now);
      } catch (e) {
        console.error("phone: last usage not charged", companyId, String((e as Error)?.message || e).slice(0, 200));
      }
    }
    if (creds) await dropBrowserKey(env, creds);
    const ie = await irelandCreds(env, row.account_sid).catch(() => null);
    if (ie) await dropBrowserKey(env, ie);
    try {
      await twilio(accountsCreds(env) || main, "POST", `${acct(row.account_sid)}.json`, { Status: "closed" });
    } catch (e) {
      if (!(e instanceof TwilioError && e.status === 404)) {
        console.error("phone: close failed", companyId, String(e).slice(0, 200));
        return false;
      }
    }
  }
  // A support stop stays one (enablePhone opens it only through support)
  const at = (await updateAccount(env.DB, row, { status: "closed", suspend_reason: row.suspend_reason === "admin" ? "admin" : why.slice(0, 40), key_secret_sealed: null }, now)) ?? companyId;
  await env.DB.prepare(`UPDATE phone_number SET released_at = ?, updated_at = ? WHERE company_id = ? AND released_at IS NULL`).bind(nowIso(now), nowIso(now), at).run();
  // Its WhatsApp sender went with its numbers, and who wrote to it is
  // forgotten (whatsapp.ts; migration 0143 may not have run)
  await env.DB.batch([
    env.DB.prepare(`UPDATE whatsapp_sender SET status = 'closed', signup_nonce = NULL, otp_sealed = NULL, updated_at = ? WHERE company_id = ?`).bind(nowIso(now), at),
    env.DB.prepare(`DELETE FROM whatsapp_window WHERE company_id = ?`).bind(at)
  ]).catch(() => {});
  // What signed for calls in the browser went with the account (phone-browser-key.ts)
  if (row.account_sid) await env.DB.prepare(`DELETE FROM phone_browser WHERE account_sid IN (?1, ?1 || ':ie1')`).bind(row.account_sid).run().catch(() => {});
  // ... and its token in Ireland (phone-region.ts)
  if (row.account_sid) await env.DB.prepare(`DELETE FROM phone_region WHERE account_sid = ?`).bind(row.account_sid).run().catch(() => {});
  // Its registration for US texting went with the account, and the founder's facts with it (texting.ts)
  await env.DB.prepare(`DELETE FROM phone_texting WHERE company_id = ?`).bind(at).run().catch(() => {});
  // ... and its WhatsApp messages leave the social inbox within 24 hours (social-retention.ts)
  await forgetSocialAccountData(env, at, { network: "whatsapp" });
  await notifyPhoneChanged(env, at);
  return true;
}

// ---------- Numbers ----------

const TYPE_PATH: Record<string, string> = { local: "Local", mobile: "Mobile", tollfree: "TollFree" };
const PRICE_TYPE: Record<string, string> = { local: "local", mobile: "mobile", tollfree: "toll free" };

/** Twilio's monthly price of a number type in a country (micro-dollars,
 *  with our mark-up, rounded to the cent: the price shown is the price
 *  charged), or null when Twilio has none. */
export async function numberPrice(creds: TwilioCreds, country: string, type: string): Promise<number | null> {
  const p = await twilio(creds, "GET", `${TWILIO_HOSTS.pricing}/PhoneNumbers/Countries/${country}`);
  if (String(p?.price_unit || "USD").toUpperCase() !== "USD") return null;
  const want = PRICE_TYPE[type];
  const hit = (Array.isArray(p?.phone_number_prices) ? p.phone_number_prices : []).find((x: any) => String(x?.number_type).toLowerCase() === want);
  const micros = hit ? Math.round(priceMicros(hit.current_price ?? hit.base_price) / 10_000) * 10_000 : 0;
  return micros || null;
}

const cleanCountry = (c: unknown) => (typeof c === "string" && /^[A-Za-z]{2}$/.test(c.trim()) ? c.trim().toUpperCase() : null);
const cleanType = (t: unknown) => (t === undefined || t === null || t === "" ? "local" : typeof t === "string" && TYPE_PATH[t] ? t : null);
const cleanNumber = (n: unknown) => (typeof n === "string" && /^\+[1-9]\d{6,14}$/.test(n.replace(/[\s()-]/g, "")) ? n.replace(/[\s()-]/g, "") : null);

export async function activeAccount(env: PhoneEnv, companyId: string): Promise<{ row: PhoneAccountRow; creds: TwilioCreds } | { error: string }> {
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status === "setup") return { error: 'Phone isn\'t on for this company yet: setupPhone on turns it on.' };
  if (row.status === "closed") return { error: "Phone was closed for this company." };
  if (row.status === "suspended") return { error: `Phone is paused (${pausedByOldRule(row) ? "by an earlier setting; setupPhone on starts it again" : row.suspend_reason === "cap" ? "today's spend cap reached" : row.suspend_reason === "wallet" ? "the wallet is empty" : row.suspend_reason === "plan" ? "the owner has no saved card with a monthly top-up or auto-recharge" : row.suspend_reason === "block" ? "the owner of this EU company blocks phone services outside the EU; only they turn that off, on the company's page" : "by support"}).` };
  const creds = await subCreds(env, row);
  if (!creds) return { error: "Phone's credentials couldn't be read: turn it on again (it continues the setup)." };
  return { row, creds };
}

/** Numbers that can be bought: country, type (local, mobile, tollfree),
 *  an area code or digits. Each with our monthly price and whether it
 *  needs an address or a regulatory bundle first. */
export async function searchNumbers(env: PhoneEnv, companyId: string, q: { country?: unknown; type?: unknown; areaCode?: unknown; contains?: unknown }) {
  const a = await activeAccount(env, companyId);
  if ("error" in a) return a;
  const country = cleanCountry(q.country ?? "US");
  const type = cleanType(q.type);
  if (!country) return { error: "country: two letters, like US or NL." };
  if (!type) return { error: "type: local, mobile or tollfree." };
  if (!(await reserveDailyLimit(env.DB, `phone_search:${companyId}`, PHONE.searchesPerDay))) return { error: "Enough number searches for today." };
  const params: Record<string, string | number | boolean> = { PageSize: 10, VoiceEnabled: true };
  if (q.areaCode !== undefined && q.areaCode !== "") {
    if (!/^\d{2,4}$/.test(String(q.areaCode))) return { error: "areaCode: digits (US and Canada)." };
    params.AreaCode = String(q.areaCode);
  }
  if (q.contains !== undefined && q.contains !== "") {
    if (!/^[0-9*A-Za-z]{2,16}$/.test(String(q.contains))) return { error: "contains: 2 to 16 digits or letters." };
    params.Contains = String(q.contains);
  }
  let list: any;
  let price: number | null;
  try {
    [list, price] = await Promise.all([
      twilio(a.creds, "GET", `${acct(a.creds.user)}/AvailablePhoneNumbers/${country}/${TYPE_PATH[type]}.json`, params),
      numberPrice(a.creds, country, type)
    ]);
  } catch (e) {
    // Twilio offers no numbers of this type there (seen live: NL local): say which types it has
    if (e instanceof TwilioError && e.status === 404) {
      const types = await offeredTypes(a.creds, country).catch((err) => (err instanceof TwilioError && err.status === 404 ? ([] as string[]) : null));
      // None at all (or no such country), or the type is listed after all (the 404 was another one's): no advice on types
      if ((types && !types.length) || types?.includes(type)) return { error: `Twilio offers no ${types?.length ? `${type} numbers` : "numbers"} in ${country} to buy through the API right now. Check the country code (two letters), or try another country.` };
      const others = types ?? Object.keys(TYPE_PATH).filter((t) => t !== type);
      return { error: `Twilio offers no ${type} numbers in ${country} to buy through the API. ${types ? "It has" : "Try"}: ${others.join(", ")}; search with that type.` };
    }
    return { error: String((e as Error).message).slice(0, 300) };
  }
  if (!price) return { error: `No price for ${type} numbers in ${country}; try another type or country.` };
  const numbers = (Array.isArray(list?.available_phone_numbers) ? list.available_phone_numbers : []).map((n: any) => {
    const caps = n?.capabilities || {};
    const need = String(n?.address_requirements || "none");
    return {
      number: n.phone_number,
      place: [n.locality, n.region].filter(Boolean).join(", ") || undefined,
      voice: !!(caps.voice ?? caps.Voice),
      sms: !!(caps.sms ?? caps.SMS),
      needs: need === "none" ? (country === "US" || country === "CA" ? null : "a regulatory bundle may be needed (phoneStatus requirements)") : `an address (${need}) first: setupPhone address`
    };
  });
  const notes = [
    ...(numbers.length ? [] : [`None free right now${params.AreaCode || params.Contains ? ": try without areaCode or contains, or other digits" : ": try another type or later"}.`]),
    ...(country === "US" && type === "local" ? ["US local numbers for calls need no paperwork. Texting US numbers needs a registration first (setupPhone a2p gives the founder's page for it); receiving texts doesn't."] : []),
    ...(country !== "US" && country !== "CA" && numbers.length ? [`Before buying, phoneStatus requirements (country ${country}, type ${type}) says the documents ${country}'s ${type} numbers need.`] : [])
  ];
  return { country, type, monthly: money(price / MICROS), numbers, ...(notes.length ? { note: notes.join(" ") } : {}) };
}

/** The number types Twilio lists to buy in a country (local, mobile, tollfree). */
async function offeredTypes(creds: TwilioCreds, country: string): Promise<string[]> {
  const r = await twilio(creds, "GET", `${acct(creds.user)}/AvailablePhoneNumbers/${country}.json`);
  const sub = r?.subresource_uris || {};
  return [["local", "local"], ["mobile", "mobile"], ["toll_free", "tollfree"]].filter(([k]) => sub[k]).map(([, t]) => t);
}

/** The voice and SMS URLs of a number pointed at an app (or at nothing). */
async function numberUrls(env: PhoneEnv, companyId: string, app: string | null, routes: PhoneAppSettings | null) {
  const origin = await phoneOrigin(env, companyId);
  const none = `${origin}/api/phone/${encodeURIComponent(companyId)}/_none/live`;
  const base = app ? phoneHookBase(origin, companyId, app, "production") : none;
  return {
    VoiceUrl: app && routes?.voice ? base + routes.voice : `${none}/voice`,
    VoiceMethod: "POST",
    VoiceFallbackUrl: `${none}/fallback`,
    VoiceFallbackMethod: "POST",
    SmsUrl: app && routes?.sms ? base + routes.sms : `${none}/sms`,
    SmsMethod: "POST"
  };
}

/** Buy a number: the first month is charged to the wallet first (only
 *  with enough available), then bought; given back when Twilio refuses.
 *  `app`: the app its calls and texts go to (its live version's "phone").
 *  yes: the price (cents) the founder said yes to in the chat, above their
 *  limit for one purchase (confirm-in-chat.ts). */
export async function buyNumber(
  env: PhoneEnv,
  companyId: string,
  o: { number?: unknown; type?: unknown; app?: string | null; routes?: PhoneAppSettings | null; addressSid?: unknown; bundleSid?: unknown; yes?: number },
  now = Date.now()
): Promise<{ ok: true; number: PhoneNumberRow } | { ok: false; error: string }> {
  const noDpa = await requireDpa(env.DB, companyId, "twilio");
  if (noDpa) return { ok: false, error: noDpa };
  // An EU company whose owner blocks phone (outside-eu.ts)
  const outside = await outsideEuRefusal(env.DB, companyId, "phone");
  if (outside) return { ok: false, error: outside };
  const a = await activeAccount(env, companyId);
  if ("error" in a) return { ok: false, error: a.error };
  const number = cleanNumber(o.number);
  if (!number) return { ok: false, error: "number: the number from the search, like +14155550123." };
  if (o.app && !o.routes) return { ok: false, error: `The live version of ${o.app} doesn't ask for "phone" (openpolsia.json). Deploy and promote it with "phone": true first, or buy without app.` };
  const addressSid = o.addressSid ? String(o.addressSid) : undefined;
  const bundleSid = o.bundleSid ? String(o.bundleSid) : undefined;
  if (addressSid && !/^AD[0-9a-f]{32}$/.test(addressSid)) return { ok: false, error: "addressSid: AD..." };
  if (bundleSid && !/^BU[0-9a-f]{32}$/.test(bundleSid)) return { ok: false, error: "bundleSid: BU..." };
  // Asked before anything is paid: an EU company's number belongs in Ireland
  // (and that its columns are there: the purchase notes it in one)
  const ireland = await wantsIreland(env, companyId)
    .then(async (yes) => yes && (await env.DB.prepare(`SELECT COUNT(region_due) AS n FROM phone_number WHERE company_id = ?`).bind(companyId).first(), true))
    .catch(() => null);
  if (ireland === null) return { ok: false, error: "This company's settings couldn't be read just now. Nothing was bought. Try again in a minute." };
  const have = await liveNumbers(env.DB, companyId);
  if (have.length >= PHONE.maxNumbers) return { ok: false, error: `A company has at most ${PHONE.maxNumbers} numbers. Release one first.` };
  if (have.some((n) => n.number === number)) return { ok: false, error: `${number} is already the company's.` };
  // Its country from Lookup (free); its type as the search said (default
  // local): the monthly price goes by both. Twilio itself refuses a number
  // that needs an address or bundle without one (nothing charged then)
  const type = cleanType(o.type);
  if (!type) return { ok: false, error: "type: local, mobile or tollfree (as in the search)." };
  const country = await numberCountry(a.creds, number);
  if (!country) return { ok: false, error: `Twilio doesn't know ${number}.` };
  const price = await numberPrice(a.creds, country, type).catch(() => null);
  if (!price) return { ok: false, error: `No price for ${type} numbers in ${country}.` };
  if (!(await reserveDailyLimit(env.DB, `phone_buy:${companyId}`, PHONE.buysPerDay))) return { ok: false, error: `At most ${PHONE.buysPerDay} numbers a day.` };
  const buyId = crypto.randomUUID();
  // Pricing v3 (agent-spend.ts): the founder's limits for what their AI
  // buys, and the wallet recharged from the saved card when it is short
  const cents = Math.ceil(price / 10_000);
  let spend: string | null = null;
  if (o.yes !== undefined && cents > o.yes) return { ok: false, error: `The price changed: now ${money(price / MICROS)}. Nothing was bought.` };
  const r = await reservePurchase(env.DB, { userId: a.row.user_id, companyId, kind: "phone_number", ref: `phone:buy:${buyId}`, what: `phone number ${number}, first month`, cents, now, yes: o.yes !== undefined });
  // Not auto-charge ready (a card in its
  // grace): the wallet pays as before, without a recharge
  if (!r.ok && r.reason !== "not_ready") {
    const raise = r.reason === "purchase_limit" ? " To buy it, the founder raises purchaseLimit (walletSettings limits gives a confirm link they click)." : r.reason === "month_limit" ? " To buy it, the founder raises monthlyLimit (walletSettings limits gives a confirm link they click)." : "";
    return { ok: false, error: r.text.replace(/: the founder confirms it on the page instead\.$/, ".") + raise };
  }
  if (r.ok) spend = r.id;
  const charge = () =>
    chargeWallet(env.DB, {
      userId: a.row.user_id,
      companyId,
      kind: "phone",
      micros: price,
      ref: `phone:buy:${buyId}`,
      note: `phone number ${number}, first month`,
      prepaid: true,
      now
    });
  let charged = await charge();
  if (charged === "short" && spend) {
    // One recharge of at least the shortfall, off-session; then once more
    const rc = await rechargeNow(env as Env, a.row.user_id, Date.now(), { needCents: cents }).catch(() => "failed" as const);
    if (rc === "charged") charged = await charge();
  }
  if (charged === "short") {
    const left = await availableUsd(env.DB, a.row.user_id);
    if (spend) {
      await settleAgentPurchase(env.DB, spend, "fallback", { reason: "wallet short, the saved card not charged" });
      return {
        ok: false,
        error: `The first month costs ${money(price / MICROS)}; the usage wallet has ${money(Math.max(0, left))} and the saved card couldn't be charged now (declined, or the bank wants the founder to confirm). Nothing was bought. Give the founder a payment page (walletSettings topUp), then try again.`
      };
    }
    return { ok: false, error: `The first month costs ${money(price / MICROS)}; the usage wallet has ${money(Math.max(0, left))} available. Add credit with walletSettings topUp, then try again.` };
  }
  let bought: any;
  try {
    const urls = await numberUrls(env, companyId, o.app || null, o.routes || null);
    bought = await twilio(a.creds, "POST", `${acct(a.creds.user)}/IncomingPhoneNumbers.json`, {
      PhoneNumber: number,
      FriendlyName: o.app ? `app ${o.app}` : "unassigned",
      AddressSid: addressSid,
      BundleSid: bundleSid,
      ...urls
    });
    if (!bought?.sid) throw new TwilioError(500, null, "Twilio bought nothing.");
  } catch (e) {
    // No answer is not a no: the number may be bought anyway
    const had = await twilio(a.creds, "GET", `${acct(a.creds.user)}/IncomingPhoneNumbers.json`, { PhoneNumber: number })
      .then((r) => (Array.isArray(r?.incoming_phone_numbers) ? r.incoming_phone_numbers.find((x: any) => x?.phone_number === number) ?? null : null))
      .catch(() => undefined);
    if (had?.sid) bought = had;
    else {
      if (had === undefined) console.error("phone: a refused buy couldn't be checked", companyId);
      await chargeWallet(env.DB, { userId: a.row.user_id, companyId, kind: "phone", micros: -price, ref: `phone:buy-back:${buyId}`, note: `phone number ${number} not bought: given back`, prepaid: false, now });
      if (spend) await settleAgentPurchase(env.DB, spend, "failed", { reason: "Twilio refused" });
      return { ok: false, error: `${String((e as Error).message).slice(0, 300)} Nothing was charged.` };
    }
  }
  if (spend) {
    await settleAgentPurchase(env.DB, spend, "charged", { paidWith: "wallet" });
    await sendReceipt(env, spend).catch((e) => console.error("phone: receipt not sent", String(e).slice(0, 120)));
  }
  const paidUntil = addMonth(now);
  // Where its account is now: that may have moved to another company
  // meanwhile (phone-move.ts), or be closed (the number went with it)
  const saved = await env.DB.prepare(
    `INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at, released_at${ireland ? ", region_due" : ""})
     SELECT ?1, a.company_id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, CASE a.status WHEN 'closed' THEN ?9 END${ireland ? ", 'ie1'" : ""} FROM phone_account a WHERE a.account_sid = ?2 RETURNING *`
  )
    .bind(bought.sid, a.creds.user, number, country, type, o.app || null, price, nowIso(paidUntil), nowIso(now))
    .first<PhoneNumberRow>();
  await walletCheck(env as any, a.row.user_id, now).catch(() => {});
  if (!saved || saved.released_at) return { ok: false, error: `Phone was closed meanwhile: ${number} went with it.` };
  if (saved.company_id !== companyId) {
    // Its addresses say the old company (they work: phone-hook.ts finds the account by its SID)
    const set = await assignNumber(env, saved.company_id, { number, app: o.app || null, routes: o.routes || null }, now);
    if (!set.ok) console.error("phone: a bought number's addresses not set after a move", set.error.slice(0, 200));
  }
  if (ireland) {
    // (noted with it: what doesn't work now is tried again every 15 minutes)
    const r = await setNumberRegion(env, saved.company_id, number, "ie1", { now });
    if (!r.ok) console.error("phone: a new number isn't in Ireland yet", saved.company_id, noNumbers(r.error));
  }
  return { ok: true, number: saved };
}

/** The country of an E.164 number (Lookup, free), or null. */
async function numberCountry(creds: TwilioCreds, number: string): Promise<string | null> {
  try {
    const r = await twilio(creds, "GET", `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(number)}`);
    return cleanCountry(r?.country_code);
  } catch {
    return null;
  }
}

/** The same day next month (the last day when it has fewer days). */
export function addMonth(ms: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
}

async function ownNumber(env: PhoneEnv, companyId: string, number: unknown): Promise<PhoneNumberRow | null> {
  const n = cleanNumber(number);
  if (!n) return null;
  return env.DB.prepare(`SELECT * FROM phone_number WHERE company_id = ? AND number = ? AND released_at IS NULL`).bind(companyId, n).first<PhoneNumberRow>();
}

/** Point a number at an app (its live version's paths), or at nothing. */
export async function assignNumber(env: PhoneEnv, companyId: string, o: { number?: unknown; app?: string | null; routes?: PhoneAppSettings | null }, now = Date.now()) {
  const a = await activeAccount(env, companyId);
  if ("error" in a) return { ok: false as const, error: a.error };
  const row = await ownNumber(env, companyId, o.number);
  if (!row) return { ok: false as const, error: "Not one of the company's numbers (phoneStatus lists them)." };
  if (o.app && !o.routes) return { ok: false as const, error: `The live version of ${o.app} doesn't ask for "phone" (openpolsia.json).` };
  try {
    // In Ireland a number has addresses of its own: those first when it is
    // there, and the US ones too, so the way back is always ready
    const done = await withNumber(env, row.sid, async (n) => {
      const ie = n?.voice_region || n?.text_region || n?.region_due ? await irelandCreds(env, a.creds.user) : null;
      const to = { FriendlyName: o.app ? `app ${o.app}` : "unassigned", ...(await numberUrls(env, companyId, o.app || null, o.routes || null)) };
      for (const c of ie ? [ie, a.creds] : [a.creds]) await twilio(c, "POST", `${acct(c.user)}/IncomingPhoneNumbers/${row.sid}.json`, to);
      return true;
    });
    if (!done) return { ok: false as const, error: BUSY };
  } catch (e) {
    return { ok: false as const, error: String((e as Error).message).slice(0, 300) };
  }
  await env.DB.prepare(`UPDATE phone_number SET app = ?, updated_at = ? WHERE sid = ?`).bind(o.app || null, nowIso(now), row.sid).run();
  return { ok: true as const, number: row.number, app: o.app || null };
}

/** After a move (phone-move.ts): every number and the cap's trigger at the
 *  addresses of the company that has them now. */
export async function pointAtCompany(env: PhoneEnv, companyId: string, app: string | null, routes: PhoneAppSettings | null, now = Date.now()): Promise<void> {
  const a = await activeAccount(env, companyId);
  if ("error" in a) throw new Error(a.error);
  const to = routes ? app : null;
  for (const n of await liveNumbers(env.DB, companyId)) {
    const r = await assignNumber(env, companyId, { number: n.number, app: to, routes }, now);
    if (!r.ok) throw new Error(r.error);
  }
  if (a.row.trigger_sid) await twilio(a.creds, "POST", `${acct(a.creds.user)}/Usage/Triggers/${a.row.trigger_sid}.json`, { CallbackUrl: await triggerUrl(env, companyId), CallbackMethod: "POST" });
}

/** Release a number at Twilio (no refund of the month). */
export async function releaseNumber(env: PhoneEnv, companyId: string, number: unknown, now = Date.now()) {
  const row = await ownNumber(env, companyId, number);
  if (!row) return { ok: false as const, error: "Not one of the company's numbers (phoneStatus lists them)." };
  const acc = await phoneAccount(env.DB, companyId);
  const creds = acc ? await subCreds(env, acc) : null;
  if (!creds) return { ok: false as const, error: "Phone's credentials couldn't be read." };
  if (acc?.status === "suspended") return { ok: false as const, error: "Phone is paused: Twilio takes no changes to its numbers until it runs again (closing phone releases them all)." };
  // The company's WhatsApp number: WhatsApp goes off first (its sender at
  // Meta); and no number goes while a WhatsApp sign-up is open (its sender
  // from before may still be on one, and Meta texts the code to another)
  const wa = await env.DB.prepare(`SELECT status, number, signup_at, sender_sid FROM whatsapp_sender WHERE company_id = ? AND status != 'closed'`)
    .bind(companyId)
    .first<{ status: string; number: string; signup_at: string | null; sender_sid: string | null }>()
    .catch(() => null);
  if (wa?.status === "signup" && wa.signup_at && Date.parse(wa.signup_at) > now - 60 * 60_000) return { ok: false as const, error: "A WhatsApp sign-up is open for this company: finish it (or wait an hour), then release the number." };
  // A sign-up left half-way keeps the sender from before (on its number, which the row no longer says)
  if (wa && (wa.status === "signup" ? !!wa.sender_sid : wa.number === row.number)) return { ok: false as const, error: `${wa.status === "signup" ? "The company's WhatsApp sender from before is still on" : `${row.number} is the company's WhatsApp number`}: turn WhatsApp off first (buyPhoneNumber closeWhatsApp, with the founder's yes), then release it.` };
  try {
    await twilio(creds, "DELETE", `${acct(creds.user)}/IncomingPhoneNumbers/${row.sid}.json`);
  } catch (e) {
    if (!(e instanceof TwilioError && e.status === 404)) return { ok: false as const, error: String((e as Error).message).slice(0, 300) };
  }
  await env.DB.prepare(`UPDATE phone_number SET released_at = ?, updated_at = ? WHERE sid = ?`).bind(nowIso(now), nowIso(now), row.sid).run();
  // The number US texts went out from: the registration sees it at the next tick (texting.ts watch)
  await env.DB.prepare(`UPDATE phone_texting SET next_at = ? WHERE company_id = ? AND json_extract(data, '$.numberSid') = ?`).bind(nowIso(now), companyId, row.sid).run().catch(() => {});
  return { ok: true as const, released: row.number };
}

// ---------- Metering and the ticks ----------

/** One day's cost of a subaccount (micro-dollars, our price): Twilio's
 *  total less the numbers' fees (charged monthly by us). */
export async function dayCost(creds: TwilioCreds, day: string, main?: TwilioCreds | null): Promise<number> {
  const url = `${acct(creds.user)}/Usage/Records/Daily.json`;
  const params = { StartDate: day, EndDate: day, PageSize: 1000 };
  // A suspended or closed subaccount refuses its own credentials: then the
  // main account's (its auth token: Twilio refuses a Main key here, 70004)
  const r = await twilio(creds, "GET", url, params).catch((e) => {
    if (main && e instanceof TwilioError && (e.status === 401 || e.status === 403 || e.status === 404)) return twilio(main, "GET", url, params);
    throw e;
  });
  let total = 0;
  let numbers = 0;
  for (const u of Array.isArray(r?.usage_records) ? r.usage_records : []) {
    if (String(u?.price_unit || "usd").toLowerCase() !== "usd") continue;
    const p = Number(u?.price) || 0;
    if (u?.category === "totalprice") total += p;
    else if (u?.category === "phonenumbers") numbers += p;
  }
  return priceMicros(Math.max(0, total - numbers));
}

/** Twilio's category for the carriers' registration fees (texting.ts):
 *  part of totalprice, agreed to by the founder one by one */
const REGISTRATION_FEES = "a2p-registration-fees";

/** Today's spend so far (USD, our price: Twilio's with the mark-up, as it
 *  will be charged), less the numbers' fees (prepaid monthly, so a number
 *  bought today doesn't eat the cap). fees: registration fees in it, which
 *  the founder said yes to by their amount: the wallet pays them, but the
 *  daily cap (against runaway calls and texts) doesn't count them. */
export async function todaySpend(creds: TwilioCreds, accountSid = creds.user): Promise<{ usd: number; fees: number }> {
  const r = await twilio(creds, "GET", `${acct(accountSid)}/Usage/Records/Today.json`, { PageSize: 1000 });
  const recs = Array.isArray(r?.usage_records) ? r.usage_records : [];
  const price = (cat: string) => Number(recs.find((u: any) => u?.category === cat)?.price) || 0;
  const total = Math.max(0, price("totalprice") - price("phonenumbers"));
  return { usd: withMarkup(total), fees: withMarkup(Math.min(total, Math.max(0, price(REGISTRATION_FEES)))) };
}

/** What the AI on the phone cost today (phone-ai.ts; USD, our price): it is
 *  in the wallet's ledger already, but not in Twilio's usage, and the daily
 *  cap counts both. spent: so far; held: with the most that calls running
 *  now may still cost. */
export async function aiToday(db: D1Database, companyId: string, now = Date.now()): Promise<{ spent: number; held: number }> {
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(cost_micros), 0) AS spent, COALESCE(SUM(CASE WHEN state IN ('open', 'live') THEN MAX(hold_micros, cost_micros) ELSE cost_micros END), 0) AS held
         FROM phone_ai_session WHERE company_id = ? AND (created_at >= ? OR state IN ('open', 'live'))`
    )
    .bind(companyId, Date.parse(`${dayOf(now)}T00:00:00Z`))
    .first<{ spent: number; held: number }>()
    .catch((e) => {
      // Before migration 0211: no AI on the phone
      if (/no such table/i.test(String((e as Error)?.message ?? e))) return null;
      throw e;
    });
  return { spent: (Number(r?.spent) || 0) / MICROS, held: (Number(r?.held) || 0) / MICROS };
}

/** Charge one company's day: what Twilio counts now, less what was charged
 *  for it before (compare-and-set, with its ledger row). */
export async function chargeDay(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, day: string, now = Date.now(), known?: number): Promise<number> {
  const cost = known ?? (await dayCost(creds, day, accountsCreds(env)));
  const prev = await env.DB.prepare(`SELECT charged_micros FROM phone_usage_day WHERE company_id = ? AND day = ?`).bind(row.company_id, day).first<{ charged_micros: number }>();
  const charged = Number(prev?.charged_micros) || 0;
  if (cost <= charged) return 0;
  // Only while the account is still this company's: one that moved to
  // another meanwhile (phone-move.ts) took its days along
  await env.DB.prepare(
    `INSERT OR IGNORE INTO phone_usage_day (company_id, day, charged_micros, updated_at)
     SELECT company_id, ?2, 0, ?3 FROM phone_account WHERE company_id = ?1 AND account_sid = ?4`
  )
    .bind(row.company_id, day, nowIso(now), row.account_sid)
    .run();
  // One batch: the ledger row only while the day still says what was read
  // (a compare-and-set), then the day moved on; a rerun books nothing. The
  // ref names the subaccount: one opened again after a close starts its
  // days from zero (enablePhone)
  const [ins] = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, day, ref, note, created_at)
       SELECT ?1, 'phone', ?2, ?3, ?4, ?5, ?6, ?7 FROM phone_usage_day WHERE company_id = ?3 AND day = ?4 AND charged_micros = ?8`
    ).bind(row.user_id, -(cost - charged), row.company_id, day, `phone:usage:${row.company_id}:${row.account_sid}:${day}:${charged}`, `phone calls, texts and WhatsApp ${day}`, nowIso(now), charged),
    env.DB.prepare(`UPDATE phone_usage_day SET charged_micros = ?, updated_at = ? WHERE company_id = ? AND day = ? AND charged_micros = ?`).bind(cost, nowIso(now), row.company_id, day, charged)
  ]);
  return ins?.meta?.changes ? cost - charged : 0;
}

/** What Twilio added later to older days of a company registered for US
 *  texting (the carriers' fees): charged as chargeDay does, only what is new.
 *  Two requests for the whole time. */
async function chargeLate(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, now: number): Promise<number> {
  const on = await env.DB.prepare(`SELECT 1 AS x FROM phone_texting WHERE company_id = ? AND (state != 'draft' OR json_extract(data, '$.paid.campaign') > 0 OR json_extract(data, '$.paid.brand') > 0)`).bind(row.company_id).first().catch(() => null);
  if (!on) return 0;
  const days = new Map<string, number>();
  const range = { StartDate: dayOf(now - PHONE.textingMeterDays * DAY_MS), EndDate: dayOf(now - (PHONE.meterDays + 1) * DAY_MS), PageSize: 1000 };
  for (const [Category, sign] of [["totalprice", 1], ["phonenumbers", -1]] as const) {
    for (const u of await twilioList(creds, `${acct(creds.user)}/Usage/Records/Daily.json`, "usage_records", { ...range, Category })) {
      if (u?.category !== Category || String(u?.price_unit || "usd").toLowerCase() !== "usd") continue;
      const day = String(u?.start_date || "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.set(day, (days.get(day) || 0) + sign * (Number(u?.price) || 0));
    }
  }
  let micros = 0;
  for (const [day, usd] of days) if (usd > 0) micros += await chargeDay(env, row, creds, day, now, priceMicros(usd));
  return micros;
}

/** Daily (worker.ts): every account's last days charged; an empty wallet stops it. */
export async function meterPhoneUsage(env: PhoneEnv, now = Date.now(), o: { companyId?: string; today?: boolean } = {}): Promise<{ companies: number; micros: number }> {
  if (!phoneConfigured(env)) return { companies: 0, micros: 0 };
  const since = nowIso(now - (PHONE.meterDays + 2) * DAY_MS);
  const { results } = await env.DB.prepare(
    `SELECT ${ACCOUNT_COLS} FROM phone_account a WHERE a.account_sid LIKE 'AC%' AND (a.status != 'closed' OR a.updated_at >= ?1) AND (?2 IS NULL OR a.company_id = ?2)`
  )
    .bind(since, o.companyId ?? null)
    .all<PhoneAccountRow>();
  let total = 0;
  let companies = 0;
  for (const row of results ?? []) {
    const creds = await subCreds(env, row);
    if (!creds) continue;
    try {
      for (let i = PHONE.meterDays; i >= (o.today ? 0 : 1); i--) total += await chargeDay(env, row, creds, dayOf(now - i * DAY_MS), now);
      total += await chargeLate(env, row, creds, now);
      companies++;
    } catch (e) {
      // A closed subaccount refuses its own credentials: nothing more to meter
      console.error("phone: metering failed", row.company_id, String((e as Error)?.message || e).slice(0, 200));
    }
    await afterCharge(env, row, now);
  }
  return { companies, micros: total };
}

/** After charging: auto-recharge or the wallet-low email (wallet-stripe.ts),
 *  then an empty wallet stops the company's phone. */
async function afterCharge(env: PhoneEnv, row: PhoneAccountRow, now: number): Promise<void> {
  if (row.status === "closed") return;
  await walletCheck(env as any, row.user_id, now).catch(() => {});
  if ((await availableUsd(env.DB, row.user_id)) < 0) await suspendPhone(env, row.company_id, "wallet", now);
}

/**
 * Every 15 minutes (worker.ts): numbers whose month is up charged (or the
 * account stopped), today's spend checked against the cap and the wallet,
 * stopped accounts resumed when they may, the plan checked, and accounts
 * past their grace closed.
 */
export async function phoneTick(env: PhoneEnv, now = Date.now()): Promise<void> {
  if (!phoneConfigured(env)) return;
  const db = env.DB;
  // 1. Monthly fees due
  const { results: due } = await db
    .prepare(
      `SELECT n.* FROM phone_number n JOIN phone_account a ON a.company_id = n.company_id
        WHERE n.released_at IS NULL AND n.paid_until <= ? AND a.status IN ('active', 'suspended') LIMIT 200`
    )
    .bind(nowIso(now))
    .all<PhoneNumberRow>();
  for (const n of due ?? []) await renewNumber(env, n, now);
  // 2. The accounts
  const { results: accounts } = await db
    .prepare(`SELECT ${ACCOUNT_COLS} FROM phone_account a WHERE a.status IN ('active', 'suspended') ORDER BY COALESCE(a.checked_at, '') LIMIT ?`)
    .bind(PHONE.checksPerTick)
    .all<PhoneAccountRow>();
  // Ten at a time: a run stays within the cron's time
  const list = accounts ?? [];
  for (let i = 0; i < list.length; i += 10) {
    await Promise.all(
      list.slice(i, i + 10).map((row) =>
        checkAccount(env, row, now).catch((e) => console.error("phone: check failed", row.company_id, String((e as Error)?.message || e).slice(0, 200)))
      )
    );
  }
  // 3. In Ireland: paused at Twilio what is paused here
  await settlePhones(env, now).catch((e) => console.error("phone: statuses not settled", noNumbers(e)));
  // 4. Numbers on their way to another region: last, so nothing here holds up a limit
  await finishNumberRegions(env, now).catch((e) => console.error("phone: unfinished moves not done", noNumbers(e)));
}

/** A number's month is up: charge the next (prepaid), or stop the account. */
async function renewNumber(env: PhoneEnv, n: PhoneNumberRow, now: number): Promise<void> {
  const row = await phoneAccount(env.DB, n.company_id);
  if (!row || row.status === "closed" || row.status === "setup") return;
  // Released since the list was read (a close): not charged
  if (!(await env.DB.prepare(`SELECT 1 AS x FROM phone_number WHERE sid = ? AND released_at IS NULL`).bind(n.sid).first())) return;
  const r = await chargeWallet(env.DB, {
    userId: row.user_id,
    companyId: n.company_id,
    kind: "phone",
    micros: n.monthly_micros,
    ref: `phone:number:${n.sid}:${n.paid_until.slice(0, 10)}`,
    note: `phone number ${n.number}, month from ${n.paid_until.slice(0, 10)}`,
    prepaid: true,
    now
  });
  if (r === "short") {
    await suspendPhone(env, n.company_id, "wallet", now);
    return;
  }
  // Charged now or before: the month moves on (compare-and-set on paid_until)
  await env.DB.prepare(`UPDATE phone_number SET paid_until = ?, updated_at = ? WHERE sid = ? AND paid_until = ?`).bind(nowIso(addMonth(Date.parse(n.paid_until))), nowIso(now), n.sid, n.paid_until).run();
}

/** The company has a new owner (mcp-members.ts afterTransfer). Without the
 *  card gate its phone stops now, not at the next check: nothing is called on
 *  a wallet that can't pay. Stopped already for the old owner's wallet or
 *  card, or at a cap and now for the card: the grace starts again, so the new one has all its days (as email on
 *  own domains does: mailDomainGate). Throws when it couldn't be stopped. */
export async function phoneHandedOver(env: PhoneEnv, companyId: string, now = Date.now()): Promise<void> {
  if (!phoneConfigured(env)) return;
  const row = await phoneAccount(env.DB, companyId);
  if (!row?.account_sid || (row.status !== "active" && row.status !== "suspended")) return;
  const pays = (await eligible(env, companyId)).ok;
  if (row.status === "suspended" && row.suspend_reason !== "admin" && (!pays || row.suspend_reason === "wallet" || row.suspend_reason === "plan")) {
    await updateAccount(env.DB, row, { suspended_at: nowIso(now) }, now);
    await env.DB.prepare(`UPDATE phone_number SET release_after = ?, updated_at = ? WHERE ${NUMBERS_OF}`)
      .bind(nowIso(now + PHONE.graceDays * DAY_MS), nowIso(now), row.account_sid)
      .run();
  }
  if (pays) return;
  await suspendPhone(env, companyId, "plan", now);
  if ((await phoneAccount(env.DB, companyId))?.status === "active") throw new Error("the phone still runs");
}

async function checkAccount(env: PhoneEnv, row: PhoneAccountRow, now: number): Promise<void> {
  await updateAccount(env.DB, row, { checked_at: nowIso(now) }, now);
  // The company gone: closed at once
  const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?`).bind(row.company_id).first();
  if (!company) {
    await closePhone(env, row.company_id, "company deleted", now, row.account_sid);
    return;
  }
  // Past the grace (wallet or plan): closed, numbers released by Twilio
  if (row.status === "suspended" && (row.suspend_reason === "wallet" || row.suspend_reason === "plan") && row.suspended_at && Date.parse(row.suspended_at) + PHONE.graceDays * DAY_MS <= now) {
    if (!(await closePhone(env, row.company_id, `unpaid (${row.suspend_reason})`, now, row.account_sid))) return;
    await emailOwner(env, row, "Your company's phone numbers were released", ["Your company's phone stayed paused for " + PHONE.graceDays + " days, so its numbers were released. Turn phone on again to get new ones."], `phone-closed-${row.company_id}`);
    return;
  }
  // The owner who pays, kept here too (a deleted company's last charge); also
  // one without a card: after a handover never the old owner
  if (row.paid_by !== row.user_id) await env.DB.prepare(`UPDATE phone_account SET user_id = ? WHERE company_id = ? AND account_sid = ?`).bind(row.user_id, row.company_id, row.account_sid).run();
  const el = await eligible(env, row.company_id);
  if (!el.ok) {
    if (row.status === "active" || row.suspend_reason === "cap" || row.suspend_reason === "eu" || row.suspend_reason === "block") await suspendPhone(env, row.company_id, "plan", now);
    return;
  }
  const available = await availableUsd(env.DB, row.user_id);
  const creds = await subCreds(env, row);
  const monthCap = await companyCap(env.DB, row.company_id);
  // An EU company whose owner blocks phone (outside-eu.ts). null: not read
  // now (nothing is changed on a guess)
  const eu = await outsideEuState(env.DB, row.company_id).catch(() => null);
  const euOff = !!eu?.blocked;
  if (row.status === "active") {
    // Still on (suspending it failed when the block was turned on, or it moved here): stopped
    if (euOff) {
      await suspendPhone(env, row.company_id, "block", now);
      return;
    }
    if (!creds) return;
    // Outbound legs still running (placed by apps, or dialled by TwiML:
    // forwarded calls too) aren't in the usage until they end: each counts
    // by its minutes so far. Too long ones are ended; so are the newest
    // legs past the concurrent limit, and the newest legs whose estimate
    // would pass today's cap. Estimates never stop the line (a stranger
    // calling in can't); only rated spend does
    const running = (await allRunningCalls(env, row)).calls.map((c) => c.call);
    const minutes = (c: any) => {
      const t = Date.parse(String(c?.start_time || c?.date_created || ""));
      return Number.isFinite(t) ? Math.max(0, (now - t) / 60_000) : 0;
    };
    const today = await todaySpend(creds);
    // The cap counts calls and texts; the month and the wallet the registration fees too
    const rated = today.usd - today.fees + (await aiToday(env.DB, row.company_id, now)).spent;
    const legs = running.filter((c) => String(c?.direction || "").startsWith("outbound")).sort((a, b) => minutes(b) - minutes(a));
    const end = new Set(running.filter((c) => minutes(c) > PHONE.maxCallMinutes).map((c) => c.sid));
    let inFlight = 0;
    let kept = 0;
    for (const c of legs) {
      if (end.has(c.sid)) continue;
      const cost = Math.ceil(minutes(c)) * withMarkup(PHONE.inFlightUsdPerMinute);
      if (kept >= PHONE.maxConcurrentCalls || (rated + inFlight + cost) * 100 >= row.daily_cap_cents) end.add(c.sid);
      else {
        kept++;
        inFlight += cost;
      }
    }
    if (end.size) await endCalls(env, row, (c) => end.has(c.sid));
    const spent = today.usd + inFlight;
    if (rated * 100 >= row.daily_cap_cents) {
      await suspendPhone(env, row.company_id, "cap", now);
      return;
    }
    // The month: never past the company's monthly wallet cap
    if ((await monthCharged(env.DB, row.company_id, now)) / MICROS + spent >= monthCap) {
      await suspendPhone(env, row.company_id, "month", now);
      return;
    }
    // Today's spend isn't charged yet: the wallet must cover it (our price)
    if (available - spent < 0) await suspendPhone(env, row.company_id, "wallet", now);
    return;
  }
  // Suspended: back when the reason is gone
  if (row.suspend_reason === "admin") return;
  // An EU company that blocks phone (outside-eu.ts), or not read: stays; the
  // block lifted: back after the same checks as lifting it does
  if (row.suspend_reason === "block") {
    if (eu && !eu.blocked) await resumeForEu(env, row.company_id, now);
    return;
  }
  // Paused by the rule from before: until someone turns phone on (enablePhone)
  if (row.suspend_reason === "eu") return;
  const old = pausedByOldRule(row);
  if (available < PHONE.minWalletUsd) return;
  if (row.suspend_reason === "cap" && row.suspended_at && dayOf(Date.parse(row.suspended_at)) === dayOf(now)) return;
  if (row.suspend_reason === "month" && (await monthCharged(env.DB, row.company_id, now)) / MICROS >= monthCap) return;
  // Numbers whose month went unpaid: charged first
  const unpaid = (await liveNumbers(env.DB, row.company_id)).filter((n) => Date.parse(n.paid_until) <= now);
  for (const n of unpaid) await renewNumber(env, n, now);
  if ((await liveNumbers(env.DB, row.company_id)).some((n) => Date.parse(n.paid_until) <= now)) return;
  // Paid again, but paused by the rule from before: back to that, whatever the
  // block says. Or an EU company that blocks phone: suspended for that instead.
  // (No grace runs for either)
  if (!old && !eu) return;
  if (old || euOff) {
    await updateAccount(env.DB, row, old ? { suspend_reason: "eu", eu_paused_at: null } : { suspend_reason: "block" }, now);
    await env.DB.prepare(`UPDATE phone_number SET release_after = NULL, updated_at = ? WHERE ${NUMBERS_OF}`).bind(nowIso(now), row.account_sid).run();
    return;
  }
  await resumePhone(env, row.company_id, now);
}

/** The owner lifted the block of phone outside the EU (outside-eu-switch.ts):
 *  a phone suspended for it runs again at once (else the next check within 15
 *  minutes); also one paused by the rule before it that is turned on again (enablePhone). */
export async function resumeForEu(env: PhoneEnv, companyId: string, now = Date.now()): Promise<boolean> {
  const row = await phoneAccount(env.DB, companyId);
  const main = mainCreds(env);
  if (!main || row?.status !== "suspended" || row.suspend_reason !== "block" || !row.account_sid) return false;
  // While stopped for the EU the other checks didn't run: each first, as
  // checkAccount does. One that fails stops it for that instead
  if (!(await eligible(env, companyId)).ok) return suspendPhone(env, companyId, "plan", now).then(() => false);
  const unpaid = (await liveNumbers(env.DB, companyId)).filter((n) => Date.parse(n.paid_until) <= now);
  for (const n of unpaid) await renewNumber(env, n, now);
  const after = await phoneAccount(env.DB, companyId);
  if (after?.status !== "suspended" || after.suspend_reason !== "block") return false;
  if ((await liveNumbers(env.DB, companyId)).some((n) => Date.parse(n.paid_until) <= now)) return suspendPhone(env, companyId, "wallet", now).then(() => false);
  // Today's spend (the suspended subaccount's usage, read with our key)
  let today: { usd: number; fees: number };
  try {
    today = await todaySpend(accountsCreds(env) || main, row.account_sid);
  } catch (e) {
    console.error("phone: spend not read after the EU block", companyId, String(e).slice(0, 200));
    return false; // the 15-minute check tries again
  }
  const spent = today.usd;
  const ai = await aiToday(env.DB, companyId, now);
  const available = await availableUsd(env.DB, row.user_id);
  const why =
    available < PHONE.minWalletUsd || available - spent < 0
      ? "wallet"
      : (spent - today.fees + ai.spent) * 100 >= row.daily_cap_cents
        ? "cap"
        : (await monthCharged(env.DB, companyId, now)) / MICROS + spent >= (await companyCap(env.DB, companyId))
          ? "month"
          : null;
  if (why) return suspendPhone(env, companyId, why, now).then(() => false);
  return resumePhone(env, companyId, now);
}

/** What phone charged the company this calendar month (micro-dollars). */
export async function monthCharged(db: D1Database, companyId: string, now: number): Promise<number> {
  const r = await db
    .prepare(`SELECT COALESCE(-SUM(amount_micros), 0) AS m FROM wallet_ledger WHERE company_id = ? AND kind = 'phone' AND created_at >= ?`)
    .bind(companyId, `${new Date(now).toISOString().slice(0, 7)}-01`)
    .first<{ m: number }>();
  return Math.max(0, Number(r?.m) || 0);
}

/** The usage trigger's callback (phone-hook.ts): today's spend read from
 *  Twilio itself (the callback's own numbers aren't trusted), at most once
 *  in 5 minutes per company and slot (the AI's calls have their own, so they
 *  never use up the trigger's). */
export async function capReached(env: PhoneEnv, companyId: string, now = Date.now(), slot: "phone_trigger" | "phone_ai" = "phone_trigger"): Promise<void> {
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status !== "active") return;
  if (!(await reserveDailyLimit(env.DB, `${slot}:${companyId}:${Math.floor(now / 300_000)}`, 1))) return;
  const creds = await subCreds(env, row);
  if (!creds) return;
  const [spent, ai] = await Promise.all([todaySpend(creds), aiToday(env.DB, companyId, now)]);
  if ((spent.usd - spent.fees + ai.spent) * 100 >= row.daily_cap_cents) await suspendPhone(env, companyId, "cap", now);
}

// ---------- The view ----------

export async function phoneView(env: PhoneEnv, companyId: string, now = Date.now()) {
  const row = await phoneAccount(env.DB, companyId);
  if (!row) {
    return {
      on: false,
      available: phoneConfigured(env),
      how: `setupPhone on turns the phone on: a phone account for the company, billed to the usage wallet (Twilio's price + ${PHONE_MARKUP_BPS / 100}%). Then find one (phoneStatus search) and buy it (buyPhoneNumber), and an app with "phone": true in openpolsia.json takes its calls and texts (skill add-phone).`
    };
  }
  const numbers = await liveNumbers(env.DB, companyId);
  const month = new Date(now).toISOString().slice(0, 7);
  const spent = await env.DB.prepare(`SELECT COALESCE(-SUM(amount_micros), 0) AS m FROM wallet_ledger WHERE company_id = ? AND kind = 'phone' AND created_at >= ?`)
    .bind(companyId, `${month}-01`)
    .first<{ m: number }>();
  return {
    on: row.status !== "closed",
    status: row.status === "suspended" ? `paused (${row.suspend_reason})` : row.status,
    ...(pausedByOldRule(row) ? { how: "paused by an earlier setting; only setupPhone on starts it again" } : {}),
    ...(row.status === "setup" ? { setup: 'not finished: setupPhone on again continues it' } : {}),
    ...(row.status === "closed" ? { how: row.suspend_reason === "admin" ? "closed by OpenPolsia support: ask support to open it again" : 'closed, its numbers released: setupPhone on starts phone afresh (a new account; numbers bought again)' } : {}),
    dailyCap: money(row.daily_cap_cents / 100),
    chargedThisMonth: money(Math.max(0, Number(spent?.m) || 0) / MICROS),
    numbers: numbers.map((n) => ({
      number: n.number,
      ...(n.name ? { name: n.name } : {}),
      country: n.country,
      type: n.type,
      app: n.app,
      monthly: money(n.monthly_micros / MICROS),
      paidUntil: n.paid_until.slice(0, 10),
      ...(n.voice_region ? { handledIn: n.text_region ? `Ireland (calls and texts). ${NO_US_TEXTS}` : "Ireland (calls); texts in the US" } : {}),
      ...(n.release_after ? { releasedOn: n.release_after.slice(0, 10) } : {})
    })),
    textingUs: await textingLine(env.DB, companyId),
    pricing: PHONE_MARKUP_BPS ? `Twilio's price + ${PHONE_MARKUP_BPS / 100}%` : "Twilio's price, at cost",
    dialing: `calls to ordinary numbers in ${PHONE_DIAL_COUNTRIES.join(", ")}; premium and high-risk numbers off`
  };
}
