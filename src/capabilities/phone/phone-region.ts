// Twilio's Ireland region (IE1) for EU companies (research/phone.md,
// "Ireland"). A region is a Twilio of its own: its own hosts, auth token, API
// keys, calls, recordings and texts. Shared by all: the subaccount and its
// status, its numbers and where each is handled, usage and its triggers.
//
// The one source for host and credentials: credentials know their region, and
// twilio.ts sends a call to that region's host. subCreds (phone.ts) are the
// US ones; irelandCreds here the Irish ones; accountPlaces both, for whatever
// must see every call (the spending limits). Where a number is handled is in
// its own row (voice_region, text_region), never guessed from its company.
//
// On with TWILIO_IE1_AUTH_TOKEN (types.ts). Without it: no company starts in
// Ireland; one that is there goes on, as its own token is kept.
import { companyRegion } from "../../platform/company-region";
import { open, seal } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import type { PhoneAccountRow, PhoneNumberRow } from "./phone";
import { TWILIO_HOSTS, twilio, type TwilioCreds } from "./twilio";

export const IRELAND = "ie1";
const TOKEN_NAME = "phone:ie1-auth";
type RegionEnv = Pick<Env, "DB" | "BETTER_AUTH_SECRET" | "TWILIO_ACCOUNT_SID" | "TWILIO_IE1_AUTH_TOKEN">;

/** Our main account in Ireland, or null when that isn't set up. */
export const irelandMain = (env: Pick<Env, "TWILIO_ACCOUNT_SID" | "TWILIO_IE1_AUTH_TOKEN">): TwilioCreds | null =>
  env.TWILIO_ACCOUNT_SID && env.TWILIO_IE1_AUTH_TOKEN ? { user: env.TWILIO_ACCOUNT_SID, pass: env.TWILIO_IE1_AUTH_TOKEN, region: IRELAND } : null;

/** A new phone or number of this company belongs in Ireland. Throws when the
 *  company's region can't be read: never decided on a guess. */
export const wantsIreland = async (env: RegionEnv, companyId: string): Promise<boolean> => !!irelandMain(env) && (await companyRegion(env, companyId)) === "eu";

/** The subaccount's own credentials in Ireland; null: it has none. Throws
 *  when that can't be read. */
export async function irelandCreds(env: RegionEnv, accountSid: string | null): Promise<TwilioCreds | null> {
  if (!accountSid) return null;
  const r = await env.DB.prepare(`SELECT auth_token_sealed FROM phone_region WHERE account_sid = ?`)
    .bind(accountSid)
    .first<{ auth_token_sealed: string }>()
    .catch((e) => {
      // Before migration 0219
      if (/no such table/i.test(String((e as Error)?.message ?? e))) return null;
      throw e;
    });
  if (!r) return null;
  const pass = await open(env.BETTER_AUTH_SECRET, accountSid, TOKEN_NAME, r.auth_token_sealed);
  if (!pass) throw new Error("the phone's credentials in Ireland couldn't be read");
  return { user: accountSid, pass, region: IRELAND };
}

/** The subaccount's token in Ireland, read from Twilio and kept. Twilio gives
 *  it only to our main account's own token in Ireland. usToken: the same one
 *  back would mean that the US answered. */
export async function readIrelandToken(env: RegionEnv, accountSid: string, usToken: string): Promise<TwilioCreds> {
  const main = irelandMain(env);
  if (!main) throw new Error("Twilio's Ireland region isn't set up on the platform.");
  const a = await twilio(main, "GET", `${TWILIO_HOSTS.api}/Accounts/${accountSid}.json`);
  if (a?.sid !== accountSid || typeof a.auth_token !== "string" || !a.auth_token || a.auth_token === usToken) throw new Error("Twilio gave no token for the phone account in Ireland.");
  return { user: accountSid, pass: a.auth_token, region: IRELAND };
}
export async function keepIrelandToken(env: RegionEnv, creds: TwilioCreds): Promise<void> {
  await env.DB.prepare(`INSERT INTO phone_region (account_sid, auth_token_sealed, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(account_sid) DO UPDATE SET auth_token_sealed = ?2`)
    .bind(creds.user, await seal(env.BETTER_AUTH_SECRET, creds.user, TOKEN_NAME, creds.pass), new Date().toISOString())
    .run();
}

/** Every region the account's calls can be in, with who may ask there: its
 *  own credentials first, then our main account's (a suspended subaccount
 *  refuses its own). An unreadable Irish token leaves our main one, so no
 *  region is ever left out in silence. */
export async function accountPlaces(env: RegionEnv, row: Pick<PhoneAccountRow, "account_sid">, us: TwilioCreds | null, usMain: TwilioCreds | null): Promise<{ region: "us1" | "ie1"; who: TwilioCreds[] }[]> {
  const ie = await irelandCreds(env, row.account_sid).catch((e) => {
    console.error("phone: Ireland's credentials not read", String((e as Error)?.message || e).slice(0, 200));
    return undefined;
  });
  const both = (...c: (TwilioCreds | null | undefined)[]) => c.filter((x): x is TwilioCreds => !!x);
  return [...(us ? [{ region: "us1" as const, who: both(us, usMain) }] : []), ...(ie === null ? [] : [{ region: "ie1" as const, who: both(ie, irelandMain(env)) }])];
}

/** Is a request signed by this account? A region signs with its own token,
 *  and a number that moves can call from both for some minutes. Ireland's is
 *  only read when the US one doesn't fit. Throws when it can't be read. */
export async function signedByAccount(env: RegionEnv, accountSid: string | null, usToken: string | null, fits: (token: string) => Promise<boolean>): Promise<boolean> {
  if (usToken && (await fits(usToken))) return true;
  const ie = await irelandCreds(env, accountSid);
  return !!ie && (await fits(ie.pass));
}

/** Can this number's texts go through Ireland? Not a +1 number (Twilio:
 *  "+1 phone numbers are not supported in IE1"), nor the number WhatsApp is on
 *  (WhatsApp isn't there; whether its number's texts may be isn't written down). */
export async function textsCanGo(env: Pick<Env, "DB">, n: Pick<PhoneNumberRow, "company_id" | "number">): Promise<boolean> {
  if (n.number.startsWith("+1")) return false;
  return !(await env.DB.prepare(`SELECT 1 AS x FROM whatsapp_sender WHERE company_id = ? AND number = ? AND status != 'closed'`).bind(n.company_id, n.number).first());
}

const LOCK_MS = 10 * 60_000;
export const BUSY = "This number is being changed just now. Try again in a minute.";
/** One change at a time to a number's region or addresses, so that our
 *  record, Twilio's routing and the addresses in both regions stay the same
 *  story. fn gets the number as it is now, and the lock its writes name (a
 *  change that took too long has lost it). Null: someone else has it. */
export async function withNumber<T>(env: Pick<Env, "DB">, sid: string, fn: (n: PhoneNumberRow | null, lock: string) => Promise<T>): Promise<T | null> {
  const lock = `${new Date(Date.now() + LOCK_MS).toISOString()}|${crypto.randomUUID()}`;
  let n: PhoneNumberRow | null;
  try {
    n = await env.DB.prepare(`UPDATE phone_number SET region_lock = ?1 WHERE sid = ?2 AND (region_lock IS NULL OR region_lock < ?3) RETURNING *`).bind(lock, sid, new Date().toISOString()).first<PhoneNumberRow>();
  } catch (e) {
    // Before migration 0219: no number has a region
    if (/no such column/i.test(String((e as Error)?.message ?? e))) return fn(null, lock);
    throw e;
  }
  if (!n) return null;
  try {
    return await fn(n, lock);
  } finally {
    await env.DB.prepare(`UPDATE phone_number SET region_lock = NULL WHERE sid = ? AND region_lock = ?`).bind(sid, lock).run().catch((e) => console.error("phone: a number's lock stays 10 minutes", String(e).slice(0, 120)));
  }
}
