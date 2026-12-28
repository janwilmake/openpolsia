// The company switch "This company holds customer data" (Jan, 15 Dec 2026):
// one switch, for the owner and admins, off by default (migration 0154,
// company.customer_data_at). With it on:
// 1. Only sub-processors with a signed DPA get the company's data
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
// 3. Apps with sign-in still read the company's files for the person signed
//    in (env.COMPANY, app-company.ts): the team deploys them, and its members
//    attested through the MCP (decided 15 Dec 2026). The hint says so.
// Changes and ticks are in the company's activity (audit.ts).
import { MANAGED_REFUSAL } from "./ai-access-text";
import { recordAudit, type AuditActorKind, type SignIn } from "./audit";
import { forgetSwitch } from "./subprocessors";
import { switchedOff } from "./subprocessor-list";
import { ATTEST_DAYS, attestValid, attestationMissing } from "./attest-check";

export { ATTEST_DAYS, attestValid, attestationMissing };

export const CUSTOMER_DATA_LABEL = "This company holds customer data";
/** Under the switch, on the company page and in the MCP's answer */
export const CUSTOMER_DATA_HINT = "Then only providers with a data processing agreement (DPA) get its data, and an AI reaches it only after its user confirms their AI account is covered by a DPA with the company. Apps with sign-in can read this company's files, but not in the browser until Google or Microsoft has a DPA (your AI's useAppAsFounder still works).";

/** The sentence a person ticks, per company (Jan's words) */
export const attestText = (companyName: string): string =>
  `The AI account I use here (e.g. Claude Team, ChatGPT Enterprise) is covered by a data processing agreement with ${companyName}.`;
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
    error: `Nothing was done: ${company.name} only works with AI accounts covered by a data processing agreement with it, which the person whose connection this is confirms once, signed in, at ${attestUrl}`,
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
 *  sign-in never reaches it, ticked or not. */
export async function switchedOnCompanies(db: D1Database, userId: string): Promise<{ id: string; name: string }[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT c.id, c.name FROM "company" c WHERE c.customer_data_at IS NOT NULL AND c.ai_access IS NOT 'managed'
           AND (c.user_id = ?1 OR c.id IN (SELECT m.company_id FROM company_member m WHERE m.user_id = ?1)) ORDER BY c.name LIMIT 50`
      )
      .bind(userId)
      .all<{ id: string; name: string }>();
    return results ?? [];
  } catch (e) {
    if (!isMissing(e)) console.error("switched-on companies not read", String(e).slice(0, 120));
    // (no company_member before 0072, no ai_access before 0187: the owner's own)
    try {
      const { results } = await db.prepare(`SELECT c.id, c.name FROM "company" c WHERE c.customer_data_at IS NOT NULL AND c.user_id = ? ORDER BY c.name LIMIT 50`).bind(userId).all<{ id: string; name: string }>();
      return results ?? [];
    } catch {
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
  attested: { email: string | null; client: string | null; at: string; until: string }[];
}
export async function customerDataCard(db: D1Database, companyId: string, now = Date.now()): Promise<CustomerDataCardView | null> {
  let since: string | null;
  try {
    since = (await db.prepare(`SELECT customer_data_at FROM "company" WHERE id = ?`).bind(companyId).first<{ customer_data_at: string | null }>())?.customer_data_at || null;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  return { on: !!since, since, off: switchedOff(), attested: since ? await attestations(db, companyId, now) : [] };
}
