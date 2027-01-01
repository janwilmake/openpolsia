// WhatsApp business messaging per company, through Twilio's WhatsApp Tech
// Provider program (docs/whatsapp-tech-provider.md). Built on the company's
// phone (phone.ts): its own Twilio subaccount, one of its Twilio numbers.
//
// - Sign-up (whatsapp-signup.ts): the founder, signed in, picks one of the
//   company's numbers on our page and runs Meta's Embedded Signup there
//   (our Meta app, its configuration, Twilio's Partner Solution). In Meta's
//   popup they pick or create their own Meta business portfolio, the
//   WhatsApp Business Account and its display name, and verify the number:
//   Meta texts a code to the Twilio number, which the phone app
//   passes on to the founder like any text (we read no code and keep none),
//   and they type it in the popup. Meta's answer gives the WABA id; our server proves it with Meta
//   (wabaProblem: the code exchanged, debug_token's granted targets), the
//   only call of ours to Meta.
// - Registration (registerSender): the number as a WhatsApp sender in the
//   company's subaccount (Twilio's Senders API, messaging.twilio.com/v2,
//   with the subaccount's own credentials), its webhooks at the phone
//   hook's address (/api/phone/<company>/_whatsapp/live/inbound and
//   /status, phone-hook.ts: Twilio's signature checked with the
//   subaccount's token). Twilio registers asynchronously: CREATING, then
//   ONLINE; whatsappTick and the status action read it again.
// - Inbound: each message into the company's social inbox (social/inbox.ts:
//   network whatsapp, kind dm, account key the number's digits), its
//   window_ends_at 24 hours on; the contact's window also kept here
//   (whatsapp_window), which sending goes by.
// - Outbound: the inbox's provider (social/inbox-whatsapp.ts, listed in
//   social/inbox-all.ts). The sender is the company's inbox account
//   (accounts: no social_account row). replySocial's approved card: free-form
//   only inside the contact's window (our own record); outside it, an
//   approved template, replySocial meta {contentSid, variables}
//   (metaProblem checks it, afterWindow lets the inbox take it after
//   window_ends_at). Templates are made and listed through the phone tool
//   (Content API, Meta's approval status).
// - Caps (WHATSAPP and WA_PLATFORM_PER_DAY, here): business-initiated messages a day at Meta's
//   tier for the number (250 while unverified) and at most ours; replies a
//   day; templates made a day; a platform-wide cap.
// - Money: Meta's and Twilio's per-message fees are in the subaccount's
//   usage (totalprice), which phone already charges daily at Twilio's
//   price + 10% (phone.ts chargeDay); the daily spend cap and the stops
//   hold for WhatsApp as for calls and texts (a suspended subaccount sends
//   nothing).
// Off until META_WA_APP_ID, META_WA_CONFIG_ID, TWILIO_WA_PARTNER_SOLUTION_ID
// and META_WA_APP_SECRET are set (and phone itself): "Not available yet:
// WhatsApp onboarding pending".
import { requireDpa } from "../../platform/subprocessors";
import { outsideEuRefusal } from "../../platform/outside-eu";
import type { Env } from "../../platform/types";
import { namesCompany } from "../../platform/brand";
import { capDay, releaseDailyAmount, reserveDailyLimit } from "../../platform/caps";
import { dropWhatsAppSender, phoneAccount, subCreds, PHONE_MARKUP_BPS, type PhoneAccountRow, type PhoneEnv } from "./phone";
import { META_API_VERSION } from "../social/social-meta";
import { phoneOrigin } from "./phone-keys";
import { mainCreds, twilio, twilioList, TwilioError, TWILIO_HOSTS, type TwilioCreds } from "./twilio";
import { ingestSocialMessages, type InboxMessage } from "../social/inbox";
import { forgetSocialAccountData } from "../social/social-retention";
import { sign, unsign } from "../hosting/app-auth";

/** What sendWhatsApp answers; final: it can never go as it is (the inbox closes its card) */
export type WaSendResult = { ok: true; external_id?: string } | { ok: false; error: string; final?: boolean };

export const WA_UNAVAILABLE = "Not available yet: WhatsApp onboarding pending.";
/** The sign-up page (whatsapp-signup.ts) */
export const WHATSAPP_PATH = "/whatsapp/connect";
/** The phone hook's "app" for WhatsApp (phone-hook.ts) */
export const WA_HOOK_APP = "_whatsapp";
/** Meta's Embedded Signup popup closes after 60 minutes: our state lasts as long */
export const WA_SIGNUP_TTL_MS = 60 * 60_000;
/** WhatsApp's customer service window */
export const WA_WINDOW_MS = 86_400_000;
/** Statuses a sender sends in */
const READY = new Set(["ONLINE", "ONLINE:UPDATING"]);
/** WhatsApp per company and UTC day. Business-initiated: messages a
 *  company starts (a template after the contact's 24-hour window), at most
 *  Meta's own tier for the number (its messaging_limit: TIER_250 while the
 *  business isn't verified with Meta) and at most businessInitiatedMax of
 *  ours. Replies: free-form inside the window (the inbox's own per-account
 *  cap, social/inbox-caps.ts, is the same number). Here, not in
 *  platform/caps.ts: that file is in the Worker's first part (app-part). */
export const WHATSAPP = {
  businessInitiatedUnverified: 250,
  businessInitiatedMax: 1000,
  repliesPerDay: 1000,
  templatesPerDay: 20
} as const;

/** WhatsApp messages companies start (templates after the 24-hour window),
 *  all companies, a UTC day (key WA_PLATFORM_KEY in daily_cap): Meta bills
 *  each, and a burst is what gets numbers rated down. Here, not in
 *  caps.ts's DAILY_CAPS: the Worker's first part stays small (app-part) */
export const WA_PLATFORM_PER_DAY = 20_000;
const WA_PLATFORM_KEY = "whatsapp_business_initiated";
const nowIso = (ms = Date.now()) => new Date(ms).toISOString();

export type WaEnv = PhoneEnv & Partial<Pick<Env, "META_WA_APP_ID" | "META_WA_CONFIG_ID" | "TWILIO_WA_PARTNER_SOLUTION_ID" | "META_WA_APP_SECRET" | "META_API_VERSION" | "WHATSAPP_TEST_COMPANIES">>;

/** WhatsApp is set up on the platform: our Meta app (and its secret, for
 *  proving each sign-up's WABA with Meta), its sign-up configuration,
 *  Twilio's Partner Solution, and phone itself. */
export function whatsappAvailable(env: Partial<WaEnv> | undefined): boolean {
  return !!env && !!env.META_WA_APP_ID && !!env.META_WA_CONFIG_ID && !!env.TWILIO_WA_PARTNER_SOLUTION_ID && !!env.META_WA_APP_SECRET && !!mainCreds(env as WaEnv);
}

/** Available, and this company may sign up: while WHATSAPP_TEST_COMPANIES
 *  is set, only the companies it names (our own live test); unset: every
 *  company. A sender made before stays as it is: this gates new sign-ups.
 *  open: every company all the same, for a call through /mcp/latest
 *  (atLatest, mcp-stable.ts) or a sign-up link it gave (whatsappOpenProof):
 *  /mcp and /claude/mcp keep the list until the stores (Jan, 26 Dec 2026).
 *  /mcp/latest opens now, without waiting for Meta's listing as a
 *  sub-processor on 16 January 2027: it is Jan's own unpromoted test
 *  address, so no DPA notice applies there (Jan, 27 Dec 2026: "that
 *  address never needs to wait for dpa notices and such"). */
export function whatsappOpenFor(env: Partial<WaEnv> | undefined, companyId: string, open = false): boolean {
  if (!whatsappAvailable(env)) return false;
  if (open && companyId) return true;
  const only = env?.WHATSAPP_TEST_COMPANIES;
  if (only === undefined) return true;
  return only.split(",").some((id) => namesCompany(id, companyId));
}

export interface WhatsAppSenderRow {
  company_id: string;
  account_sid: string | null;
  waba_id: string | null;
  sender_sid: string | null;
  number: string;
  status: string;
  display_name: string | null;
  quality_rating: string | null;
  messaging_limit: string | null;
  offline_reason: string | null;
  signup_nonce: string | null;
  signup_user: string | null;
  signup_at: string | null;
  otp_sealed: string | null;
  otp_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  checked_at: string | null;
  created_at: string;
  updated_at: string;
}

/** The company's sender row, or null (none, or migration 0143 not run). */
export async function whatsappSender(db: D1Database, companyId: string): Promise<WhatsAppSenderRow | null> {
  try {
    return await db.prepare(`SELECT * FROM whatsapp_sender WHERE company_id = ?`).bind(companyId).first<WhatsAppSenderRow>();
  } catch {
    return null;
  }
}

async function updateSender(db: D1Database, companyId: string, sets: Record<string, unknown>, now = Date.now()): Promise<void> {
  // undefined: left as it is (null clears)
  const keys = Object.keys(sets).filter((k) => sets[k] !== undefined);
  await db
    .prepare(`UPDATE whatsapp_sender SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE company_id = ?`)
    .bind(...keys.map((k) => sets[k] ?? null), nowIso(now), companyId)
    .run();
}

/** The sender's key in the inbox: "wa" and its number's digits (the
 *  inbox's keys have no "+"; the prefix keeps it apart from social_account's
 *  10 hex characters, which a 10-digit number would look like) */
export const waKey = (number: string): string => "wa" + number.replace(/^\+/, "");

export const cleanE164 = (n: unknown): string | null => {
  const s = String(n ?? "").replace(/^whatsapp:/i, "").replace(/[\s()-]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : null;
};

/** How a call reaches WhatsApp: open, through /mcp/latest (whatsappOpenFor) */
export interface WaReach {
  open?: boolean;
}

/** The sign-up link's proof that /mcp/latest gave it (whatsappOpenFor's
 *  open, for the page and its calls): the company, signed, a week */
const WA_OPEN_PURPOSE = "whatsapp-open";
export const WA_OPEN_TTL_MS = 7 * 86_400_000;
export const WA_OPEN_PARAM = "open";
export async function whatsappOpenProof(env: Pick<WaEnv, "BETTER_AUTH_SECRET">, companyId: string, now = Date.now()): Promise<string> {
  return sign(env.BETTER_AUTH_SECRET, WA_OPEN_PURPOSE, { c: companyId, exp: now + WA_OPEN_TTL_MS });
}
/** Does this proof open the sign-up for this company? */
export async function whatsappOpenedBy(env: Pick<WaEnv, "BETTER_AUTH_SECRET">, companyId: string, proof: unknown): Promise<boolean> {
  if (typeof proof !== "string" || !proof || !companyId) return false;
  const d = await unsign<{ c: string; exp: number }>(env.BETTER_AUTH_SECRET, WA_OPEN_PURPOSE, proof);
  return d?.c === companyId;
}

/** The sign-up page's address for a company, on its brand's site. Open
 *  (/mcp/latest) for a company the list leaves out: with its proof */
export async function whatsappConnectUrl(env: WaEnv, companyId: string, o: WaReach = {}): Promise<string> {
  const base = `${await phoneOrigin(env, companyId)}${WHATSAPP_PATH}?company=${encodeURIComponent(companyId)}`;
  return o.open && !whatsappOpenFor(env, companyId) ? `${base}&${WA_OPEN_PARAM}=${encodeURIComponent(await whatsappOpenProof(env, companyId))}` : base;
}

/** Meta sends its code to the number by text: a calls-only number never gets it */
export const waNoSms = (number: string) =>
  `${number} takes calls only: it can't receive texts, and WhatsApp needs a number that receives texts (Meta sends its code by text). Ask your AI: “buy a phone number that receives texts, for WhatsApp”.`;
/** ... nor one whose app takes no texts (its "phone" without sms: Twilio sends them to nobody) */
export const waAppNoTexts = (number: string) =>
  `The app on ${number} takes calls only, so a text to it reaches nobody, and WhatsApp needs one: Meta sends its code by text. Ask your AI: “let our phone app take texts, with texts by email”. Then open this link again.`;

/** Does a text to this number of the company's reach someone? Twilio's
 *  IncomingPhoneNumbers (the subaccount's own): "calls-only", the number
 *  can't receive texts (capabilities.sms); "app-no-texts", its texts go to
 *  no app (SmsUrl at the _none sink, phone.ts numberUrls, or none); null:
 *  not known now (Twilio didn't answer) */
export async function numberTexts(env: WaEnv, acc: PhoneAccountRow, sid: string): Promise<"ok" | "calls-only" | "app-no-texts" | null> {
  if (!/^PN[0-9a-f]{32}$/i.test(sid)) return null;
  const creds = await subCreds(env, acc);
  if (!creds) return null;
  try {
    const n = await twilio(creds, "GET", `${TWILIO_HOSTS.api}/Accounts/${creds.user}/IncomingPhoneNumbers/${sid}.json`);
    const caps = n?.capabilities || {};
    const sms = caps.sms ?? caps.SMS;
    if (sms === false) return "calls-only";
    if (sms !== true) return null;
    // Texts to a TwiML app of its own (we set none): it decides, not sms_url
    if (typeof n?.sms_application_sid === "string" && /^AP[0-9a-f]{32}$/i.test(n.sms_application_sid)) return "ok";
    const url = typeof n?.sms_url === "string" ? n.sms_url.trim() : "";
    return !url || /\/_none\/live\/sms$/.test(url.split("?")[0]) ? "app-no-texts" : "ok";
  } catch (e) {
    console.error("whatsapp: number not read", String((e as Error)?.message || e).slice(0, 120));
    return null;
  }
}
/** Why a text to this number reaches nobody, for the founder; null: it reaches them */
export const waTextsProblem = (number: string, t: Awaited<ReturnType<typeof numberTexts>>): string | null =>
  t === "calls-only" ? waNoSms(number) : t === "app-no-texts" ? waAppNoTexts(number) : t === null ? `Twilio didn't say whether ${number} receives texts; try again in a minute.` : null;

/** Where Twilio sends the sender's messages and statuses (phone-hook.ts). */
export async function whatsappHookBase(env: WaEnv, companyId: string): Promise<string> {
  return `${await phoneOrigin(env, companyId)}/api/phone/${encodeURIComponent(companyId)}/${WA_HOOK_APP}/live`;
}

const sendersUrl = `${TWILIO_HOSTS.messagingV2}/Channels/Senders`;

async function activeCreds(env: WaEnv, companyId: string): Promise<{ row: PhoneAccountRow; creds: TwilioCreds } | { error: string }> {
  // A company that holds customer data: Twilio and WhatsApp only with a DPA (subprocessors.ts)
  const noDpa = (await requireDpa(env.DB, companyId, "twilio")) || (await requireDpa(env.DB, companyId, "whatsapp")) || (await outsideEuRefusal(env.DB, companyId, "phone"));
  if (noDpa) return { error: noDpa };
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status === "setup") return { error: "WhatsApp runs on the company's phone: turn it on first (setupPhone on)." };
  if (row.status === "closed") return { error: "The company's phone was closed: turn it on again (setupPhone on) and buy a number first." };
  if (row.status === "suspended") return { error: `The company's phone is paused (${row.suspend_reason}): WhatsApp waits for it.` };
  const creds = await subCreds(env, row);
  if (!creds) return { error: "Phone's credentials couldn't be read: setupPhone on again (it finishes the setup)." };
  return { row, creds };
}

/** A live number of the company's (phone_number). */
async function ownsNumber(db: D1Database, companyId: string, number: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x FROM phone_number WHERE company_id = ? AND number = ? AND released_at IS NULL`).bind(companyId, number).first());
}

/** A sender as Twilio answered it, into the row. */
async function applySender(db: D1Database, companyId: string, s: any, now: number): Promise<void> {
  const reason = Array.isArray(s?.offline_reasons) && s.offline_reasons.length ? String(s.offline_reasons[0]?.message || s.offline_reasons[0]?.code || "").slice(0, 300) : null;
  await updateSender(
    db,
    companyId,
    {
      sender_sid: /^XE[0-9a-f]{32}$/i.test(String(s?.sid)) ? s.sid : null,
      status: String(s?.status || "CREATING").toUpperCase().slice(0, 40),
      quality_rating: s?.properties?.quality_rating ? String(s.properties.quality_rating).slice(0, 20) : null,
      messaging_limit: s?.properties?.messaging_limit ? String(s.properties.messaging_limit).slice(0, 40) : null,
      display_name: s?.profile?.name ? String(s.profile.name).slice(0, 100) : undefined,
      offline_reason: reason,
      checked_at: nowIso(now)
    },
    now
  );
}

/**
 * The company's number as a WhatsApp sender in its subaccount (Senders
 * API), on the WABA the sign-up gave. Safe to run again: a sender made
 * before (its answer lost) is found by its number, not made twice.
 */
export async function registerSender(env: WaEnv, companyId: string, now = Date.now(), o: WaReach = {}): Promise<{ ok: true; row: WhatsAppSenderRow } | { ok: false; error: string }> {
  if (!whatsappAvailable(env)) return { ok: false, error: WA_UNAVAILABLE };
  const row = await whatsappSender(env.DB, companyId);
  if (!row?.waba_id && !whatsappOpenFor(env, companyId, o.open)) return { ok: false, error: WA_UNAVAILABLE };
  if (!row?.waba_id) return { ok: false, error: "No WhatsApp Business Account yet: the founder runs the sign-up first (phoneStatus whatsapp gives the link)." };
  if (row.status === "closed") return { ok: false, error: "WhatsApp was closed with the phone: sign up again." };
  const a = await activeCreds(env, companyId);
  if ("error" in a) return { ok: false, error: a.error };
  if (!(await ownsNumber(env.DB, companyId, row.number))) return { ok: false, error: `${row.number} isn't one of the company's numbers anymore: sign up again with another.` };
  const senderId = `whatsapp:${row.number}`;
  let s: any = null;
  try {
    const del = (x: any) => twilio(a.creds, "DELETE", `${sendersUrl}/${x.sid}`).catch((e) => (e instanceof TwilioError && e.status === 404 ? null : Promise.reject(e)));
    const otherWaba = (x: any) => !!x?.configuration?.waba_id && String(x.configuration.waba_id) !== row.waba_id;
    // The stored sender (kept through a new sign-up): on another number or
    // another WhatsApp Business Account, it goes (at Twilio and Meta)
    if (row.sender_sid) {
      s = await twilio(a.creds, "GET", `${sendersUrl}/${row.sender_sid}`).catch((e) => (e instanceof TwilioError && e.status === 404 ? null : Promise.reject(e)));
      if (s && (s.sender_id !== senderId || otherWaba(s))) {
        await del(s);
        s = null;
      }
    }
    // One made before whose answer was lost: found by its number; one of
    // an earlier sign-up on another WABA goes, and is made again
    if (!s) s = (await twilioList(a.creds, sendersUrl, "senders", { Channel: "whatsapp", PageSize: 50 }, 500)).find((x) => x?.sender_id === senderId) ?? null;
    if (s && otherWaba(s)) {
      await del(s);
      s = null;
    }
    if (!s) {
      const base = await whatsappHookBase(env, companyId);
      s = await twilio(a.creds, "POST", sendersUrl, {}, {
        json: {
          sender_id: senderId,
          configuration: { waba_id: row.waba_id },
          webhook: { callback_url: `${base}/inbound`, callback_method: "POST", status_callback_url: `${base}/status`, status_callback_method: "POST" },
          profile: { name: row.display_name || undefined }
        }
      });
    }
    if (!/^XE[0-9a-f]{32}$/i.test(String(s?.sid))) throw new TwilioError(500, null, "Twilio made no sender.");
  } catch (e) {
    const msg = String((e as Error)?.message || e).slice(0, 300);
    await updateSender(env.DB, companyId, { status: "failed", offline_reason: msg }, now);
    return { ok: false, error: `Registering ${row.number} for WhatsApp stopped: ${msg} Try again (setupPhone whatsapp); the sign-up stays.` };
  }
  await applySender(env.DB, companyId, s, now);
  return { ok: true, row: (await whatsappSender(env.DB, companyId))! };
}

/** The sender read again from Twilio (status, quality rating, tier). */
export async function refreshSender(env: WaEnv, companyId: string, now = Date.now()): Promise<WhatsAppSenderRow | null> {
  const row = await whatsappSender(env.DB, companyId);
  if (!row?.sender_sid || row.status === "closed") return row;
  const acc = await phoneAccount(env.DB, companyId);
  const creds = acc && acc.status === "active" ? await subCreds(env, acc) : null;
  // Not readable now (the phone paused): its turn taken all the same, so
  // the tick's queue moves on
  if (!creds) {
    await updateSender(env.DB, companyId, { checked_at: nowIso(now) }, now).catch(() => {});
    return row;
  }
  try {
    await applySender(env.DB, companyId, await twilio(creds, "GET", `${sendersUrl}/${row.sender_sid}`), now);
  } catch (e) {
    if (e instanceof TwilioError && e.status === 404) await updateSender(env.DB, companyId, { status: "failed", offline_reason: "Twilio has no such sender anymore." }, now);
    else {
      // Its turn taken all the same (the tick's queue moves on)
      await updateSender(env.DB, companyId, { checked_at: nowIso(now) }, now).catch(() => {});
      console.error("whatsapp: sender not read", companyId, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return whatsappSender(env.DB, companyId);
}

/** Every 15 minutes (phoneTick): senders still registering, and the
 *  others' quality and tier every 6 hours. */
export async function whatsappTick(env: WaEnv, now = Date.now()): Promise<void> {
  // Sign-ups past their hour: their state goes (and any code kept before 18 Dec 2026)
  await env.DB.prepare(`UPDATE whatsapp_sender SET signup_nonce = NULL, otp_sealed = NULL, otp_at = NULL WHERE status = 'signup' AND signup_at < ? AND (signup_nonce IS NOT NULL OR otp_sealed IS NOT NULL)`)
    .bind(nowIso(now - WA_SIGNUP_TTL_MS))
    .run()
    .catch(() => {});
  if (!whatsappAvailable(env)) return;
  let rows: { company_id: string }[] = [];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT w.company_id FROM whatsapp_sender w JOIN phone_account a ON a.company_id = w.company_id AND a.status = 'active'
            WHERE w.sender_sid IS NOT NULL AND w.status NOT IN ('closed', 'failed', 'signup')
            AND (w.status != 'ONLINE' OR w.checked_at IS NULL OR w.checked_at < ?) ORDER BY COALESCE(w.checked_at, '') LIMIT 50`
        )
          .bind(nowIso(now - 6 * 3_600_000))
          .all<{ company_id: string }>()
      ).results ?? [];
  } catch {
    return;
  }
  for (const r of rows) await refreshSender(env, r.company_id, now).catch(() => {});
}

// ---------- The 24-hour window ----------

async function recordInbound(db: D1Database, companyId: string, contact: string, now: number): Promise<void> {
  await db
    .prepare(`INSERT INTO whatsapp_window (company_id, contact, last_inbound_at) VALUES (?1, ?2, ?3) ON CONFLICT(company_id, contact) DO UPDATE SET last_inbound_at = MAX(last_inbound_at, ?3)`)
    .bind(companyId, contact, nowIso(now))
    .run();
}

/** The contact wrote to the company's WhatsApp at some time (and the phone wasn't closed since). */
async function everWrote(db: D1Database, companyId: string, contact: string): Promise<boolean> {
  try {
    return !!(await db.prepare(`SELECT 1 AS x FROM whatsapp_window WHERE company_id = ? AND contact = ?`).bind(companyId, contact).first());
  } catch {
    return false;
  }
}

/** When the contact's window ends (ms), or 0: they never wrote, or not in 24 hours. */
export async function windowEndsAt(db: D1Database, companyId: string, contact: string): Promise<number> {
  try {
    const r = await db.prepare(`SELECT last_inbound_at FROM whatsapp_window WHERE company_id = ? AND contact = ?`).bind(companyId, contact).first<{ last_inbound_at: string }>();
    return r ? Date.parse(r.last_inbound_at) + WA_WINDOW_MS : 0;
  } catch {
    return 0;
  }
}

// ---------- Twilio's requests (phone-hook.ts, after the signature) ----------

const MEDIA_WORD: Record<string, string> = { image: "a photo", video: "a video", audio: "a voice message", application: "a file" };

/** A message to the company's WhatsApp number: into the inbox. */
export async function whatsappInbound(env: WaEnv, account: PhoneAccountRow, p: URLSearchParams, now = Date.now()): Promise<Response> {
  const empty = () => new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', { headers: { "content-type": "text/xml; charset=utf-8" } });
  const companyId = account.company_id;
  const sender = await whatsappSender(env.DB, companyId);
  const to = cleanE164(p.get("To"));
  const from = cleanE164(p.get("From"));
  const sid = String(p.get("MessageSid") || p.get("SmsMessageSid") || "");
  if (!sender || !to || to !== sender.number || !from || !/^(SM|MM)[0-9a-f]{32}$/i.test(sid)) return empty();
  const n = Math.min(10, Number(p.get("NumMedia")) || 0);
  const media = Array.from({ length: n }, (_, i) => String(p.get(`MediaContentType${i}`) || "").split("/")[0]).filter(Boolean);
  const text = String(p.get("Body") || p.get("ButtonText") || "").slice(0, 4096);
  const body = text || (media.length ? `[${media.map((m) => MEDIA_WORD[m] || "an attachment").join(", ")}]` : `[${String(p.get("MessageType") || "message").slice(0, 30)}]`);
  try {
    await recordInbound(env.DB, companyId, from, now);
  } catch (e) {
    console.error("whatsapp: window not kept", companyId, String(e).slice(0, 200));
  }
  const msg: InboxMessage = {
    network: "whatsapp",
    accountKey: waKey(sender.number),
    kind: "dm",
    externalId: sid,
    threadRef: from,
    authorId: from,
    authorName: String(p.get("ProfileName") || from).slice(0, 100),
    authorHandle: from,
    body,
    url: null,
    receivedAt: nowIso(now),
    windowEndsAt: nowIso(now + WA_WINDOW_MS),
    meta: {
      messageType: String(p.get("MessageType") || "text").slice(0, 30),
      ...(media.length ? { media } : {}),
      ...(p.get("OriginalRepliedMessageSid") ? { replyTo: String(p.get("OriginalRepliedMessageSid")).slice(0, 40) } : {}),
      ...(p.get("ButtonPayload") ? { button: String(p.get("ButtonPayload")).slice(0, 200) } : {})
    }
  };
  // Never throws; 0 when it was there already (Twilio sent it twice)
  await ingestSocialMessages(env as unknown as Env, companyId, [msg]);
  return empty();
}

/** A sent message's status: a failure is kept on the sender (its code). */
export async function whatsappStatus(env: WaEnv, account: PhoneAccountRow, p: URLSearchParams, now = Date.now()): Promise<Response> {
  const status = String(p.get("MessageStatus") || p.get("SmsStatus") || "");
  if (status === "failed" || status === "undelivered") {
    const code = String(p.get("ErrorCode") || "").replace(/\D/g, "").slice(0, 10) || null;
    await updateSender(env.DB, account.company_id, { last_error_code: code, last_error_at: nowIso(now) }, now).catch(() => {});
    console.log("whatsapp: message", status, account.company_id, code);
  }
  return new Response(null, { status: 204 });
}

// ---------- Sending (the inbox's provider) ----------

const WA_OUTSIDE_WINDOW =
  "Outside WhatsApp's 24-hour window: this contact hasn't written in 24 hours, so only an approved template may go (Meta's rule). Put it on the card as meta {contentSid: \"HX...\", variables: {\"1\": \"...\"}}: phoneStatus templates lists the approved ones, setupPhone template makes one.";

/** Business-initiated messages a day: Meta's tier for the number (TIER_250,
 *  TIER_1K, ... TIER_UNLIMITED), at most ours. */
export function businessInitiatedLimit(tier: string | null | undefined): number {
  const m = /TIER_(\d+)(K)?/i.exec(String(tier || ""));
  const meta = /UNLIMITED/i.test(String(tier || "")) ? Infinity : m ? Number(m[1]) * (m[2] ? 1000 : 1) : WHATSAPP.businessInitiatedUnverified;
  return Math.max(1, Math.min(meta, WHATSAPP.businessInitiatedMax));
}

export function cleanVariables(v: unknown): Record<string, string> | { error: string } {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return { error: 'variables: an object like {"1": "Ada"}.' };
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 20) return { error: "variables: at most 20." };
  for (const [k, x] of entries) {
    if (!/^\d{1,2}$/.test(k)) return { error: 'variables: numbered keys, like "1".' };
    const s = String(x ?? "");
    if (!s || s.length > 1024) return { error: `variables ${k}: 1 to 1024 characters.` };
    out[k] = s;
  }
  return out;
}

/** The template as it will read (its body from Twilio, the variables filled in) against `said`, the text the founder approves: null when the same */
async function templateTextProblem(creds: TwilioCreds, sid: string, vars: Record<string, string>, said: string): Promise<{ error: string; final: boolean } | null> {
  let body = "";
  try {
    const c = await twilio(creds, "GET", `${TWILIO_HOSTS.content}/Content/${sid}`);
    body = String(c?.types?.["twilio/text"]?.body ?? "");
  } catch (e) {
    return e instanceof TwilioError && e.status === 404 ? { error: "No such template in the company's account (phoneStatus templates).", final: true } : { error: String((e as Error).message).slice(0, 300), final: false };
  }
  if (!body) return { error: "That template has no text to show the founder: use a text template (setupPhone template).", final: true };
  const missing = [...new Set([...body.matchAll(/\{\{(\d{1,2})\}\}/g)].map((m) => m[1]))].filter((k) => !vars[k]);
  if (missing.length) return { error: `variables: a value for ${missing.map((k) => `{{${k}}}`).join(", ")}.`, final: true };
  const reads = body.replace(/\{\{(\d{1,2})\}\}/g, (_, k: string) => vars[k]);
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  if (norm(reads) !== norm(said)) return { error: `The text isn't the template as it will read, so it can't go. It reads: "${reads.slice(0, 1000)}". Draft the answer again with exactly that text.`, final: true };
  return null;
}

/** For the inbox's draft (inbox-whatsapp.ts metaProblem): the template is
 *  the company's and the card's text is it as it will read; null when
 *  fine. final: false when it may pass later (Twilio didn't answer) */
export async function templateDraftProblem(env: WaEnv, companyId: string, contentSid: string, variables: unknown, text: string): Promise<{ error: string; final: boolean } | null> {
  if (!whatsappAvailable(env)) return { error: WA_UNAVAILABLE, final: false };
  const vars = cleanVariables(variables);
  if ("error" in vars) return { error: vars.error, final: true };
  // The phone paused, or its credentials unread: not now, maybe later
  const a = await activeCreds(env, companyId);
  if ("error" in a) return { error: a.error, final: false };
  return templateTextProblem(a.creds, contentSid, vars, text.trim());
}

/**
 * One WhatsApp message from the company's sender. Free-form text only in
 * the contact's window (our own record of their last message); a template
 * (contentSid, approved by Meta) at any time. Counted against the caps.
 */
export async function sendWhatsApp(
  env: WaEnv,
  companyId: string,
  o: { to: unknown; text?: unknown; contentSid?: unknown; variables?: unknown; accountKey?: string },
  now = Date.now()
): Promise<WaSendResult> {
  if (!whatsappAvailable(env)) return { ok: false, error: WA_UNAVAILABLE };
  const sender = await whatsappSender(env.DB, companyId);
  if (!sender || !READY.has(sender.status)) return { ok: false, error: sender ? `The company's WhatsApp number isn't ready (${sender.status}): phoneStatus whatsapp says why.` : "WhatsApp isn't set up for this company: phoneStatus whatsapp gives the sign-up link." };
  if (o.accountKey && o.accountKey !== waKey(sender.number)) return { ok: false, error: `That isn't the company's WhatsApp number (${sender.number}).`, final: true };
  const to = cleanE164(o.to);
  if (!to) return { ok: false, error: "to: the contact's number, like +31612345678." };
  const a = await activeCreds(env, companyId);
  if ("error" in a) return { ok: false, error: a.error };
  const inWindow = (await windowEndsAt(env.DB, companyId, to)) > now;
  const params: Record<string, string> = { From: `whatsapp:${sender.number}`, To: `whatsapp:${to}`, StatusCallback: `${await whatsappHookBase(env, companyId)}/status` };
  if (o.contentSid !== undefined && o.contentSid !== null && o.contentSid !== "") {
    const sid = String(o.contentSid);
    if (!/^HX[0-9a-f]{32}$/.test(sid)) return { ok: false, error: "contentSid: a template's SID, HX... (phoneStatus templates)." };
    const vars = cleanVariables(o.variables);
    if ("error" in vars) return { ok: false, error: vars.error };
    // Outside the window Meta takes only an approved template: asked of
    // Twilio itself (also proves it is this subaccount's)
    if (!inWindow) {
      let st = "";
      let category = "";
      try {
        const r = await twilio(a.creds, "GET", `${TWILIO_HOSTS.content}/Content/${sid}/ApprovalRequests`);
        st = String(r?.whatsapp?.status || "").toLowerCase();
        category = String(r?.whatsapp?.category || "").toUpperCase();
      } catch (e) {
        return { ok: false, error: e instanceof TwilioError && e.status === 404 ? "No such template in the company's account (phoneStatus templates)." : String((e as Error).message).slice(0, 300) };
      }
      if (st !== "approved") return { ok: false, error: `That template isn't approved by Meta (${st || "not submitted"}); outside the 24-hour window only an approved one may go.` };
      // Marketing only to someone who wrote to the company's WhatsApp
      // before (our record of it): no cold marketing from our platform
      if (category === "MARKETING" && !(await everWrote(env.DB, companyId, to))) return { ok: false, error: "A marketing template goes only to someone who wrote to the company's WhatsApp before. Use a utility template about something they asked for, or wait for them to write.", final: true };
    }
    // What the founder approved (the card's text) must be the template as
    // it will read (checked when drafted too: inbox-whatsapp.ts metaProblem)
    const said = String(o.text ?? "").trim();
    if (said) {
      const why = await templateTextProblem(a.creds, sid, vars, said);
      if (why) return { ok: false, error: why.error, final: why.final };
    }
    params.ContentSid = sid;
    if (Object.keys(vars).length) params.ContentVariables = JSON.stringify(vars);
  } else {
    if (!inWindow) return { ok: false, error: WA_OUTSIDE_WINDOW, final: true };
    const text = String(o.text ?? "").trim();
    if (!text || text.length > 4096) return { ok: false, error: "The text: 1 to 4096 characters." };
    params.Body = text;
  }
  // Caps: messages the company starts at Meta's tier for the number (and
  // ours, and the platform's); replies in the window apart. Each place
  // taken is given back when Twilio doesn't take the message
  const day = capDay();
  const taken: string[] = [];
  const giveBack = () => Promise.all(taken.map((k) => releaseDailyAmount(env.DB, k, 1, day)));
  if (!inWindow) {
    const limit = businessInitiatedLimit(sender.messaging_limit);
    if (!(await reserveDailyLimit(env.DB, `wa_bi:${companyId}`, limit))) return { ok: false, error: `${limit} WhatsApp messages to people outside their 24-hour window today, the most for this number (Meta's tier: ${sender.messaging_limit || "TIER_250 until the business is verified with Meta"}). Try tomorrow (UTC).` };
    taken.push(`wa_bi:${companyId}`);
    if (!(await reserveDailyLimit(env.DB, WA_PLATFORM_KEY, WA_PLATFORM_PER_DAY))) {
      await giveBack();
      return { ok: false, error: "WhatsApp's platform limit for today is reached; try tomorrow (UTC)." };
    }
    taken.push(WA_PLATFORM_KEY);
  } else {
    if (!(await reserveDailyLimit(env.DB, `wa_reply:${companyId}`, WHATSAPP.repliesPerDay))) return { ok: false, error: `${WHATSAPP.repliesPerDay} WhatsApp replies today, the most a day; try tomorrow (UTC).` };
    taken.push(`wa_reply:${companyId}`);
  }
  try {
    const m = await twilio(a.creds, "POST", `${TWILIO_HOSTS.api}/Accounts/${a.creds.user}/Messages.json`, params);
    return { ok: true, external_id: String(m?.sid || "") };
  } catch (e) {
    await giveBack();
    return { ok: false, error: String((e as Error).message).slice(0, 300) };
  }
}

// ---------- Templates (Content API) ----------

export const TEMPLATE_CATEGORIES = ["UTILITY", "MARKETING"] as const;

export interface TemplateInput {
  name?: unknown;
  language?: unknown;
  body?: unknown;
  category?: unknown;
  examples?: unknown;
}

/** The company's templates with Meta's approval status. */
export async function listTemplates(env: WaEnv, companyId: string, o: WaReach = {}): Promise<{ templates: any[] } | { error: string }> {
  if (!whatsappAvailable(env)) return { error: WA_UNAVAILABLE };
  // Not open to this company and no sender of its own: as if WhatsApp were off
  if (!whatsappOpenFor(env, companyId, o.open)) {
    const row = await whatsappSender(env.DB, companyId);
    if (!row || row.status === "signup" || row.status === "closed") return { error: WA_UNAVAILABLE };
  }
  const a = await activeCreds(env, companyId);
  if ("error" in a) return a;
  try {
    const list = await twilioList(a.creds, `${TWILIO_HOSTS.content}/ContentAndApprovals`, "contents", { PageSize: 100 }, 300);
    return {
      templates: list.map((c) => {
        const ap = c?.approval_requests || {};
        return {
          contentSid: c?.sid,
          name: ap.name || c?.friendly_name,
          language: c?.language,
          body: c?.types?.["twilio/text"]?.body ?? null,
          variables: c?.variables || {},
          category: ap.category || null,
          status: ap.status || "unsubmitted",
          ...(ap.rejection_reason ? { rejected: String(ap.rejection_reason).slice(0, 300) } : {})
        };
      })
    };
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 300) };
  }
}

/** A text template made and sent to Meta for approval (minutes to a day). */
export async function createTemplate(env: WaEnv, companyId: string, t: TemplateInput): Promise<{ contentSid: string; status: string; note: string } | { error: string }> {
  if (!whatsappAvailable(env)) return { error: WA_UNAVAILABLE };
  const name = String(t.name ?? "").trim();
  const language = String(t.language ?? "en").trim();
  const body = String(t.body ?? "").trim();
  const category = String(t.category ?? "UTILITY").toUpperCase();
  if (!/^[a-z0-9_]{1,100}$/.test(name)) return { error: "template.name: lowercase letters, digits and _ (like order_ready)." };
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) return { error: "template.language: like en, nl or en_US." };
  if (!body || body.length > 1024) return { error: "template.body: 1 to 1024 characters, variables as {{1}}, {{2}}." };
  if (!(TEMPLATE_CATEGORIES as readonly string[]).includes(category)) return { error: "template.category: UTILITY (about something the customer did or asked for) or MARKETING." };
  const used = [...new Set([...body.matchAll(/\{\{(\d{1,2})\}\}/g)].map((m) => m[1]))].sort((x, y) => Number(x) - Number(y));
  if (used.some((k, i) => Number(k) !== i + 1)) return { error: "template.body: number the variables {{1}}, {{2}}, ... in order." };
  const examples = cleanVariables(t.examples);
  if ("error" in examples) return { error: `template.examples: ${examples.error}` };
  const missing = used.filter((k) => !examples[k]);
  if (missing.length) return { error: `template.examples: an example for ${missing.map((k) => `{{${k}}}`).join(", ")} (Meta reviews with them).` };
  const a = await activeCreds(env, companyId);
  if ("error" in a) return a;
  const sender = await whatsappSender(env.DB, companyId);
  if (!sender?.waba_id) return { error: "WhatsApp isn't set up for this company: phoneStatus whatsapp gives the sign-up link." };
  if (!(await reserveDailyLimit(env.DB, `wa_template:${companyId}`, WHATSAPP.templatesPerDay))) return { error: `${WHATSAPP.templatesPerDay} templates today, the most a day.` };
  let sid: string;
  try {
    const c = await twilio(a.creds, "POST", `${TWILIO_HOSTS.content}/Content`, {}, {
      json: { friendly_name: name, language, variables: Object.fromEntries(used.map((k) => [k, examples[k]])), types: { "twilio/text": { body } } }
    });
    sid = String(c?.sid || "");
    if (!/^HX[0-9a-f]{32}$/.test(sid)) throw new TwilioError(500, null, "Twilio made no template.");
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 300) };
  }
  try {
    const r = await twilio(a.creds, "POST", `${TWILIO_HOSTS.content}/Content/${sid}/ApprovalRequests/whatsapp`, {}, { json: { name, category } });
    return { contentSid: sid, status: String(r?.status || "received"), note: "Sent to Meta: approved in minutes to a day (phoneStatus templates). Until then it goes only inside a contact's 24-hour window." };
  } catch (e) {
    return { contentSid: sid, status: "unsubmitted", note: `Made, but not sent to Meta: ${String((e as Error).message).slice(0, 200)}` };
  }
}

// ---------- The view (phone tool) ----------

export async function whatsappView(env: WaEnv, companyId: string, o: WaReach = {}, now = Date.now()) {
  if (!whatsappAvailable(env)) return { whatsapp: WA_UNAVAILABLE };
  let row = await whatsappSender(env.DB, companyId);
  // Not open to this company yet, and nothing of it here: as if WhatsApp were off
  if (!whatsappOpenFor(env, companyId, o.open) && (!row || row.status === "signup" || row.status === "closed")) return { whatsapp: WA_UNAVAILABLE };
  const pricing = `Meta's and Twilio's per-message fees + ${PHONE_MARKUP_BPS / 100}%, in the phone's daily usage (wallet)`;
  if (!row || row.status === "signup" || row.status === "closed") {
    const acc = await phoneAccount(env.DB, companyId);
    const numbers = acc && acc.status !== "closed" ? ((await env.DB.prepare(`SELECT number, app FROM phone_number WHERE company_id = ? AND released_at IS NULL ORDER BY created_at`).bind(companyId).all<{ number: string; app: string | null }>()).results ?? []) : [];
    const first = !acc || acc.status === "setup" || acc.status === "closed" ? "Turn the phone on (setupPhone on), buy a number (phoneStatus search, buyPhoneNumber buy), then: " : !numbers.length ? "Buy a number first (phoneStatus search, buyPhoneNumber buy; WhatsApp takes the company's own Twilio number), then: " : "";
    // Meta texts its code to the number: without an app on it, nobody gets that text
    const app = numbers.some((n) => n.app) ? "" : "put the phone app live on the number (readSkill add-phone: it emails the founder their texts, so also Meta's code), then ";
    return {
      whatsapp: "not connected",
      numbers: numbers.map((n) => n.number),
      connect: await whatsappConnectUrl(env, companyId, o),
      how: `${first}${app}the founder opens the connect link signed in (a computer is easiest), picks the number (one that receives texts: a calls-only number never gets Meta's code), and in Meta's popup picks or creates their own Meta business, the WhatsApp account and its display name (their business's own name), and types the code Meta texts to the number, which they get by email from the phone app (never ask for it or read it for them). The popup allows 60 minutes. Meta reviews the display name; business verification with Meta lifts the 250-a-day limit.`,
      pricing
    };
  }
  // Still registering: asked again now (Twilio registers in minutes)
  if (!READY.has(row.status) && row.status !== "failed") row = (await refreshSender(env, companyId, now)) ?? row;
  const tier = businessInitiatedLimit(row.messaging_limit);
  return {
    whatsapp: READY.has(row.status) ? "on" : row.status === "failed" ? "registration failed" : "registering",
    number: row.number,
    status: row.status,
    displayName: row.display_name,
    qualityRating: row.quality_rating || "UNKNOWN",
    messagingLimit: row.messaging_limit || "TIER_250 (until the business is verified with Meta)",
    startedPerDay: tier,
    ...(row.offline_reason ? { reason: row.offline_reason } : {}),
    ...(row.status === "failed" ? { retry: "setupPhone whatsapp registers it again" } : {}),
    ...(row.last_error_code ? { lastFailedMessage: { code: row.last_error_code, at: row.last_error_at } } : {}),
    how: "Messages arrive in the social inbox. Replies go through it (replySocial); free-form only within 24 hours of the contact's last message, else an approved template on the card: meta {contentSid, variables} (phoneStatus templates).",
    pricing
  };
}

/** The sign-up's state for one company and founder: a fresh nonce on the
 *  row (its hash; single use, WA_SIGNUP_TTL_MS), the number and display
 *  name chosen. Answers the raw nonce for the page, or an error. */
export async function startSignup(env: WaEnv, companyId: string, userId: string, number: string, displayName: string, o: WaReach = {}, now = Date.now()): Promise<{ state: string } | { error: string }> {
  const noDpa = (await requireDpa(env.DB, companyId, "twilio")) || (await requireDpa(env.DB, companyId, "whatsapp")) || (await outsideEuRefusal(env.DB, companyId, "phone"));
  if (noDpa) return { error: noDpa };
  if (!whatsappOpenFor(env, companyId, o.open)) return { error: WA_UNAVAILABLE };
  const acc = await phoneAccount(env.DB, companyId);
  if (!acc?.account_sid || acc.status !== "active") return { error: "The company's phone isn't on: ask your AI to turn it on (setupPhone on)." };
  const owned = await env.DB.prepare(`SELECT sid FROM phone_number WHERE company_id = ? AND number = ? AND released_at IS NULL`).bind(companyId, number).first<{ sid: string }>();
  if (!owned) return { error: "Pick one of the company's numbers." };
  const existing = await whatsappSender(env.DB, companyId);
  if (existing && READY.has(existing.status)) return { error: `WhatsApp is on already, on ${existing.number}.` };
  // Meta texts its code to the number: one that takes calls only (or whose app takes no texts) never gets it
  const texts = waTextsProblem(number, await numberTexts(env, acc, owned.sid));
  if (texts) return { error: texts };
  const state = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const at = nowIso(now);
  try {
    await env.DB.prepare(
      `INSERT INTO whatsapp_sender (company_id, account_sid, number, status, display_name, signup_nonce, signup_user, signup_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'signup', ?4, ?5, ?6, ?7, ?7, ?7)
       ON CONFLICT(company_id) DO UPDATE SET account_sid = ?2, number = ?3, status = 'signup', display_name = ?4, signup_nonce = ?5, signup_user = ?6, signup_at = ?7,
         waba_id = NULL, otp_sealed = NULL, otp_at = NULL, offline_reason = NULL, quality_rating = NULL, messaging_limit = NULL, updated_at = ?7`
    )
      .bind(companyId, acc.account_sid, number, displayName, await signupHash(state), userId, at)
      .run();
  } catch (e) {
    console.error("whatsapp: sign-up not started", String(e).slice(0, 200));
    return { error: "WhatsApp isn't ready on the platform yet; try again later." };
  }
  return { state };
}

export async function signupHash(state: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("whatsapp-signup:" + state)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Meta's Graph API (whatsapp-signup's check only) */
const graph = (env: WaEnv, path: string) => `https://graph.facebook.com/${/^v\d{1,3}\.\d$/.test(env.META_API_VERSION || "") ? env.META_API_VERSION : META_API_VERSION}/${path}`;

/**
 * The WABA id the page posted is the founder's own: the sign-up's code
 * exchanged (our app's secret) for the business token, and Meta's
 * debug_token must list it among the whatsapp_business_management targets
 * (the token is used for that only: not kept, never logged). WhatsApp is
 * off without the secret (whatsappAvailable).
 */
export async function wabaProblem(env: WaEnv, wabaId: string, code: string): Promise<string | null> {
  if (!env.META_WA_APP_SECRET) return WA_UNAVAILABLE;
  if (!/^[A-Za-z0-9_.\-#]{10,2000}$/.test(code)) return "Meta gave no sign-in code: start again.";
  const get = async (url: string) => {
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return j;
  };
  try {
    const t = await get(graph(env, `oauth/access_token?${new URLSearchParams({ client_id: env.META_WA_APP_ID!, client_secret: env.META_WA_APP_SECRET, code })}`));
    if (typeof t?.access_token !== "string" || !t.access_token) return "Meta didn't confirm the sign-up: start again.";
    const d = await get(graph(env, `debug_token?${new URLSearchParams({ input_token: t.access_token, access_token: `${env.META_WA_APP_ID}|${env.META_WA_APP_SECRET}` })}`));
    const data = d?.data || {};
    if (data.is_valid !== true || String(data.app_id) !== String(env.META_WA_APP_ID)) return "Meta didn't confirm the sign-up: start again.";
    const scopes = Array.isArray(data.granular_scopes) ? data.granular_scopes : [];
    const ok = scopes.some((g: any) => g?.scope === "whatsapp_business_management" && Array.isArray(g.target_ids) && g.target_ids.map(String).includes(wabaId));
    return ok ? null : "That WhatsApp Business Account isn't the one Meta's window gave access to: start again.";
  } catch (e) {
    console.error("whatsapp: sign-up not confirmed with Meta", String((e as Error)?.message || e).slice(0, 80));
    return "Meta didn't answer: start again in a minute.";
  }
}

/** Meta's answer (the page's FINISH): the state taken once, by the founder
 *  it was made for, within the hour; the WABA id checked as the founder's
 *  own (wabaProblem), kept; the sender registered. */
export async function finishSignup(
  env: WaEnv,
  companyId: string,
  userId: string,
  state: string,
  wabaId: string,
  code = "",
  now = Date.now()
): Promise<{ ok: true; row: WhatsAppSenderRow } | { ok: false; error: string; status: number }> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return { ok: false, error: "This sign-up isn't ours: start again.", status: 400 };
  if (!/^\d{5,25}$/.test(wabaId)) return { ok: false, error: "Meta gave no WhatsApp Business Account: start again.", status: 400 };
  let taken: { company_id: string } | null = null;
  try {
    // The state is spent first (two answers at once: one goes on)
    taken = await env.DB.prepare(
      `UPDATE whatsapp_sender SET signup_nonce = NULL, otp_sealed = NULL, updated_at = ?1
        WHERE company_id = ?2 AND status = 'signup' AND signup_nonce = ?3 AND signup_user = ?4 AND signup_at > ?5 RETURNING company_id`
    )
      .bind(nowIso(now), companyId, await signupHash(state), userId, nowIso(now - WA_SIGNUP_TTL_MS))
      .first<{ company_id: string }>();
  } catch {
    taken = null;
  }
  if (!taken) return { ok: false, error: "This sign-up expired (60 minutes) or was used: start again from the link.", status: 403 };
  const why = await wabaProblem(env, wabaId, code);
  if (why) return { ok: false, error: why, status: 403 };
  await updateSender(env.DB, companyId, { waba_id: wabaId, status: "CREATING" }, now);
  const r = await registerSender(env, companyId, now);
  return r.ok ? r : { ok: false, error: r.error, status: 502 };
}

/** WhatsApp off for the company (the founder's yes): its sender deleted at
 *  Twilio (and so at Meta); the number stays the company's. */
export async function whatsappOff(env: WaEnv, companyId: string, now = Date.now()): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await whatsappSender(env.DB, companyId);
  if (!row || row.status === "closed") return { ok: false, error: "WhatsApp isn't on for this company." };
  const acc = await phoneAccount(env.DB, companyId);
  const creds = acc && acc.status === "active" ? await subCreds(env, acc) : null;
  if (row.sender_sid) {
    if (!creds) return { ok: false, error: "The company's phone is paused: Twilio takes no changes until it runs again." };
    if (!(await dropWhatsAppSender(env, companyId, creds, now))) return { ok: false, error: "Twilio didn't take WhatsApp off; try again." };
  }
  await updateSender(env.DB, companyId, { status: "closed", signup_nonce: null, otp_sealed: null }, now);
  await env.DB.prepare(`DELETE FROM whatsapp_window WHERE company_id = ?`).bind(companyId).run().catch(() => {});
  // Its messages leave the social inbox within 24 hours (social-retention.ts)
  await forgetSocialAccountData(env, companyId, { network: "whatsapp" });
  return { ok: true };
}
