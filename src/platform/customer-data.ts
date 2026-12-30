// The company switch "Only use providers with a data processing agreement"
// (Jan, 15 Dec 2026; until 29 Dec it was called "This company holds customer
// data", so the code says customer data), in the card "Stricter privacy":
// one switch, for the owner and admins, off by default (migration 0154,
// company.customer_data_at). With it on:
// 1. Only sub-processors with a DPA get the company's data
//    (subprocessors.ts requireDpa, at each processor's call site).
// 2. An AI reads or writes the company only from an account covered by a
//    DPA with it: each connection (MCP grant) works on the company after
//    its person ticked, once per company, ATTEST_TEXT. At the sign-in: the
//    Allow page makes them choose for each such company they are in, confirm
//    or leave it out. Where the sign-in lies in the past: ai-confirm.ts (the
//    switch's card, the dashboard, after joining, before it runs out). A
//    refused call's link is only the safety net. Asked again after
//    ATTEST_DAYS, and when the switch is turned on (ticks from before don't
//    count). We can't check the AI's plan: it is their word, stored with who,
//    when, the sentence and the client.
// 3. Apps' sign-in with Google and Microsoft stays on (Jan, 29 Dec 2026). The
//    company's own data (env.COMPANY, app-company-run.ts) stays closed to a
//    person signed in to an app, as it was while that sign-in was off; the
//    founder's AI (callApp) reaches it. The card says so.
// Changes and ticks are in the company's activity (audit.ts).
import { MANAGED_REFUSAL } from "./ai-access-text";
import { recordAudit, type AuditActorKind, type SignIn } from "./audit";
import { retryRead } from "./db-retry";
import { CUSTOMER_DATA_LABEL, STRICTER_PRIVACY, SwitchUnreadable, forgetSwitch } from "./subprocessors";
import { waitsOff } from "./dpa-waits-yes";
import { switchedOff } from "./subprocessor-list";
import type { Env } from "./types";
import { ATTEST_DAYS, attestValid, attestationMissing } from "./attest-check";

export { ATTEST_DAYS, CUSTOMER_DATA_LABEL, attestValid, attestationMissing };

/** Under the switch, on the company page (what goes off is its own list there: switchedOff) */
export const CUSTOMER_DATA_HINT = "This company's data then goes only to providers covered by one (a DPA), except sign-in with Google or Microsoft in its apps and payments through Stripe: those stay on, under their own terms. An AI works here only after the person using it confirms that their AI account has a DPA with the company.";

/** ... and while email and that sign-in wait for the owner's yes (dpa-waits.ts) */
export const CUSTOMER_DATA_WAITS_HINT = CUSTOMER_DATA_HINT.replace("sign-in with Google or Microsoft in its apps and payments through Stripe: those stay on, under their own terms", "payments through Stripe: those stay on, under Stripe's own terms");

/** The sentence a person ticks, per company (Jan's words) */
export const attestText = (companyName: string): string =>
  `The AI account I use here (e.g. Claude Team, ChatGPT Enterprise) is covered by a data processing agreement with ${companyName}.`;
/** ... and what a company's owner confirms once for everyone who comes in by
 *  its Claude organisation (auto-connect): their word about the team's
 *  accounts, so it doesn't speak as the person whose connection it is */
export const orgAttestText = (companyName: string, domain: string): string =>
  `The Claude accounts of everyone who joins through our organisation at ${domain} are covered by a data processing agreement with ${companyName}.`;

/** Next to the box: what the tick is, plainly */
export const ATTEST_NOTE = "We can't check which plan your AI account is on: this is your word. It is recorded with your name, the time and the app, and the company's admins see it.";

export const ATTEST_PATH = "/attest";

/** Turned on, but the apps' phone key wasn't replaced at Twilio (phone.ts phoneOffForCustomerData) */
export const PHONE_KEY_NOT_REPLACED = "The apps' phone key couldn't be replaced at Twilio just now: they don't get it anymore, but one an app kept still works. Turn this off and on again to retry.";

/** The audit actions */
export const SWITCH_ACTION = "company.customerData";
export const ATTEST_ACTION = "ai.attest";

const isMissing = (e: unknown) => /no such (column|table)/i.test(String((e as Error)?.message ?? e));

/** When the switch was turned on, or null (off, or before migration 0154). */
export async function customerDataSince(db: D1Database, companyId: string): Promise<string | null> {
  try {
    const r = await db.prepare(`SELECT customer_data_at FROM "company" WHERE id = ?`).bind(companyId).first<{ customer_data_at: string | null }>();
    return r?.customer_data_at || null;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

/** Forwarding of its email waits for the owner's yes (migration 0220): the
 *  switch was on when Resend got its DPA, so forwarding didn't start by itself.
 *  A yes each: to the owner's own mailbox, and by rule to other addresses.
 *  Only while the switch is on. Before the migration: waits. Throws when it can't be read. */
export async function forwardWaits(db: D1Database, companyId: string): Promise<{ owner: boolean; rules: boolean; on: boolean }> {
  const read = (cols: string) =>
    retryRead(() => db.prepare(`SELECT customer_data_at AS on_at, ${cols} FROM "company" WHERE id = ?`).bind(companyId).first<{ on_at: string | null; o: string | null; r: string | null }>(), `forward_waits:${companyId}`);
  try {
    const r = await read("forward_waits_at AS o, forward_rules_wait_at AS r").catch((e) => {
      if (isMissing(e)) return read("customer_data_at AS o, customer_data_at AS r");
      throw e;
    });
    const on = !!r?.on_at;
    return { on, owner: on && !!r!.o, rules: on && !!r!.r };
  } catch (e) {
    if (isMissing(e)) return { on: false, owner: false, rules: false };
    throw new SwitchUnreadable();
  }
}
/** On the card and in the MCP answer, while they wait (the rules: when there are any) */
export const FORWARD_WAITS_OFF = "Forwarding its email to the owner, until the owner turns it on under Addresses";
export const FORWARD_RULES_WAIT_OFF = "Forwarding its email to other addresses by its rules, until the owner turns it on under Addresses";
export const forwardOff = async (db: D1Database, companyId: string): Promise<string[]> => {
  const w = await forwardWaits(db, companyId).catch(() => null);
  const rules =
    w?.rules &&
    (await db
      .prepare(`SELECT 1 AS x FROM mail_route WHERE company_id = ?1 AND action = 'forward' UNION ALL SELECT 1 FROM mail_domain WHERE company_id = ?1 AND catch_all = 'forward' LIMIT 1`)
      .bind(companyId)
      .first()
      .catch(() => null));
  return [...(w?.owner ? [FORWARD_WAITS_OFF] : []), ...(rules ? [FORWARD_RULES_WAIT_OFF] : [])];
};

/** What the owner saw when they said yes to "Forward by rule" (mail-routes.ts): each rule and where it goes, as the page posts it back */
export const rulesSeen = (rules: { address: string; to: string }[]): string => JSON.stringify(rules.map((r) => [r.address, r.to]));

/** Turn the switch on or off (the caller checked: the owner or an admin).
 *  Turning it on again starts a new time: earlier ticks no longer count.
 *  In the company's activity, by who. */
export async function setCustomerData(
  db: D1Database,
  companyId: string,
  on: boolean,
  who: { kind: AuditActorKind; userId: string; label?: string | null; via?: string | null; signedIn: SignIn | null },
  now = Date.now()
): Promise<{ on: boolean; since: string | null } | { error: string }> {
  const before = await customerDataSince(db, companyId).catch(() => null);
  if (!!before === on) return { on, since: before };
  const at = new Date(now).toISOString();
  try {
    await db.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = ?`).bind(on ? at : null, companyId).run();
  } catch (e) {
    if (isMissing(e)) return { error: "This setting isn't available yet. Try again later." };
    throw e;
  }
  forgetSwitch(companyId);
  await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via ?? null, signedIn: who.signedIn, action: SWITCH_ACTION, detail: on ? "on" : "off" });
  return { on, since: on ? at : null };
}

/** The link that asks the person (signed in) to tick it for this connection */
export const attestLink = (origin: string, companyId: string, grantId: string) =>
  `${origin}${ATTEST_PATH}/${encodeURIComponent(companyId)}?grant=${encodeURIComponent(grantId)}`;

/** A refused call's answer (mcp.ts): what to tell the person, and the link */
export function attestRefusal(origin: string, company: { id: string; name: string }, grantId: string): { error: string; attestUrl: string } {
  const attestUrl = attestLink(origin, company.id, grantId);
  return {
    error: `Nothing was done: ${company.name} has "${CUSTOMER_DATA_LABEL}" on (on its page, under ${STRICTER_PRIVACY}), so the person whose connection this is first confirms, signed in, that their AI account is covered by one: ${attestUrl}`,
    attestUrl
  };
}

/** What a call that attestationMissing stopped answers (mcp.ts and the
 *  other places that check it): the company takes only its own
 *  organisation's AI (ai-access.ts), the link, or "try again". */
export function attestAnswer(origin: string, company: { id: string; name: string }, grantId: string, missing: { managed: true } | { since: string } | { unreadable: true }): { error: string; attestUrl?: string } {
  if ("managed" in missing) return { error: MANAGED_REFUSAL };
  return "unreadable" in missing ? { error: "This company's settings couldn't be read just now. Nothing was done. Try again in a minute." } : attestRefusal(origin, company, grantId);
}

/** Store one tick, and put it in the company's activity. */
export async function recordAttestation(
  db: D1Database,
  a: { companyId: string; grantId: string; userId: string; email?: string | null; clientName: string | null; text: string; via: "consent" | "link" },
  now = Date.now()
): Promise<void> {
  const at = new Date(now).toISOString();
  await db
    .prepare(`INSERT INTO ai_attestation (at, company_id, grant_id, user_id, client_name, text, via) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(at, a.companyId, a.grantId, a.userId, (a.clientName || "").slice(0, 100) || null, a.text.slice(0, 400), a.via)
    .run();
  await recordAudit(db, { companyId: a.companyId, kind: "user", actorId: a.userId, label: a.email ?? null, via: a.via === "consent" ? "page" : "link", signedIn: "website", action: ATTEST_ACTION, detail: `${a.clientName || "an AI app"}: ${a.text}`.slice(0, 400) });
}

/** The companies of this user with the switch on: the Allow page asks for
 *  each. Not one that takes only its own organisation's AI (ai-access.ts): a
 *  sign-in never reaches it, ticked or not. Throws when it can't be read:
 *  who asks says "try again", never "none". */
export async function switchedOnCompanies(db: D1Database, userId: string): Promise<{ id: string; name: string }[]> {
  try {
    const { results } = await retryRead(() => db
      .prepare(
        `SELECT c.id, c.name FROM "company" c WHERE c.customer_data_at IS NOT NULL AND c.ai_access IS NOT 'managed'
           AND (c.user_id = ?1 OR c.id IN (SELECT m.company_id FROM company_member m WHERE m.user_id = ?1)) ORDER BY c.name`
      )
      .bind(userId)
      .all<{ id: string; name: string }>());
    return results ?? [];
  } catch (e) {
    if (!isMissing(e)) throw e;
    // (no company_member before 0072, no ai_access before 0187: the owner's own)
    try {
      const { results } = await db.prepare(`SELECT c.id, c.name FROM "company" c WHERE c.customer_data_at IS NOT NULL AND c.user_id = ? ORDER BY c.name`).bind(userId).all<{ id: string; name: string }>();
      return results ?? [];
    } catch (e) {
      if (!isMissing(e)) throw e;
      return [];
    }
  }
}

/** Who ticked it for the company, and when (the members tool and the
 *  company page, for its owner and admins): the ticks that count now. */
export async function attestations(db: D1Database, companyId: string, now = Date.now()): Promise<{ email: string | null; client: string | null; at: string; until: string; via: string }[]> {
  const since = await customerDataSince(db, companyId).catch(() => null);
  if (!since) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT u.email, a.client_name AS client, a.at, a.via FROM ai_attestation a LEFT JOIN "user" u ON u.id = a.user_id
          WHERE a.company_id = ? AND a.at >= ? AND a.at > ? ORDER BY a.at DESC LIMIT 100`
      )
      .bind(companyId, since, new Date(now - ATTEST_DAYS * 86400_000).toISOString())
      .all<{ email: string | null; client: string | null; at: string; via: string }>();
    return (results ?? []).map((r) => ({ ...r, until: new Date(Date.parse(r.at) + ATTEST_DAYS * 86400_000).toISOString() }));
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

/** The company page's card (account-pages.ts), for its owner and admins:
 *  the switch, what it turns off, who confirmed. null: before migration 0154. */
export interface CustomerDataCardView {
  on: boolean;
  since: string | null;
  off: string[];
  /** Email and sign-in wait for the owner's yes */
  waits: boolean;
  attested: { email: string | null; client: string | null; at: string; until: string }[];
}
export async function customerDataCard(env: Pick<Env, "DB"> & Partial<Env>, companyId: string, now = Date.now()): Promise<CustomerDataCardView | null> {
  const db = env.DB;
  let since: string | null;
  try {
    since = (await db.prepare(`SELECT customer_data_at FROM "company" WHERE id = ?`).bind(companyId).first<{ customer_data_at: string | null }>())?.customer_data_at || null;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  const waits = await waitsOff(db, companyId);
  return { on: !!since, since, waits: !!waits.length, off: [...switchedOff(env, now), ...waits, ...(await forwardOff(db, companyId))], attested: since ? await attestations(db, companyId, now) : [] };
}
