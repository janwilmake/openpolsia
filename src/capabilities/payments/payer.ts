// A person in the team pays for a company instead of its owner. Who pays is
// answered in one place (payer-of.ts); this file changes it.
//
// 1. The owner gives someone in the team the right (giveRight: the company
//    page, or the members tool; also with an invite). It charges nobody.
// 2. That person accepts on a page of ours (/pay/<company>, payer-routes.ts):
//    signed in, their own click, with a card of their own with auto-recharge
//    or a monthly top-up, and their own monthly limit for this company. No
//    tool, link or other person can do it for them (acceptPayer has one
//    caller: that page's POST).
// 3. It ends (endPayer) when they stop, the owner takes the right back or
//    pays again, they leave or are removed, their account goes, the company
//    changes owner or is deleted, or their card or wallet fails. Who pays
//    changes at once (payer-of.ts checks it on every read); ending it also
//    tells the company (its DO settles the month, wallet.ts) and emails both.
//    Where the owner didn't choose to pay, the company first runs
//    PAYER_GRACE_DAYS on the owner's wallet, up to the limit the owner had,
//    then pauses (no more wallet use: apps.ts) until the owner pays
//    (ownerPays) or someone accepts.
// payerSweep (worker.ts, every 15 minutes) finishes what was cut off, finds
// arrangements that ended by themselves and cards that fail, and ends all of
// them once TEAM_PAYER is off.
//
// A limit that is reached (theirs for the company, their account's, their
// auto-recharge's monthly most) is no failure: the apps wait, as with an
// owner's limit.
import { recordAudit, type SignIn } from "../../platform/audit";
import type { EmailLink } from "../../platform/email-layout";
import { companyBrand, type Brand } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import { AUTO_CHARGE_READY_SQL, FREE_ALLOWANCE_USD, ownerGate } from "../../platform/pricing";
import type { Env } from "../../platform/types";
import { usageMarkupOn, usageMarkupStart } from "../../platform/usage";
import { sendPlatformEmail } from "../email/mail";
import { ARRANGEMENT_SQL, PAYER_GRACE_DAYS, payerOf, payerTables, payersOn, payersReady } from "./payer-of";
import { AVAILABLE_SQL, WALLET, companyCap, money, walletNumbers, walletSettings } from "./wallet";
import { companyDo } from "../../platform/company-region";

type MarkupEnv = Partial<Pick<Env, "USAGE_MARKUP_FROM" | "PRICING_V3_BILLING_FROM">>;
export type PayerCtx = Pick<Env, "DB" | "COMPANY_DO"> & Partial<Pick<Env, "RESEND_API_KEY" | "TEAM_PAYER">> & MarkupEnv;
export const PAYER_PATH = "/pay/";
export const payerPageUrl = (brand: Pick<Brand, "siteDomain">, companyId: string) => `https://${brand.siteDomain}${PAYER_PATH}${encodeURIComponent(companyId)}`;
const DAY = 86_400_000;
/** Emails that offer someone to pay, per company and UTC day */
export const PAYER_OFFERS_PER_DAY = 10;

/** Why an arrangement ended. stopped, right, left, failed, account: the
 *  owner's wallet pays for PAYER_GRACE_DAYS. */
export type PayerEnd = "stopped" | "right" | "left" | "failed" | "account" | "owner" | "handover" | "deleted" | "off";
const GRACE: readonly PayerEnd[] = ["stopped", "right", "left", "failed", "account"];

/** The price in words: at cost until the mark-up starts (usage.ts) */
export function priceWords(env: MarkupEnv): string {
  const from = usageMarkupStart(env);
  return usageMarkupOn(env) ? "cost + 10%" : `at cost, + 10% from ${Number.isFinite(from) ? new Date(from).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "21 December 2026"}`;
}
export const FREE_SHARED = `The first ${money(FREE_ALLOWANCE_USD).replace(".00", "")} a month is free, once for this and your own companies together.`;
/** What the page says they pay for, kept with the acceptance. */
export const paysForText = (env: MarkupEnv): string => `What the company's apps use from now on: hosting, databases, storage, AI, video calls and email, up to your limit. Price: ${priceWords(env)}. ${FREE_SHARED}`;
export const NOT_YOURS = "Not domains, phone numbers, ads or anything it used before: those stay with its owner.";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const id = () => crypto.randomUUID();

/** The company's budget follows who pays now. Its row is marked once it did;
 *  else payerSweep tries again. */
async function tell(env: PayerCtx, companyId: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      await (companyDo(env, companyId) as unknown as { appPayerChanged(): Promise<unknown> }).appPayerChanged();
      return true;
    } catch (e) {
      console.error("payer: company not told", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return false;
}
async function told(env: PayerCtx, companyId: string, now: number): Promise<void> {
  if (await tell(env, companyId)) await env.DB.prepare(`UPDATE company_payer SET told_at = ? WHERE company_id = ? AND told_at IS NULL`).bind(new Date(now).toISOString(), companyId).run();
}

const people = (db: D1Database, ids: string[]) =>
  Promise.all(ids.map((u) => db.prepare(`SELECT email, name FROM "user" WHERE id = ?`).bind(u).first<{ email: string | null; name: string | null }>()));

/** The links of the emails about who pays (here and budget-alert.ts). two: the one that needs both pages, in a sentence */
export const payerLinks = (page: string, billing = "", two = false): EmailLink[] => [
  { url: billing, words: two ? "check your card" : "add one" },
  ...(two ? [{ url: page, words: "accept again" }] : ["Open its billing page", "See what it costs, and accept", "Pay for it", "Change it, or stop", "Its usage, your limit and card", "Raise it", "Add credit", "Its usage"].map((button) => ({ url: page, button })))
];

async function mail(env: PayerCtx, companyId: string, to: string | null | undefined, subject: string, lines: string[], key: string): Promise<boolean> {
  if (!to) return true;
  if (!env.RESEND_API_KEY) return false;
  const brand = await companyBrand(env.DB, companyId);
  return sendPlatformEmail(env.RESEND_API_KEY, { to, subject, text: ["Hi,", "", ...lines, "", "OpenPolsia"].join("\n"), look: { links: payerLinks(payerPageUrl(brand, companyId), `https://${brand.siteDomain}/billing`, /then accept again at/.test(lines[0])) }, brand }, key).catch(() => false);
}

// ---------- The right ----------

/** The owner lets someone in the team pay. "given" (they get an email with
 *  the page), "had" (they have it already; the email goes again while they
 *  don't pay), "no" (not in the team, or the caller isn't the owner), "busy"
 *  (too many emails today). */
export async function giveRight(env: PayerCtx, o: { companyId: string; ownerId: string; userId: string; email?: boolean }, now = Date.now()): Promise<"given" | "had" | "no" | "busy"> {
  const db = env.DB;
  const m = await db
    .prepare(`SELECT m.billing_right AS r, m.billing_by AS b FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.company_id = ?1 AND m.user_id = ?2 AND c.user_id = ?3`)
    .bind(o.companyId, o.userId, o.ownerId)
    .first<{ r: string | null; b: string | null }>();
  if (!m) return "no";
  const had = !!m.r && m.b === o.ownerId;
  if (o.email !== false && !(await reserveDailyLimit(db, `payer_offer:${o.companyId}`, PAYER_OFFERS_PER_DAY))) return "busy";
  if (!had) {
    const r = await db
      .prepare(
        `UPDATE company_member SET billing_right = ?1, billing_by = ?2 WHERE company_id = ?3 AND user_id = ?4 AND (billing_right IS NULL OR billing_by IS NOT ?2)
           AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?3 AND c.user_id = ?2)`
      )
      .bind(id(), o.ownerId, o.companyId, o.userId)
      .run();
    if (!r.meta?.changes) return giveRight(env, { ...o, email: false }, now);
  }
  const paying = had && (await payerOf(env, o.companyId))?.userId === o.userId;
  if (o.email !== false && !paying) {
    const [[to, owner], c] = await Promise.all([people(db, [o.userId, o.ownerId]), db.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(o.companyId).first<{ name: string }>()]);
    const who = owner?.name ? `${owner.name} (${owner.email})` : owner?.email || "The owner";
    await mail(
      env,
      o.companyId,
      to?.email,
      `Pay for ${c?.name}?`,
      [`${who} lets you pay for what ${c?.name} uses.`, "", `See what it costs, and accept: ${payerPageUrl(await companyBrand(db, o.companyId), o.companyId)}`, "", "Nothing is charged before you accept there yourself, with your own card and monthly limit. Don't want to? Ignore this email."],
      `payer-offer:${o.companyId}:${o.userId}:${now}`
    );
  }
  return had ? "had" : "given";
}

/** The owner takes it back; if they paid, that ends too. false: they
 *  didn't have it (or the caller isn't the owner). */
export async function takeRight(env: PayerCtx, o: { companyId: string; ownerId: string; userId: string; signedIn: SignIn }, now = Date.now()): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE company_member SET billing_right = NULL, billing_by = NULL WHERE company_id = ?1 AND user_id = ?2 AND billing_right IS NOT NULL AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?1 AND c.user_id = ?3)`
  )
    .bind(o.companyId, o.userId, o.ownerId)
    .run();
  if (!r.meta?.changes) return false;
  await endPayer(env, o.companyId, "right", { userId: o.userId, signedIn: o.signedIn }, now);
  return true;
}

/** Whether an invite gives the right (for its page). */
export const invitedToPay = async (env: PayerCtx, inviteId: string): Promise<boolean> =>
  (await payersReady(env).catch(() => false)) && !!(await env.DB.prepare(`SELECT 1 AS x FROM company_invite WHERE id = ? AND billing = 1`).bind(inviteId).first());

/** An invite the owner made with the right (company_invite.billing) was
 *  accepted: the new member gets it. The page goes on to /pay; the email has
 *  it for later. */
export async function rightFromInvite(env: PayerCtx, inviteId: string, userId: string): Promise<boolean> {
  if (!(await payersReady(env))) return false;
  const i = await env.DB.prepare(`SELECT i.company_id, i.invited_by FROM company_invite i WHERE i.id = ? AND i.billing = 1 AND i.accepted_by = ?`).bind(inviteId, userId).first<{ company_id: string; invited_by: string }>();
  // (invited_by must still be the owner: giveRight checks)
  if (!i) return false;
  const o = { companyId: i.company_id, ownerId: i.invited_by, userId };
  let r = await giveRight(env, o);
  if (r === "busy") r = await giveRight(env, { ...o, email: false });
  return r === "given" || r === "had";
}

/** Who has the right now (user ids), for the team's lists. */
export async function rightHolders(db: D1Database, companyId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare(`SELECT m.user_id FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.company_id = ? AND m.billing_right IS NOT NULL AND m.billing_by = c.user_id`)
    .bind(companyId)
    .all<{ user_id: string }>();
  return new Set((results ?? []).map((r) => r.user_id));
}

// ---------- Accepting ----------

/** The limit someone may set for a company (cents), or null. */
export function limitCents(v: unknown): number | null {
  const n = Math.round(Number(String(v ?? "").trim()) * 100);
  return String(v ?? "").trim() !== "" && Number.isFinite(n) && n >= 100 && n <= WALLET.capMax * 100 ? n : null;
}

/** SQL: user ?u can pay: a card saved, charging by itself, not declined, and
 *  the wallet not below zero (a refund, a dispute: it draws nothing) */
const CAN_PAY = (u: string) => `(${AUTO_CHARGE_READY_SQL(u)} AND NOT EXISTS (SELECT 1 FROM wallet fw WHERE fw.user_id = ${u} AND fw.recharge_failed_at IS NOT NULL) AND ${AVAILABLE_SQL(u)} >= 0)`;
export const canPay = async (db: D1Database, userId: string): Promise<boolean> => (await db.prepare(`SELECT ${CAN_PAY("?1")} AS ok`).bind(userId).first<{ ok: number }>())?.ok === 1;

/**
 * The signed-in person takes over paying, from this moment. Everything is
 * checked again in the statement that does it: the right they saw (rightId)
 * is still theirs and given by the present owner, they aren't the owner,
 * their card can pay, and nobody else pays (one open row per company: of two
 * at once, one gets it). Called only by their own click (payer-routes.ts).
 */
export async function acceptPayer(env: PayerCtx, o: { companyId: string; user: { id: string; email: string }; rightId: string; limitCents: number }, now = Date.now()): Promise<"ok" | "right" | "card" | "taken"> {
  const db = env.DB;
  if (!(await payersReady(env)) || !o.rightId || !Number.isInteger(o.limitCents) || o.limitCents < 100 || o.limitCents > WALLET.capMax * 100) return "right";
  // One that ended by itself is closed first (it would hold the place)
  await endStale(env, o.companyId, now);
  const at = new Date(now).toISOString();
  const row = `pay_${id()}`;
  try {
    const [ins] = await db.batch([
      db
        .prepare(
          `INSERT INTO company_payer (id, company_id, user_id, owner_id, right_id, limit_cents, accepted_at, accepted_text)
           SELECT ?1, c.id, m.user_id, c.user_id, m.billing_right, ?2, ?3, ?4 FROM "company" c JOIN company_member m ON m.company_id = c.id AND m.user_id = ?5
            WHERE c.id = ?6 AND c.user_id != ?5 AND m.billing_right = ?7 AND m.billing_by = c.user_id AND ${CAN_PAY("?5")}`
        )
        .bind(row, o.limitCents, at, `${paysForText(env)} ${NOT_YOURS}`, o.user.id, o.companyId, o.rightId),
      db.prepare(`DELETE FROM company_payer_grace WHERE company_id = ?1 AND EXISTS (SELECT 1 FROM company_payer WHERE id = ?2)`).bind(o.companyId, row)
    ]);
    if (!ins?.meta?.changes) return (await canPay(db, o.user.id)) ? "right" : "card";
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String((e as Error)?.message ?? e))) return "taken";
    throw e;
  }
  await told(env, o.companyId, now);
  await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.user.id, label: o.user.email, via: "page", signedIn: "website", action: "payer.accept" });
  const c = await db.prepare(`SELECT c.name, u.email FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ name: string; email: string | null }>();
  const page = payerPageUrl(await companyBrand(db, o.companyId), o.companyId);
  await Promise.all([
    mail(env, o.companyId, c?.email, `${o.user.email} pays for ${c?.name} now`, [`From now on ${o.user.email} pays for what ${c?.name}'s apps use. What it used before stays yours, and so do its domains, phone and ads.`, "", `You can pay yourself again at any time: ${page}`], `payer-on-owner:${row}`),
    mail(env, o.companyId, o.user.email, `You pay for ${c?.name} now`, [`${paysForText(env)} ${NOT_YOURS}`, "", `Your limit: ${money(o.limitCents / 100)} a month.`, "", `Change it, or stop: ${page}`], `payer-on:${row}`)
  ]);
  return "ok";
}

/** The payer's own new limit for the company. */
export async function setPayerLimit(env: PayerCtx, o: { companyId: string; userId: string; limitCents: number }): Promise<boolean> {
  const p = await payerOf(env, o.companyId);
  if (!p?.arrangement || p.userId !== o.userId) return false;
  const r = await env.DB.prepare(`UPDATE company_payer SET limit_cents = ?, told_at = NULL WHERE id = ? AND user_id = ? AND ended_at IS NULL`).bind(o.limitCents, p.arrangement, o.userId).run();
  if (!r.meta?.changes) return false;
  await told(env, o.companyId, Date.now());
  return true;
}

// ---------- Ending ----------

/** End the company's open arrangement, once (two at once: one does), start
 *  the owner's days where they apply, tell the company, email both. userId:
 *  only if theirs. tell false: the caller is the company's own DO. signedIn:
 *  whose session ended it (audit.ts); none: we did (the sweep, a card that failed). */
export async function endPayer(env: PayerCtx, companyId: string, why: PayerEnd, o: { userId?: string; rowId?: string; tell?: boolean; signedIn?: SignIn } = {}, now = Date.now()): Promise<boolean> {
  if (!(await payerTables(env.DB))) return false;
  const db = env.DB;
  const at = new Date(now).toISOString();
  const open = await db
    .prepare(`SELECT id, user_id, owner_id FROM company_payer WHERE company_id = ?1 AND ended_at IS NULL AND (?2 IS NULL OR user_id = ?2) AND (?3 IS NULL OR id = ?3)`)
    .bind(companyId, o.userId ?? null, o.rowId ?? null)
    .first<{ id: string; user_id: string; owner_id: string }>();
  if (!open) return false;
  const stmts = [db.prepare(`UPDATE company_payer SET ended_at = ?1, end_reason = ?2, told_at = NULL WHERE id = ?3 AND ended_at IS NULL`).bind(at, why, open.id)];
  if (GRACE.includes(why)) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO company_payer_grace (company_id, owner_id, reason, started_at, ends_at)
           SELECT c.id, c.user_id, ?1, ?2, ?3 FROM "company" c WHERE c.id = ?4 AND EXISTS (SELECT 1 FROM company_payer WHERE id = ?5 AND ended_at = ?2 AND end_reason = ?1)
           ON CONFLICT(company_id) DO UPDATE SET owner_id = excluded.owner_id, reason = excluded.reason, started_at = excluded.started_at, ends_at = excluded.ends_at, paused_mailed_at = NULL`
        )
        .bind(why, at, new Date(now + PAYER_GRACE_DAYS * DAY).toISOString(), companyId, open.id)
    );
  } else stmts.push(db.prepare(`DELETE FROM company_payer_grace WHERE company_id = ?`).bind(companyId));
  const [done] = await db.batch(stmts);
  if (!done?.meta?.changes) return false;
  if (o.tell !== false) await told(env, companyId, now);
  await recordAudit(db, { companyId, kind: "user", actorId: why === "owner" || why === "right" ? open.owner_id : open.user_id, via: "page", signedIn: o.signedIn ?? "system", action: "payer.end", detail: JSON.stringify({ why }) });
  await emailEnd(env, open.id).catch((e) => console.error("payer: end not emailed", String(e).slice(0, 160)));
  return true;
}

/** Both hear that it ended: once each (the keys), tried again by the sweep. */
async function emailEnd(env: PayerCtx, rowId: string): Promise<void> {
  const db = env.DB;
  const r = await db
    .prepare(
      `SELECT p.id, p.company_id, p.user_id, p.owner_id, p.end_reason AS why, p.ended_at, c.name, c.user_id AS owner_now, g.ends_at FROM company_payer p
         LEFT JOIN "company" c ON c.id = p.company_id LEFT JOIN company_payer_grace g ON g.company_id = p.company_id AND g.started_at = p.ended_at
        WHERE p.id = ? AND p.ended_at IS NOT NULL AND p.mailed_at IS NULL`
    )
    .bind(rowId)
    .first<{ id: string; company_id: string; user_id: string; owner_id: string; why: PayerEnd; ended_at: string; name: string | null; owner_now: string | null; ends_at: string | null }>();
  if (!r) return;
  const name = r.name || "The company";
  const [payer, owner] = await people(db, [r.user_id, r.owner_id]);
  const page = payerPageUrl(await companyBrand(db, r.company_id), r.company_id);
  const site = page.slice(0, page.indexOf(PAYER_PATH));
  const toPayer: Record<PayerEnd, string> = {
    stopped: `You stopped paying for ${name}.`,
    right: `${name}'s owner took it back: you no longer pay for it.`,
    left: `You're no longer in ${name}'s team, so you no longer pay for it.`,
    failed: `Your card or wallet couldn't pay for ${name}, so you no longer pay for it. To pay again: check your card at ${site}/billing, then accept again at ${page}`,
    account: `You deleted your account, so you no longer pay for ${name}.`,
    owner: `${name}'s owner pays for it again, you no longer do.`,
    handover: `${name} has a new owner, who pays for it now. You no longer do.`,
    deleted: `${name} was deleted, so you no longer pay for it.`,
    off: `You no longer pay for ${name}: its owner does again.`
  };
  const who = payer?.email || "Whoever paid";
  const toOwner: Partial<Record<PayerEnd, string>> = {
    stopped: `${who} stopped paying for ${name}.`,
    right: `You took it back: ${who} no longer pays for ${name}.`,
    left: `${who} left ${name}'s team and no longer pays for it.`,
    failed: `${who} can't pay for ${name} any more: a payment didn't go through.`,
    account: `${who} no longer pays for ${name}: they closed their account.`,
    owner: `You pay for ${name} again.`,
    off: `You pay for ${name} again: paying by someone in the team was switched off.`
  };
  // (a payer who became the owner pays on, as one: nothing ended for them)
  const oks = r.user_id === r.owner_now ? [] : [await mail(env, r.company_id, payer?.email, r.why === "failed" ? `Your payment for ${name} failed` : `You no longer pay for ${name}`, [toPayer[r.why], "", "What it used until now is yours, nothing after."], `payer-off:${r.id}`)];
  const line = toOwner[r.why];
  if (line && r.owner_now === r.owner_id) {
    const cap = await companyCap(db, r.company_id);
    const lines = [line, ""];
    if (r.ends_at) {
      lines.push(`It keeps running until ${day(r.ends_at)} on your wallet, up to your limit for it (${money(cap)} a month). Then its apps pause, unless you pay for it or someone in the team accepts to.`, "");
      if (!(await ownerGate(db, r.owner_id))) lines.push(`You have no card with auto-recharge yet: until you add one (${site}/billing), only free usage and the credit you have keep its apps running.`, "");
      lines.push(`Pay for it: ${page}`);
    } else lines.push(`Your limit for it: ${money(cap)} a month. ${page}`);
    oks.push(await mail(env, r.company_id, owner?.email, r.ends_at ? `${name} runs on your wallet until ${day(r.ends_at)}` : `You pay for ${name} again`, lines, `payer-off-owner:${r.id}`));
  }
  if (oks.every(Boolean)) await db.prepare(`UPDATE company_payer SET mailed_at = ? WHERE id = ?`).bind(new Date().toISOString(), r.id).run();
}

/** The owner pays (again): now, and no pause after the days. */
export async function ownerPays(env: PayerCtx, o: { companyId: string; ownerId: string }, now = Date.now()): Promise<boolean> {
  const db = env.DB;
  if (!(await payerTables(db)) || !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE id = ? AND user_id = ?`).bind(o.companyId, o.ownerId).first())) return false;
  if (await endPayer(env, o.companyId, "owner", { signedIn: "website" }, now)) return true;
  const r = await db.prepare(`DELETE FROM company_payer_grace WHERE company_id = ?`).bind(o.companyId).run();
  if (r.meta?.changes) {
    await tell(env, o.companyId);
    await recordAudit(db, { companyId: o.companyId, kind: "user", actorId: o.ownerId, via: "page", signedIn: "website", action: "payer.owner" });
  }
  return true;
}

/** An open arrangement that no longer counts (payer-of.ts), and why. */
async function endStale(env: PayerCtx, companyId: string | null, now: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.company_id, CASE WHEN c.id IS NULL THEN 'deleted' WHEN c.user_id != p.owner_id THEN 'handover' WHEN m.user_id IS NULL THEN 'left' ELSE 'right' END AS why
       FROM company_payer p LEFT JOIN "company" c ON c.id = p.company_id LEFT JOIN company_member m ON m.company_id = p.company_id AND m.user_id = p.user_id
      WHERE p.ended_at IS NULL AND (?1 IS NULL OR p.company_id = ?1) AND (c.id IS NULL OR ${ARRANGEMENT_SQL("id")} IS NULL) LIMIT 100`
  )
    .bind(companyId)
    .all<{ id: string; company_id: string; why: PayerEnd }>();
  for (const r of results ?? []) await endPayer(env, r.company_id, r.why, { rowId: r.id }, now);
  return results?.length ?? 0;
}

/** A change that may have ended it was just made (someone left or was
 *  removed, the company changed owner): ended now, not at the next sweep. */
export async function payerGone(env: PayerCtx, companyId: string, now = Date.now()): Promise<void> {
  if (!(await payerTables(env.DB).catch(() => false))) return;
  await endStale(env, companyId, now).catch((e) => console.error("payer: not ended", String(e).slice(0, 160)));
}

/** A user's card was declined: what they pay for goes to its owners (the
 *  companies' own days). Their own companies follow billing-cycle.ts. */
export async function payerFailed(env: PayerCtx, userId: string, now = Date.now()): Promise<number> {
  if (!(await payerTables(env.DB))) return 0;
  const { results } = await env.DB.prepare(`SELECT id, company_id FROM company_payer WHERE user_id = ? AND ended_at IS NULL`).bind(userId).all<{ id: string; company_id: string }>();
  for (const r of results ?? []) await endPayer(env, r.company_id, "failed", { rowId: r.id }, now);
  return results?.length ?? 0;
}

/** Whether they pay for a company of someone else now. */
export const paysNow = async (env: PayerCtx, userId: string): Promise<boolean> =>
  (await payerTables(env.DB)) && !!(await env.DB.prepare(`SELECT 1 AS x FROM company_payer WHERE user_id = ? AND ended_at IS NULL`).bind(userId).first());

/** The company's draw found its wallet empty (company-do.ts). When someone
 *  in the team pays and nothing will fill that wallet by itself, they can't
 *  pay: ended. Auto-recharge on: not a failure (it charges, waits for its
 *  monthly most, or fails: payerFailed). True: ended here. */
export async function payerWalletEmpty(env: PayerCtx, companyId: string, userId: string, now = Date.now()): Promise<boolean> {
  if (!(await payersReady(env))) return false;
  const p = await payerOf(env, companyId);
  if (!p?.arrangement || p.userId !== userId) return false;
  const [n, w] = await Promise.all([walletNumbers(env.DB, userId), walletSettings(env.DB, userId)]);
  if (n.available >= 10_000 || (w.autoOn && w.paymentMethod)) return false;
  return endPayer(env, companyId, "failed", { rowId: p.arrangement, tell: false }, now);
}

/** Every 15 minutes (worker.ts). */
export async function payerSweep(env: PayerCtx, now = Date.now()): Promise<{ ended: number; paused: number }> {
  if (!(await payerTables(env.DB))) return { ended: 0, paused: 0 };
  const db = env.DB;
  let ended = 0;
  let paused = 0;
  const each = async <T extends object>(sql: string, args: unknown[], run: (r: T) => Promise<unknown>) => {
    const { results } = await db.prepare(sql).bind(...args).all<T>();
    for (const r of results ?? []) await run(r).catch((e) => console.error("payer sweep", String((e as Error)?.message || e).slice(0, 160)));
    return results?.length ?? 0;
  };
  if (!payersOn(env)) {
    // Switched off: the owners pay again, at once
    ended = await each<{ id: string; company_id: string }>(`SELECT id, company_id FROM company_payer WHERE ended_at IS NULL LIMIT 100`, [], (r) => endPayer(env, r.company_id, "off", { rowId: r.id }, now));
    await db.prepare(`DELETE FROM company_payer_grace`).run();
  } else {
    ended = await endStale(env, null, now);
    // (a company that changed owner or is gone: no days left over)
    await db.prepare(`DELETE FROM company_payer_grace WHERE NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = company_payer_grace.company_id AND c.user_id = company_payer_grace.owner_id)`).run();
    ended += await each<{ id: string; company_id: string }>(`SELECT p.id, p.company_id FROM company_payer p WHERE p.ended_at IS NULL AND NOT ${CAN_PAY("p.user_id")} LIMIT 100`, [], (r) => endPayer(env, r.company_id, "failed", { rowId: r.id }, now));
    // The days are over: paused (payer-of.ts payerOf grace.paused); the owner hears it once
    paused = await each<{ company_id: string; owner_id: string; name: string; email: string | null; ends_at: string }>(
      `SELECT g.company_id, g.owner_id, g.ends_at, c.name, u.email FROM company_payer_grace g JOIN "company" c ON c.id = g.company_id AND c.user_id = g.owner_id LEFT JOIN "user" u ON u.id = c.user_id
        WHERE g.ends_at <= ? AND g.paused_mailed_at IS NULL LIMIT 100`,
      [new Date(now).toISOString()],
      async (g) => {
        if (!(await tell(env, g.company_id))) return;
        const page = payerPageUrl(await companyBrand(db, g.company_id), g.company_id);
        const ok = await mail(env, g.company_id, g.email, `${g.name} is paused: nobody pays for it`, [`Nobody pays for ${g.name} now. Its apps stop once the free usage is gone. The website's pages and files stay online, and nothing is deleted.`, "", `Pay for it: ${page}`], `payer-paused:${g.company_id}:${g.ends_at}`);
        if (ok) await db.prepare(`UPDATE company_payer_grace SET paused_mailed_at = ? WHERE company_id = ?`).bind(new Date(now).toISOString(), g.company_id).run();
      }
    );
  }
  // What was cut off: companies not told, emails not sent (a week at most)
  await each<{ company_id: string }>(`SELECT DISTINCT p.company_id FROM company_payer p JOIN "company" c ON c.id = p.company_id WHERE p.told_at IS NULL LIMIT 100`, [], (r) => told(env, r.company_id, now));
  await each<{ id: string }>(`SELECT id FROM company_payer WHERE ended_at IS NOT NULL AND mailed_at IS NULL AND ended_at > ? LIMIT 50`, [new Date(now - 7 * DAY).toISOString()], (r) => emailEnd(env, r.id));
  return { ended, paused };
}

// ---------- Reading ----------

/** The companies someone else owns and this user pays for now. */
export async function paysFor(env: { DB: D1Database; TEAM_PAYER?: string }, userId: string): Promise<{ id: string; slug: string; name: string; limitCents: number }[]> {
  if (!(await payersReady(env))) return [];
  const { results } = await env.DB.prepare(`SELECT c.id, c.slug, c.name, p.limit_cents FROM company_payer p JOIN "company" c ON c.id = p.company_id WHERE p.user_id = ?1 AND p.ended_at IS NULL AND ${ARRANGEMENT_SQL("id")} = p.id ORDER BY p.accepted_at`)
    .bind(userId)
    .all<{ id: string; slug: string; name: string; limit_cents: number }>();
  return (results ?? []).map((r) => ({ id: r.id, slug: r.slug || r.id, name: r.name || r.slug, limitCents: Number(r.limit_cents) }));
}

/** This owner's companies that someone else pays for: company id -> email. */
export async function paidByOthers(env: { DB: D1Database; TEAM_PAYER?: string }, ownerId: string): Promise<Map<string, string>> {
  if (!(await payersReady(env))) return new Map();
  const { results } = await env.DB.prepare(`SELECT c.id, u.email FROM "company" c JOIN "user" u ON u.id = ${ARRANGEMENT_SQL("user_id")} WHERE c.user_id = ?`).bind(ownerId).all<{ id: string; email: string }>();
  return new Map((results ?? []).map((r) => [r.id, r.email]));
}
