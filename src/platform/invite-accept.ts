// Accepting an invite, and who came in by a link. A file of its own, next to
// members.ts: that one is in what every server starts, this only the site needs.
import { refusedBySharing } from "../capabilities/payments/stripe-sharing";
import { LINK_EMAIL, companyMembersMax, withMembers } from "./members";
import { blockKeys, isMissing } from "./team-block";

// ---------- A link for a few friends ----------
//
// One open row (its id says so: fewId), and a row of its own for each who
// joined by it: accepted, by them, "<the link's id>.<their user id>". So who
// came by a link, why, and when reads the same as for a link for one person,
// nobody counts twice (the id is the key), and it needs no other column. The
// link's row is never accepted; it closes (revoked_at) with the last place.
// A place stays used: someone who left doesn't give it back.

/** The most who can join by one link (the team's seats hold too) */
export const FEW_MAX = 10;
/** Longer than a link for one person ever is (invite-link.ts newInviteId) */
const FEW = /^inv_few_[A-Za-z0-9_-]{12}$/;
export const fewId = (id: string) => id.replace(/^inv_/, "inv_few_");
export const isFew = (id: string) => FEW.test(id);
const joinedId = (link: string, userId: string) => `${link}.${userId}`;
/** SQL (one value): how many joined by the link with id `link`, of company `company` */
const JOINED_SQL = (company: string, link: string) => `(SELECT COUNT(*) FROM company_invite j WHERE j.company_id = ${company} AND substr(j.id, 1, length(${link}) + 1) = ${link} || '.')`;

/** SQL: open invites `i`, at time `at` */
const OPEN_SQL = (at: string) => `i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${at}`;
/** SQL (one value): the seats taken for who comes by the link for a few with
 *  id `link`: the members, and every other open invite (each holds a seat for
 *  who it is for; the link itself doesn't keep one from its own friends) */
const TAKEN_SQL = (company: string, link: string, at: string) =>
  `((SELECT COUNT(*) FROM company_member m WHERE m.company_id = ${company}) + (SELECT COUNT(*) FROM company_invite i WHERE i.company_id = ${company} AND i.id != ${link} AND ${OPEN_SQL(at)}))`;

/** How many can still join by this link for a few: its places left, or the seats when those are fewer */
export async function placesLeft(db: D1Database, companyId: string, link: string, now = Date.now()): Promise<number> {
  const r = await db.prepare(`SELECT ${JOINED_SQL("?1", "?2")} AS joined, ${TAKEN_SQL("?1", "?2", "?3")} AS taken`).bind(companyId, link, now).first<{ joined: number; taken: number }>();
  return Math.max(0, Math.min(FEW_MAX - Number(r?.joined ?? 0), (await companyMembersMax(db, companyId)) - Number(r?.taken ?? 0)));
}

/** The seats in use, as the team list says it: a link for a few holds one only
 *  while there is one (its friends may take the last), any other invite its own */
export function seatsUsed(members: number, invites: { id: string }[], max: number): number {
  const few = invites.filter((i) => isFew(i.id)).length;
  const held = members + invites.length - few;
  return held + Math.min(few, Math.max(0, max - held));
}

/** The links for a few of this company, with how many joined; one nobody used isn't in it */
export async function joinedByFew(db: D1Database, companyId: string): Promise<Map<string, number>> {
  const rows = await withMembers(
    async () => (await db.prepare(`SELECT substr(id, 1, instr(id, '.') - 1) AS link, COUNT(*) AS n FROM company_invite WHERE company_id = ? AND instr(id, '.') > 0 GROUP BY 1`).bind(companyId).all<{ link: string; n: number }>()).results ?? [],
    () => []
  );
  return new Map(rows.map((r) => [r.link, Number(r.n)]));
}

/** This person joined by this link for a few, now or before */
export const joinedBy = async (db: D1Database, link: string, userId: string): Promise<boolean> =>
  isFew(link) && !!(await db.prepare(`SELECT 1 AS x FROM company_invite WHERE id = ?`).bind(joinedId(link, userId)).first());

/** Accept a member's or an admin's invite (an owner invite is a handover:
 *  completeOwnerInvite), once, for this signed-in user (their email must be
 *  verified and the invite's, or it is a member's by a link: anyone's; the
 *  inviter must still be the owner, or an admin for a member's invite; a seat
 *  is counted again without this invite, against companyMembersMax now; a link
 *  for a few: one of its places, once each, and no seat another invite holds).
 *  true: they are in now. */
export async function acceptInvite(db: D1Database, tokenHash: string, user: { id: string }, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const inv = await db.prepare(`SELECT id, company_id, email FROM company_invite WHERE token_hash = ?`).bind(tokenHash).first<{ id: string; company_id: string; email: string }>();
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
  const few = isFew(inv.id);
  // Everything that must hold, in the one statement that takes the place
  const may = `token_hash = ?1 AND role IN ('admin', 'member') AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3
            AND EXISTS (SELECT 1 FROM "user" u WHERE u.id = ?2 AND u.emailVerified = 1
              AND (lower(u.email) = lower(company_invite.email) OR (company_invite.email = '' AND company_invite.role = 'member')))
            AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = company_invite.company_id AND c.user_id != ?2
              AND (c.user_id = company_invite.invited_by
                OR (company_invite.role = 'member' AND EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = company_invite.invited_by AND m.role = 'admin'))))
            AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = company_invite.company_id AND m.user_id = ?2)
            AND ${few ? TAKEN_SQL("company_invite.company_id", "company_invite.id", "?3") : "(SELECT COUNT(*) FROM company_member m WHERE m.company_id = company_invite.company_id)"} < ?4
            ${blocks ? "AND NOT EXISTS (SELECT 1 FROM team_block b WHERE b.company_id = company_invite.company_id AND b.person IN (?5, ?6))" : ""}`;
  const args = [tokenHash, user.id, now, seats, ...(blocks ? keys! : [])];
  const mine = few ? joinedId(inv.id, user.id) : inv.id;
  const batch = [
    // (a few: their own row, made when the link was, so it is still from
    // before an account made to join: signup-funnel.ts, ways-in.ts)
    few
      ? db
          .prepare(
            `INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by, why, task)
             SELECT id || '.' || ?2, 'used:' || id || '.' || ?2, company_id, email, role, invited_by, created_at, expires_at, ?3, ?2, why, task FROM company_invite
              WHERE ${may} AND email = '' AND ${JOINED_SQL("company_invite.company_id", "company_invite.id")} < ${FEW_MAX}
             ON CONFLICT DO NOTHING`
          )
          .bind(...args)
      : db.prepare(`UPDATE company_invite SET accepted_at = ?3, accepted_by = ?2 WHERE ${may}`).bind(...args),
    // This acceptance (by this user, at this time) went through
    db
      .prepare(
        `INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT company_id, ?2, role, invited_by, ?4 FROM company_invite i
          WHERE id = ?1 AND accepted_by = ?2 AND accepted_at = ?3 AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = i.company_id AND m.user_id = ?2)`
      )
      .bind(mine, user.id, now, at),
    ...(few ? [db.prepare(`UPDATE company_invite SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL AND ${JOINED_SQL("company_invite.company_id", "company_invite.id")} >= ${FEW_MAX}`).bind(inv.id, now)] : [])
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

/** When this person came in by an invite link (not by one with their email),
 *  and whether that link still lets another account in; null: they didn't */
export async function joinedByLink(db: D1Database, companyId: string, userId: string, now = Date.now()): Promise<{ at: number; open: boolean } | null> {
  try {
    const r = await db.prepare(`SELECT id, email, accepted_at AS at FROM company_invite WHERE company_id = ? AND accepted_by = ? ORDER BY accepted_at DESC LIMIT 1`).bind(companyId, userId).first<{ id: string; email: string; at: number }>();
    if (r?.email !== LINK_EMAIL) return null;
    const link = r.id.split(".")[0];
    const open =
      isFew(link) &&
      !!(await db
        .prepare(
          `SELECT 1 AS x FROM company_invite i JOIN "company" c ON c.id = i.company_id WHERE i.id = ? AND ${OPEN_SQL("?")}
             AND (c.user_id = i.invited_by OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = i.invited_by AND m.role = 'admin'))`
        )
        .bind(link, now)
        .first());
    return { at: Number(r.at), open };
  } catch {
    return null;
  }
}

/** Telling that this person joined by this link (the log, the audit line, the
 *  email to its maker) is for the one who gets true: once, also when the
 *  answer to the join was lost and they pressed again. Only shortly after it,
 *  so who joined before this was counted isn't told a second time. */
const TELL_MS = 3600_000;
export async function takeJoinNews(db: D1Database, link: string, userId: string, now = Date.now()): Promise<boolean> {
  const id = isFew(link) ? joinedId(link, userId) : link;
  const r = await db.prepare(`SELECT accepted_at AS at FROM company_invite WHERE id = ? AND accepted_by = ?`).bind(id, userId).first<{ at: number }>();
  if (!r || now - Number(r.at) > TELL_MS) return false;
  return !!(await db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, 1) ON CONFLICT(day, kind) DO NOTHING RETURNING n`).bind(new Date(Number(r.at)).toISOString().slice(0, 10), `invite_told:${id}`).first());
}
