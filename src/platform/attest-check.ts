// Whether a connection may work on a company that holds customer data
// (customer-data.ts has the rest): apart, so ai-access.ts, claude-org.ts
// and confirm-in-chat.ts ask it without loading the rest. The same query
// asks the switch "Only our organisation's AI" (ai-access.ts): it comes first.
import { AUTO_CLIENT_ID } from "../mcp/client-ids";
import { retryRead } from "./db-retry";

const isMissing = (e: unknown) => /no such (column|table)/i.test(String((e as Error)?.message ?? e));

/** A tick counts this long */
export const ATTEST_DAYS = 180;
/** Does this tick still count: after the switch was turned on, within ATTEST_DAYS */
export const attestValid = (attestedAt: string | null | undefined, since: string | null, now = Date.now()): boolean =>
  !!attestedAt && (!since || attestedAt >= since) && Date.parse(attestedAt) > now - ATTEST_DAYS * 86400_000;

/** SQL: company c takes only its own organisation's AI (ai-access.ts), and
 *  connection ?1 isn't one that came in by its route (auto-connect, for c) */
export const MANAGED_SQL = `c.ai_access = 'managed' AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.id = ?1 AND g.client_id = '${AUTO_CLIENT_ID}' AND g.company_id = c.id)`;

/** Why this connection may not work on the company now, or null: { managed }
 *  first (the company takes only its own organisation's AI, and this isn't
 *  one), else the customer-data switch is off, or its person ticked the
 *  sentence in time. One query (with retryRead), on every call: a switch
 *  counts at once. Before migration 0154: null; before 0187, no managed. A
 *  read that still fails: { unreadable } (refused with "try again", never
 *  the attestation text). */
export async function attestationMissing(db: D1Database, grantId: string, companyId: string, now = Date.now()): Promise<{ managed: true } | { since: string } | { unreadable: true } | null> {
  let r: { managed: number; since: string | null; at: string | null } | null;
  const ask = (managed: string) =>
    retryRead(
      () =>
        db
          .prepare(`SELECT (${managed}) AS managed, c.customer_data_at AS since, (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = ?1 AND a.company_id = c.id) AS at FROM "company" c WHERE c.id = ?2`)
          .bind(grantId, companyId)
          .first<{ managed: number; since: string | null; at: string | null }>(),
      `attest:${grantId}:${companyId}`
    );
  try {
    r = await ask(MANAGED_SQL).catch((e) => (isMissing(e) ? ask("0") : Promise.reject(e)));
  } catch (e) {
    if (isMissing(e)) return null;
    console.error("attestation not read", String(e).slice(0, 120));
    return { unreadable: true };
  }
  if (r?.managed) return { managed: true };
  if (!r?.since) return null;
  return attestValid(r.at, r.since, now) ? null : { since: r.since };
}
