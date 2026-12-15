// Whether a connection may work on a company that holds customer data
// (customer-data.ts has the rest): apart, because routine triggers, which
// every server loads (scripts/app-part-test.ts), ask it too.
import { retryRead } from "./db-retry";

const isMissing = (e: unknown) => /no such (column|table)/i.test(String((e as Error)?.message ?? e));

/** A tick counts this long */
export const ATTEST_DAYS = 180;
/** Does this tick still count: after the switch was turned on, within ATTEST_DAYS */
export const attestValid = (attestedAt: string | null | undefined, since: string | null, now = Date.now()): boolean =>
  !!attestedAt && (!since || attestedAt >= since) && Date.parse(attestedAt) > now - ATTEST_DAYS * 86400_000;

/** Why this connection may not work on the company now, or null: the
 *  switch is off, or its person ticked the sentence in time. One query (with
 *  retryRead). Before migration 0154: null. A read that still fails:
 *  { unreadable } (refused with "try again", never the attestation text). */
export async function attestationMissing(db: D1Database, grantId: string, companyId: string, now = Date.now()): Promise<{ since: string } | { unreadable: true } | null> {
  let r: { since: string | null; at: string | null } | null;
  try {
    r = await retryRead(
      () =>
        db
          .prepare(`SELECT c.customer_data_at AS since, (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = ?1 AND a.company_id = c.id) AS at FROM "company" c WHERE c.id = ?2`)
          .bind(grantId, companyId)
          .first<{ since: string | null; at: string | null }>(),
      `attest:${grantId}:${companyId}`
    );
  } catch (e) {
    if (isMissing(e)) return null;
    console.error("attestation not read", String(e).slice(0, 120));
    return { unreadable: true };
  }
  if (!r?.since) return null;
  return attestValid(r.at, r.since, now) ? null : { since: r.since };
}
