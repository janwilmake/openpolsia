// A company's phone to another company of the same owner (the move tool's
// kind "phone", mcp-move.ts; deleteCompany's move, mcp/delete-keeps.ts). A
// company has one phone account at Twilio (phone_account: company_id is its
// key), so it moves whole: the account with its key and daily cap, every
// number with what is paid, its usage per day and its compliance records.
// Recordings are the account's, so they stay reachable. What a call does
// (forward to, greeting, voicemail) lives in the app that answers: that app
// moves with it, and the rows here switch at the app's switch.
//
// - The target may not have phone: two accounts don't merge (refused). One
//   it closed before is put away, as turning phone on again does.
// - The switch is one D1 batch, which checks again that one person owns
//   both companies and that the target isn't being deleted: the app's copy
//   before it can take minutes. Twilio isn't asked anything in it: its
//   requests to the old addresses find the account by its SID
//   (phone-hook.ts), so calls go on before, during and after it.
// - Money: the last days are charged before the switch; what that misses is
//   charged from the new company, by the same day rows (chargeDay), and a
//   number's month is charged by its own date (renewNumber): nothing twice,
//   nothing lost.
import { mayMoveSql } from "../../platform/company-lock";
import { open, seal } from "../../platform/secrets";
import { TEXTING_FACTS_NAME } from "./texting-line";
import { PHONE_AUTH_NAME, PHONE_KEY_NAME } from "./phone-keys";
import { DAY_MS, PHONE, chargeDay, liveNumbers, nameSubaccount, notifyPhoneChanged, phoneAccount, pointAtCompany, subCreds, type PhoneEnv } from "./phone";
import { movePhoneAi } from "./phone-ai-gate";
import type { PhoneAppSettings } from "./phone-settings";
import { forgetOutsideEu, outsideEuRefusal } from "../../platform/outside-eu";

interface Co {
  id: string;
  slug: string;
  name: string;
}

export interface PhoneMovePlan {
  accountSid: string;
  /** The live numbers, as +14155550123 */
  numbers: string[];
  /** The app that answers them (null: none) */
  app: string | null;
  /** Moved before (a call again after a cut-off): only finishPhoneMove is left */
  done: boolean;
}

/** The company has phone (or support closed it): another one can't move in. */
export const PHONE_TAKEN_SQL = `(p.status != 'closed' OR p.suspend_reason = 'admin')`;

/** Why this company's phone can't move now, or null. */
export async function phoneStuck(env: PhoneEnv, companyId: string): Promise<string | null> {
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status === "active") return null;
  if (row.status === "suspended") {
    const why = { cap: "today's spend cap is reached", month: "the month's wallet cap is reached", wallet: "the wallet is empty", plan: "there is no saved card", block: "its owner blocks phone services outside the EU", eu: "by an earlier setting; setupPhone on starts it again", admin: "by support" }[row.suspend_reason || ""];
    return `phone is paused${why ? ` (${why})` : ""}: it moves once it runs again`;
  }
  return row.status === "setup" ? "phone isn't set up yet" : "phone is closed";
}

/** What moving the phone would do, or why it can't. name: one of its
 *  numbers, or "phone". */
export async function planPhoneMove(env: PhoneEnv, from: Co, to: Co, name: string): Promise<PhoneMovePlan | { error: string }> {
  const wanted = name.toLowerCase() === "phone" ? null : name.replace(/[\s()-]/g, "");
  if (wanted !== null && !/^\+[1-9]\d{6,14}$/.test(wanted)) return { error: 'name: one of the company\'s numbers, like +14155550123, or "phone".' };
  const [row, there] = await Promise.all([phoneAccount(env.DB, from.id), phoneAccount(env.DB, to.id)]);
  const of = async (companyId: string) => {
    const numbers = await liveNumbers(env.DB, companyId);
    return wanted === null || numbers.some((n) => n.number === wanted) ? numbers : null;
  };
  if (!row?.account_sid || row.status === "closed") {
    // Moved already? Asked again after a cut-off: what is left is finished
    const moved = wanted !== null && there?.account_sid && there.status === "active" ? await of(to.id) : null;
    if (moved) return { accountSid: there!.account_sid!, numbers: moved.map((n) => n.number), app: moved.find((n) => n.app)?.app ?? null, done: true };
    return { error: `${from.slug} has no phone to move.` };
  }
  const stuck = await phoneStuck(env, from.id);
  if (stuck) return { error: `${from.slug}'s ${stuck}.` };
  // Into an EU company: not while its owner blocks phone outside the EU
  // (outside-eu.ts). Read now, not from the 30-second copy: nothing asks again
  forgetOutsideEu(to.id);
  const outside = await outsideEuRefusal(env.DB, to.id, "phone");
  if (outside) return { error: outside };
  if (there && (there.status !== "closed" || there.suspend_reason === "admin")) {
    return {
      error:
        there.status === "closed"
          ? `Support closed ${to.slug}'s phone: ask support first.`
          : `${to.slug} has phone already, and two phone accounts don't merge: pick another company, or close ${to.slug}'s phone first (its numbers go for good).`
    };
  }
  const numbers = await of(from.id);
  if (!numbers) return { error: `${wanted} isn't a number of ${from.slug} (phoneStatus lists them).` };
  const apps = [...new Set(numbers.map((n) => n.app).filter((a): a is string => !!a))];
  if (apps.length > 1) return { error: `More than one app answers ${from.slug}'s numbers (${apps.join(", ")}): point them at one first (setupPhone assign).` };
  return { accountSid: row.account_sid, numbers: numbers.map((n) => n.number), app: apps[0] ?? null, done: false };
}

/** Before the switch: the last days charged to the company that used them.
 *  What fails here is charged after it. */
export async function chargeBeforeMove(env: PhoneEnv, companyId: string, now = Date.now()): Promise<void> {
  const row = await phoneAccount(env.DB, companyId);
  const creds = row ? await subCreds(env, row) : null;
  if (!row || !creds) return;
  try {
    for (let i = PHONE.meterDays; i >= 0; i--) await chargeDay(env, row, creds, new Date(now - i * DAY_MS).toISOString().slice(0, 10), now);
  } catch (e) {
    console.error("phone move: last usage not charged yet", String((e as Error)?.message || e).slice(0, 200));
  }
}

/** The switch: every row of the account to the other company, in one
 *  batch. All of it or nothing. back: a move that can't finish, undone
 *  (holder: the delete it ran for, company-lock.ts). */
export async function switchPhone(env: PhoneEnv, accountSid: string, from: { id: string }, to: { id: string }, now = Date.now(), back?: { holder?: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = env.DB;
  const row = await phoneAccount(db, from.id);
  if (!row || row.account_sid !== accountSid || row.status !== "active") return { ok: false, error: "The phone changed meanwhile: try again." };
  // Sealed for one company each (secrets.ts): opened here, sealed for the other
  const again = async (name: string, sealed: string | null) => {
    if (!sealed) return null;
    const v = await open(env.BETTER_AUTH_SECRET, from.id, name, sealed);
    return v ? seal(env.BETTER_AUTH_SECRET, to.id, name, v) : null;
  };
  const [token, key] = [await again(PHONE_AUTH_NAME, row.auth_token_sealed), await again(PHONE_KEY_NAME, row.key_secret_sealed)];
  if (!token || !key) return { ok: false, error: "The phone's credentials couldn't be read: turn phone on again (it finishes the setup), then try again." };
  const at = new Date(now).toISOString();
  const may = mayMoveSql("?1", "?2", back);
  const mine = `EXISTS (SELECT 1 FROM phone_account WHERE company_id = ?1 AND account_sid = ?3 AND status = 'active') AND ${may}`;
  const moved = `EXISTS (SELECT 1 FROM phone_account WHERE company_id = ?2 AND account_sid = ?3)`;
  const bind = (sql: string) => db.prepare(sql).bind(from.id, to.id, accountSid);
  const done = await db.batch([
    // One the target closed before: put away, as enablePhone does (its last days were charged when it closed)
    bind(`DELETE FROM phone_usage_day WHERE company_id = ?2 AND ${mine} AND NOT EXISTS (SELECT 1 FROM phone_account p WHERE p.company_id = ?2 AND ${PHONE_TAKEN_SQL})`),
    bind(`DELETE FROM phone_account AS p WHERE p.company_id = ?2 AND NOT ${PHONE_TAKEN_SQL} AND ${mine}`),
    db
      .prepare(
        `UPDATE phone_account SET company_id = ?2, auth_token_sealed = ?4, key_secret_sealed = ?5, updated_at = ?6
          WHERE company_id = ?1 AND account_sid = ?3 AND status = 'active' AND auth_token_sealed = ?7 AND key_secret_sealed = ?8 AND NOT EXISTS (SELECT 1 FROM phone_account WHERE company_id = ?2) AND ${may}`
      )
      .bind(from.id, to.id, accountSid, token, key, at, row.auth_token_sealed, row.key_secret_sealed),
    bind(`UPDATE phone_number SET company_id = ?2 WHERE company_id = ?1 AND ${moved}`),
    bind(`UPDATE phone_usage_day SET company_id = ?2 WHERE company_id = ?1 AND ${moved}`),
    bind(`UPDATE phone_compliance SET company_id = ?2 WHERE company_id = ?1 AND ${moved}`)
  ]);
  if (!done[2]?.meta?.changes) return { ok: false, error: "The phone, or one of the two companies, changed meanwhile: try again." };
  // Its registration for US texting goes along (texting.ts), outside the
  // batch: migration 0210 may not have run. A run under way stops by itself
  // (its row is gone from the old company); the lease goes, so the next goes on
  const reg = await db.prepare(`SELECT facts_sealed FROM phone_texting WHERE company_id = ?`).bind(from.id).first<{ facts_sealed: string | null }>().catch(() => null);
  if (reg) {
    const facts = await again(TEXTING_FACTS_NAME, reg.facts_sealed);
    await db
      .batch([
        db.prepare(`DELETE FROM phone_texting WHERE company_id = ?`).bind(to.id),
        db.prepare(`UPDATE phone_texting SET company_id = ?2, facts_sealed = ?3, lease = NULL, lease_until = NULL WHERE company_id = ?1`).bind(from.id, to.id, facts)
      ])
      .catch((e) => console.error("phone move: texting not moved", String(e).slice(0, 120)));
  }
  // The owner's yes to AI on the phone too (outside the batch: migration 0217)
  await movePhoneAi(db, from.id, to.id, now);
  // Its WhatsApp sender and windows go along (whatsapp.ts), outside the
  // batch: migration 0143 may not have run. The target had no phone, so
  // what it has of WhatsApp is dead (a closed sender, old windows): gone
  // first, then this account's moved. Its webhooks still name the old
  // company; phone-hook.ts finds the account by its SID
  await db
    .batch([
      db.prepare(`DELETE FROM whatsapp_sender WHERE company_id = ?2`).bind(from.id, to.id),
      db.prepare(`DELETE FROM whatsapp_window WHERE company_id = ?2`).bind(from.id, to.id),
      db.prepare(`UPDATE whatsapp_sender SET company_id = ?2 WHERE company_id = ?1`).bind(from.id, to.id),
      db.prepare(`UPDATE whatsapp_window SET company_id = ?2 WHERE company_id = ?1`).bind(from.id, to.id)
    ])
    .catch((e) => console.error("phone move: whatsapp not moved", String(e).slice(0, 120)));
  await Promise.all([notifyPhoneChanged(env, from.id), notifyPhoneChanged(env, to.id)]);
  return { ok: true };
}

/** After the switch, at Twilio: the numbers, the cap's trigger and the
 *  account's name say the new company. Safe to do again; calls also work
 *  without it (phone-hook.ts finds the account by its SID). */
export async function finishPhoneMove(env: PhoneEnv, to: { id: string }, app: string | null, routes: PhoneAppSettings | null, now = Date.now()): Promise<{ ok: boolean }> {
  try {
    await pointAtCompany(env, to.id, app, routes, now);
    await nameSubaccount(env, to.id);
    return { ok: true };
  } catch (e) {
    console.error("phone move: not finished at Twilio", String((e as Error)?.message || e).slice(0, 200));
    return { ok: false };
  }
}
