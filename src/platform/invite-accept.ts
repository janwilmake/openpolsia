// Accepting an invite, and who came in by a link. A file of its own, next to
// members.ts: that one is in what every server starts, this only the site needs.
import { refusedBySharing } from "../capabilities/payments/stripe-sharing";
import { LINK_EMAIL, companyMembersMax, withMembers } from "./members";
import { blockKeys, isMissing } from "./team-block";

/** Accept a member's or an admin's invite (an owner invite is a handover:
 *  completeOwnerInvite), once, for this signed-in user (their email must be
 *  verified and the invite's, or it is a member's by a link: anyone's; the inviter must still be the owner, or an
 *  admin for a member's invite; a seat is
 *  counted again without this invite, against companyMembersMax now).
 *  true: they are in now. */
export async function acceptInvite(db: D1Database, tokenHash: string, user: { id: string }, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const inv = await db.prepare(`SELECT company_id, email FROM company_invite WHERE token_hash = ?`).bind(tokenHash).first<{ company_id: string; email: string }>();
  if (!inv) return false;
  const seats = await companyMembersMax(db, inv.company_id);
  // By a link: not someone who left or was removed (claude-org.ts team_block;
  // before migration 0162: nobody is known to). Looked at in the same
  // statement, so a removal just now counts
  const who = inv.email === LINK_EMAIL ? await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(user.id).first<{ email: string | null }>() : null;
  const keys = who?.email ? await blockKeys(inv.company_id, who.email) : null;
  const blocks = !!keys && (await db.prepare(`SELECT 1 AS x FROM team_block LIMIT 1`).first().then(() => true, (e) => {
    if (isMissing(e)) return false;
    throw e;
  }));
  // This acceptance (by this user, at this time) went through
  const ours = `EXISTS (SELECT 1 FROM company_invite WHERE token_hash = ?1 AND accepted_by = ?2 AND accepted_at = ?3)`;
  const batch = [
    db
      .prepare(
        `UPDATE company_invite SET accepted_at = ?3, accepted_by = ?2
          WHERE token_hash = ?1 AND role IN ('admin', 'member') AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3
            AND EXISTS (SELECT 1 FROM "user" u WHERE u.id = ?2 AND u.emailVerified = 1
              AND (lower(u.email) = lower(company_invite.email) OR (company_invite.email = '' AND company_invite.role = 'member')))
            AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = company_invite.company_id AND c.user_id != ?2
              AND (c.user_id = company_invite.invited_by
                OR (company_invite.role = 'member' AND EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = company_invite.invited_by AND m.role = 'admin'))))
            AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = company_invite.company_id AND m.user_id = ?2)
            AND (SELECT COUNT(*) FROM company_member m WHERE m.company_id = company_invite.company_id) < ?4
            ${blocks ? "AND NOT EXISTS (SELECT 1 FROM team_block b WHERE b.company_id = company_invite.company_id AND b.person IN (?5, ?6))" : ""}`
      )
      .bind(tokenHash, user.id, now, seats, ...(blocks ? keys! : [])),
    db
      .prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT company_id, ?2, role, invited_by, ?5 FROM company_invite WHERE token_hash = ?1 AND ${ours}`)
      .bind(tokenHash, user.id, now, null, at)
  ];
  // Its owner's first live payment write through their own Stripe account just now
  // (migration 0115's trigger): nobody joined
  const [took] = await db.batch(batch).catch((e) => {
    if (refusedBySharing(e)) return [];
    throw e;
  });
  return Number(took?.meta?.changes) > 0;
}

/** Who came in by an invite link (their last way in), and who made it */
export async function cameByLink(db: D1Database, companyId: string): Promise<Map<string, string>> {
  const rows = await withMembers(
    async () =>
      (await db.prepare(`SELECT accepted_by, invited_by, email FROM company_invite WHERE company_id = ? AND accepted_by IS NOT NULL ORDER BY accepted_at`).bind(companyId).all<{ accepted_by: string; invited_by: string; email: string }>()).results ?? [],
    () => []
  );
  const last = new Map(rows.map((r) => [r.accepted_by, r]));
  return new Map([...last].filter(([, r]) => r.email === LINK_EMAIL).map(([who, r]) => [who, r.invited_by]));
}

/** When this person came in by an invite link (not by one with their email), or null */
export const joinedByLinkAt = async (db: D1Database, companyId: string, userId: string): Promise<number | null> => {
  const r = await db.prepare(`SELECT email, accepted_at AS at FROM company_invite WHERE company_id = ? AND accepted_by = ? ORDER BY accepted_at DESC LIMIT 1`).bind(companyId, userId).first<{ email: string; at: number }>().catch(() => null);
  return r?.email === LINK_EMAIL ? Number(r.at) : null;
};
