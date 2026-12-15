// The company switch "This company holds customer data" (Jan, 15 Dec 2026):
// one switch, for the owner and admins, off by default (migration 0154,
// company.customer_data_at). With it on:
// 1. Only sub-processors with a signed DPA get the company's data
//    (subprocessors.ts requireDpa, at each processor's call site).
// 2. An AI reads or writes the company only from an account covered by a
//    DPA with it: each connection (MCP grant) works on the company after
//    its person ticked, once per company, ATTEST_TEXT. On the Allow page
//    (one box per such company they are in) or on the link a refused call
//    gives. Asked again after ATTEST_DAYS, and when the switch is turned on
//    (ticks from before don't count). We can't check the AI's plan: it is
//    their word, stored with who, when, the sentence and the client.
// Changes and ticks are in the company's activity (audit.ts).
import { recordAudit, type AuditActorKind } from "./audit";
import { forgetSwitch, switchedOff } from "./subprocessors";

export const CUSTOMER_DATA_LABEL = "This company holds customer data";
/** Under the switch, on the company page and in the MCP's answer */
export const CUSTOMER_DATA_HINT = "Then only providers with a data processing agreement (DPA) get its data, and an AI reaches it only after its user confirms their AI account is covered by a DPA with the company.";

/** The sentence a person ticks, per company (Jan's words) */
export const attestText = (companyName: string): string =>
  `The AI account I use here (e.g. Claude Team, ChatGPT Enterprise) is covered by a data processing agreement with ${companyName}.`;
/** Next to the box: what the tick is, plainly */
export const ATTEST_NOTE = "We can't check which plan your AI account is on: this is your word. It is recorded with your name, the time and the app, and the company's admins see it.";

/** A tick counts this long */
export const ATTEST_DAYS = 180;
export const ATTEST_PATH = "/attest";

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
  who: { kind: AuditActorKind; userId: string; label?: string | null; via?: string | null },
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
  await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via ?? null, action: SWITCH_ACTION, detail: on ? "on" : "off" });
  return { on, since: on ? at : null };
}

/** Does this tick still count: after the switch was turned on, within ATTEST_DAYS */
export const attestValid = (attestedAt: string | null | undefined, since: string | null, now = Date.now()): boolean =>
  !!attestedAt && (!since || attestedAt >= since) && Date.parse(attestedAt) > now - ATTEST_DAYS * 86400_000;

/** Why this connection may not work on the company now, or null: the
 *  switch is off, or its person ticked the sentence in time. One query.
 *  Before migration 0154: null. Anything else failing: refused (closed). */
export async function attestationMissing(db: D1Database, grantId: string, companyId: string, now = Date.now()): Promise<{ since: string } | null> {
  let r: { since: string | null; at: string | null } | null;
  try {
    r = await db
      .prepare(`SELECT c.customer_data_at AS since, (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = ?1 AND a.company_id = c.id) AS at FROM "company" c WHERE c.id = ?2`)
      .bind(grantId, companyId)
      .first<{ since: string | null; at: string | null }>();
  } catch (e) {
    if (isMissing(e)) return null;
    console.error("attestation not read", String(e).slice(0, 120));
    return { since: new Date(now).toISOString() };
  }
  if (!r?.since) return null;
  return attestValid(r.at, r.since, now) ? null : { since: r.since };
}

/** The link that asks the person (signed in) to tick it for this connection */
export const attestLink = (origin: string, companyId: string, grantId: string) =>
  `${origin}${ATTEST_PATH}/${encodeURIComponent(companyId)}?grant=${encodeURIComponent(grantId)}`;

/** A refused call's answer (mcp.ts): what to tell the person, and the link */
export function attestRefusal(origin: string, company: { id: string; name: string }, grantId: string): { error: string; attestUrl: string } {
  return {
    error: `${company.name} holds customer data: it works only with AI accounts covered by a data processing agreement with it. The person whose connection this is confirms that once for this company, at attestUrl (signed in), then this call works. Nothing was done.`,
    attestUrl: attestLink(origin, company.id, grantId)
  };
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
  await recordAudit(db, { companyId: a.companyId, kind: "user", actorId: a.userId, label: a.email ?? null, via: a.via === "consent" ? "page" : "link", action: ATTEST_ACTION, detail: `${a.clientName || "an AI app"}: ${a.text}`.slice(0, 400) });
}

/** The companies of this user with the switch on: one box each on the Allow page. */
export async function switchedOnCompanies(db: D1Database, userId: string): Promise<{ id: string; name: string }[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT c.id, c.name FROM "company" c WHERE c.customer_data_at IS NOT NULL
           AND (c.user_id = ?1 OR c.id IN (SELECT m.company_id FROM company_member m WHERE m.user_id = ?1)) ORDER BY c.name LIMIT 50`
      )
      .bind(userId)
      .all<{ id: string; name: string }>();
    return results ?? [];
  } catch (e) {
    if (!isMissing(e)) console.error("switched-on companies not read", String(e).slice(0, 120));
    // (no company_member before 0072: the owner's own)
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
